/**
 * [session]/[unit] Жизнь цели МЕЖДУ ходами: авто-пинок простаивающего чата, классификация исходов автопродолжения, терминальный blocked, ретрай после 429, детектор стагнации, цель не затирается пинком, индекс планировщика, потолки пинков и серий сбоев, транзакция ChatRepository.
 *
 * ARCH5 §4.2: поддомен бывшего набора `agent-goal-lifecycle` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, it, expect, vi, afterAll } from "vitest"
import { type ChatMessage, type ToolCall, type ToolDef, type WorkerLLMClient, ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { type AgentEvent, type EndpointLease, AgentSessionService, MAX_PERSIST_KICKS, pushAutoKickUser, isTransientPersistError, terminalPersistOutcome, MAX_PERSIST_STAGNANT_KICKS, MAX_PERSIST_CONSECUTIVE_FAILURES } from "@/lib/mcp-hub/agent/session"
import { appendMessage, getChat, persistChatToDisk, setChatPersistMode } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { createTestSessionService, createTestStand } from "./helpers/session-harness"
import { currentContextState } from "@/lib/mcp-hub/agent/context-state"
import { protectedContext } from "@/lib/mcp-hub/agent/protected-context"
import { chatRepository } from "@/lib/mcp-hub/agent/core/chat-repository"
import { closeCodeIndexes } from "@/lib/mcp-hub/code-index/service"
import { PRICED_PROVIDER, collectEvents, fakeHost, mkCompletion, mkLease, okResult, recordingHost, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"


describe("режим «Добиваться окончания»", () => {/**
 * Режим «Добиваться окончания» (persistMode) на моках движка:
 * - финальный текст → проверка «Ты всё сделал?» → «yes» завершает ход;
 * - содержательный ответ на проверку накапливается, ход продолжается;
 * - «yes» БЕЗ реальной работы не подтверждает завершение НИКОГДА — повторы
 *   ограничены (аудит тестов ARCH4: прежний «повторный yes принимается» —
 *   неправильный контракт);
 * - текстовый ответ с работой завершается без записи файла; реальная
 *   правка завершается с проверкой (перечитыванием);
 * - «yes» при незакрытых задачах трекера не принимается (лимита проверок нет);
 * - ask_user отвечается автоматически «Реши сама…», ход не приостанавливается;
 * - без persistMode ask_user честно ждёт человека (контрольный сценарий);
 * - persistMode действует и в режиме плана (режимы независимы).
 */


type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }


function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }


/** ТЗ V39-01: каталог проекта текущего теста — пути записей и навигации
 *  указывают ВНУТРЬ него, а мок записи действительно пишет на диск (приёмка
 *  судит квитанции эффекта и состояние диска, а не ответ инструмента). */
let PROJ = ""

function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults, { writeToProject: true }) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }

function setup(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean; plan?: boolean }) {
  const { project, chat, dir } = createTestChat({ prefix: "agent-persist-", settings, flags: { persist: opts?.persist, plan: opts?.plan } })
  PROJ = dir
  return { project, chat }
}

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult> = {}) {
  return createTestStand({ client: mkClient(script), host: mkHost(hostResults), listTools: () => [READ_TOOL], leaseEach: mkLease })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 3_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

describe("persistMode: авто-пинок простаивающего чата", () => {
  it("длинные серии отписок обрываются эскалацией после 3 без работы (ТЗ-5 S3)", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    // Раньше проверки были безлимитны (12 разных отписок подряд доживали до
    // «yes») — по аудиту S3 это выжигало maxIterations и бюджет. Теперь третья
    // отписка без рабочего вызова останавливает ход (замены в моке нет).
    let call = 0
    const dynamicClient: WorkerLLMClient & { calls: ChatMessage[][] } = {
      calls: [],
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete(opts) {
        dynamicClient.calls.push(opts.messages.map((m) => ({ ...m })))
        call++
        const text = call <= 12 ? `Вот как продолжить: шаг ${call} из 12` : "yes"
        return mkCompletion({ text })
      },
      async probe() {
        return { ttftMs: 1, genMs: 1, outputTokens: 1 }
      },
    }
    const host = mkHost({})
    const svc = createTestSessionService({ host, listTools: () => [READ_TOOL], acquire: () => mkLease(dynamicClient) })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    // Три финальных ответа без работы (счётчик считает и стартовый) — на
    // четвёртый запрос ход уже не идёт: эскалация сработала после третьего.
    expect(dynamicClient.calls.length).toBe(3)
    expect(events.some(e => e.type === "note" && /без вызова инструментов|зациклилась/.test(e.text))).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    expect(svc.isRunning(chat.id)).toBe(false)
  })

  it("maybePersistKick не пинает: без persistMode, при satisfied, на пустом чате и при блокировке", async () => {
    const { svc } = mkService([{ text: "yes" }])

    // Без persistMode.
    const { chat: c1 } = setup({ confirmMode: "auto" })
    appendMessage(c1.id, { role: "user", text: "привет", at: Date.now() })
    appendMessage(c1.id, { role: "assistant", text: "ответ", at: Date.now() })
    expect(svc.maybePersistKick(c1.id)).toBe(false)

    // persistSatisfied уже стоит.
    const { chat: c2 } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(c2.id, { role: "user", text: "привет", at: Date.now() })
    appendMessage(c2.id, { role: "assistant", text: "ответ", at: Date.now() })
    const s2 = getChat(c2.id)!
    setLegacyGoal(s2, { persistSatisfied: true })
    persistChatToDisk(s2)
    expect(svc.maybePersistKick(c2.id)).toBe(false)

    // Пустой чат без единого сообщения пользователя.
    const { chat: c3 } = setup({ confirmMode: "auto" }, { persist: true })
    expect(svc.maybePersistKick(c3.id)).toBe(false)

    // An explicit task block, rather than the number of previous turns, prevents a kick.
    const { chat: c4 } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(c4.id, { role: "user", text: "привет", at: Date.now() })
    appendMessage(c4.id, { role: "assistant", text: "ответ", at: Date.now() })
    const s4 = getChat(c4.id)!
    setLegacyGoal(s4, { persistKicks: MAX_PERSIST_KICKS })
    setLegacyGoal(s4, { continuation: { status: "blocked", reason: "Needs user input", nextAt: 0, failures: 0 } })
    persistChatToDisk(s4)
    expect(svc.maybePersistKick(c4.id)).toBe(false)
  })

  it("«yes» на пинок без работы НИКОГДА не подтверждает завершение; повторы ограничены (аудит тестов ARCH4)", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    appendMessage(chat.id, { role: "assistant", text: "Вот как продолжить: …", at: Date.now() })
    // Ход от пинка: сколько бы «yes» модель ни отвечала, без требуемых
    // доказательств (реальной работы) состояние НЕ становится
    // подтверждённым. Прежний контракт «повторный yes = двойное
    // подтверждение» ошибочен: число повторов ограничено, серия «yes»
    // обрывается эскалацией и терминальной блокировкой.
    const { svc, client } = mkService([{ text: "yes" }])

    expect(svc.maybePersistKick(chat.id)).toBe(true)
    await collectUntilDone(svc, chat.id, 10_000)

    const saved = getChat(chat.id)!
    // Результат хода и сохранённое состояние, а не текст отповеди.
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
    expect(legacyGoal(saved).continuation?.status).toBe("blocked")
    expect(saved.runStatus).toBe("idle")
    // Повторы ограничены: серия оборвана задолго до потолка итераций.
    expect(client.calls.length).toBeLessThanOrEqual(6)
  })

  it("трекерные вызовы — не работа: «yes» после tasks__set/advance не подтверждает завершение (живой случай 13.08.2026)", async () => {
    // Модель «создала игру», не записав ни одного файла — только tasks__set +
    // tasks__advance, закрывшие её же список, — и «yes» сколько угодно раз
    // подряд. Подтверждение невозможно: трекер — мета-инструмент, реальной
    // работы нет.
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "напиши игру", at: Date.now() })
    const { svc, client } = mkService([
      {
        toolCalls: [
          { id: "t1", name: "tasks__set", arguments: { tasks: ["сделать всё"] } },
          { id: "t2", name: "tasks__advance", arguments: {} },
        ],
      },
      { text: "Игра создана! Всё готово." },
      // mkClient повторяет последний шаг: сколько угодно «yes» подряд.
      { text: "yes" },
    ])

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 10_000)

    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
    expect(legacyGoal(saved).continuation?.status).toBe("blocked")
    expect(saved.runStatus).toBe("idle")
    expect(client.calls.length).toBeLessThanOrEqual(8)
  })

  it("реальная правка завершается с проверкой: запись → перечитывание → «yes» принят", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "исправь a.ts", at: Date.now() })
    const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
    const client = mkClient([
      { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: `${PROJ}/a.ts`, content: "export const fixed = 2\n" } }] },
      // Проверка внесённой правки: модель перечитывает изменённый файл.
      { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: `${PROJ}/a.ts` } }] },
      { text: "Правка внесена и проверена чтением изменённого файла." },
      { text: "yes" },
    ])
    const svc = createTestSessionService({
      host: mkHost({
        fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false },
        fsx__read_file: { content: [{ type: "text", text: "export const fixed = 2" }], isError: false },
      }),
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: () => mkLease(client),
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 10_000)

    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
    expect(saved.runStatus).toBe("idle")
  })

  it("«yes» на пинок ПОСЛЕ реальной работы принимается сразу, без отповеди", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    appendMessage(chat.id, { role: "assistant", text: "Вот как продолжить: …", at: Date.now() })
    // Ход от пинка: модель сначала работает (вызов инструмента), потом «yes».
    const { svc, client } = mkService(
      [{ toolCalls: [{ id: "t1", name: "fsx__read_file", arguments: { path: "a.txt" } }] }, { text: "yes" }],
      { fsx__read_file: { content: [{ type: "text", text: "данные" }], isError: false } },
    )

    expect(svc.maybePersistKick(chat.id)).toBe(true)
    await collectUntilDone(svc, chat.id)

    // Два вызова: работа + «yes» — принят без отповеди (работа была).
    expect(client.calls.length).toBe(2)
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
  })
})
})

describe("из audit-c22-compaction", () => {/* ------------------------------- B-13 ----------------------------------- */

describe("B-13: pushAutoKickUser — чередование ролей", () => {
  it("после user вставляется assistant-placeholder перед пином", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "исходный запрос" }]
    const before = messages[0].content
    pushAutoKickUser(messages, "Твой ответ пришёл пустым.")
    const roles = messages.map(m => m.role)
    expect(roles).toEqual(["user", "assistant", "user"])
    expect(messages[1].economyAutoKick).toBe(true)
    expect(messages[2].economyAutoKick).toBe(true)
    // Исходное сообщение не мутировано.
    expect(messages[0].content).toBe(before)
  })
  it("после tool кладётся assistant-placeholder (ТЗ-АРХ-1 A-09)", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "тз" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "fs__read_file", arguments: {} }] },
      { role: "tool", content: "ок", toolCallId: "c", toolName: "fs__read_file" },
    ]
    pushAutoKickUser(messages, "продолжай")
    // ТЗ-АРХ-1 (§3.2.5, инвариант A-09): user/auto-kick после tool-результата
    // ОБЯЗАН идти через assistant-placeholder (tool → assistant → user) —
    // строгое чередование провайдеров сохранено, HTTP 400 исключены.
    expect(messages.map(m => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"])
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

/** Включает «Добиваться окончания» на живом объекте стора. */
function enablePersist(chatId: string) {
  const live = getChat(chatId)!
  live.persistMode = true
  persistChatToDisk(live)
  return live
}

// ---------------------------------------------------------------------------
// P0-1: классификация исходов (transient / terminal / потолок стагнации)
// ---------------------------------------------------------------------------

describe("c16 · P0-1: классификация исходов автопродолжения", () => {
  it("isTransientPersistError: 429/5xx/сеть — transient, прочее — нет", () => {
    expect(isTransientPersistError(new ProviderError("HTTP 429: rate limit", 429, 1))).toBe(true)
    expect(isTransientPersistError(new ProviderError("HTTP 503: unavailable", 503))).toBe(true)
    expect(isTransientPersistError(new Error("fetch failed"))).toBe(true)
    expect(isTransientPersistError(new Error("ECONNRESET socket hang up"))).toBe(true)
    expect(isTransientPersistError(new Error("модель вернула мусор"))).toBe(false)
    expect(isTransientPersistError(undefined)).toBe(false)
  })

  it("terminalPersistOutcome: ЕДИНАЯ таблица кодов причин (аудит тестов ARCH4 §3)", () => {
    // Раньше исходы были разбросаны по трём файлам (tz13-c16, c20, c22-rev2);
    // здесь сведены ВСЕ коды: budget, recovery, отмена (aborted — терминален
    // для continuation, но текста причины не требует), обычный финал и
    // текстовые причины. Дубли из code-index-audit-c20 и c22-rev2 удалены.
    const table: Array<{ outcome: Parameters<typeof terminalPersistOutcome>[0]; expect: string | null }> = [
      { outcome: { endReason: "budget" }, expect: "входных токенов" },
      { outcome: { endReason: "recovery-stuck" }, expect: "recovery-stuck" },
      { outcome: { endReason: "loop-guard" }, expect: "loop-guard" },
      { outcome: { endReason: "tool-fail-cap" }, expect: "серия проваленных вызовов" },
      { outcome: { endReason: "fatal-error" }, expect: "неисправимой ошибкой" },
      { outcome: { endReason: "persist-cap" }, expect: "бюджет проверок окончания" },
      { outcome: { endReason: "persist-stuck" }, expect: "зациклилась" },
      { outcome: { error: new Error("no-vision") }, expect: "картинки" },
      { outcome: { error: new Error("Все пулы выключены — работать некому") }, expect: "Все пулы выключены" },
      { outcome: { error: new Error("нет доступных LLM-эндпоинтов: проверьте пулы и ключи") }, expect: "пулы и ключи" },
      { outcome: { error: new Error("модель не поддерживает вызов инструментов") }, expect: "tool calling" },
      // Отмена пользователя: терминальна для continuation (не перезапускается
      // таймером), но текста-причины не требует — blocked ставится по endReason.
      { outcome: { endReason: "aborted" }, expect: null },
      // Обычный финал и прочие нетерминальные исходы — причины нет.
      { outcome: { endReason: "final" }, expect: null },
      { outcome: { endReason: "persist-satisfied" }, expect: null },
      { outcome: { endReason: "transient-error" }, expect: null },
      { outcome: {}, expect: null },
    ]
    for (const { outcome, expect: want } of table) {
      const got = terminalPersistOutcome(outcome)
      if (want === null) expect(got).toBeUndefined()
      else expect(got).toContain(want)
    }
    // transient-ошибки терминальными НЕ считаются — их ждёт ретрай без пинка.
    expect(terminalPersistOutcome({ error: new ProviderError("HTTP 429", 429, 1) })).toBeUndefined()
    expect(terminalPersistOutcome({ error: new Error("fetch failed") })).toBeUndefined()
  })

  it("потолок серии стагнации — константа аудита (5)", () => {
    expect(MAX_PERSIST_STAGNANT_KICKS).toBe(5)
  })
})

// ---------------------------------------------------------------------------
// P0-1: терминальный исход → blocked, таймер больше не перезапускает
// ---------------------------------------------------------------------------

describe("c16 · P0-1/P1-4: терминальный исход переводит continuation в blocked", () => {
  it("нет доступных эндпоинтов → blocked, maybePersistKick отказывает (в c15 — вечный цикл пинков)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    enablePersist(chat.id)
    const host = mkHostCapture({})
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: () => null,
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const after = getChat(chat.id)!
    expect(legacyGoal(after).continuation?.status).toBe("blocked")
    expect(legacyGoal(after).continuation?.reason).toMatch(/пулы и ключи|разрешите продолжение/)
    // Таймер продолжений больше не перезапускает заблокированный чат —
    // ни обычным путём, ни веткой afterError ( recovery-stuck лечится так же).
    expect(svc.maybePersistKick(chat.id)).toBe(false)
    expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(false)
  })

  it("серия одинаковых отписок без инструментов → ТЕРМИНАЛЬНЫЙ blocked (аудит c22 P1-3)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    enablePersist(chat.id)
    const client = mkClient([{ text: "не смог, тут сложнее чем я думал" }])
    const host = mkHostCapture({})
    const svc = createTestSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    // Аудит c22 (P1-3): стоп «модель зациклилась, замены в пуле нет» теперь
    // ТЕРМИНАЛЬНЫЙ (endReason persist-stuck → blocked). Раньше ход уходил в
    // waiting, и чат перезапускался 5–10-секундными пинками с новыми
    // счётчиками проб — до 40–80 полных LLM-вызовов вместо одной остановки.
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 20_000)
    const final = legacyGoal(getChat(chat.id)).continuation!
    expect(final.status).toBe("blocked")
    expect(final.reason).toMatch(/зациклилась|разрешите продолжение/)
    expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// P0-1: ретрай после transient-сбоя БЕЗ нового PERSIST_KICK + P1-5.3 planMode
// ---------------------------------------------------------------------------

describe("c16 · P0-1: ретрай после 429 не засоряет историю дублями пинка", () => {
  it("429 → continuation waiting + resumeAfterError; повтор без нового user-сообщения", async () => {
    const { chat } = setup({ poolMode: "worker" })
    enablePersist(chat.id)
    const failing = mkClient([{ fail: new ProviderError("HTTP 429: rate limit exceeded", 429, 1) }])
    const ok = mkClient([{ text: "продолжил с места остановки, готово" }])
    let lease: EndpointLease | null = mkLease(failing)
    const svc = createTestSessionService({
      host: mkHostCapture({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: () => lease,
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 20_000)
    const afterFail = getChat(chat.id)!
    expect(legacyGoal(afterFail).continuation?.status).toBe("waiting")
    // transient-флаг: следующий ход продолжится без нового PERSIST_KICK
    expect(legacyGoal(afterFail).continuation?.resumeAfterError).toBe(true)
    const userBefore = afterFail.messages.filter(m => m.role === "user").length

    lease = mkLease(ok)
    expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(true)
    await collectUntilDone(svc, chat.id, 20_000)

    const afterRetry = getChat(chat.id)!
    // Главный фикс: в историю НЕ дописан новый PERSIST_KICK — счётчик НАСТОЯЩИХ
    // user-сообщений не изменился, авто-пинков в чате нет (служебные заметки
    // хаба про ротацию пишутся как system-note и не считаются).
    expect(afterRetry.messages.filter(m => m.role === "user").length).toBe(userBefore)
    expect(afterRetry.messages.some(m => m.role === "user" && m.autoKick === true)).toBe(false)
    // Модель получила эфемерное указание продолжить с места остановки —
    // помеченное economyAutoKick (P0-2: целью пользователя НЕ является).
    expect(ok.calls.length).toBeGreaterThanOrEqual(1)
    const resumeNote = ok.calls[0].find(m => m.role === "user" && m.economyAutoKick === true)
    expect(resumeNote?.content).toMatch(/с места остановки|не запрос пользователя/)
  })

  it("P1-5.3: planMode + 429 → continuation создаётся (в c15 работа молча бросалась)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const live = getChat(chat.id)!
    live.persistMode = true
    live.planMode = true
    persistChatToDisk(live)
    const failing = mkClient([{ fail: new ProviderError("HTTP 429: rate limit exceeded", 429, 1) }])
    const svc = createTestSessionService({
      host: mkHostCapture({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: () => mkLease(failing),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 20_000)
    // Гейт (!planMode || transient) пропускает ретраебельную ошибку плана.
    const c = legacyGoal(getChat(chat.id)).continuation
    expect(c).toBeTruthy()
    expect(c!.status).toBe("waiting")
    expect(c!.resumeAfterError).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// P1-5: стагнация — все модели серии, прогресс по tasks__advance
// ---------------------------------------------------------------------------

describe("c16 · P1-5: детектор стагнации между ходами", () => {
  it("stagnant >= 3 → acquire получает СПИСОК исключённых моделей серии", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const live = enablePersist(chat.id)
    setLegacyGoal(live, { continuation: { status: "waiting", reason: "тест", nextAt: Date.now() + 60_000, failures: 0, stagnant: 3, stagnantModels: ["prov/m1"] } })
    persistChatToDisk(live)
    const excludes: Array<unknown> = []
    const client = mkClient([{ text: "готово" }])
    const svc = createTestSessionService({
      host: mkHostCapture({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: (_role, _tokens, _forced, opts) => { excludes.push(opts?.exclude); return mkLease(client) },
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // В c15 исключалась только ОДНА последняя модель — две слабые чередовались
    // вечно (A → B → A). Теперь acquire видит весь список серии.
    expect(excludes[0]).toEqual(["prov/m1"])
  })

  it("закрытие шага задач — реальный прогресс: stagnant сбрасывается в 0", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const live = enablePersist(chat.id)
    live.tasks = [{ text: "шаг первый", status: "in-progress", startedAt: Date.now() }]
    setLegacyGoal(live, { continuation: { status: "waiting", reason: "тест", nextAt: Date.now() + 60_000, failures: 0, stagnant: 2, progressKey: "старый-ключ" } })
    persistChatToDisk(live)
    const client = mkClient([
      { toolCalls: [{ id: "t1", name: "tasks__advance", arguments: {} }] },
      { text: "шаг закрыт, продолжаю" },
    ])
    const svc = createTestSessionService({
      host: mkHostCapture({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 20_000)
    const c = legacyGoal(getChat(chat.id)).continuation!
    // ТЗ-АРХ-1 (Столп 4, §3.10.2 — честный realProgress): ПУСТОЙ
    // tasks__advance сам по себе НЕ даёт realProgress (это мета-вызов без
    // fileDiff) — серия стагнации НЕ обнуляется. Прогросс = успешный
    // не-мета вызов ИЛИ реальная правка; закрытие шага без работы — не
    // продвижение (модель обязана реально работать и закрывать шаги).
    expect(c.stagnant).toBe(3)
    expect(c.stagnantModels).not.toEqual([])
  })
})

// ---------------------------------------------------------------------------
// P0-2: авто-пинки не выдают себя за задание пользователя
// ---------------------------------------------------------------------------

describe("c16 · P0-2: цель задачи не затирается авто-пинком", () => {
  it("currentContextState: «Цель:» берёт настоящее ТЗ, а не PERSIST_KICK", () => {
    const chat = {
      id: "c16goal",
      messages: [
        { role: "user", text: "Почини форму оплаты на странице /checkout", at: 1 },
        { role: "assistant", text: "работаю", at: 2 },
        { role: "user", text: "Работа ещё не подтверждена как завершённая. Сам реши, что осталось сделать…", at: 3, autoKick: true },
      ],
      tasks: [],
    } /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as never
    const state = currentContextState(chat, [], "/p", undefined, { stale: ["src/foo.ts (чтение в [msg:abc])] (foo.ts)"] })
    expect(state).toContain("Цель: Почини форму оплаты")
    expect(state).not.toContain("ещё не подтверждена")
  })

  it("protectedContext: гигантский пинок не защищается как currentUser", () => {
    const real: ChatMessage = { role: "user", content: "настоящее задание" }
    const kick: ChatMessage = { role: "user", content: "ПИНОК-ТЕКСТ-ПОВТОР ".repeat(4000), economyAutoKick: true }
    const idx = protectedContext([real, kick])
    expect(idx.has(0)).toBe(true)
    // В c15currentUser указывал на пинок: он защищался от компакции, а
    // настоящее задание отдавалось сжатию. Теперь пинок честно сжимаем.
    expect(idx.has(1)).toBe(false)
  })

  it("buildMessages: авто-пинок помечается economyAutoKick в запросе модели", async () => {
    const { chat } = setup({ poolMode: "worker" })
    appendMessage(chat.id, { role: "assistant", text: "частично готово", at: Date.now() - 1000, model: "prov/m1", endReason: "final" } /* contract-cast: частичный стенд аргумента appendMessage: заполнены только поля, которые читает сценарий */ as never)
    appendMessage(chat.id, { role: "user", text: "Работа ещё не подтверждена как завершённая. Продолжай.", at: Date.now(), autoKick: true })
    const client = mkClient([{ text: "готово" }])
    const svc = createTestSessionService({
      host: mkHostCapture({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const outgoing = client.calls[0]
    const kicked = outgoing.find(m => m.role === "user" && m.content.includes("ещё не подтверждена"))
    expect(kicked?.economyAutoKick).toBe(true)
    // Настоящее задание — без флага.
    const goal = outgoing.find(m => m.role === "user" && m.content.includes("сделай задачу"))
    expect(goal?.economyAutoKick).toBeUndefined()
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


function mkService(script: Scripted[], opts?: { tools?: ToolDef[]; toolResults?: Record<string, HostToolResult> }) {
  return createTestStand({ client: mkClient(script), host: mkHost(opts?.toolResults ?? { [READ_TOOL.name]: okResult() }), listTools: () => opts?.tools ?? [READ_TOOL], lease: (client) => mkLease(client) })
}

function setup(settings: Partial<AgentProjectSettings>, taskText = "сделай задачу наилучшим образом") {
  const { chat, dir } = createTestChat({ prefix: "agent-c17-", settings: { confirmMode: "auto", ...settings } as AgentProjectSettings, userText: taskText })
  return { chat, dir }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/**
 * Аудит тестов ARCH4 (§4): виртуальные часы для сценариев с ретраями.
 * Реальные ожидания backoff (abortableSleep в turn-recovery) заменяются
 * продвижением таймеров шагами; проверки роста паузы и целостности протокола
 * сохраняются. Использовать строго внутри vi.useFakeTimers().
 */
async function runWithVirtualClock<T>(promise: Promise<T>, stepMs = 500, maxVirtualMs = 300_000): Promise<T> {
  let elapsed = 0
  // Ранний reject ожидания (таймаут collectUntilDone) пробрасывается наружу.
  const observed = promise.then(value => ({ done: true as const, value }), error => ({ done: true as const, value: error as T, failed: true as const }))
  for (;;) {
    const winner = await Promise.race([
      observed,
      vi.advanceTimersByTimeAsync(stepMs).then(() => ({ done: false as const, value: undefined as T })),
    ])
    if (winner.done) {
      if ("failed" in winner) throw winner.value
      return winner.value
    }
    elapsed += stepMs
    if (elapsed > maxVirtualMs) throw new Error(`виртуальные часы: операция не завершилась за ${maxVirtualMs}мс виртуального времени`)
  }
}

const continuationIndexOf = (svc: AgentSessionService) =>
  (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { continuationIndex: Set<string> }).continuationIndex

// ---------------------------------------------------------------------------
// D-02 (P1): мгновенная регистрация continuation в индексе таймера
// ---------------------------------------------------------------------------

describe("c17 · D-02 (P1): continuationIndex пополняется немедленно", () => {
  it("finishRun: waiting-continuation сразу в in-memory индексе", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const { svc } = mkService([{ fail: new ProviderError("503 service unavailable", 503) }])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    expect(legacyGoal(getChat(chat.id)).continuation?.status).toBe("waiting")
    expect(continuationIndexOf(svc).has(chat.id)).toBe(true)
  })

  it("notifyContinuationScheduled: true для waiting, false без continuation", () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const { svc } = mkService([{ text: "ok" }])
    expect(svc.notifyContinuationScheduled(chat.id)).toBe(false)
    const stored = getChat(chat.id)!
    setLegacyGoal(stored, { continuation: { status: "waiting", reason: "тест", nextAt: Date.now() + 1000, failures: 0 } })
    persistChatToDisk(stored)
    expect(svc.notifyContinuationScheduled(chat.id)).toBe(true)
    expect(continuationIndexOf(svc).has(chat.id)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// D-03 (P1): потолки серий и экспоненциальный backoff
// ---------------------------------------------------------------------------

describe("c17 · D-03 (P1): потолки авто-пинков и серий сбоев", () => {
  it("MAX_PERSIST_KICKS: 11-й пинок не ставится, continuation → blocked", () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    appendMessage(chat.id, { role: "assistant", text: "предыдущий ответ", at: Date.now() })
    const { svc } = mkService([{ text: "yes" }])
    const stored = getChat(chat.id)!
    setLegacyGoal(stored, { persistKicks: MAX_PERSIST_KICKS })
    setLegacyGoal(stored, { continuation: { status: "waiting", reason: "работа", nextAt: Date.now(), failures: 0 } })
    persistChatToDisk(stored)
    expect(svc.maybePersistKick(chat.id)).toBe(false)
    const after = getChat(chat.id)!
    expect(legacyGoal(after).continuation?.status).toBe("blocked")
    expect(legacyGoal(after).continuation?.reason).toContain("предел авто-пинков")
  })

  it("серия failures >= 8 подряд → blocked вместо бесконечных ретраев", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    // 503: transient-сбой. acquire отдаёт лиз только на старте хода; попытки
    // переключения (с exclude) получают null — ход сразу завершается ошибкой
    // без ожиданий квоты, серия failures растёт быстро.
    const client = mkClient([{ fail: new ProviderError("503 service unavailable", 503) }])
    const lease = mkLease(client)
    let switchAttempts = 0
    const svc = createTestSessionService({
      host: mkHost({}) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [READ_TOOL],
      acquire: ((_role: never, _tokens: never, _forced: unknown, opts?: { exclude?: unknown }) => {
        if (opts?.exclude) { switchAttempts++; return null }
        return lease
      }) /* contract-cast: частичное поле «acquire» стенда: сценарий читает лишь его часть */ as never,
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    let guard = 0
    while (legacyGoal(getChat(chat.id)).continuation?.status === "waiting" && guard++ < MAX_PERSIST_CONSECUTIVE_FAILURES + 2) {
      expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(true)
      await collectUntilDone(svc, chat.id)
    }
    const after = getChat(chat.id)!
    expect(switchAttempts).toBeGreaterThan(0)
    expect(legacyGoal(after).continuation?.status).toBe("blocked")
    expect(legacyGoal(after).continuation?.reason).toContain("подряд завершались сбоем")
    expect(legacyGoal(after).continuation?.failures).toBeGreaterThanOrEqual(MAX_PERSIST_CONSECUTIVE_FAILURES)
  }, 120_000)

  it("429: пауза растёт экспоненциально с числом failures (виртуальные часы)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const rateLimit = new ProviderError("429 rate limit, try again in 1s", 429, null, undefined, "generic", null, { retryAfterMs: 1000 } /* contract-cast: частичный стенд аргумента new ProviderError: заполнены только поля, которые читает сценарий */ as never)
    const mkFailService = () => {
      const { svc } = mkService([{ fail: rateLimit }])
      return svc
    }
    // Аудит тестов ARCH4 (§4): реальный прогон занимал ~16 с на пустых
    // ожиданиях backoff — проверка роста паузы и целостности протокола
    // сохранена, часы управляемые.
    vi.useFakeTimers()
    let svc: AgentSessionService
    try {
      svc = mkFailService()
      svc.startTurn(chat.id)
      await runWithVirtualClock(collectUntilDone(svc, chat.id, 120_000))
      const first = legacyGoal(getChat(chat.id)).continuation!
      // failures=1: max(retry-after ~2s, 5000*2^1=10s) = 10с.
      expect(first.nextAt - Date.now()).toBeGreaterThanOrEqual(9_000)
      expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(true)
      await runWithVirtualClock(collectUntilDone(svc, chat.id, 120_000))
      const second = legacyGoal(getChat(chat.id)).continuation!
      // failures=2: max(~2s, 5000*2^2=20s) = 20с — темп ретраев падает.
      expect(second.nextAt - Date.now()).toBeGreaterThanOrEqual(19_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it("планировщик continuation сам перезапускает waiting-ход по nextAt (аудит тестов ARCH4 §4: сценарий фактического запуска планировщиком)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const rateLimit = new ProviderError("429 rate limit, try again in 1s", 429, null, undefined, "generic", null, { retryAfterMs: 1000 } /* contract-cast: частичный стенд аргумента new ProviderError: заполнены только поля, которые читает сценарий */ as never)
    const ok = mkClient([
      { toolCalls: [{ id: "s1", name: READ_TOOL.name, arguments: { path: "/c" } }] },
      { text: "готово" },
      { text: "yes" },
    ])
    let lease = mkLease(mkClient([{ fail: rateLimit }]))
    // Тест с ручным maybePersistKick (выше) не заменяет отдельный сценарий,
    // который проверяет ФАКТИЧЕСКИЙ запуск планировщиком: интервальный
    // таймер (5с) обязан сам увидеть nextAt и стартовать ход — без единого
    // ручного вызова. Часы виртуальные: интервал и пауза 429 — управляемые.
    vi.useFakeTimers()
    let svc: AgentSessionService
    try {
      svc = createTestSessionService({
        host: mkHost({ [READ_TOOL.name]: okResult() }) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
        listTools: () => [READ_TOOL],
        acquire: () => lease,
      }, { schedulerAutoStart: true })
      svc.startTurn(chat.id)
      await runWithVirtualClock(collectUntilDone(svc, chat.id, 120_000))
      const after = getChat(chat.id)!
      expect(legacyGoal(after).continuation?.status).toBe("waiting")
      expect(legacyGoal(after).continuation?.resumeAfterError).toBe(true)
      const nextAt = legacyGoal(after).continuation!.nextAt
      // Рабочий лиз готов — но НИКАКОГО ручного пинка: двигаем время шагами
      // по 1 с до past-nextAt; ход стартует и завершается сам.
      lease = mkLease(ok)
      let settled = false
      for (let virtual = 0; virtual < 180_000 && !settled; virtual += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000)
        const state = getChat(chat.id)!
        settled = legacyGoal(state).persistSatisfied === true && state.runStatus === "idle" && legacyGoal(state).continuation?.status !== "waiting"
      }
      expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
      // Ход реально был: планировщик дождался nextAt (10с-пауза после 429),
      // а не стартовал мгновенно.
      expect(Date.now()).toBeGreaterThanOrEqual(nextAt)
      expect(ok.calls.length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
})

describe("из tz13-c20-audit-fixes", () => {afterAll(async () => {
  await closeCodeIndexes()
})

/* -------- P2: destructiveEscalation и разделяемый мьютекс PATCH --------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const RUN_TOOL: ToolDef = { name: "run_command", description: "консоль", inputSchema: { type: "object" } }
const ASK_TOOL: ToolDef = { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }

function setup(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean }) {
  const { project, chat } = createTestChat({ prefix: "c20-persist-", settings, flags: { persist: opts?.persist } })
  return { project, chat }
}

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult> = {}) {
  return createTestStand({ client: mkClient(script), host: mkHost(hostResults), listTools: () => [READ_TOOL, RUN_TOOL, ASK_TOOL], leaseEach: mkLease })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 5_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

describe("tz13-c20 · P2 / ТЗ-АРХ-3 §3.1.3: синхронная транзакция ChatRepository для пинка и PATCH", () => {
  it("withSection: вложенный вход того же чата отклоняется детектором, пинок выполняется, после хода секция свободна", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "работай", at: Date.now() })
    appendMessage(chat.id, { role: "assistant", text: "Частично готово, продолжение требуется.", at: Date.now() })
    const { svc } = mkService([
      // Аудит тестов ARCH4: пинковый ход подтверждается только после
      // реальной работы — чтение файла даёт требуемое доказательство.
      { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/state.json" } }] },
      { text: "Продолжаю и завершил." },
      { text: "yes" },
    ], { fsx__read_file: { content: [{ type: "text", text: "состояние проекта" }], isError: false } })

    // ТЗ-АРХ-3 (§3.1.3): async-очереди удалены — сериализация через ЕДИНУЮ
    // синхронную секцию chatRepository(). Внутри секции вложенный вход того
    // же чата бросает явную ошибку реэнтерабельности, пинок разрешён (его
    // записи идут через tx секции).
    const repo = chatRepository()
    // Занятый чат: вложенная секция/транзакция того же чата отклоняется
    // детектором реэнтерабельности (ТЗ-АРХ-3 §3.1.3).
    repo.withSection(chat.id, () => {
      expect(() => repo.withSection(chat.id, () => "never")).toThrow(/повторный вход/)
      expect(() => repo.transaction(chat.id, "user", () => "never")).toThrow(/повторный вход/)
      return true
    })
    // Пинок выполняется штатно СВОЕЙ синхронной секцией (после снятия
    // предыдущей — гонок нет по построению: код однопоточно-синхронный).
    const kicked = svc.maybePersistKick(chat.id)
    expect(kicked).toBe(true)
    await collectUntilDone(svc, chat.id)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
    // После хода секция свободна: пинять уже нечего (секция завершена,
    // повторный вход доступен, но ядро пинка возвращает false).
    expect(svc.maybePersistKick(chat.id)).toBe(false)
  })
})
})
