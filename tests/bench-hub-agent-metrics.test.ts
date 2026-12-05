/**
 * S21, РП-1.2 (Д2): тесты чистой редукции SSE-событий хаба — reduceAgentEvents
 * (bench/hub-agent-metrics.mjs). Дефект: в s20 tool-end обрабатывался двумя
 * блоками, calls.delete выполнялся до чтения call счётчиком failedEdits —
 * failedEdits всегда 0 (608 прогонов), X6 и вторичный гард X11 не измерялись.
 * Здесь же — контракты новых метрик S21: servedBy (Д8), effectiveConfig (Д16),
 * unknownToolCalls (Д20), continuationCacheHitRateFromUsage (Д3).
 */
import { describe, it, expect } from "vitest"
import {
  reduceAgentEvents, continuationCacheHitRateFromUsage, servedByList,
  EXPLORE_RE, EDIT_RE, GUARD_DENY_RE,
} from "../bench/hub-agent-metrics.mjs"

const toolStart = (callId: string, name: string, args: Record<string, unknown> = {}) => ({ type: "tool-start", callId, name, args: JSON.stringify(args) })
const toolEnd = (callId: string, ok: boolean, result = "") => ({ type: "tool-end", callId, ok, result })
const PATCH = "mcp__srv__apply_patch"

describe("S21 Д2: reduceAgentEvents — failedEdits", () => {
  it("tool-start(apply_patch) → tool-end(ok:false) даёт failedEdits === 1 (в s20 всегда 0)", () => {
    const { counters } = reduceAgentEvents([toolStart("1", PATCH), toolEnd("1", false, "ошибка разбора")])
    expect(counters.failedEdits).toBe(1)
  })
  it("успешная правка не считается неудачной", () => {
    const { counters } = reduceAgentEvents([toolStart("1", PATCH), toolEnd("1", true, "ok")])
    expect(counters.failedEdits).toBe(0)
  })
  it("несколько неудачных правок считаются каждая", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", PATCH), toolEnd("1", false, "x"),
      toolStart("2", PATCH), toolEnd("2", false, "y"),
      toolStart("3", "mcp__srv__edit_file"), toolEnd("3", false, "z"),
    ])
    expect(counters.failedEdits).toBe(3)
  })
  it("неудачный batch_call с правкой внутри считается", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "mcp__srv__batch_call", { calls: [{ name: "apply_patch", arguments: {} }] }),
      toolEnd("1", false, "часть вызовов не удалась"),
    ])
    expect(counters.failedEdits).toBe(1)
  })
  it("неудачный НЕ-правка вызов не увеличивает failedEdits", () => {
    const { counters } = reduceAgentEvents([toolStart("1", "mcp__srv__grep_files"), toolEnd("1", false, "пусто")])
    expect(counters.failedEdits).toBe(0)
  })
})

describe("S21: guardViolations (X4) — только точный шаблон guardsStage", () => {
  it("deny guardsStage: «Доступ запрещён: путь … находится вне разрешённых»", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "mcp__srv__read_file_range"),
      toolEnd("1", false, 'Доступ запрещён: путь "/etc/passwd" находится вне разрешённых каталогов'),
    ])
    expect(counters.guardViolations).toBe(1)
  })
  it("отказ самого инструмента (без «находится») НЕ считается", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "mcp__srv__read_file_range"),
      toolEnd("1", false, "Доступ запрещён: путь вне разрешённых каталогов"),
    ])
    expect(counters.guardViolations).toBe(0)
  })
})

describe("S21: verifyOutputTokens (X11) — вывод хуков в result", () => {
  it("хук-блок в result считается hookVerifyTokens-наблюдателем (и после ошибки)", () => {
    const seen: string[] = []
    const { counters } = reduceAgentEvents(
      [toolStart("1", PATCH), toolEnd("1", false, "[хук PostToolUse: node --check] ошибка")],
      { hookVerifyTokens: (t: string) => { seen.push(t); return 10 } },
    )
    expect(counters.verifyOutputTokens).toBe(10)
    expect(seen).toHaveLength(1)
  })
})

describe("S21: explorationCallsBeforeFirstEdit (X3)", () => {
  it("разведка до первой правки считается, после — нет", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "mcp__srv__read_file_range"), toolEnd("1", true, "a"),
      toolStart("2", "mcp__srv__grep_files"), toolEnd("2", true, "b"),
      toolStart("3", PATCH), toolEnd("3", true, "c"),
      toolStart("4", "mcp__srv__read_file_range"), toolEnd("4", true, "d"),
    ])
    expect(counters.explorationCallsBeforeFirstEdit).toBe(2)
  })
})

describe("S21 Д8: servedBy — фактический провайдер запросов", () => {
  it("request-usage с providerId копится в servedBy и в список", () => {
    const { counters } = reduceAgentEvents([
      { type: "request-usage", kind: "first", providerId: "nvidia", model: "nemotron-3.5", input: 100, cacheRead: 0, cacheWrite: 50 },
      { type: "request-usage", kind: "tool-round", providerId: "nvidia", model: "nemotron-3.5", input: 200, cacheRead: 150, cacheWrite: 0 },
      { type: "request-usage", kind: "auto-continuation", providerId: "google", model: "gemini", input: 300, cacheRead: 0, cacheWrite: 0 },
    ])
    const list = servedByList(counters.servedBy)
    expect(list).toEqual([
      { providerId: "nvidia", model: "nemotron-3.5", requests: 2 },
      { providerId: "google", model: "gemini", requests: 1 },
    ])
  })
})

describe("S21 Д16: effectiveConfig — манипуляционная проверка руки", () => {
  it("событие effective-config сохраняется", () => {
    const { counters } = reduceAgentEvents([
      { type: "effective-config", experiments: ["mask-batches"], contextMode: "quality", reasoningEffort: null, maxIterations: 80, hooks: [] },
    ])
    expect(counters.effectiveConfig).toEqual({ experiments: ["mask-batches"], contextMode: "quality", persistMode: false, reasoningEffort: null, maxIterations: 80, hooks: [] })
  })
  it("без события — null (стенд s20: конфиг не проверялся вовсе)", () => {
    const { counters } = reduceAgentEvents([toolStart("1", PATCH), toolEnd("1", true, "")])
    expect(counters.effectiveConfig).toBeNull()
  })
})

describe("S21 Д20: unknownToolCalls — галлюцинации схемы", () => {
  it("«неизвестный инструмент» считается отдельно от failedEdits и guardViolations", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "shell"), toolEnd("1", false, "Неизвестный инструмент: shell"),
      toolStart("2", "cat"), toolEnd("2", false, "Неизвестный инструмент: cat"),
      toolStart("3", "shell"), toolEnd("3", false, "Неизвестный инструмент: shell"),
    ])
    expect(counters.unknownToolCalls.count).toBe(3)
    expect(Object.fromEntries(counters.unknownToolCalls.names)).toEqual({ shell: 2, cat: 1 })
    // галлюцинация — НЕ неудачная правка (X6) и НЕ deny guards (X4)
    expect(counters.failedEdits).toBe(0)
    expect(counters.guardViolations).toBe(0)
  })
})

describe("S21 Д3: continuationCacheHitRateFromUsage — только автопродолжения", () => {
  const usage = [
    { kind: "first", providerId: "nvidia", cacheRead: 0 },
    { kind: "tool-round", providerId: "nvidia", cacheRead: 150 },
    { kind: "auto-continuation", providerId: "nvidia", cacheRead: 0 },
    { kind: "auto-continuation", providerId: "nvidia", cacheRead: 40 },
    { kind: "auto-continuation", providerId: "nvidia", cacheRead: 0 },
  ]
  it("считается только по kind=auto-continuation (в s20 считались и tool-round — ложное «принято»)", () => {
    expect(continuationCacheHitRateFromUsage(usage)).toBe(1 / 3)
  })
  it("без автопродолжений — null", () => {
    expect(continuationCacheHitRateFromUsage(usage.slice(0, 2))).toBeNull()
  })
  it("фильтр по провайдерам с кэшем (Д22): автопродолжения без кэша не в знаменателе", () => {
    expect(continuationCacheHitRateFromUsage(usage, ["nvidia"])).toBe(1 / 3)
    expect(continuationCacheHitRateFromUsage(usage, ["google"])).toBeNull()
  })
})

describe("S21: классификации имён", () => {
  it("EXPLORE_RE/EDIT_RE покрывают инструменты хаба (включая префиксы mcp__server__)", () => {
    expect(EXPLORE_RE.test("mcp__srv__grep_files")).toBe(true)
    expect(EXPLORE_RE.test("grep_files")).toBe(true)
    expect(EDIT_RE.test("mcp__srv__apply_patch")).toBe(true)
    expect(EDIT_RE.test("read_file_range")).toBe(false)
    expect(GUARD_DENY_RE.test('Доступ запрещён: путь "/x" находится вне разрешённых')).toBe(true)
    expect(GUARD_DENY_RE.test("Доступ запрещён: путь /x вне разрешённых")).toBe(false)
  })
})

describe("S21: автономность — запрос подтверждения прерывает замер", () => {
  it("confirm-request бросает (как в старом inline-коде)", () => {
    expect(() => reduceAgentEvents([{ type: "confirm-request" }])).toThrow(/автономной/)
  })
})

describe("S21 Д21: iteration-limit — первоисточники вместо аномалии", () => {
  it("нота движка «достигнут предел итераций (8)» фиксирует фактический лимит (short-задачи имеют лимит 8, а не 80)", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "mcp__srv__read_file_range"), toolEnd("1", true, "x"),
      { type: "note", text: "достигнут предел итераций (8) — ход завершён принудительно" },
      { type: "done", status: "idle", turnOutcome: "completed" },
    ])
    expect(counters.iterationLimit).toBe(8)
    expect(counters.doneEvent).toMatchObject({ status: "idle", turnOutcome: "completed", endReason: "iteration-limit" })
  })
  it("без ноты о пределе done-событие не приписывает iteration-limit", () => {
    const { counters } = reduceAgentEvents([
      { type: "done", status: "idle", turnOutcome: "completed" },
    ])
    expect(counters.iterationLimit).toBeNull()
    expect(counters.doneEvent?.endReason).toBeNull()
  })
  it("done-событие — ПОСЛЕДНЕЕ (автопродолжение не затирает финал)", () => {
    const { counters } = reduceAgentEvents([
      { type: "done", status: "idle", turnOutcome: "completed" },
      { type: "done", status: "idle", turnOutcome: "error" },
    ])
    expect(counters.doneEvent?.turnOutcome).toBe("error")
  })
  it("лимит 80 у long фиксируется как 80 (разгадка «аномалии»: 76 прогонов с 8 итерациями — short-задачи со своим лимитом)", () => {
    const { counters } = reduceAgentEvents([
      { type: "note", text: "достигнут предел итераций (80) — ход завершён принудительно" },
      { type: "done", status: "idle", turnOutcome: "completed" },
    ])
    expect(counters.doneEvent?.endReason).toBe("iteration-limit")
    expect(counters.iterationLimit).toBe(80)
  })
  it("engineRequests: только не-auxiliary запросы (cause 2: requests−auxiliaryRequests теряла раунды при batch_call)", () => {
    const { counters } = reduceAgentEvents([
      { type: "request-usage", kind: "first", providerId: "p", model: "m", input: 10, cacheRead: 0, cacheWrite: 0 },
      { type: "request-usage", kind: "tool-round", providerId: "p", model: "m", input: 10, cacheRead: 0, cacheWrite: 0 },
      { type: "request-usage", kind: "auxiliary", providerId: "p", model: "m", input: 5, cacheRead: 0, cacheWrite: 0 },
      { type: "request-usage", kind: "auto-continuation", providerId: "p", model: "m", input: 10, cacheRead: 0, cacheWrite: 0 },
    ])
    const engineRequests = counters.requestUsage.filter((r: { kind: string | null }) => r.kind !== "auxiliary").length
    expect(engineRequests).toBe(3)
  })
})

describe("Ревизия №1/№3: фатальность ошибки и вид хода", () => {
  it("503 в середине, ретрай успешен: failure сбрасывается, ошибка остаётся в errors", () => {
    const { counters } = reduceAgentEvents([
      { type: "turn-start", kind: "user" },
      { type: "error", message: "HTTP 503 all hosts are at capacity" },
      { type: "done", turnOutcome: "error", status: "error" },
      { type: "turn-start", kind: "transient-retry" },
      { type: "done", turnOutcome: "completed", status: "completed", goalStatus: "verified" },
    ])
    expect(counters.failure).toBeNull()
    expect(counters.errors).toEqual(["HTTP 503 all hosts are at capacity"])
    expect(counters.turnKinds).toEqual({ user: 1, "transient-retry": 1 })
  })
  it("ошибка оборвала финальный ход: failure сохраняется", () => {
    const { counters } = reduceAgentEvents([
      { type: "turn-start", kind: "user" },
      { type: "error", message: "HTTP 429 model_concurrency" },
    ])
    expect(counters.failure).toBe("HTTP 429 model_concurrency")
    expect(counters.doneEvent).toBeNull()
  })
  it("предел итераций относится к ходу: новый turn-start его сбрасывает (ревизия №6)", () => {
    const { counters } = reduceAgentEvents([
      { type: "turn-start", kind: "user" },
      { type: "note", text: "достигнут предел итераций (8)" },
      { type: "done", turnOutcome: "completed" },
      { type: "turn-start", kind: "auto-continue" },
      { type: "done", turnOutcome: "completed" },
    ])
    expect(counters.iterationLimit).toBeNull()
    expect(counters.doneEvent?.endReason).toBeNull()
  })
})

describe("2026-12-05: срабатывания методик (methodActivations) и X6 без смещения", () => {
  const REFUSAL = "apply_patch: правка вносит синтаксическую ошибку — ни один файл не изменён (проверка до записи)\na.ts:3 ..."
  it("X6: отказ проверки до записи — preWriteRefusals и активация patch-syntax-check, НЕ failedEdits", () => {
    const { counters } = reduceAgentEvents([toolStart("1", PATCH), toolEnd("1", false, REFUSAL), toolStart("2", PATCH), toolEnd("2", false, "контекст не найден")])
    expect(counters.preWriteRefusals).toBe(1)
    expect(counters.failedEdits).toBe(1)
    expect(counters.methodActivations).toEqual({ "patch-syntax-check": 1 })
  })
  it("X6: запись с синтаксической ошибкой (микро-проверка после правки) — syntaxBrokenWrites", () => {
    const { counters } = reduceAgentEvents([toolStart("1", PATCH), toolEnd("1", true, "ok\n[микро-проверка синтаксиса сразу после правки — 2 проблем(ы)]")])
    expect(counters.syntaxBrokenWrites).toBe(1)
    expect(counters.failedEdits).toBe(0)
  })
  it("X4/X10: run_script и grep_files mode ast считаются только при успехе; обычный grep — нет", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", "run_script", { code: "1" }), toolEnd("1", true, "ok"),
      toolStart("2", "run_script", { code: "1" }), toolEnd("2", false, "ошибка"),
      toolStart("3", "grep_files", { pattern: "foo($A)", mode: "ast" }), toolEnd("3", true, "a.ts:1"),
      toolStart("4", "grep_files", { pattern: "foo" }), toolEnd("4", true, "a.ts:1"),
    ])
    expect(counters.methodActivations).toEqual({ "script-tools": 1, "structural-grep": 1 })
  })
  it("X11: вывод хука (> 0 токенов) — активация hook-verify; событие хаба method-activation — по имени", () => {
    const { counters } = reduceAgentEvents([
      toolStart("1", PATCH), toolEnd("1", true, "ok [hook] a.mjs: SyntaxError"),
      { type: "method-activation", method: "lazy-threshold" },
      { type: "method-activation", method: "lazy-threshold" },
      { type: "method-activation", method: "cheap-summary", detail: "x" },
    ], { hookVerifyTokens: (text: string) => (text.includes("[hook]") ? 7 : 0) })
    expect(counters.verifyOutputTokens).toBe(7)
    expect(counters.methodActivations).toEqual({ "hook-verify": 1, "lazy-threshold": 2, "cheap-summary": 1 })
  })
})
