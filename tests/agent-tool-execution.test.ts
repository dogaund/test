/**
 * [session]/[unit] Исполнение инструментов в ходе: ошибки до исполнения, recovery__resolve, tasks__*, Phase Checkpoint, пост-патч синтаксис-заметки, сессионные сценарии c13/c14 (префетч, файрвол, кредиты, вето надзирателя), зомби-I/O, журнал действий, лимит вложений, baseline/дифф/откат.
 *
 * ARCH5 §4.2: поддомен бывшего набора `agent-tool-pipeline` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, expect, it, afterEach, beforeEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AgentProjectSettings } from "../lib/mcp-hub/agent/types"
import type { ToolCall, ChatMessage, ToolDef, WorkerCompletion, WorkerLLMClient } from "../lib/mcp-hub/delegate/llm-client"
import { shouldPhaseCheckpoint, buildStateCard, applyPhaseCheckpoint } from "@/lib/mcp-hub/agent/phase-checkpoint"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, parseTasksArg, recoveryRefusalNote, type AgentEvent, MAX_TOTAL_ATTACHMENT_CHARS } from "@/lib/mcp-hub/agent/session"
import { appendMessage, createChat, createProject, getChat, updateProject, persistChatToDisk, uploadsDir } from "@/lib/mcp-hub/agent/store"
import { beginToolAction, unresolvedToolActions, finishToolAction, resolveToolAction } from "@/lib/mcp-hub/agent/tool-action-journal"
import { PreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import { createTestSessionService, deferred, flushMicrotasks, createTestStand } from "./helpers/session-harness"
import { saveContextView } from "@/lib/mcp-hub/agent/context-archive"
import { postPatchSyntaxNotes, POST_PATCH_CHECK_MAX_FILES, stripStringsAndComments, bracketScan, looksLikeJsx } from "@/lib/mcp-hub/agent/post-patch-check"
import { readConfig, writePostPatchToggles, settingsFilePath } from "@/lib/mcp-hub/config"
import { PRICED_PROVIDER, collectEvents, fakeHost, mkLease, okResult, recordingHost, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

describe("из c22-phase-checkpoint", () => {/* --------------------------------- E-04 --------------------------------- */

describe("E-04: Phase Checkpoint", () => {
  it("гейты: контекст 8k → отказ below-threshold; открытые задачи → отказ", () => {
    expect(shouldPhaseCheckpoint({ contextTokens: 8_000, windowTokens: 32_000, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply).toBe(false)
    expect(shouldPhaseCheckpoint({ contextTokens: 60_000, windowTokens: 128_000, openTasks: 2, phaseComplete: false, newUserMessage: true }).apply).toBe(false)
    expect(shouldPhaseCheckpoint({ contextTokens: 60_000, windowTokens: 128_000, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply).toBe(true)
  })

  it("аудит c22 (P0-2) + ТЗ-АРХ-1 (B-01): гейт больших окон — max(25k, 35%·min(window,200k))", () => {
    // Раньше windowTokens передавался нулём: доля окна не работала, и гейт
    // компрессии ≥ 2.5× пропускал уже 7 501 токен, сбрасывая Prompt Cache.
    expect(shouldPhaseCheckpoint({ contextTokens: 7_500, windowTokens: 200_000, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply).toBe(false)
    // ТЗ-АРХ-1 (B-01): 25k на 200k-окне тоже рано — доля 0.35·200k = 70k.
    expect(shouldPhaseCheckpoint({ contextTokens: 25_000, windowTokens: 200_000, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply).toBe(false)
    expect(shouldPhaseCheckpoint({ contextTokens: 70_000, windowTokens: 200_000, openTasks: 0, phaseComplete: true, newUserMessage: true }).apply).toBe(true)
  })

  it("State Card содержит Edit Ledger с актуальными номерами строк и бюджет 1.5–3k токенов", () => {
    const card = buildStateCard({
      userGoal: "Добавить OAuth-авторизацию в панель",
      constraints: ["не трогать legacy-роуты"],
      edits: [
        { path: "src/auth.ts", reason: "точка входа логина", symbols: [{ qualifiedName: "handleAuth", startLine: 45, endLine: 72 }] },
        { path: "src/session.ts", reason: "хранение токена" },
      ],
      verified: ["pnpm test зелёный"],
      discarded: ["src/legacy/oauth.ts — тупик, не используется"],
      openTasks: ["обновить README"],
      summary: "Фаза 1 завершена: вход и сессия работают",
      nextPhaseGoal: "Фаза 2: refresh-токены",
    })
    expect(card).toContain("handleAuth 45..72")
    expect(card).toContain("src/legacy/oauth.ts")
    expect(card).toContain("НЕ проверять повторно")
    expect(card.length).toBeGreaterThan(500)
    expect(card.length).toBeLessThan(12_000)
  })

  it("applyPhaseCheckpoint сохраняет system и ПОСЛЕДНЕЕ user (новую подзадачу) в ОДНОМ сообщении — аудит c22 P0-2", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "system prompt" },
      { role: "user", content: "исходная цель" },
      { role: "assistant", content: "разведка", toolCalls: [{ id: "1", name: "read", arguments: {} }] },
      { role: "tool", content: "огромный результат", toolCallId: "1", toolName: "read" },
      { role: "assistant", content: "финал фазы" },
      { role: "user", content: "новая подзадача: сделай фазу 2" },
    ]
    const { messages: kept, evicted } = applyPhaseCheckpoint(messages, "STATE CARD")
    expect(kept[0].content).toBe("system prompt")
    // Ровно ОДНО user-сообщение: State Card + новое сообщение объединены
    // (два user подряд = HTTP 400 на Anthropic/Mistral).
    const userKept = kept.filter(m => m.role === "user")
    expect(userKept).toHaveLength(1)
    expect(userKept[0].content).toContain("STATE CARD")
    // Свежая инструкция пользователя переживает пересборку дословно.
    expect(userKept[0].content).toContain("новая подзадача: сделай фазу 2")
    // Исходная цель больше не подменяет новую (аудит P0-2).
    expect(userKept[0].content).not.toContain("исходная цель")
    expect(evicted.some(m => m.content === "огромный результат")).toBe(true)
    expect(kept.length).toBeLessThan(messages.length)
  })
})
})

describe("из defects-d1-d3", () => {type Scripted = { text?: string; toolCalls?: ToolCall[] }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
const READ_TOOL: ToolDef = { name: "fsx__read_file_range", description: "читает файл", inputSchema: { type: "object" } }

/** Шаг сценария может быть функцией — чтобы строить аргументы из состояния, накопленного ходом. */
function mkClient(script: Array<Scripted | (() => Scripted)>): WorkerLLMClient {
  let i = 0
  return {
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      if (opts.signal?.aborted) throw new Error("aborted")
      const step = script[Math.min(i++, script.length - 1)]
      const resolved = typeof step === "function" ? step() : step
      const completion: WorkerCompletion = {
        text: resolved.text ?? "",
        toolCalls: resolved.toolCalls ?? [],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: "stop",
        timing: { ttftMs: 5, genMs: 10 },
      }
      void (opts.messages as ChatMessage[])
      return completion
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}

function run(script: Array<Scripted | (() => Scripted)>, runTool: (name: string, args: Record<string, unknown>) => Promise<HostToolResult>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "defects-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  updateProject(project.id, { settings: { confirmMode: "auto" } })
  const chat = createChat(project.id)
  appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
  const ran: string[] = []
  const host: DelegateHost = {
    async runTool(name, args) { ran.push(name); return runTool(name, (args ?? {}) as Record<string, unknown>) },
    resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "a", readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const client = mkClient(script)
  const svc = createTestSessionService({ host, listTools: () => [WRITE_TOOL, READ_TOOL], acquire: () => mkLease(client) })
  return { svc, chat, ran }
}

function done(svc: AgentSessionService, chatId: string): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(() => reject(new Error("timeout")), 8_000)
    const unsub = svc.subscribe(chatId, (ev) => {
      events.push(ev)
      if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) }
    })
  })
}

const write = (id: string): ToolCall => ({ id, name: "fsx__write_file", arguments: { path: "/x", content: "y" } })
const read = (id: string): ToolCall => ({ id, name: "fsx__read_file_range", arguments: { path: "/x", start: 1, end: 40 } })
const ok: HostToolResult = { content: [{ type: "text", text: "записано" }], isError: false }
const readOk: HostToolResult = { content: [{ type: "text", text: "содержимое файла" }], isError: false }

describe("Д1: ошибки до исполнения не блокируют запись", () => {
  it("неизвестное имя bash_command (PreExecutionError от менеджера) — действие снято, следующая запись проходит", async () => {
    const { svc, chat, ran } = run(
      [
        { toolCalls: [{ id: "b1", name: "bash_command", arguments: { command: "ls" } }] },
        { toolCalls: [write("w1")] },
        { text: "готово" },
      ],
      async (name) => {
        if (name === "bash_command") throw new PreExecutionError('Некорректное имя инструмента: "bash_command" (ожидается формат server__tool)')
        return ok
      },
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    expect(unresolvedToolActions(chat.id)).toEqual([])
    expect(ran).toEqual(["bash_command", "fsx__write_file"])
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ ok: boolean; result: string }>
    expect(ends[0].ok).toBe(false)
    expect(ends[0].result).toContain("Некорректное имя инструмента")
    expect(ends[1].ok).toBe(true)
    expect(ends.some((e) => e.result.includes("Сначала установи результат"))).toBe(false)
  })

  it("выключенный инструмент — действие снято, запись проходит", async () => {
    const { svc, chat, ran } = run(
      [
        { toolCalls: [{ id: "e1", name: "zen__edit_file", arguments: { path: "/x" } }] },
        { toolCalls: [write("w1")] },
        { text: "готово" },
      ],
      async (name) => {
        if (name === "zen__edit_file") throw new PreExecutionError('Инструмент "edit_file" выключен в настройках хаба')
        return ok
      },
    )
    svc.startTurn(chat.id)
    await done(svc, chat.id)
    expect(unresolvedToolActions(chat.id)).toEqual([])
    expect(ran).toEqual(["zen__edit_file", "fsx__write_file"])
  })

  it("регресс: обычный тайм-аут пишущего вызова по-прежнему даёт uncertain (B1 не сломан)", async () => {
    const { svc, chat, ran } = run(
      [{ toolCalls: [write("w1")] }, { toolCalls: [write("w2")] }, { text: "стоп" }],
      async () => { throw new Error("timeout: сервер не ответил") },
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    expect(unresolvedToolActions(chat.id).map((a) => a.status)).toEqual(["uncertain"])
    expect(ran).toEqual(["fsx__write_file"])
    expect((events.filter((e) => e.type === "tool-end") as Array<{ result: string }>).some((e) => e.result.includes("Сначала установи результат"))).toBe(true)
  })
})

describe("Д2: recovery__resolve с различимыми ошибками", () => {
  it("evidenceCallId проваленного вызова → диагностичная ошибка со списком подходящих ID; корректный ID проходит и разблокирует запись", async () => {
    let capturedRunId = ""
    const { svc, chat, ran } = run(
      [
        { toolCalls: [write("w1")] },
        { toolCalls: [read("r1")] },
        () => ({ toolCalls: [{ id: "rr1", name: "recovery__resolve", arguments: { runId: capturedRunId, callId: "w1", outcome: "not_performed", evidenceCallId: "w1", explanation: "Инструмент не существует, действие не выполнялось" } }] }),
        () => ({ toolCalls: [{ id: "rr2", name: "recovery__resolve", arguments: { runId: capturedRunId, callId: "w1", outcome: "not_performed", evidenceCallId: "r1", explanation: "Проверил чтением: файла нет, запись не выполнялась" } }] }),
        { toolCalls: [write("w2")] },
        { text: "готово" },
      ],
      async (name) => {
        if (name === "fsx__write_file") {
          if (ran.filter((n) => n === "fsx__write_file").length === 1) throw new Error("timeout: сервер не ответил")
          return ok
        }
        if (name === "fsx__read_file_range") {
          const pending = unresolvedToolActions(chat.id)
          if (pending.length) capturedRunId = pending[0].runId
          return readOk
        }
        return ok
      },
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    const resolveResults = ends.filter((e) => e.name === "recovery__resolve")
    // Первый resolve: отказ с диагнозом и списком подходящих ID
    expect(resolveResults[0].ok).toBe(false)
    expect(resolveResults[0].result).toContain("проваленный вызов fsx__write_file")
    expect(resolveResults[0].result).toContain('Подходящие: "r1" (fsx__read_file_range)')
    // Второй resolve: успех
    expect(resolveResults[1].ok).toBe(true)
    expect(resolveResults[1].result).toContain("Отсутствие эффекта подтверждено")
    // Запись после разблокировки прошла, журнал чист
    expect(ran).toEqual(["fsx__write_file", "fsx__read_file_range", "fsx__write_file"])
    expect(unresolvedToolActions(chat.id)).toEqual([])
  })

  it("evidenceCallId, совпадающий с callId самого прерванного действия-чтения, принимается", async () => {
    // Действие-чтение, не распознанное классификатором как read-only (git_log),
    // зависло и осталось в журнале прошлым ходом — семян напрямую в журнал.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "defects-self-"))
    const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
    updateProject(project.id, { settings: { confirmMode: "auto" } })
    const chat = createChat(project.id)
    appendMessage(chat.id, { role: "user", text: "проверь лог", at: Date.now() })
    const seeded = beginToolAction(chat.id, "run-seed", "call-g1", "fsx__stat_file", { path: "/x" })
    expect(seeded).toBe(true)
    const host: DelegateHost = {
      async runTool() { return ok },
      resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "a", readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const client = mkClient([
      { toolCalls: [{ id: "rr1", name: "recovery__resolve", arguments: { runId: "run-seed", callId: "call-g1", outcome: "not_performed", evidenceCallId: "call-g1", explanation: "Чтение лога не имеет побочных эффектов" } }] },
      { toolCalls: [write("w1")] },
      { text: "готово" },
    ])
    const svc = createTestSessionService({ host, listTools: () => [WRITE_TOOL, READ_TOOL], acquire: () => mkLease(client) })
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ ok: boolean; result: string }>
    expect(ends[0].ok).toBe(true)
    expect(ends[0].result).toContain("Отсутствие эффекта подтверждено")
    expect(unresolvedToolActions(chat.id)).toEqual([])
  })

  it("recoveryRefusalNote вкладывает готовый evidenceCallId последнего чтения", () => {
    const pending = [{ runId: "r", callId: "c" }]
    expect(recoveryRefusalNote(3, pending, "call-read-9").note).toContain('evidenceCallId="call-read-9"')
    expect(recoveryRefusalNote(3, pending, undefined).note).toContain("сначала прочитай целевой файл")
    expect(recoveryRefusalNote(2, pending, "call-read-9")).toEqual({ note: "", stop: false })
  })
})

describe("Д3: tasks__set толерантен к строке-аргументу", () => {
  it("parseTasksArg: формы, наблюдавшиеся вживую", () => {
    // Массив строк
    expect(parseTasksArg(["a", " b ", ""])).toEqual({ texts: ["a", "b"], received: "массив" })
    // JSON-строка с массивом
    expect(parseTasksArg('["a","b"]')).toEqual({ texts: ["a", "b"], received: "JSON-строка с массивом" })
    // Строка из нескольких JSON-массивов с переносами — точный сценарий long-2/E
    const observed = '["Реализовать pricing.inputCost", "Реализовать cache.cacheDecision"]\n["Добавить тесты"]\n["Обновить README"]'
    expect(parseTasksArg(observed)).toEqual({
      texts: ["Реализовать pricing.inputCost", "Реализовать cache.cacheDecision", "Добавить тесты", "Обновить README"],
      received: "строка с переносами строк",
    })
    // Обычные строки построчно
    expect(parseTasksArg("шаг 1\nшаг 2")).toEqual({ texts: ["шаг 1", "шаг 2"], received: "строка с переносами строк" })
    // Вложенные массивы и объекты {text/task}
    expect(parseTasksArg([["a", "b"], { text: "c" }, { task: "d" }]).texts).toEqual(["a", "b", "c", "d"])
    // Неразбираемое
    expect(parseTasksArg(42).received).toBe("number")
    expect(parseTasksArg("").received).toBe("пустая строка")
    expect(parseTasksArg(undefined).received).toContain("undefined")
    expect(parseTasksArg(null).received).toBe("null")
  })

  it("сценарий long-2/E: строка вместо массива принимается, ход не останавливается, запись проходит", async () => {
    const observedTasks = '["Реализовать pricing.inputCost", "Реализовать cache.cacheDecision"]\n["Добавить тесты"]'
    const { svc, chat, ran } = run(
      [
        { toolCalls: [{ id: "t1", name: "tasks__set", arguments: { tasks: observedTasks } }] },
        { toolCalls: [write("w1")] },
        { text: "готово" },
      ],
      async () => ok,
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ ok: boolean; result: string }>
    expect(ends[0].ok).toBe(true)
    expect(ends[0].result).toContain("список задач обновлён")
    expect(ran).toEqual(["fsx__write_file"])
    const after = getChat(chat.id)
    expect(after?.tasks?.map((t) => t.text)).toEqual(["Реализовать pricing.inputCost", "Реализовать cache.cacheDecision", "Добавить тесты"])
  })

  it("неразбираемый аргумент даёт отказ с ожидаемым форматом и полученным типом", async () => {
    const { svc, chat } = run(
      [
        { toolCalls: [{ id: "t1", name: "tasks__set", arguments: { tasks: 42 } }] },
        { toolCalls: [{ id: "t2", name: "tasks__set", arguments: { tasks: ["шаг 1", "шаг 2"] } }] },
        { text: "готово" },
      ],
      async () => ok,
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ ok: boolean; result: string }>
    expect(ends[0].ok).toBe(false)
    expect(ends[0].result).toContain("Получено: number")
    expect(ends[0].result).toContain('tasks: ["шаг 1"')
    expect(ends[1].ok).toBe(true)
  })
})
})

describe("из tz13-c13-audit-fixes", () => {// ---------------------------------------------------------------------------
// Новация 2: Zero-RTT Post-Patch Micro-Check
// ---------------------------------------------------------------------------

describe("Н2: postPatchSyntaxNotes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ppcheck-"))

  it("корректный js → OK-заметка; сломанный js → диагностика с номером строки", async () => {
    fs.writeFileSync(path.join(dir, "good.js"), "const a = { b: 1 };\nexport default a;\n")
    fs.writeFileSync(path.join(dir, "bad.js"), "const a = {\nexport default a;\n")
    const note = await postPatchSyntaxNotes(dir, ["good.js", "bad.js"])
    expect(note).toContain("микро-проверка синтаксиса")
    expect(note).toContain("1 проблем")
    expect(note).toContain("bad.js:2")
    expect(note).toContain("SyntaxError")
  })

  it("битый JSON диагностируется; сломанный TS — проблема синтаксиса с номером строки", async () => {
    fs.writeFileSync(path.join(dir, "cfg.json"), '{"a": 1,,}')
    fs.writeFileSync(path.join(dir, "svc.ts"), "export function f() {\n  return 1;\n")
    const note = await postPatchSyntaxNotes(dir, ["cfg.json", "svc.ts"])
    expect(note).toContain("cfg.json")
    expect(note).toContain("JSON")
    expect(note).toContain("svc.ts")
    // c16 (аудит c15, P2-9): вердикт по TS теперь даёт парсер TypeScript
    // (transpileModule + reportDiagnostics) — точная причина и строка вместо
    // эвристического «дисбаланса скобок»; фоллбэк-сканер без компилятора
    // оставляет прежнюю формулировку. Оба варианта ловят незакрытую функцию.
    expect(note).toMatch(/дисбаланс скобок|'}' expected|Declaration or statement expected|не закрыта/)
    expect(note).toMatch(/svc\.ts:\d+/)
  })

  it("строки/комментарии с скобками не дают ложного дисбаланса; прочие расширения пропускаются", async () => {
    fs.writeFileSync(path.join(dir, "tricky.ts"), [
      "const s = ') не скобка';",
      "const t = `} тоже`;",
      "// комментарий со скобками }}}",
      "/* (()) */",
      "export const re = /[[\\]]+/;",
      "export function ok() { return [1, 2]; }",
      "",
    ].join("\n"))
    fs.writeFileSync(path.join(dir, "style.css"), ".a { color: red; ")
    const okNote = await postPatchSyntaxNotes(dir, ["tricky.ts"])
    expect(okNote).toContain("OK")
    // ТЗ «Гибридный кодовый индекс», Этап III: .css теперь ПРОВЕРЯЕТСЯ
    // (postcss ловит незакрытый блок с точной строкой) — заметка по нему есть.
    const cssNote = await postPatchSyntaxNotes(dir, ["style.css"])
    expect(cssNote).toContain("проблем")
    expect(cssNote).toMatch(/style\.css:\d+/)
  })

  it("латентность пачки ≤ 500 мс; лимит файлов внутри модуля", async () => {
    expect(POST_PATCH_CHECK_MAX_FILES).toBe(3)
    const files = Array.from({ length: 6 }, (_, i) => `f${i}.js`)
    for (const file of files) fs.writeFileSync(path.join(dir, file), "const x = 1;\n")
    const startedAt = Date.now()
    const note = await postPatchSyntaxNotes(dir, files)
    expect(Date.now() - startedAt).toBeLessThan(500)
    expect(note).toContain("3 файл")
    expect(note).not.toContain("6 файл")
  })
})

// ---------------------------------------------------------------------------
// Сессионный уровень (моки): C12-3, C12-7, Н2, Н3
// ---------------------------------------------------------------------------

type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }

function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }

function mkHost(toolResults: Record<string, HostToolResult | ((args: Record<string, unknown>) => HostToolResult)>) { return recordingHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const RANGE_TOOL: ToolDef = { name: "fsx__read_file_range", description: "читает диапазон строк файла", inputSchema: { type: "object" } }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
const EXPLORE_TOOL: ToolDef = { name: "delegate_explore", description: "read-only субагент разведки", inputSchema: { type: "object" } }
const DELEGATE_TOOL: ToolDef = { name: "hub__delegate", description: "воркер с полным набором инструментов", inputSchema: { type: "object" } }

function mkService(opts: {
  script: Scripted[]
  tools?: ToolDef[]
  hostResults?: Record<string, HostToolResult | ((args: Record<string, unknown>) => HostToolResult)>
}) {
  return createTestStand({ client: mkClient(opts.script), host: mkHost(opts.hostResults ?? {
    fsx__read_file: okResult(),
    fsx__read_file_range: okResult("диапазон строк"),
    fsx__write_file: okResult("записано"),
    delegate_explore: okResult("выжимка"),
    hub__delegate: okResult("выполнено воркером"),
    call_tool: okResult("обёртка исполнена"),
  }), listTools: () => opts.tools ?? [READ_TOOL, RANGE_TOOL, WRITE_TOOL, EXPLORE_TOOL, DELEGATE_TOOL], leaseEach: mkLease, deps: { poolDisabledMessage: () => null } })
}

function setup(settings: Partial<AgentProjectSettings>) {
  const { chat, dir } = createTestChat({ prefix: "agent-c13-", settings: { confirmMode: "auto", ...settings } as AgentProjectSettings, userText: "сделай" })
  return { chat, dir }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 6_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

function withSettings(patch: Record<string, unknown>) {
  const file = settingsFilePath()
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
  const parsed = original ? JSON.parse(original) : {}
  fs.writeFileSync(file, JSON.stringify({ ...parsed, ...patch }))
  return () => {
    if (original !== null) fs.writeFileSync(file, original)
    else if (fs.existsSync(file)) fs.unlinkSync(file)
  }
}

const readCall = (n: number): ToolCall => ({ id: `r${n}`, name: "fsx__read_file", arguments: { path: `/f${n}.ts` } })

describe("c13 · сессионный уровень", () => {
  it("C12-3: префетч не исполняет чтения сверх квоты файрвола", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: Array.from({ length: 4 }, (_, i) => readCall(20 + i)) },
        { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "найди X" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    // Первая пачка: 8 чтений исполнены (префетч + основной цикл — бюджет цел).
    expect(host.ran.filter(r => r.name === "fsx__read_file").length).toBe(8)
    // Вторая пачка: квота исчерпана — ни одно чтение НЕ исполнено (до c13
    // префетч исполнял их на серверах и выбрасывал).
    const blocked = events.filter(e => e.type === "tool-end" && !(e as { ok?: boolean }).ok && ((e as { result?: string }).result ?? "").includes("Файрвол"))
    expect(blocked.length).toBe(4)
    // Перенаправление работает.
    expect(host.ran.some(r => r.name === "delegate_explore")).toBe(true)
  })

  it("C12-7: делегирование через call_tool получает agent_router во ВНУТРЕННИЕ аргументы", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: [{ id: "w1", name: "call_tool", arguments: { name: "hub__delegate", arguments: { task: "прогони тесты" } } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const wrapper = host.ran.find(r => r.name === "call_tool")
    expect(wrapper).toBeTruthy()
    expect(wrapper!.args.agent_router).toBeUndefined()
    expect((wrapper!.args.arguments as Record<string, unknown>).agent_router).toBe(true)
    expect((wrapper!.args.arguments as Record<string, unknown>).agent_endpoint).toEqual({ providerId: "prov", model: "m1" })
  })

  it("C12-7: worker-режим блокирует делегирование через обёртку", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: [{ id: "w1", name: "call_tool", arguments: { name: "delegate_explore", arguments: { goal: "найди X" } } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const blocked = events.find(e => e.type === "tool-end" && !(e as { ok?: boolean }).ok && ((e as { result?: string }).result ?? "").includes("Делегирование доступно только в режиме РОУТЕР"))
    expect(blocked).toBeTruthy()
    expect(host.ran).toHaveLength(0)
  })

  it("Н2: микро-проверка синтаксиса дописывается в ответ успешной правки", async () => {
    const { chat, dir } = setup({ poolMode: "worker" })
    fs.writeFileSync(path.join(dir, "a.js"), "const x = {\n")
    const { svc } = mkService({
      hostResults: {
        fsx__write_file: () => {
          fs.writeFileSync(path.join(dir, "a.js"), "const x = {\nexport default x;\n")
          return okResult("записано")
        },
      },
      script: [
        { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "a.js", content: "const x = {" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const write = events.find(e => e.type === "tool-end" && e.callId === "w1") as unknown /* contract-cast: частичный стенд «write»: заполнены только поля, нужные сценарию */ as { ok: boolean; result: string }
    expect(write.ok).toBe(true)
    expect(write.result).toContain("микро-проверка синтаксиса")
    expect(write.result).toContain("a.js")
    expect(write.result).toContain("Исправь синтаксис")
  })

  it("Н2: выключается настройкой postPatchCheck=false", async () => {
    const restore = withSettings({ postPatchCheck: false })
    try {
      const { chat, dir } = setup({ poolMode: "worker" })
      fs.writeFileSync(path.join(dir, "b.js"), "const y = {\n")
      const { svc } = mkService({
        hostResults: {
          fsx__write_file: () => {
            fs.writeFileSync(path.join(dir, "b.js"), "const y = {\nexport default y;\n")
            return okResult("записано")
          },
        },
        script: [
          { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "b.js", content: "x" } }] },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      const events = await collectUntilDone(svc, chat.id)
      const write = events.find(e => e.type === "tool-end" && e.callId === "w1") as unknown /* contract-cast: частичный стенд «write»: заполнены только поля, нужные сценарию */ as { result: string }
      expect(write.result).not.toContain("микро-проверка")
    } finally {
      restore()
    }
  })

  it("Н3: кредит — узкое чтение изменённого файла проходит файрвол, широкое и чужое — нет; кредит одноразовый", async () => {
    const { chat } = setup({ poolMode: "router" })
    // ТЗ-АРХ-4 (P0-4): read_file_range принимает offset/limit (схема native-tools.ts),
    // а не start_line/end_line — старые аргументы игнорировались реальным
    // инструментом (читались offset=1, limit=100), поэтому тест переведён на
    // каноническую схему с сохранением намерения (узкое/широкое/одноразовость).
    const rangeCall = (id: string, file: string, offset: number, limit: number): ToolCall => ({ id, name: "fsx__read_file_range", arguments: { path: file, offset, limit } })
    const { svc, host } = mkService({
      script: [
        // 8 чтений — исчерпываем бюджет файрвола.
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        // Успешная правка файла /fixed.ts — начисляется кредит.
        { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "/fixed.ts", content: "новый код" } }] },
        // Узкое чтение (20 строк) изменённого файла — проходит по кредиту.
        { toolCalls: [rangeCall("cr1", "/fixed.ts", 10, 20)] },
        // Повторное узкое чтение — кредит израсходован, файрвол блокирует.
        { toolCalls: [rangeCall("cr2", "/fixed.ts", 40, 20)] },
        // Широкое чтение (200 строк) изменённого файла — тоже блокируется.
        { toolCalls: [rangeCall("cr3", "/fixed.ts", 1, 200)] },
        { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "проверь" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const ends = events.filter(e => e.type === "tool-end") as Array<{ callId: string; ok: boolean; result: string }>
    // Кредитное чтение исполнено и НЕ заблокировано.
    const credited = ends.find(e => e.callId === "cr1")!
    expect(credited.ok).toBe(true)
    expect(credited.result).not.toContain("Файрвол")
    expect(host.ran.some(r => r.name === "fsx__read_file_range")).toBe(true)
    // Второе узкое чтение того же файла — блок (кредит одноразовый).
    expect(ends.find(e => e.callId === "cr2")!.result).toContain("Файрвол разведки")
    // Широкое чтение — блок (кредит только на ≤ 80 строк).
    expect(ends.find(e => e.callId === "cr3")!.result).toContain("Файрвол разведки")
  })

  it("Н3: выключается настройкой patchReadCredit=false", async () => {
    const restore = withSettings({ patchReadCredit: false })
    try {
      const { chat } = setup({ poolMode: "router" })
      const rangeCall = (id: string, file: string, offset: number, limit: number): ToolCall => ({ id, name: "fsx__read_file_range", arguments: { path: file, offset, limit } })
      const { svc } = mkService({
        script: [
          { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
          { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "/fixed.ts", content: "x" } }] },
          { toolCalls: [rangeCall("cr1", "/fixed.ts", 1, 20)] },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      const events = await collectUntilDone(svc, chat.id)
      const credited = events.find(e => e.type === "tool-end" && (e as { callId?: string }).callId === "cr1") as unknown /* contract-cast: частичный стенд «credited»: заполнены только поля, нужные сценарию */ as { ok: boolean; result: string }
      expect(credited.result).toContain("Файрвол разведки")
    } finally {
      restore()
    }
  })

  it("настройки postPatchCheck/patchReadCredit: дефолты ВКЛ, раундтрип выключения", () => {
    const config = readConfig()
    expect(config.postPatchCheck).toBe(true)
    expect(config.patchReadCredit).toBe(true)
    const restored = writePostPatchToggles(false, false)
    expect(restored.postPatchCheck).toBe(false)
    expect(restored.patchReadCredit).toBe(false)
    expect(readConfig().postPatchCheck).toBe(false)
    writePostPatchToggles(true, true)
    expect(readConfig().postPatchCheck).toBe(true)
    expect(readConfig().patchReadCredit).toBe(true)
  })

  it("C12-6: prepareRequest показывает восстановленный вид (view.json), а не сырые сообщения", () => {
    const { chat } = setup({ poolMode: "worker" })
    // История: прошлый ход с чтением файла.
    appendMessage(chat.id, {
      role: "assistant", text: "", at: 2, endReason: "final",
      toolCalls: [{ callId: "h1", name: "fsx__read_file", args: JSON.stringify({ path: "/a.ts" }), result: "полный текст файла ".repeat(60), isError: false, durationMs: 5, at: 1 }],
    })
    const { svc } = mkService({ script: [{ text: "готово" }] })
    const first = svc.prepareRequest(chat.id, "новый вопрос", [])
    const toolRaw = first.messages.find(m => m.role === "tool")
    expect(toolRaw?.content).toContain("полный текст файла")
    // Ручное физическое сжатие: view.json с маркером вместо полного текста.
    const replacement: ChatMessage = { ...toolRaw!, content: "[recall:abc123 600L; полный текст — context__recall]", economyOriginals: [toolRaw!] }
    saveContextView(chat.id, [replacement])
    const second = svc.prepareRequest(chat.id, "новый вопрос", [])
    const toolView = second.messages.find(m => m.role === "tool")
    // Инспектор видит ТО ЖЕ, что уйдёт в loop(): маркер, а не сырые 600 строк.
    expect(toolView?.content).toContain("[recall:abc123")
    expect(toolView?.content).not.toContain("полный текст файла")
  })
})
})

describe("из tz13-c14-audit-fixes", () => {// ---------------------------------------------------------------------------
// Сессионный уровень: Д1 (caller:'agent'), Д4 (longTurnNote в <state>), V4-1
// ---------------------------------------------------------------------------

interface Scripted { text?: string; toolCalls?: ToolCall[]; fail?: Error }

function mkClient(script: Scripted[]) { return scriptedClient(script, { provider: PRICED_PROVIDER }) }

function mkHostCapture(toolResults: Record<string, HostToolResult>) { return recordingHost(toolResults, { withContext: true }) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }

function setup(settings: Partial<AgentProjectSettings>) {
  const { chat, dir } = createTestChat({ prefix: "agent-c14-", settings: { confirmMode: "auto", ...settings } as AgentProjectSettings, userText: "сделай" })
  return { chat, dir }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 6_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

describe("c14 · сессионный уровень", () => {
  it("Д1: host.runTool получает caller:'agent' + chatId + projectDir", async () => {
    const { chat, dir } = setup({ poolMode: "worker" })
    const client = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "готово" }])
    const host = mkHostCapture({ fsx__read_file: okResult() })
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const call = host.ran.find(r => r.name === "fsx__read_file")
    expect(call?.context?.caller).toBe("agent")
    expect(call?.context?.chatId).toBe(chat.id)
    expect(call?.context?.projectDir).toBe(dir)
  })

  it("Д4: longTurnHint идёт в эфемерный <state>, без role:\"user\" посреди хода", async () => {
    const { chat } = setup({ poolMode: "worker" })
    // Три коротких успешных хода в истории: медиана 1 мс → порог 2.5 мс.
    for (let i = 0; i < 3; i++) {
      appendMessage(chat.id, { role: "assistant", text: `ok${i}`, at: Date.now(), model: "prov/m1", endReason: "final", turnDurationMs: 1 } /* contract-cast: частичный стенд аргумента appendMessage: заполнены только поля, которые читает сценарий */ as never)
    }
    // Порог подсказки — 2,5×медианы успешных ходов (2,5 мс) ОТ РЕАЛЬНОГО
    // времени хода: мгновенные ответы скриптового клиента дают весь ход
    // быстрее порога — гонка на wall-clock (заметка может не появиться).
    // Замедляем каждый запрос на 6 мс: на второй итерации ход гарантированно
    // дольше типичного, подсказка детерминирована.
    const scripted = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "готово" }])
    const client = { ...scripted, complete: (async (request: Parameters<typeof scripted.complete>[0]) => { await new Promise(resolve => setTimeout(resolve, 6)); return scripted.complete(request) }) } as typeof scripted
    const host = mkHostCapture({ fsx__read_file: okResult() })
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(events.some(e => e.type === "note" && e.text.includes("заметно дольше типичного"))).toBe(true)
    // Второй запрос: подсказка в <state>...
    expect(client.states[1] ?? "").toContain("дольше обычного")
    // ...и НИ ОДНОГО синтетического user-сообщения сверх исходного запроса.
    const userCount = client.calls[1].filter(m => m.role === "user").length
    expect(userCount).toBe(1)
  })

  it("V4-1: воркеров нет — бюджет прямых чтений расширяется (заметка в ленте)", async () => {
    const { chat } = setup({ poolMode: "router" })
    const client = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "готово" }])
    const host = mkHostCapture({ fsx__read_file: okResult() })
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
      workerEconomics: () => null,
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    // 0.15·100k = 15000 → «расширен до 15000 токенов/14 вызовов».
    expect(events.some(e => e.type === "note" && e.text.includes("расширен до 15000 токенов/14 вызовов"))).toBe(true)
  })

  it("V4-1: платный роутер над бесплатными воркерами (ρ>20) — бюджет ужесточён", async () => {
    const { chat } = setup({ poolMode: "router" })
    const client = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "готово" }])
    const host = mkHostCapture({ fsx__read_file: okResult() })
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
      workerEconomics: () => ({ usable: 5, cheapestInputPer1M: 0 }),
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(events.some(e => e.type === "note" && e.text.includes("ужесточён до 5000 токенов/4 вызовов"))).toBe(true)
  })

  it("Д4: вето надзирателя на tasks__advance пишется в tool-результат, порядок батча сохранён", async () => {
    const { chat } = setup({ poolMode: "supervisor" })
    const workerClient = mkClient([
      { toolCalls: [
        { id: "t1", name: "tasks__set", arguments: { tasks: ["записать файл"] } },
        { id: "t2", name: "tasks__advance", arguments: {} },
        { id: "w1", name: "fsx__write_file", arguments: { path: "/p/app.js", content: "x" } },
      ] },
      { toolCalls: [{ id: "w2", name: "fsx__write_file", arguments: { path: "/p/app.js", content: "xy" } }] },
      { text: "Исправлено." },
    ])
    const routerClient = mkClient([
      { text: "ОТКЛОНЕНО: файл пуст, содержимого нет" },
      { text: "ПРИНЯТО" },
    ])
    const host = mkHostCapture({ fsx__write_file: okResult("записано") })
    const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: (role) => mkLease(role === "router" ? routerClient : workerClient),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // ВТОРОЙ запрос воркера: вето — ВНУТРИ tool-результата tasks__advance,
    // остаток батча (w1) закрыт заглушкой role:"tool", а не «подвешен»
    // вокруг синтетического role:"user" (нарушение порядка у строгих API).
    const second = workerClient.calls[1]
    const vetoMsg = second.find(m => m.role === "tool" && String(m.content).includes("ВЕТО НАДЗИРАТЕЛЯ"))
    expect(vetoMsg).toBeTruthy()
    expect(String(vetoMsg?.content)).toContain("файл пуст")
    const stub = second.find(m => m.role === "tool" && String(m.content).includes("не выполнено"))
    expect(stub).toBeTruthy()
    // Ни одного user-сообщения сверх исходного запроса.
    expect(second.filter(m => m.role === "user").length).toBe(1)
    // Порядок: tool(t1) → tool(t2 с вето) → tool(w1 заглушка), без user между ними.
    const tailRoles = second.slice(-3).map(m => m.role)
    expect(tailRoles).toEqual(["tool", "tool", "tool"])
  })

  it("V4-1: сопоставимые тарифы — дефолт 12k/8 без заметок адаптации", async () => {
    const { chat } = setup({ poolMode: "router" })
    const client = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "готово" }])
    const host = mkHostCapture({ fsx__read_file: okResult() })
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
      workerEconomics: () => ({ usable: 5, cheapestInputPer1M: 12 }),
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(events.some(e => e.type === "note" && e.text.includes("файрвол ROUTER"))).toBe(false)
  })
})
})

describe("из tz13-c16-audit-fixes", () => {// ---------------------------------------------------------------------------
// Общая инфраструктура (по образцу tz13-c14-audit-fixes.test.ts)
// ---------------------------------------------------------------------------

interface Scripted { text?: string; toolCalls?: ToolCall[]; fail?: Error }

function mkClient(script: Scripted[]) { return scriptedClient(script, { provider: PRICED_PROVIDER }) }

function mkHostCapture(toolResults: Record<string, HostToolResult>) { return recordingHost(toolResults, { withContext: true, countEvictions: true }) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }

function setup(settings: Partial<AgentProjectSettings>) {
  const { chat, dir } = createTestChat({ prefix: "agent-c16-", settings: { confirmMode: "auto", ...settings } as AgentProjectSettings, userText: "сделай задачу наилучшим образом" })
  return { chat, dir }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

async function waitUntil(pred: () => boolean, ms = 5_000, what = "условие"): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`таймаут ожидания: ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// ---------------------------------------------------------------------------
// P1-6: «зомби-I/O» после мгновенного stopTurn
// ---------------------------------------------------------------------------

describe("c16 · P1-6: зомби-вызов MCP не пишет диск после финализации хода", () => {
  it("новый ход ждёт догорания вызова; снапшоты эвиктятся после него", async () => {
    const { chat } = setup({ poolMode: "worker" })
    // ARCH5 §4.3: порядок событий фиксируется журналом, а не sleep(200):
    // «новый ход не начался, пока зомби-I/O жив» ⇔ первый запрос нового хода
    // стоит в журнале ПОСЛЕ освобождения инструмента.
    const order: string[] = []
    const toolStarted = deferred()
    let releaseTool: () => void = () => {}
    const toolPromise = new Promise<HostToolResult>(resolve => { releaseTool = () => { order.push("tool-released"); resolve(okResult("медленное чтение завершилось")) } })
    const hostRef = mkHostCapture({})
    ;(hostRef as { runTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal, context?: { caller?: string; chatId?: string; projectDir?: string }) => Promise<HostToolResult> }).runTool = async (name, args, _signal, context) => {
      hostRef.ran.push({ name, args, context })
      if (name === "fsx__read_file") toolStarted.resolve()
      return toolPromise
    }
    const slow = mkClient([{ toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/f.ts" } }] }, { text: "…" }])
    const next = mkClient([{ text: "второй ход после стопа" }])
    const nextComplete = next.complete.bind(next)
    next.complete = async opts => { order.push("next-llm"); return nextComplete(opts) }
    let lease = mkLease(slow)
    const svc = createTestSessionService({
      host: hostRef /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => lease,
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await toolStarted.promise
    // Мгновенный стоп: ход финализирован синхронно, а внешний вызов ещё жив.
    expect(svc.stopTurn(chat.id)).toBe(true)
    expect(hostRef.evicted).toBe(0) // снапшоты держим до догорания (откат возможен)

    lease = mkLease(next)
    svc.startTurn(chat.id)
    const turnDone = collectUntilDone(svc, chat.id, 15_000)
    await flushMicrotasks(20)
    // Главный фикс: новый ход НЕ начался, пока зомби-I/O пишет диск.
    expect(next.calls.length).toBe(0)

    releaseTool()
    await turnDone
    expect(next.calls.length).toBeGreaterThanOrEqual(1)
    expect(order.indexOf("tool-released")).toBeGreaterThanOrEqual(0)
    expect(order.indexOf("next-llm")).toBeGreaterThan(order.indexOf("tool-released"))
    await waitUntil(() => hostRef.evicted >= 1, 5_000, "снапшоты освобождены после догорания")
  })
})

// ---------------------------------------------------------------------------
// P2-8: журнал действий не растёт бесконечно
// ---------------------------------------------------------------------------

describe("c16 · P2-8: обрезка журнала agent/actions/<chatId>.json", () => {
  it("завершённые записи теряют args (остаются paths + argsHash), старые удаляются", () => {
    const chatId = "c16journal"
    for (let i = 0; i < 30; i++) {
      expect(beginToolAction(chatId, "run-1", `call-${i}`, "fs__write_file", { path: `/repo/file${i}.ts`, content: "СИМВОЛЫ_СОДЕРЖИМОГО_".repeat(200) })).toBe(true)
      finishToolAction(chatId, "run-1", `call-${i}`, "completed")
    }
    const file = path.join(process.env.MCP_HUB_HOME!, "agent", "actions", `${chatId}.json`)
    const entries = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ status: string; args?: unknown; paths?: string[]; verification?: { evidence: string } }>
    const completed = entries.filter(e => e.status === "completed")
    expect(completed.length).toBeGreaterThan(0)
    expect(completed.length).toBeLessThanOrEqual(25)
    for (const entry of completed) {
      expect(entry.args).toBeUndefined() // полные содержимые файлов больше не хранятся
      expect((entry.paths ?? []).length).toBeGreaterThan(0)
    }
    // Последняя запись survives: пути видны для отладки.
    expect(completed.some(e => (e.paths ?? []).includes("/repo/file29.ts"))).toBe(true)
    // Прерванная запись хранится ЦЕЛИКОМ (модели нужен args для проверки),
    // но evidence подтверждения капится.
    expect(beginToolAction(chatId, "run-2", "call-unc", "fs__write_file", { path: "/repo/uncertain.ts", content: "данные" })).toBe(true)
    finishToolAction(chatId, "run-2", "call-unc", "uncertain")
    resolveToolAction(chatId, "run-2", "call-unc", "completed", "ДОКАЗАТЕЛЬСТВО_".repeat(500))
    const after = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ status: string; args?: unknown; verification?: { evidence: string } }>
    const resolved = after.find(e => e.status === "completed" && e.verification)
    expect(resolved?.verification!.evidence.length).toBeLessThanOrEqual(2002)
  })
})

// ---------------------------------------------------------------------------
// P2-9: скобочный сканер не даёт ложных срабатываний на JSX/регэкспах
// ---------------------------------------------------------------------------

describe("c16 · P2-9: postPatchSyntaxNotes", () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "c16-syntax-")) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it("апостроф в JSX-тексте больше не «открывает строку» (валидный tsx — без замечаний)", async () => {
    fs.writeFileSync(path.join(dir, "page.tsx"), `export function Page() {\n  const items = [1, 2]\n  return (\n    <div className="wrap">\n      <span>Don't panic — всё в порядке</span>\n      {items.map(i => <b key={i}>{i}</b>)}\n    </div>\n  )\n}\n`)
    const note = await postPatchSyntaxNotes(dir, ["page.tsx"])
    expect(note).not.toMatch(/дисбаланс|проблем/)
  })

  it("скобка внутри regex-литерала не считается кодовой", async () => {
    fs.writeFileSync(path.join(dir, "re.ts"), `const brace = /\\{/g\nconst closer = /\\}/g\nexport function f(a: Record<string, number>) {\n  return Object.keys(a).length\n}\n`)
    const note = await postPatchSyntaxNotes(dir, ["re.ts"])
    expect(note).not.toMatch(/дисбаланс|проблем/)
  })

  it("реальная незакрытая скобка по-прежнему ловится", async () => {
    fs.writeFileSync(path.join(dir, "bad.ts"), `export function f() {\n  return [1, 2\n`)
    const note = await postPatchSyntaxNotes(dir, ["bad.ts"])
    expect(note).toMatch(/bad\.ts:\d+/)
  })

  it("фоллбэк-сканер: regex-литералы вырезаются, деление остаётся кодом", () => {
    // /\{/g — регэксп (после «=»), { внутри него не кодовая.
    expect(bracketScan(stripStringsAndComments("const re = /\\{/g\nif (a) { b() }\n"))).toBeUndefined()
    // a / b / c — деление (после идентификатора), слэши остаются кодом —
    // баланса не ломают, но и не съедают следующий код.
    expect(bracketScan(stripStringsAndComments("const x = a / b / c\nfunction f() { return 1 }\n"))).toBeUndefined()
    // looksLikeJsx — консервативная проверка разметки.
    expect(looksLikeJsx("return <div>текст</div>")).toBe(true)
    expect(looksLikeJsx("const a = 1 < 2")).toBe(false)
  })
})
})

describe("из tz13-c17-audit-fixes", () => {// ---------------------------------------------------------------------------
// Общая инфраструктура (по образцу tz13-c16-audit-fixes.test.ts)
// ---------------------------------------------------------------------------

interface Scripted { text?: string; toolCalls?: ToolCall[]; fail?: Error }

function mkClient(script: Scripted[]) { return scriptedClient(script, { provider: PRICED_PROVIDER }) }

function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults, { evictSnapshots: true }) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }

function setup(settings: Partial<AgentProjectSettings>, taskText = "сделай задачу наилучшим образом") {
  const { chat, dir } = createTestChat({ prefix: "agent-c17-", settings: { confirmMode: "auto", ...settings } as AgentProjectSettings, userText: taskText })
  return { chat, dir }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

// ---------------------------------------------------------------------------
// D-11 (P2): общий потолок текстовых вложений
// ---------------------------------------------------------------------------

describe("c17 · D-11 (P2): MAX_TOTAL_ATTACHMENT_CHARS", () => {
  it("гигантский текстовый файл усекается, ход не падает от 413", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const dir = uploadsDir(chat.id)
    fs.mkdirSync(dir, { recursive: true })
    const huge = "строка данных\n".repeat(40_000) // ~560k символов > 400k
    fs.writeFileSync(path.join(dir, "big.log"), huge, "utf8")
    const stored = getChat(chat.id)!
    stored.messages = stored.messages.filter(m => m.role !== "user")
    stored.messages.push({ role: "user", text: "разбери лог", attachments: [{ name: "big.log", kind: "text", displayName: "big.log", mime: "text/plain", bytes: huge.length }], at: Date.now() })
    persistChatToDisk(stored)
    // Аудит тестов ARCH4 (§4): детерминированность. Прежде тест проходил
    // ТОЛЬКО верхом на калибровочных сэмплах сестер-тестов файла (они
    // проливались на диск за реальные ~10 с дебаунса, что маскировалось
    // 16-секундным 429-тестом): усечённое вложение — честные ~148 тыс.
    // токенов — в окно 100k не помещается НИКОГДА. Контракт теста —
    // усечение по MAX_TOTAL_ATTACHMENT_CHARS и живучесть хода — проверяем
    // на широком окне (600k), без межтестовых зависимостей и фейковых
    // калибровочных соотношений.
    const wideClient = mkClient([{ text: "готово" }])
    ;(wideClient.provider as { capabilities: { maxContextTokens: number } }).capabilities.maxContextTokens = 600_000
    const wideLease = mkLease(wideClient, 600_000)
    const { svc: wideSvc, client } = { svc: createTestSessionService({
      host: mkHost({ [READ_TOOL.name]: okResult() }) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => wideLease,
    }), client: wideClient }
    const svc = wideSvc
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const userMsg = client.calls[0].find(m => m.role === "user")!
    expect(userMsg.content).toContain("[файл усечён: показано")
    expect(userMsg.content.length).toBeLessThan(huge.length)
    expect(MAX_TOTAL_ATTACHMENT_CHARS).toBe(400_000)
  })
})
})

describe("из tz13-c7-audit-fixes", () => {let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c7-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("Ревизия c8 (N-02, хвост): baseline/дифф/откат для относительных путей вне ALS-контекста", () => {
  // Сценарий аудита: apply_patch правит <projectDir>/a.ts, а captureBaseline/
  // currentDiff/restoreBaseline вызываются из session.ts ВНЕ browserPanelContext.
  // run — absPath им не виден, и раньше они резолвили «a.ts» от process.cwd().
  // Фикc c8: (1) session.ts навешивает контекст панели на эти вызовы;
  // (2) SnapshotStore помнит absPath снятия — откат из UI (вообще без контекста)
  // находит правильный файл.
  let sandboxBase: string
  let prevCacheDir: string | undefined
  beforeEach(() => {
    sandboxBase = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c8-"))
    prevCacheDir = process.env.MCP_HUB_CACHE_DIR
    process.env.MCP_HUB_CACHE_DIR = path.join(sandboxBase, "cache")
  })
  afterEach(() => {
    if (prevCacheDir === undefined) delete process.env.MCP_HUB_CACHE_DIR
    else process.env.MCP_HUB_CACHE_DIR = prevCacheDir
    fs.rmSync(sandboxBase, { recursive: true, force: true })
  })

  it("SnapshotStore помнит absPath снятия: дифф и откат с чужой базой находят правильный файл", async () => {
    const { SnapshotStore } = await import("../lib/mcp-hub/delegate/snapshot-store")
    const proj = path.join(sandboxBase, "proj")
    const wrongBase = path.join(sandboxBase, "wrong")
    fs.mkdirSync(proj, { recursive: true })
    fs.mkdirSync(wrongBase, { recursive: true })
    fs.writeFileSync(path.join(proj, "a.ts"), "one\n")
    const store = new SnapshotStore()
    const taskId = "c8_snap_1"
    // Снапшот снят с ПРАВИЛЬНОГО абсолютного пути (контекст панели в session.ts).
    const captured = store.capture(taskId, "a.ts", path.join(proj, "a.ts"))
    expect(captured.local).toBe(true)
    expect(captured.existedBefore).toBe(true)
    // Патч применился в проекте.
    fs.writeFileSync(path.join(proj, "a.ts"), "two\n")
    // Дифф вызван с НЕПРАВИЛЬНОЙ базой (процесс без контекста проекта):
    // читается всё равно правильный файл, отпечаток ставится на него же.
    const diff = store.diffAgainstBaseline(taskId, "a.ts", path.join(wrongBase, "a.ts"))
    expect(diff?.hunks.length).toBeGreaterThan(0)
    expect(diff?.hunks.some(h => (h.before ?? "").includes("one"))).toBe(true)
    expect(diff?.hunks.some(h => (h.after ?? "").includes("two"))).toBe(true)
    // Откат вообще без пути (UI-кнопка: resolveLocalFilePath вернул null).
    expect(store.restore(taskId, "a.ts", null)).toBe("restored")
    expect(fs.readFileSync(path.join(proj, "a.ts"), "utf8")).toBe("one\n")
  })

  it("откат созданного apply_patch файла (existedBefore=false) удаляет его по сохранённому absPath", async () => {
    const { SnapshotStore } = await import("../lib/mcp-hub/delegate/snapshot-store")
    const proj = path.join(sandboxBase, "proj2")
    fs.mkdirSync(proj, { recursive: true })
    const store = new SnapshotStore()
    const taskId = "c8_snap_2"
    // Файла ещё нет: снапшот фиксирует «правка создаёт файл, откат = удаление».
    const captured = store.capture(taskId, "new.ts", path.join(proj, "new.ts"))
    expect(captured.local).toBe(true)
    expect(captured.existedBefore).toBe(false)
    // *** Add File: new.ts — файл появился в проекте.
    fs.writeFileSync(path.join(proj, "new.ts"), "created\n")
    // Откат из контекста без каталога проекта — удаляет ПРАВИЛЬНЫЙ файл.
    expect(store.restore(taskId, "new.ts", null)).toBe("restored")
    expect(fs.existsSync(path.join(proj, "new.ts"))).toBe(false)
  })
})
})
