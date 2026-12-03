/**
 * [session]/[unit] Режим «Добиваться окончания» ВНУТРИ хода: пробы завершённости, автоответ на ask_user, детектор зацикливания, браузерная проверка перед «yes», план и бюджет, reducer persist-fsm, протокол хода в persistMode, Zero-Probe Fast Path, потолки проб.
 *
 * ARCH5 §4.2: поддомен бывшего набора `agent-goal-lifecycle` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, it, expect, vi, afterAll } from "vitest"
import fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ChatMessage, type ToolCall, type ToolDef, ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { type AgentEvent, type EndpointLease, AgentSessionService } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, getChat, persistChatToDisk, updateProject, setChatPersistMode } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import type { GoalDecision } from "@/lib/mcp-hub/agent/core/goal-decision"
import { createTestSessionService, createTestStand } from "./helpers/session-harness"
import { newGoalTurn, reduceGoal, type FinalReplyAction, type FinalReplyGates as PersistFlowGates } from "@/lib/mcp-hub/agent/core/goal/machine"
import { emptyGoalRecord } from "@/lib/mcp-hub/agent/core/goal/record"
import { protocolHistory } from "@/lib/mcp-hub/agent/protocol-history"
import { closeCodeIndexes } from "@/lib/mcp-hub/code-index/service"
import { PRICED_PROVIDER, collectEvents, fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"
import { legacyGoal } from "./helpers/goal"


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

describe("persistMode: проверка завершённости", () => {
  it("«yes» на проверку завершает ход; «yes» не попадает в финальный текст", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай работу", at: Date.now() })
    const { svc, client } = mkService([{ text: "Работа сделана." }, { text: "yes" }])

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    // Проверка ушла модели как сообщение пользователя.
    const probeCall = client.calls[1]
    expect(probeCall.at(-1)?.role).toBe("user")
    expect(probeCall.at(-1)?.content).toContain("Ты всё сделал?")
    // Ход завершён с исходным текстом, без «yes».
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1) as { role: string; text: string }
    expect(last.role).toBe("assistant")
    expect(last.text).toBe("Работа сделана.")
    expect(saved.runStatus).toBe("idle")
    expect(events.some((e) => e.type === "note" && e.text.includes("работа завершена"))).toBe(true)
  })

  it("содержательный ответ на проверку накапливается и ход продолжается до «yes»", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай два шага", at: Date.now() })
    const { svc, host } = mkService(
      [
        { text: "Сделал шаг 1." },
        // На проверку модель понимает, что забыла шаг 2, и зовёт инструмент.
        { toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] },
        { text: "Сделал шаг 2." },
        { text: "yes" },
      ],
      { fsx__read_file: { content: [{ type: "text", text: "данные" }], isError: false } },
    )

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(host.ran).toContain("fsx__read_file")
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1) as { text: string }
    // Оба содержательных куска в финальном тексте, «yes» — нет.
    expect(last.text).toContain("Сделал шаг 1.")
    expect(last.text).toContain("Сделал шаг 2.")
    expect(last.text).not.toContain("yes")
  })

  it("«yes» при незакрытых задачах не принимается — отповедь со списком; после закрытия и реальной работы принят", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    // Трекер задач — объективный свидетель: один шаг не закрыт.
    const c0 = getChat(chat.id)!
    c0.tasks = [
      { text: "Создать HTML-файл", status: "done" },
      { text: "Добавить CSS и JS", status: "in-progress" },
    ]
    persistChatToDisk(c0)
    const { svc, client } = mkService(
      [
        { text: "Полностью завершил работу над игрой." },
        // «yes» на проверку — ложь: задача «Добавить CSS и JS» не закрыта.
        { text: "yes" },
        // После отповеди модель закрывает шаг через tasks__advance…
        { toolCalls: [{ id: "t1", name: "tasks__advance", arguments: {} }] },
        // …и подтверждает работу реальным вызовом (трекер — не работа).
        { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/game/index.html" } }] },
        // …теперь «yes» честный.
        { text: "yes" },
      ],
      { fsx__read_file: { content: [{ type: "text", text: "<html>игра</html>" }], isError: false } },
    )

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    // Отповедь содержала конкретный незакрытый шаг.
    const rebuke = client.calls[2]?.at(-1)
    expect(rebuke?.role).toBe("user")
    expect(String(rebuke?.content)).toContain("Добавить CSS и JS")
    expect(events.some((e) => e.type === "note" && e.text.includes("незакрытых"))).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.tasks?.every((t) => t.status === "done")).toBe(true)
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
    expect(saved.runStatus).toBe("idle")
  })

  it("голое «no» на проверку: уходит директива «продолжай», а не повтор вопроса", async () => {
    // Живой случай: модель отвечала «no» на 16 проверок подряд — цикл каждый
    // раз переспрашивал «Ты всё сделал?» вместо указания продолжить работу.
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай работу", at: Date.now() })
    const { svc, client } = mkService([
      { text: "Сделал часть." },
      { text: "no" }, // ответ на проверку — работа не продолжена
      { text: "Доделал остальное." },
      { text: "yes" },
    ])

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    // После «no» модели ушла директива продолжать, а не вопрос «Ты всё сделал?».
    const afterNo = client.calls[2].at(-1)
    expect(afterNo?.role).toBe("user")
    expect(afterNo?.content).toContain("продолжай работу")
    expect(afterNo?.content).not.toContain("Ты всё сделал?")
    expect(events.some((e) => e.type === "note" && e.text.includes("велю продолжать"))).toBe(true)
    // Ход дошёл до честного завершения.
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("«да»/«готово»/«done» тоже считаются подтверждением завершённости", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    const { svc, client } = mkService([{ text: "Готово, всё сделано." }, { text: "Да." }])

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(client.calls.length).toBe(2)
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("Готово, всё сделано.")
  })
})

describe("persistMode: автоответ на ask_user", () => {
  it("вопрос агента получает «Реши сама…» без паузы, вопрос и ответ в истории", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай как лучше", at: Date.now() })
    const { svc, client } = mkService([
      { toolCalls: [{ id: "q1", name: "ask_user", arguments: { question: "Какой вариант выбрать?", options: ["A", "B"] } }] },
      { text: "Выбрал вариант A, сделано." },
      { text: "yes" },
    ])

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    // Ход НЕ приостанавливался: awaiting-confirm не был статусом чата на done.
    expect(getChat(chat.id)!.runStatus).toBe("idle")
    expect(events.some((e) => e.type === "question-request")).toBe(false)
    expect(events.some((e) => e.type === "note" && e.text.includes("Реши сама"))).toBe(true)
    // Модель получила автоответ как результат инструмента.
    const second = client.calls[1]
    expect(second.some((m) => m.role === "tool" && m.content.includes("Реши сама"))).toBe(true)
    // История честно хранит вопрос и автоответ.
    const saved = getChat(chat.id)!
    const q = saved.messages.find((m) => m.role === "question-request") as { question: string } | undefined
    expect(q?.question).toBe("Какой вариант выбрать?")
    const a = saved.messages.find((m) => m.role === "question-answer") as { answer: string; auto?: boolean } | undefined
    expect(a?.auto).toBe(true)
    expect(a?.answer).toContain("Реши сама")
  })

  it("контроль: без persistMode ask_user ждёт человека и resolveQuestion продолжает ход", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "спроси меня", at: Date.now() })
    const { svc } = mkService([
      { toolCalls: [{ id: "q1", name: "ask_user", arguments: { question: "Что выбрать?", options: ["A", "B"] } }] },
      { text: "Сделал B." },
    ])

    svc.startTurn(chat.id)
    const qEv = await new Promise<AgentEvent>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("question-request не пришёл")), 3000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "question-request") {
          clearTimeout(t)
          resolve(ev)
        }
      })
    })
    expect(getChat(chat.id)!.runStatus).toBe("awaiting-confirm")

    const done = collectUntilDone(svc, chat.id)
    expect(svc.resolveQuestion(chat.id, (qEv as { callId: string }).callId, "B")).toBe(true)
    await done

    const saved = getChat(chat.id)!
    const a = saved.messages.find((m) => m.role === "question-answer") as { answer: string; auto?: boolean } | undefined
    expect(a?.answer).toBe("B")
    expect(a?.auto).not.toBe(true)
    expect((saved.messages.at(-1) as { text: string }).text).toBe("Сделал B.")
  })
})

describe("persistMode: детектор зацикливания на одном ответе", () => {
  it("три одинаковых ответа подряд — модель принудительно меняется, ход продолжается", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "напиши игру", at: Date.now() })

    // Первая модель зацикливается на одной фразе; после смены вторая честно
    // доделывает и подтверждает завершение.
    const stuckClient = mkClient([{ text: "Нет, я не могу писать файлы. Я только читаю графики." }])
    const freshClient = mkClient([{ text: "Продолжаю: всё доделал." }, { text: "yes" }])
    const failures: string[] = []
    let acquires = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL],
      acquire: (_mode, _tokens, _forced, opts) => {
        acquires++
        // После failure зацикленной пары acquire обязан выдать ДРУГУЮ модель.
        if (opts?.exclude === "prov/m1" || failures.length > 0) {
          return { ...mkLease(freshClient), providerId: "prov", model: "m2" }
        }
        return { ...mkLease(stuckClient), failure: (err: unknown) => failures.push(String(err)) }
      },
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    // Первая модель ответила одинаково ровно 3 раза (стартовый + 2 проверки).
    expect(stuckClient.calls.length).toBe(3)
    // Зацикленная пара ушла в откат ротации.
    expect(failures.some((f) => f.includes("зациклилась"))).toBe(true)
    // Смена модели озвучена и произошла.
    expect(events.some((e) => e.type === "note" && e.text.includes("зациклилась") && e.text.includes("prov/m2"))).toBe(true)
    expect(events.some((e) => e.type === "endpoint" && e.model === "m2")).toBe(true)
    // Вторая модель довела ход до честного «yes».
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
    expect(saved.runStatus).toBe("idle")
    expect(acquires).toBeGreaterThanOrEqual(2)
  })

  it("замены в пуле нет — ход честно останавливается, а не крутится вечно", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "напиши игру", at: Date.now() })
    // Пул из одной модели: acquire всегда возвращает её же.
    const { svc, client } = mkService([{ text: "Нет, я не могу писать файлы." }])

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    // Ровно 3 одинаковых ответа — дальше ход остановлен, не вечный цикл.
    expect(client.calls.length).toBe(3)
    expect(events.some((e) => e.type === "note" && e.text.includes("замены в пуле нет"))).toBe(true)
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
    expect(saved.runStatus).toBe("idle")
    expect(svc.isRunning(chat.id)).toBe(false)
  })

  it("разные ответы без работы тоже ограничены: 3 отписки подряд — эскалация (ТЗ-5 S3)", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    // РАЗНЫЕ тексты без единого вызова инструментов: старый детектор ловил
    // только дословные повторы — аудиту S3 это было дефектом (слабая модель
    // кружила до maxIterations). Теперь 3 отписки без работы — эскалация;
    // в моке замены нет, поэтому ход честно останавливается.
    const { svc, client } = mkService([
      { text: "Думаю над шагом A" },
      { text: "Возможно, стоит уточнить" },
      { text: "Перешёл к обдумыванию шага B" },
      { text: "Продолжаю размышлять" },
      { text: "yes" },
    ])

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    // Счётчик считает каждый финальный ответ без работы (включая стартовый):
    // три отписки — три запроса, четвёртый уже не отправляется.
    expect(client.calls.length).toBe(3)
    expect(events.some(e => e.type === "note" && /без вызова инструментов|зациклилась/.test(e.text))).toBe(true)
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("рабочий вызов между проверками сбрасывает счётчик отписок", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    // Две отписки → рабочий вызов (счётчик в 0) → ещё две отписки → «yes»:
    // порог 3 не достигнут, ход доживает до честного конца на одной модели.
    const { svc, client } = mkService(
      [
        { text: "Думаю над шагом A" },
        { text: "Думаю над шагом A" },
        { toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] },
        { text: "Перешёл к шагу B" },
        { text: "Думаю над шагом B" },
        { text: "yes" },
      ],
      { fsx__read_file: { content: [{ type: "text", text: "данные" }], isError: false } },
    )

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 5_000)

    expect(client.calls.length).toBe(6)
    expect(events.some(e => e.type === "note" && e.text.includes("зациклилась"))).toBe(false)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })
})

describe("persistMode: браузерная проверка веб-проекта перед «yes»", () => {
  const WRITE_TOOL: ToolDef = { name: "fs__write_file", description: "пишет файл", inputSchema: { type: "object" } }
  const PW_TOOL: ToolDef = { name: "pw__navigate", description: "открывает страницу в браузере", inputSchema: { type: "object" } }

  function mkBrowserService(script: Scripted[], hostResults: Record<string, HostToolResult>, tools: ToolDef[]) {
    const client = mkClient(script)
    const host = mkHost(hostResults)
    const svc = createTestSessionService({ host, listTools: () => tools, acquire: () => mkLease(client) })
    return { svc, client, host }
  }

  // Геттер: путь строится ПОСЛЕ setup() (каталог проекта у каждого теста свой).
  const writeHtml = (): ToolCall => ({ id: "w1", name: "fs__write_file", arguments: { path: `${PROJ}/index.html`, content: "<html/>" } })
  const okWrite: Record<string, HostToolResult> = {
    fs__write_file: { content: [{ type: "text", text: "записано" }], isError: false },
    pw__navigate: { content: [{ type: "text", text: "страница открыта, консоль чистая" }], isError: false },
  }

  it("веб-проект + браузерные MCP: «yes» без проверки получает отповедь, после успешного pw__* принят", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    const { svc, client } = mkBrowserService(
      [
        { toolCalls: [writeHtml()] },
        { text: "Игра готова." },
        { text: "yes" }, // без браузерной проверки — отповедь
        { toolCalls: [{ id: "b1", name: "pw__navigate", arguments: { url: `/api/agent/browse/file/${PROJ}/index.html` } }] },
        { text: "Проверил в браузере, всё работает." },
        { text: "yes" }, // теперь честный
      ],
      okWrite,
      [WRITE_TOOL, PW_TOOL],
    )

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 6_000)

    // Отповедь была именно браузерная.
    const rebuke = client.calls[3]?.at(-1)
    expect(rebuke?.role).toBe("user")
    expect(String(rebuke?.content)).toContain("браузерная проверка не проводилась")
    expect(events.some((e) => e.type === "note" && e.text.includes("браузерная проверка веб-проекта не проводилась"))).toBe(true)
    // Сама проверка «Ты всё сделал?» предупреждала о требовании заранее.
    const probe = client.calls[2]?.at(-1)
    expect(String(probe?.content)).toContain("проверь результат в браузере")
    const saved = getChat(chat.id)!
    expect(legacyGoal(saved).persistSatisfied).toBe(true)
    expect(saved.runStatus).toBe("idle")
  })

  it("веб-проект БЕЗ браузерных инструментов: «yes» НЕ принимается молча — отповедь, затем честная пометка (P0-04)", async () => {
    // ТЗ-АРХ-4-АУДИТ (P0-04): раньше веб-правки + отсутствие браузерных MCP
    // = «проверка не обязательна», и «yes» принимался Zero-Probe как раньше —
    // недопустимо выдавать это за проверенный результат. Теперь: быстрой
    // приёмки нет; первый «yes» — отповедь со статической проверкой; повторный
    // — приёмка с видимой пользователю пометкой «без браузерной проверки».
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    const { svc } = mkBrowserService(
      [
        { toolCalls: [writeHtml()] },
        { text: "Игра готова." },
        { text: "yes" }, // первый — отповедь (браузер недоступен, статической проверки не было)
        // ТЗ V39-03: статическая самопроверка — ФАКТ (перечитан изменённый
        // файл), а не повторная реплика модели.
        { toolCalls: [{ id: "s1", name: "fs__read_text_file", arguments: { path: `${PROJ}/index.html` } }] },
        { text: "yes" }, // после статической проверки — принят как «частично / не проверено»
      ],
      { ...okWrite, fs__read_text_file: { content: [{ type: "text", text: "<html/>" }], isError: false } },
      [WRITE_TOOL, { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }], // браузерных MCP нет
    )

    svc.startTurn(chat.id)
    const collected = await collectUntilDone(svc, chat.id)

    // Приёмка состоялась, но НЕ как «проверено»: пользователь видит пометку,
    // а на диске — статус partial (ТЗ V39-03: unavailable ≠ verified).
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
    expect(legacyGoal(getChat(chat.id)).goalDecision?.status).toBe("partial")
    expect(getChat(chat.id)!.runStatus).toBe("idle")
    const notes = collected.filter((e) => e.type === "note").map((e) => (e as { text?: string }).text ?? "")
    expect(notes.some((t) => t.includes("без браузерной проверки"))).toBe(true)
    // Первый «yes» получил отповедь: видно, что нужна статическая проверка.
    expect(notes.some((t) => t.includes("нужна статическая проверка"))).toBe(true)
  })

  it("не-веб ход (правки .md) + браузерные инструменты: «yes» принимается без проверки", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "обнови доку", at: Date.now() })
    const { svc, client } = mkBrowserService(
      [
        { toolCalls: [{ id: "w2", name: "fs__write_file", arguments: { path: `${PROJ}/README.md`, content: "# Дока" } }] },
        { text: "Дока обновлена." },
        { text: "yes" },
      ],
      okWrite,
      [WRITE_TOOL, PW_TOOL],
    )

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    // c20 (аудит c19, риск #4): простая правка без tasks__set — Zero-Probe
    // Fast Path, проба не тратится (2 вызова LLM вместо 3).
    expect(client.calls.length).toBe(2)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })

  it("веб-запись в ПРОШЛОМ ходе того же задания без проверки: «yes» хода из одних чтений получает отповедь", async () => {
    // Живой случай 13.08.2026: index.html записан ходом ранее (navigate там
    // умер по таймауту), следующий ход только читал файлы — старая проверка
    // смотрела лишь на текущий ход и приняла «yes» без единого скриншота.
    // Аудит c22 (P1-4): граница поиска — последнее НАСТОЯЩЕЕ сообщение
    // пользователя; запись в прошлом ходе того же задания остаётся в зоне
    // действия гейта.
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    appendMessage(chat.id, {
      role: "assistant",
      text: "Игра записана.",
      at: Date.now(),
      toolCalls: [
        {
          callId: "h1",
          name: "fs__write_file",
          args: JSON.stringify({ path: `${PROJ}/index.html`, content: "<html/>" }),
          result: "записано",
          isError: false,
          durationMs: 5,
        },
      ],
    })
    const readTool: ToolDef = { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }
    const { svc, client } = mkBrowserService(
      [
        { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: `${PROJ}/index.html` } }] },
        { text: "Код корректен, проект готов." },
        { text: "yes" }, // чтения — не проверка: отповедь
        { toolCalls: [{ id: "b1", name: "pw__navigate", arguments: { url: `/api/agent/browse/file/${PROJ}/index.html` } }] },
        { text: "Проверил в браузере." },
        { text: "yes" }, // теперь честный
      ],
      { ...okWrite, fs__read_text_file: { content: [{ type: "text", text: "<html/>" }], isError: false } },
      [WRITE_TOOL, PW_TOOL, readTool],
    )

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 6_000)

    const rebuke = client.calls[3]?.at(-1)
    expect(rebuke?.role).toBe("user")
    expect(String(rebuke?.content)).toContain("браузерная проверка не проводилась")
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })

  it("аудит c22 (P1-4): НОВОЕ сообщение пользователя сбрасывает браузерный гейт — вечной блокировки нет", async () => {
    // Правка .html несколькими ходами раньше (до нового задания) больше не
    // требует скриншота: несвязанная задача завершается без браузерной
    // проверки — раньше гейт жил по ВСЕЙ истории чата вечно.
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    appendMessage(chat.id, {
      role: "assistant",
      text: "Игра записана.",
      at: Date.now(),
      toolCalls: [
        {
          callId: "h1",
          name: "fs__write_file",
          args: JSON.stringify({ path: `${PROJ}/index.html`, content: "<html/>" }),
          result: "записано",
          isError: false,
          durationMs: 5,
        },
      ],
    })
    // Новое задание пользователя (бэкенд-правка): страница отсчёта сдвинулась.
    appendMessage(chat.id, { role: "user", text: "теперь поправь бэкенд", at: Date.now() })
    const readTool: ToolDef = { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }
    const { svc, client } = mkBrowserService(
      [
        // ТЗ V39-01: «поправь» — цель на изменение: правка должна реально
        // лечь на диск (одно чтение + слова «поправлен» больше не принимаются).
        { toolCalls: [{ id: "w9", name: "fs__write_file", arguments: { path: `${PROJ}/server.ts`, content: "export const x = 2\n" } }] },
        { text: "Бэкенд поправлен, всё готово." },
      ],
      { ...okWrite, fs__read_text_file: { content: [{ type: "text", text: "export const x = 1" }], isError: false } },
      [WRITE_TOOL, PW_TOOL, readTool],
    )
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 6_000)
    // Ход завершён БЕЗ браузерной проверки и БЕЗ пробы (zeroProbe fast-path:
    // реальная работа + чистый текст) — гейт не вечен.
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
    const notes = client.calls.length
    expect(notes).toBeLessThanOrEqual(3)
  })

  it("проверка в прошлом ходе ПОСЛЕ последней записи засчитывается: «yes» хода из чтений принят", async () => {
    // Обратная сторона: если страница уже проверена браузером после последней
    // правки, новый ход из одних чтений не обязан проверять заново.
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    appendMessage(chat.id, {
      role: "assistant",
      text: "Игра записана и проверена.",
      at: Date.now(),
      toolCalls: [
        {
          callId: "h1",
          name: "fs__write_file",
          args: JSON.stringify({ path: `${PROJ}/index.html`, content: "<html/>" }),
          result: "записано",
          isError: false,
          durationMs: 5,
        },
        {
          callId: "h2",
          name: "pw__navigate",
          args: JSON.stringify({ url: `/api/agent/browse/file/${PROJ}/index.html` }),
          result: "страница открыта",
          isError: false,
          durationMs: 300,
        },
      ],
    })
    appendMessage(chat.id, { role: "user", text: "всё ли в порядке?", at: Date.now() })
    const readTool: ToolDef = { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }
    const { svc, client } = mkBrowserService(
      [
        { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: `${PROJ}/index.html` } }] },
        { text: "Всё в порядке." },
        { text: "yes" },
      ],
      { ...okWrite, fs__read_text_file: { content: [{ type: "text", text: "<html/>" }], isError: false } },
      [WRITE_TOOL, PW_TOOL, readTool],
    )

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    // c21 (B9/P2): ход из чтений с завершённым ответом принимается по
    // Zero-Probe Fast Path — без пробы «всё ли сделано?» (−1 LLM-запрос).
    // Браузерная проверка прошлого хода после последней записи засчитывается
    // и не блокирует приёмку.
    expect(client.calls.length).toBe(2)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })

  it("упавший браузерный вызов не засчитывается как проверка", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай игру", at: Date.now() })
    const { svc, client } = mkBrowserService(
      [
        { toolCalls: [writeHtml()] },
        // Браузерный вызов упал — проверки не было.
        { toolCalls: [{ id: "b0", name: "pw__navigate", arguments: { url: "bad://" } }] },
        { text: "Игра готова." },
        { text: "yes" }, // отповедь: успешной проверки не было
        { toolCalls: [{ id: "b1", name: "pw__navigate", arguments: { url: `/api/agent/browse/file/${PROJ}/index.html` } }] },
        { text: "Теперь проверил." },
        { text: "yes" },
      ],
      {
        ...okWrite,
        pw__navigate: { content: [{ type: "text", text: "ошибка навигации" }], isError: true },
      },
      [WRITE_TOOL, PW_TOOL],
    )
    // Второй pw__navigate должен быть успешным: подменяем хост после первого вызова.
    let pwCalls = 0
    const origRunTool = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { deps: { host: DelegateHost } }).deps.host.runTool.bind(
      (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { deps: { host: DelegateHost } }).deps.host,
    )
    ;(svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { deps: { host: DelegateHost } }).deps.host.runTool = async (name, args, signal, context) => {
      if (name === "pw__navigate") {
        pwCalls++
        if (pwCalls >= 2) return { content: [{ type: "text", text: "страница открыта" }], isError: false }
      }
      return origRunTool(name, args, signal, context)
    }

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 6_000)

    expect(events.some((e) => e.type === "note" && e.text.includes("браузерная проверка веб-проекта не проводилась"))).toBe(true)
    // Отповедь пришла ПОСЛЕ упавшего браузерного вызова — он не зачтён.
    // Индексы: 0 старт, 1 после записи файла, 2 после упавшего pw, 3 проверка
    // «Ты всё сделал?», 4 — отповедь на «yes».
    const rebuke = client.calls[4]?.at(-1)
    expect(String(rebuke?.content)).toContain("браузерная проверка не проводилась")
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })
})

describe("persistMode и planMode (аудит c22, P0-4)", () => {
  it("в режиме плана persist-проба НЕ запускается — план не терзается проверками завершённости", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true, plan: true })
    appendMessage(chat.id, { role: "user", text: "составь план", at: Date.now() })
    const { svc, client } = mkService([{ text: "План: шаг 1, шаг 2" }])

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    // ОДИН вызов модели: сам план. Проба «Ты всё сделал?» в planMode не
    // запускается (аудит c22 P0-4: раньше план с блоками кода триггерил
    // PERSIST_PROBE → приказ писать в файлы → запрет planMode → холостая
    // ротация моделей).
    expect(client.calls.length).toBe(1)
    const saved = getChat(chat.id)!
    expect((saved.messages.at(-1) as { role: string }).role).toBe("plan")
  })
})

describe("c20 (аудит c19): бюджет и разрушительные команды в persistMode", () => {
  const RUN_TOOL: ToolDef = { name: "run_command", description: "консоль", inputSchema: { type: "object" } }

  it("P1: endReason=budget терминален — continuation сразу blocked, без авто-пинка", async () => {
    // Бюджет хода 5 токенов при отчёте мока 10 входных: вторая итерация
    // обязана остановить ход ДО нового LLM-запроса (раньше статус оставался
    // waiting и maybePersistKick запускал новый ход со свежим бюджетом).
    const { chat } = setup({ confirmMode: "auto", turnInputBudget: 5 }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай большую работу", at: Date.now() })
    const { svc, client } = mkService([{ text: "Работаю, сделано 30%." }])

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    // ТЗ V39-06: явный лимит хода — ЖЁСТКИЙ: первый запрос (оценка входа > 5)
    // резервируется до транспорта — 0 сетевых попыток.
    expect(client.calls.length).toBe(0)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
    expect(legacyGoal(saved).continuation?.status).toBe("blocked")
    expect(legacyGoal(saved).continuation?.reason).toContain("входных токенов")
    expect(legacyGoal(saved).continuation?.budgetStops).toBe(1)
    // Авто-пинок НЕ отправлялся: последняя запись истории — ассистент.
    expect((saved.messages.at(-1) as { role: string }).role).toBe("assistant")
  })

  it("P1: ask_user после блокировки разрушительной команды доходит до человека, автоответ отключён", async () => {
    const { chat } = setup({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "пересобери проект", at: Date.now() })
    const client = mkClient([
      { toolCalls: [{ id: "d1", name: "run_command", arguments: { command: "rm -rf build && rm -rf dist" } }] },
      { toolCalls: [{ id: "q1", name: "ask_user", arguments: { question: "Можно выполнить rm -rf build?" } }] },
      { text: "Понял, выполни вручную позже." },
      { text: "yes" },
    ])
    const host = mkHost({})
    const svc = createTestSessionService({
      host,
      listTools: () => [READ_TOOL, RUN_TOOL, { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }],
      acquire: () => mkLease(client),
    })

    svc.startTurn(chat.id)
    // Разрушительная команда заблокирована, ask_user дошёл до человека.
    const qEv = await new Promise<AgentEvent>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("question-request не пришёл")), 5000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "question-request") {
          clearTimeout(t)
          resolve(ev)
        }
      })
    })

    // Блокировка разрушительной команды пришла модели как результат инструмента.
    const blocked = client.calls[1].find((m) => m.role === "tool")
    expect(String(blocked?.content)).toContain("заблокирована в режиме «Добиваться окончания»")

    const done = collectUntilDone(svc, chat.id, 5000)
    expect(svc.resolveQuestion(chat.id, (qEv as { callId: string }).callId, "Нет, обойдись без неё")).toBe(true)
    await done

    // Автоответ «Реши сама» НЕ выдавался: ответ человека записан без auto.
    const saved = getChat(chat.id)!
    const a = saved.messages.find((m) => m.role === "question-answer") as { answer: string; auto?: boolean } | undefined
    expect(a?.answer).toBe("Нет, обойдись без неё")
    expect(a?.auto).not.toBe(true)
    // Аудит тестов ARCH4: подтверждения НЕТ — модель перекладывала работу на
    // пользователя («выполни вручную позже») и не сделала НИ ОДНОГО реального
    // вызова; «yes» без требуемых доказательств не подтверждает завершение.
    expect(legacyGoal(saved).persistSatisfied).not.toBe(true)
  })
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {/*
 * ТЗ V39 §4: небольшая таблица REDUCER-уровня. Она проверяет только то, что
 * контроллер «Добиваться окончания» разрешает завершение ИСКЛЮЧИТЕЛЬНО по
 * GoalDecision; рабочий путь (выполнение, квитанции на диске, сохранение)
 * доказывают сессионные сценарии tests/agent-goal-decision.test.ts.
 */
/** ARCH6 §3: решатель — переход FINAL_REPLY единой машины цели (счётчики хода — её состояние). */
function mkController(persistKicked = false) {
  let turn = newGoalTurn(persistKicked)
  return {
    decide(text: string, g: PersistFlowGates, records: never[]): FinalReplyAction {
      const t = reduceGoal({ record: emptyGoalRecord(), turn }, { type: "FINAL_REPLY", text, gates: g, records }, { now: 0 })
      turn = t.turn ?? turn
      return t.action!
    },
    get counters() { return turn },
  }
}

const decision = (status: GoalDecision["status"]): GoalDecision => ({ goalId: "g", kind: "code-change", status, reasons: status === "verified" ? [] : ["причина"], criteria: [], effects: [], checks: [], revision: "r0", decidedAt: 0 })

function gates(over: Partial<PersistFlowGates> = {}): PersistFlowGates {
  return {
    realWork: true, turnKicked: false, turnHasRecords: true,
    goalDecision: decision("verified"),
    ...over,
  }
}

describe("reducer (машина цели, FINAL_REPLY): разрешение на завершение — только GoalDecision", () => {
  it.each([
    ["verified", "done-accept"],
    ["partial", "done-accept"],
    ["needs_work", "rebuke"],
    ["blocked", "goal-blocked"],
    ["needs_approval", "goal-blocked"],
  ] as const)("«yes» при решении %s → %s", (status: "verified" | "partial" | "needs_work" | "blocked" | "needs_approval", kind: string) => {
    const c = mkController(true)
    expect(c.decide("yes", gates({ goalDecision: decision(status) }), []).kind).toBe(kind)
  })

  // ARCH5: булевых веб-гейтов в PersistFlowGates больше нет — разрешение даёт
  // только goalDecision (строка needs_work → rebuke в таблице выше).

  it("Zero-Probe — тот же решатель: verified → быстрая приёмка, иначе нет", () => {
    expect(mkController(false).decide("Готово, правка внесена.", gates(), []).kind).toBe("zero-probe-accept")
    // partial с реальной причиной (нет браузера и т.п.) — быстрой приёмки нет…
    const partialWeb: GoalDecision = { ...decision("partial"), criteria: [{ criterionId: "web", kind: "web", status: "unavailable", report: "нет браузера" }] }
    expect(mkController(false).decide("Готово, правка внесена.", gates({ goalDecision: partialWeb }), []).kind).not.toBe("zero-probe-accept")
    // …а partial ТОЛЬКО из-за неоднозначной цели принимается без лишнего запроса, но как partial.
    const partialGoal: GoalDecision = { ...decision("partial"), criteria: [{ criterionId: "goal", kind: "goal", status: "unknown", report: "неоднозначна" }, { criterionId: "answer", kind: "answer", status: "passed", report: "ok" }] }
    expect(mkController(false).decide("Готово.", gates({ goalDecision: partialGoal }), [])).toEqual({ kind: "zero-probe-accept", goalStatus: "partial" })
  })

  it("«yes» не затирает содержательный ответ: последний содержательный хранится отдельно", () => {
    const c = mkController(false)
    c.decide("Замени функцию foo на следующий код: ...", gates({ goalDecision: decision("needs_work") }), [])
    c.decide("yes", gates({ goalDecision: decision("needs_work") }), [])
    expect(c.counters.lastSubstantiveReply).toContain("Замени функцию foo")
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

// ---------------------------------------------------------------------------
// D-01 (P0): protocolMessages выживают в persistMode / на пинке / после сбоя
// ---------------------------------------------------------------------------

describe("c17 · D-01 (P0): протокол хода и Prompt Cache в persistMode", () => {
  it("protocolHistory: служебная реплика с economyAutoKick разрешена, настоящий user — нет", () => {
    const assistant: ChatMessage = { role: "assistant", content: "работаю", toolCalls: [{ id: "a1", name: "fsx__read_file", arguments: {} }] }
    const tool: ChatMessage = { role: "tool", content: "результат", toolCallId: "a1", toolName: "fsx__read_file" }
    const probe: ChatMessage = { role: "user", economyAutoKick: true, content: "Ты всё сделал?" }
    const yes: ChatMessage = { role: "assistant", content: "yes" }
    const ok = protocolHistory([assistant, tool, probe, yes])
    expect(ok).toBeTruthy()
    expect(ok!.some(m => m.role === "user" && m.economyAutoKick === true)).toBe(true)
    // Настоящее сообщение пользователя по-прежнему запрещено: оно рендерится
    // из истории чата и не должно дублироваться в протоколе хода.
    expect(protocolHistory([{ role: "user", content: "задача" } as ChatMessage, assistant, tool])).toBeUndefined()
    expect(protocolHistory([{ role: "user", economyAutoKick: true, content: "продолжай" } as ChatMessage, { role: "assistant", content: "продолжаю" }])).toBeTruthy()
  })

  it("persist-ход с пробой сохраняет protocolMessages: проба помечена, callId оригинальные", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    // c21 (B9/P2): текст с маркером незавершённости — иначе Zero-Probe Fast
    // Path принимает ход без пробы, и протокол пробы нечего проверять.
    const { svc, client } = mkService([
      { toolCalls: [{ id: "w1", name: READ_TOOL.name, arguments: { path: "/a" } }] },
      { text: "Файл прочитан, отчёт почти готов. Если потребуется, дополню детали." },
      { text: "yes" },
      { text: "второй ход" },
    ])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const saved = getChat(chat.id)!.messages.findLast(m => m.role === "assistant")!
    expect(saved.role === "assistant" && saved.protocolMessages?.length).toBeTruthy()
    const proto = saved.role === "assistant" ? saved.protocolMessages! : []
    // Проба вошла в протокол с маркером — на следующем ходе она реплеится
    // дословно, а поиски «цели пользователя» её пропускают.
    const probe = proto.find(m => m.role === "user" && m.content.includes("Ты всё сделал?"))
    expect(probe?.economyAutoKick).toBe(true)
    expect(proto.some(m => m.toolCallId === "w1")).toBe(true)
    // Следующий ход: реплей протокола вместо легаси-ветки history_N_M.
    appendMessage(chat.id, { role: "user", text: "проверь ещё раз", at: Date.now() })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const call = client.calls.at(-1)!
    expect(call.some(m => m.toolCallId === "w1")).toBe(true)
    expect(call.some(m => m.toolCallId?.startsWith("history_"))).toBe(false)
    expect(call.some(m => m.role === "user" && m.content.includes("Ты всё сделал?") && m.economyAutoKick === true)).toBe(true)
  })

  it("ход от авто-пинка сохраняет protocolMessages (в c16 — 100% легаси-ветка)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const { svc } = mkService([{ text: "первый ответ" }, { text: "yes" }])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    setChatPersistMode(chat.id, true)
    expect(svc.maybePersistKick(chat.id)).toBe(true)
    await collectUntilDone(svc, chat.id)
    const turns = getChat(chat.id)!.messages.filter(m => m.role === "assistant")
    const withProto = turns.filter(m => m.role === "assistant" && m.protocolMessages?.length)
    expect(withProto.length).toBe(2)
    // Протокол пинкового хода НЕ содержит сам пинок (он рендерится из истории
    // чата отдельной записью) — дублирования нет.
    const kickDupes = withProto.flatMap(m => m.role === "assistant" ? m.protocolMessages! : []).filter(m => m.content.includes("Работа ещё не подтверждена"))
    expect(kickDupes.length).toBe(0)
  })

  it("ретрай после transient-сбоя: протокол хода сохраняется вместе с resume-указанием (виртуальные часы)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const rateLimit = new ProviderError("429 rate limit, try again in 1s", 429, null, undefined, "generic", null, { retryAfterMs: 1000 } /* contract-cast: частичный стенд аргумента new ProviderError: заполнены только поля, которые читает сценарий */ as never)
    // Первый лиз всегда падает 429 (каждый запрос), второй — работает.
    const failing = mkClient([{ fail: rateLimit }])
    const ok = mkClient([
      { toolCalls: [{ id: "r1", name: READ_TOOL.name, arguments: { path: "/b" } }] },
      { text: "готово" },
      { text: "yes" },
    ])
    let lease = mkLease(failing)
    // Аудит тестов ARCH4 (§4): часы переводятся ДО создания сервиса —
    // интервальный планировщик continuation тоже должен быть виртуальным;
    // реальный прогон этого теста занимал ~8 с на пустых ожиданиях backoff.
    vi.useFakeTimers()
    let svc: AgentSessionService
    try {
      svc = createTestSessionService({
        host: mkHost({ [READ_TOOL.name]: okResult() }) /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
        listTools: () => [READ_TOOL],
        acquire: () => lease,
      })
      svc.startTurn(chat.id)
      await runWithVirtualClock(collectUntilDone(svc, chat.id, 120_000))
      const after = getChat(chat.id)!
      expect(legacyGoal(after).continuation?.status).toBe("waiting")
      expect(legacyGoal(after).continuation?.resumeAfterError).toBe(true)
      // Ретрай без нового PERSIST_KICK — на рабочем лизе.
      lease = mkLease(ok)
      expect(svc.maybePersistKick(chat.id, { afterError: true })).toBe(true)
      await runWithVirtualClock(collectUntilDone(svc, chat.id, 120_000))
    } finally {
      vi.useRealTimers()
    }
    const done = getChat(chat.id)!
    expect(legacyGoal(done).persistSatisfied).toBe(true)
    expect(done.messages.some(m => m.role === "user" && m.autoKick === true)).toBe(false)
    // Ретрай-ход не упал в легаси-ветку: callId оригинальные, resume-указание
    // вошло в протокол с маркером economyAutoKick.
    const retried = done.messages.findLast(m => m.role === "assistant")!
    const proto = retried.role === "assistant" ? retried.protocolMessages ?? [] : []
    expect(proto.some(m => m.role === "user" && m.economyAutoKick === true && m.content.includes("сбоем сети или лимитом"))).toBe(true)
    expect(proto.some(m => m.toolCallId === "r1")).toBe(true)
    // И провалившийся ход сохранил протокол чекпоинта, когда он целостен.
    expect(ok.calls[0].some(m => m.toolCallId?.startsWith("history_"))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// D-04 (P1): Zero-Probe Fast Path — минус один полный LLM-запрос на ход
// ---------------------------------------------------------------------------

describe("c17 · D-04 (P1): Zero-Probe Fast Path", () => {
  it("закрытый трекер + реальная работа + чистый финал → ход принят БЕЗ пробы", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const { svc, client } = mkService([
      { toolCalls: [
        { id: "t1", name: "tasks__set", arguments: { tasks: ["прочитать файл"] } },
        { id: "w1", name: READ_TOOL.name, arguments: { path: "/a" } },
      ] },
      { toolCalls: [{ id: "t2", name: "tasks__advance", arguments: {} }] },
      { text: "Задача выполнена: файл прочитан и обработан." },
    ])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // Ровно 3 запроса: инструменты → advance → финальный текст. Пробы нет.
    expect(client.calls.length).toBe(3)
    expect(client.calls.flat().some(m => m.content.includes("Ты всё сделал?"))).toBe(false)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })

  it("маркер незавершённости («если хотите…») возвращает пробу", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const { svc, client } = mkService([
      { toolCalls: [
        { id: "t1", name: "tasks__set", arguments: { tasks: ["прочитать файл"] } },
        { id: "w1", name: READ_TOOL.name, arguments: { path: "/a" } },
      ] },
      { toolCalls: [{ id: "t2", name: "tasks__advance", arguments: {} }] },
      { text: "Готово. Если хотите, могу добавить тесты." },
      { text: "yes" },
    ])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    expect(client.calls.length).toBe(4)
    const probe = client.calls[3].at(-1)
    expect(probe?.role).toBe("user")
    expect(probe?.content).toContain("Ты всё сделал?")
    expect(probe?.economyAutoKick).toBe(true)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })

  it("незакрытый трекер → проба и ребука, fast path не срабатывает", async () => {
    const { chat } = setup({ poolMode: "worker" })
    setChatPersistMode(chat.id, true)
    const { svc, client } = mkService([
      { toolCalls: [
        { id: "t1", name: "tasks__set", arguments: { tasks: ["шаг 1", "шаг 2"] } },
        { id: "w1", name: READ_TOOL.name, arguments: { path: "/a" } },
      ] },
      { toolCalls: [{ id: "t2", name: "tasks__advance", arguments: {} }] },
      { text: "Всё сделано." },
      { text: "yes" },
      { toolCalls: [{ id: "t3", name: "tasks__advance", arguments: {} }] },
      { text: "yes" },
    ])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // Запрос 3 — финальный текст без «yes»: fast path НЕ сработал (трекер не
    // закрыт) — пошла проба. Запрос 4 — «yes» при открытом шаге: ребука.
    const probe = client.calls[3].at(-1)
    expect(probe?.content).toContain("Ты всё сделал?")
    expect(client.calls[4].some(m => m.role === "user" && m.content.includes("список задач не закрыт"))).toBe(true)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })
})
})

describe("из tz13-c21-audit-fixes", () => {afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------ B2 (P1): ingest до saveArtifact --------------------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[], providerId: string) { return scriptedClient(script, { provider: { id: providerId, model: "m1" }, abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const ASK_TOOL: ToolDef = { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }

function setupSession(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean; economy?: boolean }) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "c21-session-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  if (settings) updateProject(project.id, { settings })
  const chat = createChat(project.id)
  const c = getChat(chat.id)!
  if (opts?.persist) c.persistMode = true
  if (opts?.economy) c.tokenEconomy = true
  persistChatToDisk(c)
  return { project, chat }
}

let leaseSeq = 0

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult>, contextTokens = 100_000) {
  return createTestStand({ client: mkClient(script, `fake-tz13c21auditfixesg-${++leaseSeq}`), host: mkHost(hostResults), listTools: () => [READ_TOOL, ASK_TOOL], lease: (client) => mkLease(client, contextTokens, `prov-tz13c21auditfixesg-${leaseSeq}`) })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 15_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/* ------------------ B5 (P1): потолок проб за ход ------------------------- */

describe("c21 · B5/P1: жёсткий потолок persistProbes за ход", () => {
  it("«проба → мелкое чтение → текст» останавливается на 9-й пробе (MAX=8)", async () => {
    const { chat } = setupSession({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай анализ", at: Date.now() })
    // Цикл: чтение (РАЗНЫЕ пути — loop-guard не должен ловить сигнатуру)
    // + разный текст (сбрасывает счётчик одинаковых) — до фикса крутилось
    // до maxIterations/бюджета.
    const script: Scripted[] = []
    for (let probe = 0; probe <= 9; probe++) {
      script.push({ toolCalls: [{ id: `p${probe}`, name: "fsx__read_file", arguments: { path: `/proj/notes-${probe}.md` } }] })
      script.push({ text: `Промежуточный отчёт номер ${probe}: часть работы сделана, продолжаю дальше. Если потребуется, добавлю детали.` })
    }
    const { svc } = mkService(script, { "fsx__read_file": { content: [{ type: "text", text: "заметка" }], isError: false } })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 30_000)
    // c21-rev2 (ре-аудит c21, N1/P1): hardProbeCap останавливает ход СРАЗУ —
    // текст заметки сменился с эскалационного на «бюджет исчерпан, ход
    // остановлен» (эскалации на следующую модель больше нет).
    const hardCapNote = events.find((e) => e.type === "note" && e.text.includes("исчерпан бюджет проверок окончания"))
    expect(hardCapNote).toBeTruthy()
    expect(events.some((e) => e.type === "done")).toBe(true)
  })
})

/* ------------------ B9 (P2): Zero-Probe на аналитике --------------------- */

describe("c21 · B9/P2: Zero-Probe Fast Path на аналитических ответах", () => {
  it("ход с исследованием (чтение) и полным ответом принимается без пробы", async () => {
    const { chat } = setupSession({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "проанализируй код", at: Date.now() })
    const { svc, client } = mkService(
      [
        { toolCalls: [{ id: "a1", name: "fsx__read_file", arguments: { path: "/proj/src.ts" } }] },
        { text: "Анализ завершён: модуль состоит из трёх слоёв, циклических зависимостей нет, точка роста — кэш запросов. Рекомендации применил в отчёте выше." },
      ],
      { "fsx__read_file": { content: [{ type: "text", text: "export const x = 1\n".repeat(20) }], isError: false } },
    )
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 15_000)
    // Один LLM-запрос на инструмент + один на финальный текст: пробы нет.
    expect(client.calls.length).toBe(2)
    expect(events.some((e) => e.type === "note" && e.text.includes("без дополнительной проверки"))).toBe(true)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })
})
})

describe("из tz13-c21-rev2-audit-fixes", () => {afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------------------ харнесс ---------------------------------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[], providerId: string) { return scriptedClient(script, { provider: { id: providerId, model: "m1" }, abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const ASK_TOOL: ToolDef = { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }

function setupSession(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean; economy?: boolean }) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "c21r2-session-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  if (settings) updateProject(project.id, { settings })
  const chat = createChat(project.id)
  const c = getChat(chat.id)!
  if (opts?.persist) c.persistMode = true
  if (opts?.economy) c.tokenEconomy = true
  persistChatToDisk(c)
  return { project, chat }
}

let leaseSeq = 0

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult>, contextTokens = 100_000) {
  return createTestStand({ client: mkClient(script, `fake-tz13c21rev2auditfixesg-${++leaseSeq}`), host: mkHost(hostResults), listTools: () => [READ_TOOL, ASK_TOOL], lease: (client) => mkLease(client, contextTokens, `prov-tz13c21rev2auditfixesg-${leaseSeq}`) })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 15_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/* --------------- N1 (P1): hardProbeCap без каскада по пулу --------------- */

describe("c21-rev2 · N1/P1: hardProbeCap останавливает ход без эскалации пула", () => {
  it("бюджет проб исчерпан на модели A — модель B не запускается, ложных failure() нет", async () => {
    const { chat } = setupSession({ confirmMode: "auto" }, { persist: true })
    appendMessage(chat.id, { role: "user", text: "сделай анализ", at: Date.now() })
    // Тот же цикл «проба → мелкое чтение → разный текст», что и в приёмке
    // B5: до 9-й пробы (persistProbes = 9 > MAX_PERSIST_PROBES_PER_TURN = 8).
    const script: Scripted[] = []
    for (let probe = 0; probe <= 9; probe++) {
      script.push({ toolCalls: [{ id: `p${probe}`, name: "fsx__read_file", arguments: { path: `/proj/notes-${probe}.md` } }] })
      script.push({ text: `Промежуточный отчёт номер ${probe}: часть работы сделана, продолжаю дальше. Если потребуется, добавлю детали.` })
    }
    const clientA = mkClient(script, "fake-A")
    const clientB = mkClient(script, "fake-B")
    const failuresA: string[] = []
    const failuresB: string[] = []
    const leaseA: EndpointLease = { ...mkLease(clientA, 100_000, "provA"), failure: (error) => failuresA.push(String(error)) }
    const leaseB: EndpointLease = { ...mkLease(clientB, 100_000, "provB"), failure: (error) => failuresB.push(String(error)) }
    let acquired = 0
    const svc = createTestSessionService({
      host: mkHost({ "fsx__read_file": { content: [{ type: "text", text: "заметка" }], isError: false } }),
      listTools: () => [READ_TOOL, ASK_TOOL],
      // Стартовый acquire — модель A; любой повторный (эскалация) — модель B.
      acquire: () => (acquired++ === 0 ? leaseA : leaseB),
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 30_000)

    // Ход остановлен именно бюджетом проб (не «замены нет», не maxIterations).
    const hardCapNote = events.find((e) => e.type === "note" && e.text.includes("исчерпан бюджет проверок окончания"))
    expect(hardCapNote).toBeTruthy()
    expect(events.some((e) => e.type === "done")).toBe(true)

    // Каскада нет: модель B не получила НИ ОДНОГО LLM-вызова...
    expect(clientB.calls.length).toBe(0)
    // ...acquire дёргался только на старт хода (эскалации не было)...
    expect(acquired).toBe(1)
    // ...и ни один lease не получил ложного failure() (в т.ч. модель A —
    // она не «зациклилась», бюджет — атрибут хода, а не модели).
    expect(failuresA.length).toBe(0)
    expect(failuresB.length).toBe(0)
  })
})

describe("c21-rev2 · N3/P2: zeroProbe после упрощения (мёртвый editedThisTurn убран)", () => {
  it("закрытый трекер задач + реальная работа — fast-path без пробы (2 LLM-запроса)", async () => {
    const { chat } = setupSession({ confirmMode: "auto" }, { persist: true })
    const c = getChat(chat.id)!
    c.tasks = [{ text: "прочитать исходник", status: "done" }]
    persistChatToDisk(c)
    appendMessage(chat.id, { role: "user", text: "проанализируй код", at: Date.now() })
    const { svc, client } = mkService(
      [
        { toolCalls: [{ id: "a1", name: "fsx__read_file", arguments: { path: "/proj/src.ts" } }] },
        { text: "Анализ завершён: модуль состоит из трёх слоёв, циклических зависимостей нет, точка роста — кэш запросов." },
      ],
      { "fsx__read_file": { content: [{ type: "text", text: "export const x = 1\n".repeat(20) }], isError: false } },
    )
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 15_000)
    // Один LLM-запрос на инструмент + один на финальный текст: пробы нет.
    expect(client.calls.length).toBe(2)
    expect(events.some((e) => e.type === "note" && e.text.includes("без дополнительной проверки"))).toBe(true)
    expect(legacyGoal(getChat(chat.id)).persistSatisfied).toBe(true)
  })
})
})
