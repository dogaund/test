/**
 * [session]/[process]/[unit] Решение о цели: наблюдаемый эффект правки (квитанции на диске), структурированный исход команд, веб-доказательства (страница, вкладка, ревизия), unavailable ≠ verified, исход хода ≠ факт сохранения, признаки применённых правок в ответе и делегате.
 *
 * ARCH5 §4.2: поддомен бывшего набора `agent-goal-lifecycle` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ToolCall, ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { type AgentEvent, recordHasFileEdit, delegateRecordHasAppliedEdits } from "@/lib/mcp-hub/agent/session"
import { appendMessage, getChat } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings, ToolCallRecord } from "@/lib/mcp-hub/agent/types"
import { runCommandDetailed } from "@/lib/mcp-hub/bash-tool"
import { decideGoal, classifyCheckCommand, urlBelongsToProject, finalUrlFromNavigateResult, type GoalDecisionInput } from "@/lib/mcp-hub/agent/core/goal-decision"
import { deriveGoalSpec } from "@/lib/mcp-hub/agent/core/goal-spec"
import { hashFileSync } from "@/lib/mcp-hub/agent/core/effect-receipts"
import { hasUnappliedEditInReply, isBrowserNavigateTool, isConsoleTool, isScreenshotTool, consoleResultHasErrors, WEB_FILE_RE } from "@/lib/mcp-hub/agent/session-utils"
import { createTestSessionService } from "./helpers/session-harness"
import { mkLease, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"
import { legacyGoal } from "./helpers/goal"


describe("цель, эффект и решение decideGoal", () => {/**
 * ТЗ coding-agent-arch4-v39-recheck (V39-01…V39-08): приёмочная матрица.
 *
 * Слои в названиях тестов:
 *  [session] — настоящий AgentSessionService на моках модели/хоста, файл на
 *              диске проверяется ПОСЛЕ финала, статус — с диска (getChat);
 *  [process] — настоящий запуск процесса (runCommandDetailed) и тот же формат
 *              результата хоста, что отдаёт менеджер;
 *  [unit]    — чистое решение decideGoal / классификатор / обход индекса;
 *
 * Индекс (V39-04/05, [unit+sqlite]/[worker]) — tests/code-index-storage.test.ts.
 *
 * Отрицательный контроль описан у каждого блока: какая строка v39 делает его
 * красным.
 */

/* ------------------------------------------------------------------ */
/* Стенд сессии                                                        */
/* ------------------------------------------------------------------ */

type Scripted = { text?: string; toolCalls?: ToolCall[] }

function mkClient(script: Scripted[]) { return scriptedClient(script, { timing: { ttftMs: 1, genMs: 1 } }) }


/** Хост с НАСТОЯЩИМИ эффектами: запись пишет файл, run_command запускает процесс
 *  и возвращает результат в том же формате, что менеджер (processes). */
function mkHost(extra: Record<string, HostToolResult> = {}): DelegateHost & { ran: string[] } {
  const ran: string[] = []
  return {
    ran,
    async runTool(name, args, _signal, context): Promise<HostToolResult> {
      ran.push(name)
      const dir = context?.projectDir ?? process.cwd()
      if (/(?:^|__)write_file$/.test(name) && typeof args.path === "string" && typeof args.content === "string") {
        const target = path.resolve(dir, args.path)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, args.content)
        return { content: [{ type: "text", text: "записано" }], isError: false }
      }
      if (/(?:^|__)read_text_file$/.test(name) && typeof args.path === "string") {
        try { return { content: [{ type: "text", text: fs.readFileSync(path.resolve(dir, args.path), "utf8") }], isError: false } }
        catch (error) { return { content: [{ type: "text", text: String(error) }], isError: true } }
      }
      if (name === "run_command") {
        const { text, process: outcome } = await runCommandDetailed(args, { allowedDirectories: [dir], dirsEnforced: false, defaultCwd: dir })
        return { content: [{ type: "text", text }], isError: false, processes: [outcome] }
      }
      const r = extra[name]
      return r ?? { content: [{ type: "text", text: `нет мока: ${name}` }], isError: true }
    },
    resolveToolDefs: () => [],
    isScreenshotTool: () => false,
    storeArtifact: () => "art_1",
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

const TOOLS: ToolDef[] = [
  { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } },
  { name: "fs__write_file", description: "пишет файл", inputSchema: { type: "object" } },
  { name: "run_command", description: "консоль", inputSchema: { type: "object" } },
  { name: "tasks__set", description: "задачи", inputSchema: { type: "object" } },
]

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

function setup(opts: { persist?: boolean; settings?: Partial<AgentProjectSettings>; files?: Record<string, string> } = {}) {
  const { dir, project, chat } = createTestChat({ prefix: "v39-goal-", name: "v39", track: dirs, files: opts.files, settings: opts.settings ? (project) => ({ ...project.settings, ...opts.settings }) : undefined, flags: { persist: opts.persist === true } })
  return { dir, project, chat }
}

function run(chatId: string, script: Scripted[], tools = TOOLS, host = mkHost()) {
  const client = mkClient(script)
  const svc = createTestSessionService({ host, listTools: () => tools, acquire: () => mkLease(client) })
  const events: AgentEvent[] = []
  const done = new Promise<AgentEvent[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ход не завершился: ${events.map(e => e.type).join(",")}`)), 15_000)
    svc.startTurn(chatId)
    const unsub = svc.subscribe(chatId, (ev) => {
      events.push(ev)
      if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) }
    })
  })
  return { svc, client, host, done }
}

const confirmAuto = { settings: { confirmMode: "auto" as const } }

/* ------------------------------------------------------------------ */
/* V39-01 · цель на изменение файла не превращается в «ответ»            */
/* ------------------------------------------------------------------ */

describe("[session] V39-01 / G1–G2: цель и наблюдаемый эффект", () => {
  // Отрицательный контроль v39: classifyGoalKind выводил «ответ» из чтений,
  // а «yes» проверял unappliedEditInReply по самому «yes» — оба сценария
  // ниже на v39 давали persistSatisfied=true при неизменных байтах.
  it("G1-a: «измени значение в файле», только чтение + «готово» + yes → НЕ verified, байты не изменились", async () => {
    const original = '{ "TIMEOUT": 10 }\n'
    const { chat, dir } = setup({ persist: true, ...confirmAuto, files: { "config.json": original } })
    appendMessage(chat.id, { role: "user", text: "Измени значение TIMEOUT в config.json на 30", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: "config.json" } }] },
      { text: "Готово, значение изменено." },
      { text: "yes" },
    ])
    await done
    const saved = getChat(chat.id)!
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toBe(original)
    expect(saved.goal?.spec?.kind).toBe("code-change")
    expect(legacyGoal(saved).goalDecision?.status).not.toBe("verified")
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
  })

  it("G1-b: чтение → «замени функцию» кодом в Markdown → yes → НЕ verified (yes не заменяет содержательный ответ)", async () => {
    const original = "export function foo() { return 0 }\n"
    const { chat, dir } = setup({ persist: true, ...confirmAuto, files: { "utils.js": original } })
    appendMessage(chat.id, { role: "user", text: "Замени функцию foo в utils.js на версию, возвращающую 1", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: "utils.js" } }] },
      { text: "Замени функцию foo на следующий код:\n```js\nexport function foo() { return 1 }\n```" },
      { text: "yes" },
    ])
    await done
    const saved = getChat(chat.id)!
    expect(fs.readFileSync(path.join(dir, "utils.js"), "utf8")).toBe(original)
    expect(saved.goal?.spec?.kind).toBe("code-change") // цель не изменилась от «yes»
    expect(legacyGoal(saved).goalDecision?.status).not.toBe("verified")
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
  })

  it("G1 без persistMode: тот же сценарий — финал хода сохраняет needs_work, событие done несёт тот же статус", async () => {
    const { chat } = setup({ ...confirmAuto, files: { "config.json": '{ "TIMEOUT": 10 }\n' } })
    appendMessage(chat.id, { role: "user", text: "Измени значение TIMEOUT в config.json на 30", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: "config.json" } }] },
      { text: "Готово." },
    ])
    const events = await done
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).goalDecision?.status).toBe("needs_work")
    const doneEv = events.find(e => e.type === "done") as { goalStatus?: string; commitStatus?: string } | undefined
    expect(doneEv?.goalStatus).toBe("needs_work")
    expect(doneEv?.commitStatus).toBe("committed")
  })

  it("G2: реальная правка → verified (эффект на диске, Zero-Probe по тому же решению)", async () => {
    const { chat, dir } = setup({ persist: true, ...confirmAuto, files: { "config.json": '{ "TIMEOUT": 10 }\n' } })
    appendMessage(chat.id, { role: "user", text: "Измени значение TIMEOUT в config.json на 30", at: Date.now() })
    const { done, client } = run(chat.id, [
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "config.json", content: '{ "TIMEOUT": 30 }\n' } }] },
      { text: "Значение TIMEOUT изменено на 30." },
    ])
    await done
    const saved = getChat(chat.id)!
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toContain("30")
    expect(legacyGoal(saved).goalDecision?.status).toBe("verified")
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
    expect(client.calls.length).toBe(2) // лишней пробы нет
    const rec = (saved.messages.findLast(m => m.role === "assistant") as { toolCalls?: ToolCallRecord[] }).toolCalls?.[0]
    expect(rec?.effects?.[0]?.changed).toBe(true)
    expect(rec?.effects?.[0]?.afterSha).toBe(hashFileSync(path.join(dir, "config.json")))
  })

  it("G2: подтверждённый no-op (значение уже есть, цель прочитана, правок нет) → verified", async () => {
    const original = '{ "TIMEOUT": 30 }\n'
    const { chat, dir } = setup({ ...confirmAuto, files: { "config.json": original } })
    appendMessage(chat.id, { role: "user", text: "Измени TIMEOUT в config.json на 30", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: "config.json" } }] },
      { text: "Значение уже установлено: TIMEOUT равен 30, изменений не требуется." },
    ])
    await done
    expect(legacyGoal(getChat(chat.id)).goalDecision?.status).toBe("verified")
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toBe(original)
  })

  it("G2: запрошенный ПРИМЕР кода остаётся ответом и не требует записи → verified", async () => {
    const { chat } = setup({ ...confirmAuto })
    appendMessage(chat.id, { role: "user", text: "Покажи пример функции сортировки массива на JavaScript", at: Date.now() })
    const { done } = run(chat.id, [{ text: "```js\nconst sort = (a) => [...a].sort((x, y) => x - y)\n```" }])
    await done
    const saved = getChat(chat.id)!
    expect(saved.goal?.spec?.kind).toBe("answer")
    expect(legacyGoal(saved).goalDecision?.status).toBe("verified")
  })

  it("G2: запись без эффекта (тот же контент) → needs_work", async () => {
    const original = '{ "TIMEOUT": 10 }\n'
    const { chat } = setup({ ...confirmAuto, files: { "config.json": original } })
    appendMessage(chat.id, { role: "user", text: "Измени значение TIMEOUT в config.json на 30", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "config.json", content: original } }] },
      { text: "Готово." },
    ])
    await done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.status).toBe("needs_work")
    expect(d.criteria.find(c => c.criterionId === "effect")?.report).toContain("не изменилось")
  })

  it("G2: unrelated-дифф (изменён не тот файл) → needs_work", async () => {
    const { chat } = setup({ ...confirmAuto, files: { "config.json": '{ "TIMEOUT": 10 }\n' } })
    appendMessage(chat.id, { role: "user", text: "Измени значение TIMEOUT в config.json на 30", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "other.json", content: '{ "TIMEOUT": 30 }\n' } }] },
      { text: "Готово." },
    ])
    await done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.status).toBe("needs_work")
    expect(d.criteria.find(c => c.criterionId === "effect")?.report).toContain("вне цели")
  })

  it("G2: только мета-вызовы (трекер) и два «yes» → НЕ verified", async () => {
    const { chat } = setup({ persist: true, ...confirmAuto, files: { "a.ts": "export const a = 1\n" } })
    appendMessage(chat.id, { role: "user", text: "Исправь функцию в a.ts", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "t1", name: "tasks__set", arguments: { tasks: ["исправить"] } }] },
      { text: "Сделано." },
      { text: "yes" },
      { text: "yes" },
    ])
    await done
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).goalDecision?.status).not.toBe("verified")
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
  })

  it("цель не меняется от авто-пинка: GoalSpec привязан к настоящему сообщению пользователя", () => {
    const a = deriveGoalSpec({ text: "Измени значение TIMEOUT в config.json на 30", projectId: "p", at: 5 })
    const b = deriveGoalSpec({ text: "Измени значение TIMEOUT в config.json на 30", projectId: "p", at: 5 })
    expect(a.goalId).toBe(b.goalId)
    expect(a.targets).toEqual(["config.json"])
    expect(deriveGoalSpec({ text: "сделай работу", projectId: "p", at: 1 }).confidence).toBe("uncertain")
  })
})

/* ------------------------------------------------------------------ */
/* V39-02 · исход процесса — структурой, не regex по stdout              */
/* ------------------------------------------------------------------ */

const FAILING_TEST = `import test from "node:test"\nimport { readFileSync } from "node:fs"\ntest("fixed", () => { if (!readFileSync("a.ts", "utf8").includes("fixed")) throw new Error("not fixed") })\n`

describe("[process] V39-02 / G1–G5: структурированный исход команды", () => {
  // Отрицательный контроль v39: checkRunFailed искал «failed/error» в выводе:
  // код 1 без вывода → passed; «0 errors, 1 warning» с кодом 0 → failed.
  it("ненулевой код БЕЗ вывода → failed; код 0 с предупреждением → passed (по exitCode, не по тексту)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-proc-")); dirs.push(dir)
    fs.writeFileSync(path.join(dir, "eslint.mjs"), `console.log("0 errors, 1 warning")\n`)
    const silentFail = await runCommandDetailed({ command: `node -e "process.exit(1)"` }, { allowedDirectories: [dir], dirsEnforced: false, defaultCwd: dir })
    const warn = await runCommandDetailed({ command: "node eslint.mjs" }, { allowedDirectories: [dir], dirsEnforced: false, defaultCwd: dir })
    expect(silentFail.process.exitCode).toBe(1)
    expect(warn.process.exitCode).toBe(0)
    expect(warn.text).toContain("1 warning")
    const spec = deriveGoalSpec({ text: "прогони линт", projectId: "p", at: 1 })
    const d = decideGoal(baseInput(dir, spec, [{ name: "run_command", args: JSON.stringify({ command: "node eslint.mjs" }), result: warn.text, processes: [warn.process] }], "Линт чистый."))
    expect(d.checks[0]?.outcome).toBe("passed")
    expect(classifyCheckCommand("node eslint.mjs")).toBe("lint")
  })

  it("таймаут процесса → failed (timedOut), не passed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-proc-")); dirs.push(dir)
    fs.writeFileSync(path.join(dir, "slow.test.mjs"), `import test from "node:test"\ntest("slow", () => new Promise(r => setTimeout(r, 20_000)))\n`)
    const slow = await runCommandDetailed({ command: "node --test slow.test.mjs", timeout_ms: 1_000 }, { allowedDirectories: [dir], dirsEnforced: false, defaultCwd: dir })
    expect(slow.process.timedOut).toBe(true)
    const spec = deriveGoalSpec({ text: "прогони тесты", projectId: "p", at: 1 })
    const d = decideGoal(baseInput(dir, spec, [{ name: "run_command", args: JSON.stringify({ command: "node --test slow.test.mjs" }), result: slow.text, processes: [slow.process] }], "Готово."))
    expect(d.checks[0]?.outcome).toBe("failed")
    expect(d.status).toBe("needs_work")
  })

  it("прогон без структурированного исхода (старая запись/внешний MCP) → unknown, не passed", () => {
    const spec = deriveGoalSpec({ text: "прогони тесты", projectId: "p", at: 1 })
    const d = decideGoal(baseInput("/p", spec, [{ name: "run_command", args: JSON.stringify({ command: "pnpm test" }), result: "Tests: 0 failed, 7 passed" }], "Готово."))
    expect(d.checks[0]?.outcome).toBe("unknown")
    expect(d.status).not.toBe("verified")
  })

  it("[session] failed test → lint pass → блок по тесту; правка → повтор ТОГО ЖЕ теста на текущей ревизии → verified", async () => {
    const { chat, dir } = setup({ ...confirmAuto, files: { "a.ts": "export const a = 1\n", "fix.test.mjs": FAILING_TEST, "eslint.mjs": `console.log("ok")\n` } })
    appendMessage(chat.id, { role: "user", text: "Исправь a.ts, чтобы тесты проходили", at: Date.now() })
    const red = run(chat.id, [
      { toolCalls: [{ id: "t1", name: "run_command", arguments: { command: "node --test fix.test.mjs" } }] },
      { toolCalls: [{ id: "l1", name: "run_command", arguments: { command: "node eslint.mjs" } }] },
      { text: "Готово, линт зелёный." },
    ])
    await red.done
    expect(legacyGoal(getChat(chat.id)).goalDecision?.status).toBe("needs_work")
    expect(legacyGoal(getChat(chat.id)).goalDecision?.reasons.join(" ")).toContain("fix.test.mjs")

    appendMessage(chat.id, { role: "user", text: "Исправь a.ts, чтобы тесты проходили", at: Date.now() + 1 })
    const green = run(chat.id, [
      { toolCalls: [{ id: "t2", name: "run_command", arguments: { command: "node --test fix.test.mjs" } }] },
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "a.ts", content: "export const a = 'fixed'\n" } }] },
      { toolCalls: [{ id: "t3", name: "run_command", arguments: { command: "node --test fix.test.mjs" } }] },
      { text: "Исправлено, тест проходит." },
    ])
    await green.done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.status).toBe("verified")
    expect(d.checks.filter(c => c.command === "node --test fix.test.mjs").map(c => c.outcome)).toEqual(["failed", "passed"])
    expect(fs.readFileSync(path.join(dir, "a.ts"), "utf8")).toContain("fixed")
  })

  it("[session] тот же путь без запуска процессов: исход приходит СТРУКТУРОЙ хоста (processes), текст вывода противоречит коду", async () => {
    // Хост отдаёт ровно то, что отдаёт менеджер: content + processes. Текст
    // специально «врёт» (0 failed / 1 error), решение обязано идти по exitCode.
    const { chat, dir } = setup({ ...confirmAuto, files: { "a.ts": "export const a = 1\n" } })
    appendMessage(chat.id, { role: "user", text: "Исправь a.ts, чтобы тесты проходили", at: Date.now() })
    const exits = [1, 0]
    const fakeHost = mkHost()
    const realRun = fakeHost.runTool.bind(fakeHost)
    fakeHost.runTool = async (name, args, signal, context) => {
      if (name !== "run_command") return realRun(name, args, signal, context)
      const exitCode = exits.shift() ?? 0
      const text = exitCode === 0 ? "$ pnpm test\n[код возврата 0]\n1 error in log (ожидаемо)" : "$ pnpm test\n[код возврата 1]\nTests: 0 failed"
      return { content: [{ type: "text", text }], isError: false, processes: [{ command: String(args.command), cwd: dir, exitCode, signal: null, timedOut: false, aborted: false, durationMs: 5, startedAt: Date.now() }] }
    }
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "t1", name: "run_command", arguments: { command: "pnpm test" } }] },
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "a.ts", content: "export const a = 'fixed'\n" } }] },
      { toolCalls: [{ id: "t2", name: "run_command", arguments: { command: "pnpm test" } }] },
      { text: "Исправлено, тесты зелёные." },
    ], TOOLS, fakeHost)
    await done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.checks.map(c => c.outcome)).toEqual(["failed", "passed"])
    expect(d.checks[1]!.current).toBe(true)
    expect(d.status).toBe("verified")
    const rec = (getChat(chat.id)!.messages.findLast(m => m.role === "assistant") as { toolCalls?: ToolCallRecord[] }).toolCalls?.find(r => r.callId === "t1")
    expect(rec?.processes?.[0]?.exitCode).toBe(1)
  })

  it("[session] без структуры: код 1 в тексте «0 failed» и проверка, после которой была правка — не засчитываются", async () => {
    const { chat, dir } = setup({ ...confirmAuto, files: { "a.ts": "export const a = 1\n" } })
    appendMessage(chat.id, { role: "user", text: "Исправь a.ts, чтобы тесты проходили", at: Date.now() })
    const fakeHost = mkHost()
    const realRun = fakeHost.runTool.bind(fakeHost)
    fakeHost.runTool = async (name, args, signal, context) => name === "run_command"
      ? { content: [{ type: "text", text: "Tests: 0 failed, 7 passed" }], isError: false, processes: [{ command: String(args.command), cwd: dir, exitCode: 0, signal: null, timedOut: false, aborted: false, durationMs: 5, startedAt: Date.now() }] }
      : realRun(name, args, signal, context)
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "t1", name: "run_command", arguments: { command: "pnpm test" } }] },
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "a.ts", content: "export const a = 2\n" } }] },
      { text: "Готово." },
    ], TOOLS, fakeHost)
    await done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.checks[0]?.outcome).toBe("passed")
    expect(d.checks[0]?.current).toBe(false) // правка после прогона
    expect(d.status).toBe("needs_work")
  })

  it("[session] проверка → новая правка → старый чек не засчитан (устарел)", async () => {
    const { chat } = setup({ ...confirmAuto, files: { "a.ts": "export const a = 'fixed'\n", "fix.test.mjs": FAILING_TEST } })
    appendMessage(chat.id, { role: "user", text: "Исправь a.ts, чтобы тесты проходили", at: Date.now() })
    const { done } = run(chat.id, [
      { toolCalls: [{ id: "t1", name: "run_command", arguments: { command: "node --test fix.test.mjs" } }] },
      { toolCalls: [{ id: "w1", name: "fs__write_file", arguments: { path: "a.ts", content: "export const a = 'fixed' // v2\n" } }] },
      { text: "Готово." },
    ])
    await done
    const d = legacyGoal(getChat(chat.id)).goalDecision!
    expect(d.checks[0]?.outcome).toBe("passed")
    expect(d.checks[0]?.current).toBe(false)
    expect(d.status).toBe("needs_work")
  })
})

/* ------------------------------------------------------------------ */
/* V39-03 · веб-доказательства привязаны к странице, вкладке, ревизии    */
/* ------------------------------------------------------------------ */

function baseInput(root: string, spec: ReturnType<typeof deriveGoalSpec>, records: GoalDecisionInput["records"], reply: string, over: Partial<GoalDecisionInput["web"]> = {}, disk: Record<string, string | null> = {}): GoalDecisionInput {
  return {
    spec, records, substantiveReply: reply, openTasks: 0, unresolvedActions: 0, hasUnappliedEditInReply,
    diskSha: (p) => (p in disk ? disk[p] : hashFileSync(p)),
    web: {
      projectRoot: root, previewUrls: ["http://localhost:3000"], browserAvailable: true, consoleAvailable: true, screenshotAvailable: true,
      isNavigate: isBrowserNavigateTool, isConsole: isConsoleTool, isScreenshot: isScreenshotTool,
      isTabSwitch: (n) => /(?:browser_tab_select|select_page|new_page|browser_tabs)$/.test(n),
      consoleResultHasErrors, isWebPath: (p) => WEB_FILE_RE.test(p),
      ...over,
    },
  }
}

describe("[unit] V39-03 / G4–G5: принадлежность страницы и unavailable ≠ verified", () => {
  // Отрицательный контроль v39: navigationTargetInProject принимал любой
  // не-file:// адрес; консоль/скриншот связывались только позицией после правки.
  const root = "/p"
  const spec = deriveGoalSpec({ text: "Поправь кнопку на странице index.html", projectId: "p", at: 1 })
  const write = { name: "fs__write_file", args: JSON.stringify({ path: "/p/index.html" }), result: "ok", effects: [{ path: "/p/index.html", beforeSha: "a", afterSha: "b", changed: true, source: "tool" as const, at: 1 }] }
  const disk = { "/p/index.html": "b" }
  const nav = (url: string, result = `### Page state\n- Page URL: ${url}`) => ({ name: "pw__browser_navigate", args: JSON.stringify({ url }), result })
  const consoleClean = { name: "pw__browser_console_messages", args: "{}", result: "No console messages" }
  const shot = { name: "pw__browser_take_screenshot", args: "{}", result: "скриншот", visionPath: "self" as const }

  it("верный сценарий на текущей странице и ревизии → verified", () => {
    const d = decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), consoleClean, shot], "Кнопка поправлена.", {}, disk))
    expect(d.status).toBe("verified")
  })
  it("чужой HTTPS-origin → не verified", () => {
    expect(decideGoal(baseInput(root, spec, [write, nav("https://example.com/"), consoleClean, shot], "ok", {}, disk)).status).toBe("needs_work")
  })
  it("редирект не туда: итоговый URL чужой → не verified", () => {
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/", "- Page URL: https://evil.example/login"), consoleClean, shot], "ok", {}, disk)).status).toBe("needs_work")
  })
  it("консоль/скриншот ДРУГОЙ вкладки (после смены вкладки) не засчитываются", () => {
    const d = decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), { name: "pw__browser_tab_select", args: "{}", result: "ok" }, consoleClean, shot], "ok", {}, disk))
    expect(d.status).toBe("needs_work")
  })
  it("консоль и скриншот ДО навигации (старая страница) не засчитываются", () => {
    expect(decideGoal(baseInput(root, spec, [write, consoleClean, shot, nav("http://localhost:3000/")], "ok", {}, disk)).status).toBe("needs_work")
  })
  it("пустой/ошибочный ответ консоли — не проверка", () => {
    const empty = { ...consoleClean, result: "" }
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), empty, shot], "ok", {}, disk)).status).toBe("needs_work")
    const err = { ...consoleClean, isError: true }
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), err, shot], "ok", {}, disk)).status).toBe("needs_work")
  })
  it("list_tabs — не навигация", () => {
    expect(decideGoal(baseInput(root, spec, [write, { name: "pw__browser_tabs", args: "{}", result: "0: http://localhost:3000/ [selected]" }, consoleClean, shot], "ok", {}, disk)).status).toBe("needs_work")
  })
  it("rollback ПОСЛЕ проверки: на диске уже не то содержимое → не verified", () => {
    const d = decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), consoleClean, shot], "ok", {}, { "/p/index.html": "a" }))
    expect(d.status).toBe("needs_work")
    expect(d.criteria.find(c => c.criterionId === "effect")?.report).toContain("больше не присутствует")
  })
  it("делегированная правка (квитанция делегата) — веб-цель требует ту же проверку страницы", () => {
    const delegated = { name: "hub__delegate", args: "{}", result: "{}", effects: [{ path: "/p/index.html", beforeSha: null, beforeUnknown: true as const, afterSha: "b", changed: true, source: "delegate" as const, at: 1 }] }
    expect(decideGoal(baseInput(root, spec, [delegated], "ok", {}, disk)).status).toBe("needs_work")
    expect(decideGoal(baseInput(root, spec, [delegated, nav("http://localhost:3000/"), consoleClean, shot], "ok", {}, disk)).status).toBe("verified")
  })
  it("браузер недоступен: статическая самопроверка-факт → partial; проверка в браузере обязательна → blocked", () => {
    const reread = { name: "fs__read_text_file", args: JSON.stringify({ path: "/p/index.html" }), result: "<html>" }
    expect(decideGoal(baseInput(root, spec, [write, reread], "ok", { browserAvailable: false }, disk)).status).toBe("partial")
    const strict = deriveGoalSpec({ text: "Поправь кнопку в index.html и проверь в браузере", projectId: "p", at: 1 })
    expect(decideGoal(baseInput(root, strict, [write, reread], "ok", { browserAvailable: false }, disk)).status).toBe("blocked")
  })
  // ARCH5 §4.1: точечные кейсы, перенесённые из удалённого блока
  // computePersistWebGates (arch4-audit-acceptance P0-04), — на decideGoal.
  it("скриншот без изображения (visionPath undefined / dropped) не засчитывается; реальное изображение — да", () => {
    const noImage = { ...shot, visionPath: undefined }
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), consoleClean, noImage], "ok", {}, disk)).status).not.toBe("verified")
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), consoleClean, { ...shot, visionPath: "dropped" as const }], "ok", {}, disk)).status).not.toBe("verified")
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), consoleClean, shot], "ok", {}, disk)).status).toBe("verified")
  })
  it("консоль с ошибками → needs_work; повторное чтение после исправления считывается по последнему", () => {
    const dirty = { ...consoleClean, result: "Uncaught TypeError: Cannot read properties of null" }
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), dirty, shot], "ok", {}, disk)).status).toBe("needs_work")
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/"), dirty, consoleClean, shot], "ok", {}, disk)).status).toBe("verified")
  })
  it.each([
    ["Uncaught TypeError: x is not a function", true],
    ["3 errors, 1 warning", true],
    ["0 errors, 0 warnings", false],
    ["No console errors", false],
    ["Ошибок нет", false],
    ["console: нет сообщений", false],
    ["", false],
    ["0 errors\nTypeError: boom", true],
  ] as Array<[string, boolean]>)("consoleResultHasErrors(%j) → %s (нулевой счёт ≠ ошибка; смешанный вывод — ошибка)", (text: string, expected: boolean) => {
    expect(consoleResultHasErrors(text)).toBe(expected)
  })
  it("итоговый URL не сообщён инструментом → partial, не verified", () => {
    expect(decideGoal(baseInput(root, spec, [write, nav("http://localhost:3000/", "страница открыта"), consoleClean, shot], "ok", {}, disk)).status).toBe("partial")
  })
  it("адрес проекта: file:// и файловый прокси хаба под корнем, известное превью; прочее — чужое", () => {
    expect(urlBelongsToProject("file:///p/index.html", "/p", [])).toBe(true)
    expect(urlBelongsToProject("http://127.0.0.1:3100/api/agent/browse/file//p/index.html", "/p", [])).toBe(true)
    expect(urlBelongsToProject("https://any.example/", "/p", [])).toBe(false)
    expect(urlBelongsToProject("file:///other/index.html", "/p", [])).toBe(false)
    expect(finalUrlFromNavigateResult("- Page URL: http://localhost:3000/x")).toBe("http://localhost:3000/x")
  })
})



/* ------------------------------------------------------------------ */
/* V39-06 / V39-07                                                     */
/* ------------------------------------------------------------------ */

describe("[session] V39-06: явный жёсткий лимит — 0 транспортных попыток", () => {
  it("turnInputBudget=1: первый запрос резервируется до транспорта и не отправляется", async () => {
    const { chat } = setup({ settings: { confirmMode: "auto", turnInputBudget: 1 } })
    appendMessage(chat.id, { role: "user", text: "что делает функция foo?", at: Date.now() })
    const { done, client } = run(chat.id, [{ text: "ответ" }])
    await done
    expect(client.calls.length).toBe(0)
  })
})

describe("[session] V39-07 / G6: исход хода ≠ факт сохранения", () => {
  it("ошибка исполнения (пустой пул) + успешный коммит: done.commitStatus=committed, не persistence:failed", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const svc = createTestSessionService({ host: mkHost(), listTools: () => [], acquire: () => null })
    const events: AgentEvent[] = []
    await new Promise<void>((resolve) => {
      svc.startTurn(chat.id)
      const unsub = svc.subscribe(chat.id, (ev) => { events.push(ev); if (ev.type === "done") { unsub?.(); resolve() } })
    })
    const doneEv = events.find(e => e.type === "done") as { turnOutcome?: string; commitStatus?: string; persistence?: string }
    expect(doneEv.turnOutcome).toBe("error")
    expect(doneEv.commitStatus).toBe("committed")
    expect(doneEv.persistence).toBeUndefined()
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("fault injection на коммите финала: commitStatus=failed с причиной, статус цели не объявлен", async () => {
    const { chat } = setup({ ...confirmAuto })
    appendMessage(chat.id, { role: "user", text: "что делает функция foo?", at: Date.now() })
    const client = mkClient([{ text: "Она возвращает 1." }])
    const svc = createTestSessionService({ host: mkHost(), listTools: () => TOOLS, acquire: () => mkLease(client) })
    const repo = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { repo: { commitTurnRuntimeSync: (chat: { runStatus?: string }, opts?: unknown) => void } }).repo
    const original = repo.commitTurnRuntimeSync.bind(repo)
    // repo — процессный синглтон chatRepository(): подмена ОБЯЗАНА сниматься,
    // иначе все последующие ходы в этом процессе vitest падают с EIO.
    repo.commitTurnRuntimeSync = (c, opts) => { if (c.runStatus === "idle") throw new Error("EIO: диск недоступен"); original(c, opts) }
    const events: AgentEvent[] = []
    try {
      await new Promise<void>((resolve) => {
        svc.startTurn(chat.id)
        const unsub = svc.subscribe(chat.id, (ev) => { events.push(ev); if (ev.type === "done") { unsub?.(); resolve() } })
      })
    } finally {
      repo.commitTurnRuntimeSync = original
    }
    const doneEv = events.find(e => e.type === "done") as { commitStatus?: string; commitError?: string; goalStatus?: string }
    expect(doneEv.commitStatus).toBe("failed")
    expect(doneEv.commitError).toContain("EIO")
    expect(doneEv.goalStatus).toBeUndefined()
    expect(events.some(e => e.type === "goal")).toBe(false)
  })
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {describe("decideGoal (unit): unavailable ≠ verified, файл/процесс — по фактам", () => {
  const web = { projectRoot: "/p", previewUrls: [], browserAvailable: false, consoleAvailable: false, screenshotAvailable: false, isNavigate: () => false, isConsole: () => false, isScreenshot: () => false, isTabSwitch: () => false, consoleResultHasErrors: () => false, isWebPath: (p: string) => /\.html$/.test(p) }
  it("веб-цель без браузера: static-проверка есть → partial (не verified)", () => {
    const spec = deriveGoalSpec({ text: "поправь кнопку в index.html", projectId: "p", at: 1 })
    const d = decideGoal({
      spec,
      records: [
        { name: "fs__write_file", args: JSON.stringify({ path: "/p/index.html" }), result: "ok", effects: [{ path: "/p/index.html", beforeSha: "a", afterSha: "b", changed: true, source: "tool", at: 1 }] },
        { name: "fs__read_text_file", args: JSON.stringify({ path: "/p/index.html" }), result: "<html>" },
      ],
      substantiveReply: "Кнопка поправлена.", openTasks: 0, unresolvedActions: 0, hasUnappliedEditInReply,
      diskSha: () => "b", web,
    })
    expect(d.kind).toBe("web-change")
    expect(d.status).toBe("partial")
    expect(d.criteria.find(c => c.criterionId === "web")?.status).toBe("unavailable")
  })
})
})

describe("из audit-c22-compaction", () => {/* ---------------------------- B-10 / B-11a ------------------------------ */

describe("B-10: hasUnappliedEditInReply", () => {
  it("дифф-блок в тексте без правок → true", () => {
    expect(hasUnappliedEditInReply("Вот исправление:\n```diff\n@@ -1,2 +1,3 @@\n-a\n+b\n```")).toBe(true)
  })
  it("призыв «замени в файле» → true", () => {
    expect(hasUnappliedEditInReply("Замени в файле src/app.ts функцию foo на следующую:")).toBe(true)
  })
  it("аудит c22 (P2-5): императив «замени X на следующий код» + код-блок → true", () => {
    const block = "```ts\n" + Array.from({ length: 14 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n```"
    expect(hasUnappliedEditInReply("Замени функцию foo на следующий код:\n" + block)).toBe(true)
    expect(hasUnappliedEditInReply("Replace the handler with the following code:\n" + block)).toBe(true)
  })
  it("аудит c22 (P2-5): крупный код-блок БЕЗ императива (объяснение) → false — лишний PERSIST_PROBE убран", () => {
    const block = "```ts\n" + Array.from({ length: 14 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n```"
    expect(hasUnappliedEditInReply("Готово:\n" + block)).toBe(false)
    const two = "```ts\nconst a = 1;\n``` и ```js\nconst b = 2;\n```"
    expect(hasUnappliedEditInReply("Архитектура модуля устроена так:" + two)).toBe(false)
  })
  it("чисто аналитический ответ → false (экономия c21 сохранена)", () => {
    expect(hasUnappliedEditInReply("Модуль авторизации устроен так: файл auth.ts содержит вход в систему.")).toBe(false)
  })
  it("короткий пример кода → false", () => {
    expect(hasUnappliedEditInReply("Пример:\n```ts\nconst a = 1;\n```")).toBe(false)
  })
})

describe("B-11a: delegateRecordHasAppliedEdits / recordHasFileEdit", () => {
  it("hub__delegate с fileEdits applied → realProgress зачтён", () => {
    const record = { name: "hub__delegate", args: JSON.stringify({ task: "fix" }), result: JSON.stringify({ fileEdits: [{ status: "applied", path: "/a.ts" }] }), isError: false }
    expect(delegateRecordHasAppliedEdits(record)).toBe(true)
    expect(recordHasFileEdit(record)).toBe(true)
  })
  it("rolled_back / пустой fileEdits → false", () => {
    const record = { name: "hub__delegate", args: "{}", result: JSON.stringify({ fileEdits: [{ status: "rolled_back" }] }), isError: false }
    expect(delegateRecordHasAppliedEdits(record)).toBe(false)
  })
  it("не-делегатный вызов с fileEdits в тексте → false", () => {
    const record = { name: "fs__read_file", args: "{}", result: '{"fileEdits":[{"status":"applied"}]}', isError: false }
    expect(delegateRecordHasAppliedEdits(record)).toBe(false)
  })
  it("усечённый результат ловится структурным маркером", () => {
    const record = { name: "hub__task_status", args: "{}", result: 'часть... {"fileEdits":[{"path":"x","status":"applied"... обрыв', isError: false }
    expect(delegateRecordHasAppliedEdits(record)).toBe(true)
  })
  it("fileDiff записи → recordHasFileEdit true", () => {
    expect(recordHasFileEdit({ name: "x", args: "{}", result: "ok", isError: false, fileDiff: "+ line" })).toBe(true)
  })
})
})
