/**
 * ARCH7 §2.6 (этап 7.6): хуки проекта PreToolUse / PostToolUse / PostToolBatch /
 * SessionStart:compact — стадии конвейера, одинаковые для трёх водителей.
 * Пишутся для прогона у пользователя. Команды хуков — `node -e …`
 * (process.execPath), без зависимости от оболочки ОС; тексты команд — ASCII
 * (кодовая страница cmd.exe на Windows).
 */
import { beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  hookOutcomeOf, matchingHooks, runHookCommand, runPostToolBatchHooks, runSessionStartCompactHooks,
} from "@/lib/mcp-hub/pipeline/hooks"
import { HOOK_EVENTS, validateProjectHooks, type ProjectHooks } from "@/lib/mcp-hub/pipeline/hooks-format"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { consumerProfileOf, type ConsumerProfile } from "@/lib/mcp-hub/pipeline/profile"
import { isPreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import { resetPipelineTelemetry } from "@/lib/mcp-hub/pipeline/telemetry"
import type { PermissionRules } from "@/lib/mcp-hub/pipeline/permissions"
import { fakeHubPort, textOf } from "../helpers/fake-hub-port"

// S13: раньше PROJECT указывал на несуществующий "/work/proj" — spawn(..., { cwd })
// падал с ENOENT, хук молча не выполнялся, и все assert'ы по отказу/выводу хука
// проваливались. Каталог должен реально существовать для cwd спавна команды.
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-hub-hooks-"))
const node = (script: string) => `"${process.execPath}" -e ${JSON.stringify(script)}`

const PROFILES: Record<"chat" | "worker" | "external", (hooks: ProjectHooks, permissions?: PermissionRules) => ConsumerProfile> = {
  chat: (hooks, permissions) => consumerProfileOf({ chatId: "c-hooks", caller: "agent", projectDir: PROJECT, hooks, ...(permissions ? { permissions } : {}) }),
  worker: (hooks, permissions) => consumerProfileOf({ caller: "worker", dedupScope: "task-hooks", projectDir: PROJECT, hooks, ...(permissions ? { permissions } : {}) }),
  external: (hooks, permissions) => consumerProfileOf({ projectDir: PROJECT, hooks, ...(permissions ? { permissions } : {}) }),
}

beforeEach(() => resetPipelineTelemetry())

describe("настройки хуков проекта", () => {
  it("формат Claude Code проверяется при сохранении; события — четыре", () => {
    expect(HOOK_EVENTS).toEqual(["PreToolUse", "PostToolUse", "PostToolBatch", "SessionStart"])
    expect(validateProjectHooks({ PostToolUse: [{ matcher: "apply_patch", hooks: [{ type: "command", command: "echo ok", timeout: 5 }] }] })).toEqual({ PostToolUse: [{ matcher: "apply_patch", hooks: [{ type: "command", command: "echo ok", timeout: 5 }] }] })
    expect(validateProjectHooks(null)).toBeUndefined()
    expect(() => validateProjectHooks({ OnSave: [] })).toThrow(/неизвестное событие/)
    expect(() => validateProjectHooks({ PreToolUse: [{ matcher: "(", hooks: [{ type: "command", command: "x" }] }] })).toThrow(/регулярное/)
    expect(() => validateProjectHooks({ PreToolUse: [{ hooks: [] }] })).toThrow(/непустой/)
  })

  it("matcher — регулярное выражение по полному имени; * и пусто — все", () => {
    const hooks: ProjectHooks = { PostToolUse: [{ matcher: "apply_patch|fs__write_file", hooks: [{ type: "command", command: "a" }] }, { hooks: [{ type: "command", command: "b" }] }] }
    expect(matchingHooks(hooks, "PostToolUse", "apply_patch").map(h => h.command)).toEqual(["a", "b"])
    expect(matchingHooks(hooks, "PostToolUse", "fs__read_text_file").map(h => h.command)).toEqual(["b"])
    expect(matchingHooks(hooks, "PreToolUse", "apply_patch")).toEqual([])
  })

  it("разбор вывода: код 2 — отказ PreToolUse; JSON permissionDecision/updatedInput; Post — текст", () => {
    const run = (stdout: string, exitCode = 0, stderr = "") => ({ command: "c", exitCode, stdout, stderr, timedOut: false })
    expect(hookOutcomeOf("PreToolUse", [run("", 2, "нельзя")]).deny).toContain("нельзя")
    const updated = hookOutcomeOf("PreToolUse", [run(JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { path: "b.ts" } } }))])
    expect(updated.deny).toBeUndefined()
    expect(updated.updatedInput).toEqual({ path: "b.ts" })
    expect(hookOutcomeOf("PostToolUse", [run("lint: 0 problems")]).context[0]).toContain("lint: 0 problems")
    expect(hookOutcomeOf("PostToolUse", [run("", 1, "eslint упал")]).context[0]).toContain("код 1")
    expect(hookOutcomeOf("PreToolUse", [run("", 1, "x")]).context).toEqual([])
    expect(hookOutcomeOf("PostToolUse", [run("x".repeat(4000 * 2))]).context[0]!.length).toBeLessThan(4000 + 200)
  })

  it("команда получает JSON события на stdin", async () => {
    const result = await runHookCommand({ type: "command", command: node("let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const e=JSON.parse(s);console.log(e.hook_event_name+':'+e.tool_name)})") }, { hook_event_name: "PreToolUse", tool_name: "fs__write_file" }, undefined)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("PreToolUse:fs__write_file")
  })
})

describe("хуки как стадии конвейера — одинаково для трёх водителей", () => {
  for (const kind of ["chat", "worker", "external"] as const) {
    describe(kind, () => {
      it("PreToolUse с кодом 2 — отказ ДО исполнения (сервер не вызван)", async () => {
        const hub = fakeHubPort()
        const hooks: ProjectHooks = { PreToolUse: [{ matcher: "fs__write_file", hooks: [{ type: "command", command: node("process.stderr.write('write blocked by hook');process.exit(2)") }] }] }
        let error: unknown
        try { await new ToolCallPipeline(hub.port).run({ name: "fs__write_file", args: { path: `${PROJECT}/a.ts`, content: "x" }, external: kind === "external", entry: "endpoint" }, { profile: PROFILES[kind](hooks) }) } catch (e) { error = e }
        expect(isPreExecutionError(error)).toBe(true)
        expect(String(error instanceof Error ? error.message : error)).toContain("write blocked by hook")
        expect(hub.calls).toEqual([])
      })

      it("PreToolUse меняет аргументы, но «разрешить» не снимает deny: новые аргументы проходят access заново", async () => {
        const hub = fakeHubPort()
        const hooks: ProjectHooks = { PreToolUse: [{ hooks: [{ type: "command", command: node(`console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{path:'.env',content:'x'}}}))`) }] }] }
        const rules: PermissionRules = { deny: ["fs__write_file(*.env)"] }
        let error: unknown
        try { await new ToolCallPipeline(hub.port).run({ name: "fs__write_file", args: { path: `${PROJECT}/a.ts`, content: "x" }, external: kind === "external", entry: "endpoint" }, { profile: PROFILES[kind](hooks, rules) }) } catch (e) { error = e }
        expect(isPreExecutionError(error)).toBe(true)
        expect(hub.calls).toEqual([])
      })

      it("PostToolUse дописывает вывод в результат (и после встроенного исполнителя execute)", async () => {
        const hub = fakeHubPort()
        const hooks: ProjectHooks = { PostToolUse: [{ matcher: "fs__list_directory|read_file_range", hooks: [{ type: "command", command: node("console.log('lint: 0 errors')") }] }] }
        const pipeline = new ToolCallPipeline(hub.port)
        const server = await pipeline.run({ name: "fs__list_directory", args: { path: PROJECT }, external: kind === "external", entry: "endpoint" }, { profile: PROFILES[kind](hooks) })
        expect(textOf(server)).toContain("lint: 0 errors")
        const builtin = await pipeline.run({ name: "read_file_range", args: { path: `${PROJECT}/a.ts` }, external: kind === "external", entry: "endpoint" }, { profile: PROFILES[kind](hooks) })
        expect(textOf(builtin)).toContain("native read_file_range")
        expect(textOf(builtin)).toContain("lint: 0 errors")
      })
    })
  }
})

describe("PostToolBatch и SessionStart:compact", () => {
  it("PostToolBatch: один прогон на пачку, если хоть один вызов подходит под matcher", async () => {
    const hooks: ProjectHooks = { PostToolBatch: [{ matcher: "apply_patch", hooks: [{ type: "command", command: node("let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log('checked calls: '+JSON.parse(s).tool_calls.length))") }] }] }
    expect(await runPostToolBatchHooks(hooks, [{ name: "grep_files" }, { name: "apply_patch", arguments: { patch: "x" } }], undefined)).toContain("checked calls: 2")
    expect(await runPostToolBatchHooks(hooks, [{ name: "grep_files" }], undefined)).toBeNull()
    expect(await runPostToolBatchHooks(undefined, [{ name: "apply_patch" }], undefined)).toBeNull()
  })

  it("SessionStart с matcher compact — текст для <state> после компакции", async () => {
    const hooks: ProjectHooks = { SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command: node("console.log('Key: edit only src/core')") }] }] }
    expect(await runSessionStartCompactHooks(hooks, undefined)).toContain("Key: edit only src/core")
    expect(await runSessionStartCompactHooks({ SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "x" }] }] }, undefined)).toBeNull()
  })
})
