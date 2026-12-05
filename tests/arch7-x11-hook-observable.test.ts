/**
 * S22 (X11 тихая проверка). В klio-прогоне X11 (ветка ab-results-klio-X11,
 * 60 прогонов) хуки обеих рук были ДОСТАВЛЕНЫ в хаб (effective-config.hooks =
 * PostToolUse(apply_patch|edit_file|write_file) / PostToolBatch(*)), но
 * verifyOutputTokens = 0 у обеих рук везде: команда `xargs -r -n1 node --check`
 * молчит при успехе, а хаб (lib/mcp-hub/pipeline/hooks.ts, hookOutcomeOf) пустой
 * вывод с кодом 0 к результату инструмента не дописывает — блоков «[хук …]» в
 * траекториях 0, метрика структурно 0 → percentDiff(0, …) = null → 0 валидных пар.
 *
 * Тест проверяет цепочку целиком на НАСТОЯЩЕЙ функции хаба runHooks:
 * команда из конфигов X11 → блок «[хук …]» в контексте → ненулевые
 * verifyOutputTokens в reduceAgentEvents; и предохранитель
 * verifyHookCommandsObservable отказывает старой (молчащей) команде.
 */
import { describe, it, expect } from "vitest"
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { runHooks, runPostToolBatchHooks, matchingHooks } from "../lib/mcp-hub/pipeline/hooks"
import { appendText } from "../lib/mcp-hub/pipeline/stages/hooks"
import { reduceAgentEvents } from "../bench/hub-agent-metrics.mjs"
import { postHookCommands, probeHookCommand, verifyHookCommandsObservable } from "../scripts/arch7-ab-lib.mjs"

const OLD_SILENT = "git diff --name-only --diff-filter=ACMR 2>/dev/null | grep -E '\\.(js|mjs|cjs|ts|tsx)$' | xargs -r -n1 node --check"
const CONFIGS = ["X11", "X11.dahl", "X11.klio"].map(n => `bench/arch7-ab.config.${n}.json`)
const loadConfig = (p: string) => JSON.parse(readFileSync(p, "utf8"))

function gitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "x11-hook-"))
  writeFileSync(join(dir, "a.mjs"), "export const a = 1\n")
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.invalid" }
  for (const args of [["-c", "init.defaultBranch=main", "init", "-q"], ["add", "."], ["-c", "commit.gpgSign=false", "commit", "--no-verify", "-qm", "f"]]) {
    expect(spawnSync("git", args, { cwd: dir, env }).status).toBe(0)
  }
  writeFileSync(join(dir, "a.mjs"), "export const a = 2\n")
  return dir
}

// Тот же разбор, что hookVerifyTokens в bench/hub-agent.mjs (метка блока), без оценки токенов.
const hookBlocks = (text: string) => (text.match(/\[хук Post(?:ToolUse|ToolBatch): [^\]]*\]/g) ?? []).length

describe("S22: X11 — вывод команды проверки доходит до метрики", () => {
  it("воспроизведение дефекта: старая команда при успешной правке молчит → хаб не дописывает блок", async () => {
    const dir = gitRepo()
    try {
      const hooks = { PostToolUse: [{ matcher: "apply_patch", hooks: [{ type: "command" as const, command: OLD_SILENT, timeout: 60 }] }] }
      const outcome = await runHooks(hooks, "PostToolUse", "apply_patch", { tool_name: "apply_patch", tool_input: {} }, dir)
      expect(outcome?.context ?? []).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  for (const path of CONFIGS) {
    it(`${path}: обе руки дают блок «[хук …]» на успешной правке, verifyOutputTokens > 0`, async () => {
      const config = loadConfig(path)
      const dir = gitRepo()
      try {
        // рука A — PostToolUse после правки
        const hooksA = JSON.parse(config.arms.A.env.MCP_BENCH_HOOKS)
        const outA = await runHooks(hooksA, "PostToolUse", "apply_patch", { tool_name: "apply_patch", tool_input: {} }, dir)
        const textA = (outA?.context ?? []).join("\n")
        expect(hookBlocks(textA)).toBe(1)
        expect(textA).toContain("node --check ok: a.mjs")
        // рука B — PostToolBatch после пачки
        const hooksB = JSON.parse(config.arms.B.env.MCP_BENCH_HOOKS)
        const textB = await runPostToolBatchHooks(hooksB, [{ name: "apply_patch", arguments: {} }], dir)
        expect(hookBlocks(textB ?? "")).toBe(1)
        // и метрика бенча действительно ненулевая
        const { counters } = reduceAgentEvents(
          [{ type: "tool-start", callId: "1", name: "apply_patch", args: "{}" }, { type: "tool-end", callId: "1", ok: true, result: `Патч применён\n${textA}` }],
          { hookVerifyTokens: (t: string) => hookBlocks(t) * 7 },
        )
        expect(counters.verifyOutputTokens).toBeGreaterThan(0)
        // команда проверки у рук — байт-в-байт одна и та же (S21 Д4)
        expect(postHookCommands(hooksA).map(h => h.command)).toEqual(postHookCommands(hooksB).map(h => h.command))
      } finally { rmSync(dir, { recursive: true, force: true }) }
    })

    it(`${path}: предохранитель verifyHookCommandsObservable пропускает конфиг`, async () => {
      expect(await verifyHookCommandsObservable(loadConfig(path))).toEqual([])
    })
  }

  it("ошибка синтаксиса видна и в новой команде (2>&1 → stdout)", async () => {
    const cmd = postHookCommands(loadConfig(CONFIGS[0]).arms.A.env.MCP_BENCH_HOOKS)[0].command
    const r = await probeHookCommand(cmd, { broken: true })
    expect(r.stdout).toMatch(/SyntaxError/)
    expect(r.stdout).not.toContain("node --check ok")
  })

  it("предохранитель отказывает молчащей команде (как в klio X11)", async () => {
    const hooks = (event: string) => JSON.stringify({ [event]: [{ matcher: "*", hooks: [{ type: "command", command: OLD_SILENT, timeout: 60 }] }] })
    const problems = await verifyHookCommandsObservable({ arms: { A: { env: { MCP_BENCH_HOOKS: hooks("PostToolUse") } }, B: { env: { MCP_BENCH_HOOKS: hooks("PostToolBatch") } } } })
    expect(problems).toHaveLength(2)
    expect(problems[0]).toMatch(/молчит при успешной правке/)
  })

  it("2026-12-05: вывод PostToolUse дописывается и к строковому результату встроенного инструмента", () => {
    expect(appendText("Патч применён", "[хук PostToolUse: x] ok")).toBe("Патч применён\n[хук PostToolUse: x] ok")
    expect(appendText("", "[хук PostToolUse: x] ok")).toBe("[хук PostToolUse: x] ok")
    expect(appendText({ content: [{ type: "text", text: "a" }] }, "b")).toEqual({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })
    expect(appendText(42, "b")).toBe(42)
  })

  for (const path of CONFIGS) {
    it(`${path}: matcher руки A ловит все инструменты правки (вкл. fs__write_file), но не чтение`, () => {
      const hooksA = JSON.parse(loadConfig(path).arms.A.env.MCP_BENCH_HOOKS)
      for (const name of ["apply_patch", "edit_file", "write_file", "fs__write_file", "filesystem__edit_file", "replace_content", "replace_in_file"]) {
        expect(matchingHooks(hooksA, "PostToolUse", name).length, name).toBe(1)
      }
      for (const name of ["read_file_range", "fs__read_file", "grep_files", "bash"]) expect(matchingHooks(hooksA, "PostToolUse", name).length, name).toBe(0)
    })
  }

  it("новый (неотслеживаемый) файл тоже проверяется", async () => {
    const dir = gitRepo()
    try {
      writeFileSync(join(dir, "new.mjs"), "export const b = 1\n")
      const hooks = JSON.parse(loadConfig(CONFIGS[2]).arms.B.env.MCP_BENCH_HOOKS)
      const text = await runPostToolBatchHooks(hooks, [{ name: "write_file", arguments: {} }], dir)
      expect(text).toContain("node --check ok: new.mjs")
      expect(text).toContain("node --check ok: a.mjs")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
