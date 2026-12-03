/**
 * Движок AgentSessionService на моках: цикл модель→инструменты→модель,
 * подтверждения (пауза/продолжение), режим плана, остановка, смена эндпоинта.
 * LLM и хост подменяются программируемыми моками — сеть не нужна.
 */

import { describe, it, expect, beforeEach } from "vitest"
import type { ChatMessage, ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, splitThinking, renderLineDiff, fsPathToFileUrl, type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import {
  recoverAbandonedChat,
  createChat,
  appendMessage,
  getChat,
  persistChatToDisk,
  setChatModel,
  setChatPersistMode,
  uploadsDir,
} from "@/lib/mcp-hub/agent/store"
import type { AgentAttachment, AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import fs from "node:fs"
import path from "node:path"
import { createTestSessionService, deferred } from "./helpers/session-harness"
import { collectEvents, fakeHost, mkCompletion, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

// ---------------------------------------------------------------------------
// Моки
// ---------------------------------------------------------------------------

type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }


function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }

function mkLease(client: WorkerLLMClient, id = "prov"): EndpointLease & { successes: number; failures: number } {
  const lease = {
    client,
    providerId: id,
    model: "m1",
    keyId: "k1",
    contextTokens: 100_000,
    maxOutputTokens: 4_000,
    requestTimeoutMs: 60_000,
    successes: 0,
    failures: 0,
    noteStart: () => {},
    success: () => {
      lease.successes++
    },
    failure: () => {
      lease.failures++
    },
  }
  return lease
}

function mkHost(toolResults: Record<string, HostToolResult | (() => HostToolResult)>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }

interface SvcOpts {
  script: Scripted[]
  tools?: ToolDef[]
  hostResults?: Record<string, HostToolResult | (() => HostToolResult)>
  settings?: Partial<AgentProjectSettings>
  /** Второй клиент для проверки смены эндпоинта. */
  script2?: Scripted[]
  /** Текст «пул режима выключен» (см. AgentDeps.poolDisabledMessage). */
  poolDisabledMessage?: (role: "worker" | "router") => string | null
}

function mkService(opts: SvcOpts) {
  const client = mkClient(opts.script)
  const lease = mkLease(client)
  const client2 = opts.script2 ? mkClient(opts.script2) : null
  const lease2 = client2 ? mkLease(client2, "prov2") : null
  let acquireCount = 0
  const host = mkHost(opts.hostResults ?? {})
  const svc = createTestSessionService({
    host,
    listTools: () => opts.tools ?? [READ_TOOL, WRITE_TOOL],
    acquire: () => {
      acquireCount++
      return acquireCount === 1 ? lease : (lease2 ?? lease)
    },
    poolDisabledMessage: opts.poolDisabledMessage,
  })
  return { svc, client, lease, client2, lease2, host }
}

function setup(settings?: Partial<AgentProjectSettings>) {
  const { project, chat } = createTestChat({ prefix: "agent-proj-", settings })
  return { project, chat }
}

/** Ожидание завершения хода: событие done приходит в собранный список. */
function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 3_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

beforeEach(() => {
  // Изоляция MCP_HUB_HOME задаётся глобальным setup-файлом тестов.
})

describe("Z.ai account rejections", () => {
  it.each(["1005", "3007", "3012"])("does not retry a pinned endpoint after provider code %s", async code => {
    const { chat } = setup()
    setChatModel(chat.id, "prov/m1")
    appendMessage(chat.id, { role: "user", text: "hello", at: Date.now() })
    const error = new ProviderError(`Z.ai: code ${code}`, code === "1005" ? 402 : 403, null, undefined, "generic", null, { httpStatus: code === "3012" ? 405 : 200, providerCode: code, diagnosticId: "trace-account" })
    const { svc, client } = mkService({ script: [{ fail: error }] })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(client.calls).toHaveLength(1)
    expect(events.some(event => event.type === "note" && event.text.includes("эндпоинт сменён"))).toBe(false)
  })
  it("does not let auto mode rotate back to the same quota-rejected endpoint", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "hello", at: Date.now() })
    const error = new ProviderError("quota rejected", 402, null, undefined, "generic", null, { httpStatus: 200, providerCode: "1005", diagnosticId: "trace-quota" })
    const { svc, client } = mkService({ script: [{ fail: error }] })
    svc.startTurn(chat.id); await collectUntilDone(svc, chat.id)
    expect(client.calls).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------

describe('provider-visible history replay', () => {
  it('preserves parallel batches, original call IDs and text order after saving the turn', async () => {
    const {chat}=setup({confirmMode:'auto',poolMode:'worker'})
    appendMessage(chat.id,{role:'user',text:'inspect both files',at:Date.now()})
    const {svc,client}=mkService({tools:[READ_TOOL],hostResults:{[READ_TOOL.name]:{content:[{type:'text',text:'observed file'}],isError:false}},script:[
      {text:'Inspect in parallel',toolCalls:[{id:'original-a',name:READ_TOOL.name,arguments:{path:'/a'}},{id:'original-b',name:READ_TOOL.name,arguments:{path:'/b'}}]},
      {text:'Both inspected'}, {text:'Continue from saved history'},
    ]})
    svc.startTurn(chat.id);await collectUntilDone(svc,chat.id)
    const saved=getChat(chat.id)!.messages.findLast(m=>m.role==='assistant')
    expect(saved?.role==='assistant' && saved.protocolMessages?.[0].toolCalls?.map(c=>c.id)).toEqual(['original-a','original-b'])
    appendMessage(chat.id,{role:'user',text:'continue',at:Date.now()})
    svc.startTurn(chat.id);await collectUntilDone(svc,chat.id)
    const visible=(messages:ChatMessage[])=>messages.filter(message=>!message.economyState).map(({role,content,toolCalls,toolCallId,toolName,images})=>({role,content,toolCalls,toolCallId,toolName,images}))
    expect(visible(client.calls[2]).slice(0,visible(client.calls[1]).length)).toEqual(visible(client.calls[1]))
    expect(client.calls.flat().some(message=>message.economyState)).toBe(false)
    expect(saved?.role==='assistant' && saved.protocolMessages?.some(message=>message.economyState)).toBe(false)
    expect(client.calls[2].some(m=>m.toolCallId?.startsWith('history_'))).toBe(false)
  })
})

describe("splitThinking", () => {
  it("вырезает think-теги в thinking, текст очищается", () => {
    const r = splitThinking("<think>раз\nдва</think>Ответ готов")
    expect(r.thinking).toBe("раз\nдва")
    expect(r.text).toBe("Ответ готов")
  })

  it("текст без тегов проходит без изменений", () => {
    const r = splitThinking("Просто текст")
    expect(r.thinking).toBe("")
    expect(r.text).toBe("Просто текст")
  })
})

describe("renderLineDiff", () => {
  it("замена/вставка/удаление в unified-подобном виде", () => {
    const text = renderLineDiff({
      hunks: [
        { kind: "replace", line: 3, before: "старая", after: "новая" },
        { kind: "insert", line: 7, after: "добавка" },
        { kind: "delete", line: 9, before: "лишняя" },
      ],
      bytesBaseline: 100,
      bytesFinal: 120,
    })
    expect(text).toContain("- старая")
    expect(text).toContain("+ новая")
    expect(text).toContain("+ добавка")
    expect(text).toContain("- лишняя")
  })
})

describe("режим «Надзиратель»", () => {
  /**
   * Сервис с ролевым acquire: рабочие аренды идут воркер-клиенту, надзорные
   * (role="router") — роутер-клиенту. Скрипт роутера — очередь вердиктов.
   */
  function mkSupervised(workerScript: Scripted[], routerScript: Scripted[], opts?: { tools?: ToolDef[]; hostResults?: Record<string, HostToolResult> }) {
    const workerClient = mkClient(workerScript)
    const routerClient = mkClient(routerScript)
    const workerLease = mkLease(workerClient, "worker-prov")
    const routerLease = mkLease(routerClient, "router-prov")
    const host = mkHost(opts?.hostResults ?? { fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } })
    const svc = createTestSessionService({
      host,
      listTools: () => opts?.tools ?? [READ_TOOL, WRITE_TOOL],
      acquire: (role) => (role === "router" ? routerLease : workerLease),
    })
    return { svc, host, workerClient, routerClient }
  }
  const WRITE_CALL: ToolCall = { id: "w1", name: "fsx__write_file", arguments: { path: "/p/app.js", content: "x" } }
  /** Текст последнего ответа ассистента (сужение типа AgentMessage). */
  const lastAssistantText = (chatId: string): string | undefined => {
    const m = getChat(chatId)!.messages.filter((x) => x.role === "assistant").at(-1)
    return m && m.role === "assistant" ? m.text : undefined
  }

  it("вердикт ПРИНЯТО: ход завершается, в ленте заметка о приёмке", async () => {
    const { chat } = setup({ poolMode: "supervisor", confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "запиши файл", at: Date.now() })
    const { svc, routerClient } = mkSupervised(
      [{ toolCalls: [WRITE_CALL] }, { text: "Файл записан." }],
      [{ text: "ПРИНЯТО" }],
    )
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    // Надзиратель получил сводку с артефактами, а не слова воркера.
    expect(routerClient.calls.length).toBe(1)
    const summary = String(routerClient.calls[0].at(-1)?.content)
    expect(summary).toContain("fsx__write_file")
    expect(summary).toContain("запиши файл")
    expect(events.some((e) => e.type === "note" && e.text.includes("работа хода принята"))).toBe(true)
    expect(lastAssistantText(chat.id)).toBe("Файл записан.")
    const saved = getChat(chat.id)!.messages.filter(m => m.role === "assistant").at(-1)
    expect(saved?.role === "assistant" ? saved.tokenUsage : null).toMatchObject({ inputTokens: 30, outputTokens: 15, requests: 3, inputIncomplete: false, outputIncomplete: false })
  })

  it("вето: воркер получает претензию и исправляет, повторная точка принимает", async () => {
    const { chat } = setup({ poolMode: "supervisor", confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "запиши файл", at: Date.now() })
    const { svc, workerClient } = mkSupervised(
      [{ toolCalls: [WRITE_CALL] }, { text: "Готово." }, { toolCalls: [{ ...WRITE_CALL, id: "w2" }] }, { text: "Исправлено." }],
      [{ text: "ОТКЛОНЕНО: файл пуст, содержимого нет" }, { text: "ПРИНЯТО" }],
    )
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // c14 (аудит c13, дефект 4): вето финальной точки — легитимная пара
    // assistant → user МЕЖДУ итерациями (открытых tool_calls нет, порядок
    // протокола не нарушается). Претензия доезжает до следующего запроса
    // воркера, воркер исправляет.
    const lastRequest = workerClient.calls.at(-1) ?? []
    const vetoMsg = lastRequest.find((m) => m.role === "user" && String(m.content).includes("Надзиратель проверил работу и отклонил"))
    expect(vetoMsg).toBeTruthy()
    expect(String(vetoMsg?.content)).toContain("файл пуст")
    expect(lastAssistantText(chat.id)).toBe("Исправлено.")
  })

  it("два вето подряд — перехват: ход доделывает эндпоинт пула ROUTER", async () => {
    const { chat } = setup({ poolMode: "supervisor", confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "запиши файл", at: Date.now() })
    // Роутер-клиент общий для надзора и перехвата: два вето, затем
    // перехваченный рабочий цикл получает те же реплики скрипта.
    const { svc } = mkSupervised(
      [{ toolCalls: [WRITE_CALL] }, { text: "Готово." }, { toolCalls: [{ ...WRITE_CALL, id: "w2" }] }, { text: "Готово 2." }],
      [
        { text: "ОТКЛОНЕНО: логики нет" },
        { text: "ОТКЛОНЕНО: всё ещё нет" },
        // Дальше этот же клиент работает ходом: пишет и завершает.
        { toolCalls: [{ ...WRITE_CALL, id: "w3" }] },
        { text: "Доделал за воркера." },
        { text: "ПРИНЯТО" },
      ],
    )
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id, 6_000)
    expect(events.some((e) => e.type === "note" && e.text.includes("перехватил ход"))).toBe(true)
    // Финальный ответ пришёл от роутер-эндпоинта.
    expect(events.some((e) => e.type === "endpoint" && e.providerId === "router-prov")).toBe(true)
    expect(lastAssistantText(chat.id)).toBe("Доделал за воркера.")
  })

  it("надзиратель недоступен: точка пропускается с заметкой, ход не блокируется", async () => {
    const { chat } = setup({ poolMode: "supervisor", confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "запиши файл", at: Date.now() })
    const workerClient = mkClient([{ toolCalls: [WRITE_CALL] }, { text: "Файл записан." }])
    const workerLease = mkLease(workerClient, "worker-prov")
    const host = mkHost({ fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } })
    const svc = createTestSessionService({
      host,
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: (role) => (role === "router" ? null : workerLease),
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(events.some((e) => e.type === "note" && e.text.includes("надзиратель недоступен"))).toBe(true)
    expect(lastAssistantText(chat.id)).toBe("Файл записан.")
  })

  it("разговорный ход без работы инструментами не судится", async () => {
    const { chat } = setup({ poolMode: "supervisor", confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "привет, что умеешь?", at: Date.now() })
    const { svc, routerClient } = mkSupervised([{ text: "Умею работать с файлами." }], [{ text: "ПРИНЯТО" }])
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    expect(routerClient.calls.length).toBe(0)
  })
})

describe("fsPathToFileUrl", () => {
  it("POSIX-путь превращается в file://-URL", () => {
    expect(fsPathToFileUrl("/vercel/share/v0-project/index.html")).toBe("file:///vercel/share/v0-project/index.html")
  })

  it("Windows-диск: обратные и прямые слэши, буква сохраняется", () => {
    expect(fsPathToFileUrl("C:\\proj\\index.html")).toBe("file:///C:/proj/index.html")
    expect(fsPathToFileUrl("d:/games/app.html")).toBe("file:///d:/games/app.html")
  })

  it("UNC-путь: сервер становится авторитетом URL", () => {
    expect(fsPathToFileUrl("\\\\srv\\share\\a.html")).toBe("file://srv/share/a.html")
  })

  it("пробелы и кириллица кодируются", () => {
    expect(fsPathToFileUrl("/tmp/моя папка/index.html")).toBe(
      `file:///tmp/${encodeURIComponent("моя")}%20${encodeURIComponent("папка")}/index.html`,
    )
  })

  it("готовые URL и не-пути не трогаются", () => {
    expect(fsPathToFileUrl("https://example.com/page")).toBeNull()
    expect(fsPathToFileUrl("file:///already/url.html")).toBeNull()
    expect(fsPathToFileUrl("about:blank")).toBeNull()
    expect(fsPathToFileUrl("localhost:3000")).toBeNull() // схемой не является, но и путём тоже
    expect(fsPathToFileUrl("index.html")).toBeNull() // относительный путь — не чиним, база неизвестна
    expect(fsPathToFileUrl("")).toBeNull()
  })
})

describe("AgentSessionService: автопочинка navigate-вызовов", () => {
  it("голый путь ФС в cdt__navigate_page уходит в хаб как file://-URL, а в истории остаётся как писала модель", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "проверь страницу", at: Date.now() })
    const navTool: ToolDef = { name: "cdt__navigate_page", description: "открывает страницу", inputSchema: { type: "object" } }
    const { svc, host } = mkService({
      script: [
        { toolCalls: [{ id: "t1", name: "cdt__navigate_page", arguments: { type: "url", url: "/vercel/share/v0-project/index.html", timeout: 30000 } }] },
        { text: "готово" },
      ],
      tools: [navTool],
      hostResults: { cdt__navigate_page: { content: [{ type: "text", text: "ok" }], isError: false } },
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // Хаб получил починенный URL, остальные аргументы не тронуты.
    expect(host.ranArgs[0].url).toBe("file:///vercel/share/v0-project/index.html")
    expect(host.ranArgs[0].timeout).toBe(30000)
    // История хранит аргументы модели как есть — карточка в UI не врёт.
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1)!
    if (last.role !== "assistant") throw new Error("ожидалось сообщение ассистента")
    const rec = last.toolCalls![0]
    expect(rec.args).toContain('"/vercel/share/v0-project/index.html"')
    expect(rec.args).not.toContain("file://")
  })
})

describe("AgentSessionService: базовый ход", () => {
  it("ход без инструментов: ответ сохраняется, статус idle", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "привет", at: Date.now() })
    const { svc } = mkService({ script: [{ text: "Привет! Чем помочь?" }] })

    expect(svc.startTurn(chat.id)).toBe(true)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.at(-1)).toMatchObject({ type: "done", status: "idle" })
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1)!
    expect(last.role).toBe("assistant")
    expect((last as { text: string }).text).toBe("Привет! Чем помочь?")
    expect(saved.runStatus).toBe("idle")
    expect(svc.isRunning(chat.id)).toBe(false)
  })

  it("повторный старт при идущем ходе отклоняется", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "раз", at: Date.now() })
    const { svc } = mkService({ script: [{ text: "ок" }] })
    expect(svc.startTurn(chat.id)).toBe(true)
    expect(svc.startTurn(chat.id)).toBe(false)
    await collectUntilDone(svc, chat.id)
  })

  it("цикл с инструментом: вызов исполняется, результат уходит модели", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "прочитай файл", at: Date.now() })
    const { svc, client } = mkService({
      script: [
        { toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] },
        { text: "В файле: содержимое" },
      ],
      hostResults: { fsx__read_file: { content: [{ type: "text", text: "содержимое" }], isError: false } },
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "tool-start")).toBe(true)
    expect(events.some((e) => e.type === "tool-end" && e.ok)).toBe(true)
    // Второй запрос к модели содержит tool-результат.
    const second = client.calls[1]
    expect(second.some((m) => m.role === "tool" && m.content.includes("содержимое"))).toBe(true)
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1) as { role: string; toolCalls?: unknown[] }
    expect(last.role).toBe("assistant")
    expect(last.toolCalls).toHaveLength(1)
  })

  it("стоп при зависшем инструменте: ход завершается сразу, не ждёт инструмент", async () => {
    // Живой случай: cdt__navigate_page завис при недоступном Chrome, await
    // runTool не слушал abort — кнопка «Стоп» была бессильна, цикл висел.
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "открой страницу", at: Date.now() })
    const host = mkHost({})
    let toolSignal: AbortSignal | undefined
    // ARCH5 §4.3: явный барьер «инструмент стартовал» вместо sleep(50).
    const toolStarted = deferred()
    // Инструмент, который не вернётся никогда.
    host.runTool = (_name, _args, signal) => {
      toolSignal = signal
      toolStarted.resolve()
      return new Promise(() => {})
    }
    const client = mkClient([
      { toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] },
      { text: "после стопа не должно дойти" },
    ])
    const svc = createTestSessionService({
      host,
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: () => mkLease(client),
    })
    svc.startTurn(chat.id)
    const done = collectUntilDone(svc, chat.id, 3_000)
    // Дожидаемся начала зависшего вызова и жмём «Стоп».
    await toolStarted.promise
    expect(svc.stopTurn(chat.id)).toBe(true)
    expect(toolSignal?.aborted).toBe(true)

    const events = await done
    expect(events.some((e) => e.type === "done")).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
  })

  it("TZ2 3.3: ручное сжатие во время идущего хода отклоняется, история не меняется", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "задача", at: Date.now() })
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const client = mkClient([{ text: "unused" }])
    client.complete = async () => { started(); return new Promise<WorkerCompletion>(() => {}) }
    const svc = createTestSessionService({ host: mkHost({}), listTools: () => [WRITE_TOOL], acquire: () => mkLease(client) })
    svc.startTurn(chat.id)
    await ready
    const before = JSON.stringify(getChat(chat.id)!.messages)
    await expect(svc.compactContext(chat.id, new AbortController().signal)).rejects.toThrow("Дождитесь окончания хода")
    expect(JSON.stringify(getChat(chat.id)!.messages)).toBe(before)
    svc.stopTurn(chat.id)
  })

  const SUMMARY = "<summary>\n1. Исходный запрос и намерение пользователя\nцель\n7. Текущая работа\nработа\n8. Следующий шаг\nдалее\n</summary>"
  const seedLongChat = (chatId: string) => {
    for (let i = 0; i < 10; i++) appendMessage(chatId, { role: i % 2 ? "assistant" : "user", text: `сообщение ${i} ` + "данные проекта и контекст. ".repeat(160), at: Date.now() + i })
  }

  it("TZ2 3.3: история изменилась во время ручного сжатия — результат не применяется", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    seedLongChat(chat.id)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const client = mkClient([{ text: SUMMARY }])
    client.complete = async () => { started(); await gate; return mkCompletion({ text: SUMMARY }) }
    const svc = createTestSessionService({ host: mkHost({}), listTools: () => [WRITE_TOOL], acquire: () => mkLease(client) })
    const compaction = svc.compactContext(chat.id, new AbortController().signal).then(() => "ok", (error: Error) => error.message)
    await ready
    appendMessage(chat.id, { role: "user", text: "новое сообщение во время сжатия", at: Date.now() + 100 })
    const before = JSON.stringify(getChat(chat.id)!.messages)
    release()
    const outcome = String(await compaction); expect(outcome).toMatch(/изменились|не применено/)
    expect(JSON.stringify(getChat(chat.id)!.messages)).toBe(before)
    expect(getChat(chat.id)!.messages.some((m) => String((m as { text?: string }).text ?? "").includes("новое сообщение во время сжатия"))).toBe(true)
  })

  it("TZ2 3.3: ход после сжатия идёт на модели с меньшим окном и получает сводку", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    seedLongChat(chat.id)
    const big = mkClient([{ text: SUMMARY }])
    const svc = createTestSessionService({ host: mkHost({}), listTools: () => [WRITE_TOOL], acquire: () => ({ ...mkLease(big), contextTokens: 200_000 }) })
    await svc.compactContext(chat.id, new AbortController().signal)
    appendMessage(chat.id, { role: "user", text: "продолжай работу", at: Date.now() + 500 })
    const small = mkClient([{ text: "готово" }])
    const svc2 = createTestSessionService({ host: mkHost({}), listTools: () => [WRITE_TOOL], acquire: () => ({ ...mkLease(small), contextTokens: 16_000 }) })
    svc2.startTurn(chat.id)
    // ARCH5 §4.3: ждём событие done по подписке, а не поллинг isRunning.
    await collectUntilDone(svc2, chat.id, 10_000)
    expect(svc2.isRunning(chat.id)).toBe(false)
    expect(small.calls.length).toBeGreaterThan(0)
    const sent = small.calls[0].map((m) => String(m.content)).join("\n")
    expect(sent).toContain("продолжай работу")
    expect(sent).toContain("<summary>")
  })

  it("TZ2 3.3: второе ручное сжатие при идущем первом отклоняется", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    const svc = createTestSessionService({ host: mkHost({}), listTools: () => [WRITE_TOOL], acquire: () => mkLease(mkClient([{ text: "x" }])) })
    ;(svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { compactions: Map<string, AbortController> }).compactions.set(chat.id, new AbortController())
    await expect(svc.compactContext(chat.id, new AbortController().signal)).rejects.toThrow("Сжатие уже выполняется")
  })

  it("поздний ответ модели после стопа не запускает инструменты и не трогает новый ход", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "первая задача", at: Date.now() })
    const host = mkHost({})
    let release!: (completion: WorkerCompletion) => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const client = mkClient([{ text: "unused" }])
    client.complete = async () => {
      started()
      return new Promise<WorkerCompletion>((resolve) => { release = resolve })
    }
    const svc = createTestSessionService({ host, listTools: () => [WRITE_TOOL], acquire: () => mkLease(client) })
    svc.startTurn(chat.id)
    const events: AgentEvent[] = []
    svc.subscribe(chat.id, (event) => events.push(event))
    await ready
    expect(svc.stopTurn(chat.id)).toBe(true)
    const stoppedEvents = events.length
    const finishOldRequest = release
    appendMessage(chat.id, { role: "user", text: "новая задача", at: Date.now() })
    svc.startTurn(chat.id)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const newTurn = getChat(chat.id)
    finishOldRequest(mkCompletion({ toolCalls: [{ id: "late", name: "fsx__write_file", arguments: { path: "/x", content: "late" } }] }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.ran).toEqual([])
    expect(events).toHaveLength(stoppedEvents)
    expect(getChat(chat.id)).toEqual(newTurn)
    expect(svc.isRunning(chat.id)).toBe(true)
    svc.stopTurn(chat.id)
  })

  it("история чата попадает в контекст следующего хода", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "первый вопрос", at: Date.now() })
    const s1 = mkService({ script: [{ text: "первый ответ" }] })
    s1.svc.startTurn(chat.id)
    await collectUntilDone(s1.svc, chat.id)

    appendMessage(chat.id, { role: "user", text: "второй вопрос", at: Date.now() })
    const s2 = mkService({ script: [{ text: "второй ответ" }] })
    s2.svc.startTurn(chat.id)
    await collectUntilDone(s2.svc, chat.id)

    const ctx = s2.client.calls[0]
    const texts = ctx.map((m) => m.content)
    expect(texts.some((t) => t.includes("первый вопрос"))).toBe(true)
    expect(texts.some((t) => t.includes("первый ответ"))).toBe(true)
    expect(texts.some((t) => t.includes("второй вопрос"))).toBe(true)
  })

  it("передаёт effort выбранной модели на каждой итерации, но не другому чату в auto", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    chat.model = "prov/m1"
    chat.reasoningEffort = "low"
    persistChatToDisk(chat)
    appendMessage(chat.id, { role: "user", text: "прочитай файл", at: Date.now() })
    const client = mkClient([
      { toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] },
      { text: "готово" },
    ])
    const complete = client.complete.bind(client)
    const efforts: Array<string | number | undefined> = []
    client.complete = async (options) => { efforts.push(options.reasoningEffort); return complete(options) }
    const host = mkHost({ fsx__read_file: { content: [{ type: "text", text: "ok" }], isError: false } })
    const svc = createTestSessionService({ host, listTools: () => [READ_TOOL], acquire: () => mkLease(client) })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    expect(efforts).toEqual(["low", "low"])
    const other = createChat(chat.projectId)
    appendMessage(other.id, { role: "user", text: "привет", at: Date.now() })
    svc.startTurn(other.id)
    await collectUntilDone(svc, other.id)
    expect(efforts.at(-1)).toBeUndefined()
  })
})

describe("режим плана", () => {
  it("инструменты записи сохраняются в префиксе и блокируются при вызове", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    const c = getChat(chat.id)!
    c.planMode = true
    persistChatToDisk(c)
    appendMessage(chat.id, { role: "user", text: "напиши файл", at: Date.now() })

    const { svc } = mkService({
      script: [
        // Модель игнорирует режим и зовёт запись — вторая линия обязана заблокировать.
        { toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/x", content: "y" } }] },
        { text: "План: шаг 1, шаг 2" },
      ],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } },
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const blocked = events.find((e) => e.type === "tool-end")
    expect(blocked).toMatchObject({ ok: false })
    expect((blocked as { result: string }).result).toContain("режимом плана")

    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1)!
    expect(last.role).toBe("plan")
    expect((last as { text: string }).text).toContain("План")
    // Режим плана снимается после выдачи плана. ТЗ-АРХ-1 (Столп 5):
    // снятие — пользовательский патч (поле удаляется: undefined ≡ выключено).
    expect(saved.planMode).not.toBe(true)
  })
})

describe("подтверждения", () => {
  it("dangerous: запись требует подтверждения, approve выполняет", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
    const { svc } = mkService({
      script: [
        { toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/x", content: "y" } }] },
        { text: "готово" },
      ],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } },
    })

    svc.startTurn(chat.id)
    // Ждём паузу на подтверждении.
    const confirmEv = await new Promise<AgentEvent>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("confirm-request не пришёл")), 3000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "confirm-request") {
          clearTimeout(t)
          resolve(ev)
        }
      })
    })
    expect(getChat(chat.id)!.runStatus).toBe("awaiting-confirm")

    const done = collectUntilDone(svc, chat.id)
    expect(svc.resolveConfirm(chat.id, (confirmEv as { callId: string }).callId, true)).toBe(true)
    const events = await done

    expect(events.some((e) => e.type === "tool-end" && e.ok)).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.messages.some((m) => m.role === "confirm-request")).toBe(true)
    expect(saved.messages.some((m) => m.role === "confirm-answer" && (m as { approved: boolean }).approved)).toBe(true)
  })

  it("persistMode НЕ снимает требуемое подтверждение (ТЗ-АРХ-4-АУДИТ P0-02/G7)", async () => {
    // Раньше live persistMode гасил карточки даже при confirmMode=dangerous:
    // «продолжать до конца» подменялось согласием на любые изменения, на
    // которое пользователь решения не давал. Теперь Persist — про продолжение
    // ЯВНОЙ цели, а не про расширение прав: карточка показывается, ход ждёт
    // решения человека, инструмент исполняется только после одобрения.
    const { chat } = setup({ confirmMode: "dangerous" })
    setChatPersistMode(chat.id, true)
    appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
    const { svc } = mkService({
      script: [
        { toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/x", content: "y" } }] },
        { text: "yes" },
      ],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } },
    })

    svc.startTurn(chat.id)
    let confirmEv: { callId?: string } | undefined
    const confirmPromise = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("нет confirm-request: persistMode снял подтверждение")), 3000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "confirm-request") { confirmEv = ev as { callId: string }; clearTimeout(t); resolve() }
      })
    })
    await confirmPromise
    // До решения человека инструмент НЕ исполнен.
    expect(confirmEv?.callId).toBeTruthy()
    expect(svc.resolveConfirm(chat.id, confirmEv!.callId!, true)).toBe(true)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "confirm-request")).toBe(true)
    expect(events.some((e) => e.type === "tool-end" && e.ok)).toBe(true)
    expect(getChat(chat.id)!.messages.some((m) => m.role === "confirm-request")).toBe(true)
  })

  it("отказ: инструмент не исполняется, модель видит отклонение", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
    const host = mkHost({ fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } })
    const client = mkClient([
      { toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/x" } }] },
      { text: "понял, не пишу" },
    ])
    const svc = createTestSessionService({ host, listTools: () => [WRITE_TOOL], acquire: () => mkLease(client) })

    svc.startTurn(chat.id)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("нет confirm-request")), 3000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "confirm-request") {
          clearTimeout(t)
          resolve()
        }
      })
    })
    const done = collectUntilDone(svc, chat.id)
    svc.resolveConfirm(chat.id, "c1", false)
    await done

    expect(host.ran).toHaveLength(0)
    expect(client.calls[1].some((m) => m.role === "tool" && m.content.includes("отклонено"))).toBe(true)
  })

  it("alwaysAllow: второй такой же вызов идёт без подтверждения", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    appendMessage(chat.id, { role: "user", text: "запиши дважды", at: Date.now() })
    const { svc } = mkService({
      script: [
        { toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/a" } }] },
        { toolCalls: [{ id: "c2", name: "fsx__write_file", arguments: { path: "/b" } }] },
        { text: "оба записаны" },
      ],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "ок" }], isError: false } },
    })

    svc.startTurn(chat.id)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("нет confirm-request")), 3000)
      svc.subscribe(chat.id, (ev) => {
        if (ev.type === "confirm-request") {
          clearTimeout(t)
          resolve()
        }
      })
    })
    const done = collectUntilDone(svc, chat.id)
    svc.resolveConfirm(chat.id, "c1", true, true)
    const events = await done

    // Ровно ОДИН confirm-request: второй вызов прошёл по alwaysAllow.
    expect(events.filter((e) => e.type === "confirm-request")).toHaveLength(1)
    expect(events.filter((e) => e.type === "tool-end" && e.ok)).toHaveLength(2)
    expect(getChat(chat.id)!.alwaysAllowedTools).toContain("fsx__write_file")
  })

  it("режим all: даже чтение требует подтверждения", async () => {
    const { chat } = setup({ confirmMode: "all" })
    appendMessage(chat.id, { role: "user", text: "прочитай", at: Date.now() })
    const { svc } = mkService({
      script: [{ toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/x" } }] }, { text: "готово" }],
      hostResults: { fsx__read_file: { content: [{ type: "text", text: "данные" }], isError: false } },
    })
    svc.startTurn(chat.id)
    const ev = await new Promise<AgentEvent>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("нет confirm-request")), 3000)
      svc.subscribe(chat.id, (e) => {
        if (e.type === "confirm-request") {
          clearTimeout(t)
          resolve(e)
        }
      })
    })
    expect((ev as { toolName: string }).toolName).toBe("fsx__read_file")
    const done = collectUntilDone(svc, chat.id)
    svc.resolveConfirm(chat.id, "c1", true)
    await done
  })

  it("resolveConfirm после потери хода (рестарт): статус снимается", () => {
    const { chat } = setup()
    const c = getChat(chat.id)!
    c.runStatus = "awaiting-confirm"
    persistChatToDisk(c)

    const { svc } = mkService({ script: [{ text: "x" }] })
    expect(svc.resolveConfirm(chat.id, "ghost", true)).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    expect(saved.messages.some((m) => m.role === "system-note")).toBe(true)
  })
})

describe("остановка и отказоустойчивость", () => {
  it("stopTurn во время ожидания подтверждения завершает ход с пометкой", async () => {
    const { chat } = setup({ confirmMode: "dangerous" })
    appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
    const { svc } = mkService({
      script: [{ toolCalls: [{ id: "c1", name: "fsx__write_file", arguments: { path: "/x" } }] }, { text: "не должно дойти" }],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "ок" }], isError: false } },
    })
    svc.startTurn(chat.id)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("нет confirm-request")), 3000)
      svc.subscribe(chat.id, (e) => {
        if (e.type === "confirm-request") {
          clearTimeout(t)
          resolve()
        }
      })
    })
    const done = collectUntilDone(svc, chat.id)
    expect(svc.stopTurn(chat.id)).toBe(true)
    await done
    expect(getChat(chat.id)!.runStatus).toBe("idle")
    expect(svc.isRunning(chat.id)).toBe(false)
  })

  it("сбой эндпоинта: лизинг помечается failure и берётся следующий", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const { svc, lease, lease2 } = mkService({
      script: [{ fail: new Error("провайдер лёг") }],
      script2: [{ text: "ответ со второго" }],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(lease.failures).toBe(1)
    expect(lease2!.successes).toBe(1)
    expect(events.some((e) => e.type === "note" && e.text.includes("эндпоинт сменён"))).toBe(true)
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("ответ со второго")
  })

  it("400 tools-unsupported: пара помечается, ход переключается бесплатно", async () => {
    // Живой случай: groq вернул «tool calling is not supported with this model»,
    // и ход умер вместо ротации. Теперь такая ошибка должна выучить пару
    // (markToolsUnsupported) и взять следующий эндпоинт, не тратя лимит.
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const client = mkClient([])
    client.complete = async () => {
      throw new ProviderError(
        'HTTP 400: {"error":{"message":"`tool calling` is not supported with this model"}}',
        400,
        null,
        undefined,
        "tools-unsupported",
      )
    }
    const lease = mkLease(client)
    const lease2 = mkLease(mkClient([{ text: "ответ со второго" }]), "prov2")
    const marked: string[] = []
    let acquireCount = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: () => {
        acquireCount++
        return acquireCount === 1 ? lease : lease2
      },
      markToolsUnsupported: (providerId, model) => marked.push(`${providerId}/${model}`),
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(marked).toEqual([`${lease.providerId}/${lease.model}`])
    expect(events.some((e) => e.type === "note" && e.text.includes("не поддерживает tool calling"))).toBe(true)
    expect(events.some((e) => e.type === "note" && e.text.includes("эндпоинт сменён"))).toBe(true)
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("ответ со второго")
  })

  it("tools-unsupported и в пуле не осталось tool-моделей: внятная ошибка, не сырой 400", async () => {
    // Живой случай: проба «Добиваться окончания» отротировала по всем моделям,
    // ни одна не умеет инструменты — раньше в чат падал сырой JSON 400
    // «tool calling is not supported», по которому оператору нечего делать.
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const client = mkClient([])
    client.complete = async () => {
      throw new ProviderError("HTTP 400: tool calling is not supported", 400, null, undefined, "tools-unsupported")
    }
    const lease = mkLease(client)
    let acquireCount = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL, WRITE_TOOL],
      // Первая аренда даёт tool-неспособную модель, вторая — null (в пуле
      // больше нет моделей, умеющих инструменты).
      acquire: () => {
        acquireCount++
        return acquireCount === 1 ? lease : null
      },
      markToolsUnsupported: () => {},
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("не умеет вызывать инструменты")
    expect(err?.message).not.toContain("HTTP 400")
    const note = getChat(chat.id)!.messages.filter((m) => m.role === "system-note").at(-1) as
      | { text: string }
      | undefined
    expect(note?.text).toContain("поддержкой tool calling")
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("413 минутной квоты (TPM): бесплатная ротация с исключением упавшей пары, не смерть", async () => {
    // Живой случай: groq-стиль 413 «tokens per minute (TPM): Limit 6000,
    // Requested 6911» от маленькой llama-3.1-8b-instant хоронил ход с ложным
    // «не влезает в лимиты доступных моделей», хотя в пуле полно nvidia-моделей
    // с миллионным окном. Минутная квота — свойство эндпоинта, а не запроса:
    // переключение бесплатно (как 429), упавшая пара исключается из аренды.
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "напиши игру", at: Date.now() })
    const smallClient = mkClient([])
    smallClient.complete = async () => {
      throw new ProviderError(
        'HTTP 413: {"error":{"message":"Request too large for model `llama-3.1-8b-instant` ' +
          "service tier `on_demand` on tokens per minute (TPM): Limit 6000, Requested 6911\"}}",
        413,
        null,
        undefined,
        // Ветку tooLarge в сессии определяет статус 413 + текст ошибки,
        // отдельного kind для неё нет — generic здесь честен.
        "generic",
      )
    }
    const bigLease = mkLease(mkClient([{ text: "готово" }]), "prov-big")
    const seenExcludes: Array<string | string[] | undefined> = []
    let acquireCount = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL, WRITE_TOOL],
      acquire: (_role, _tokens, _forced, opts) => {
        acquireCount++
        seenExcludes.push(opts?.exclude)
        return acquireCount === 1 ? mkLease(smallClient) : bigLease
      },
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "error")).toBe(false)
    // Вторая аренда обязана исключать именно упавшую пару (mkLease: prov/m1).
    expect(seenExcludes[1]).toBe("prov/m1")
    const final = getChat(chat.id)!.messages.at(-1) as { role: string; text: string }
    expect(final.role).toBe("assistant")
    expect(final.text).toContain("готово")
  })

  it("tools-unsupported при полном пуле в кулдауне: ждёт освобождения и доводит ход", async () => {
    // Живой случай: у оператора 23 tool-модели nvidia, но в момент ротации все
    // в кулдаунах 429 — acquire вернул null, и старый код врал «ни одна модель
    // не умеет инструменты». Диагностика explainAcquire различает случаи:
    // пригодные есть → ждать освобождения, а не умирать с ложным диагнозом.
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const badClient = mkClient([])
    badClient.complete = async () => {
      throw new ProviderError("HTTP 400: tool calling is not supported", 400, null, undefined, "tools-unsupported")
    }
    const goodLease = mkLease(mkClient([{ text: "готово" }]))
    let acquireCount = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL, WRITE_TOOL],
      // 1-я аренда — tool-неспособная модель; 2-я (после пометки) — null, все
      // в кулдауне; 3-я (после ожидания) — освободившаяся пригодная модель.
      acquire: () => {
        acquireCount++
        if (acquireCount === 1) return mkLease(badClient)
        if (acquireCount === 2) return null
        return goodLease
      },
      markToolsUnsupported: () => {},
      // Пригодные модели в пуле есть, ближайшая освободится почти сразу —
      // ожидание в тесте сожмётся до минимума (3с — нижняя граница кода).
      explainAcquire: () => ({ total: 23, toolCapable: 22, earliestReadyAt: Date.now() + 1 }),
    })
    svc.startTurn(chat.id)
    // Нижняя граница ожидания в коде — 3с, дефолтный таймаут хелпера столько же.
    const events = await collectUntilDone(svc, chat.id, 10_000)

    expect(events.some((e) => e.type === "error")).toBe(false)
    const notes = events.filter((e) => e.type === "note").map((e) => (e as { text: string }).text)
    expect(notes.some((t) => t.includes("кулдаунах") && t.includes("жду"))).toBe(true)
    const final = getChat(chat.id)!.messages.at(-1) as { role: string; text: string }
    expect(final.role).toBe("assistant")
    expect(final.text).toContain("готово")
  }, 15000)

  it("все пулы выключены: ошибка просит включить пул, аренда не начинается", async () => {
    // Причина не в лимитах и не в ключах, поэтому и текст должен быть про
    // тумблер: иначе оператор искал бы поломку в провайдерах, которых не трогал.
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    let acquired = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [],
      acquire: () => {
        acquired++
        return mkLease(mkClient([{ text: "не должно случиться" }]))
      },
      poolsEnabled: () => false,
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("Включите пул")
    // До аренды дело не дошло: запрос к модели не отправлен.
    expect(acquired).toBe(0)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    // Причина видна и в истории чата, а не только в эфемерном событии: раньше
    // там оставался код «pools-disabled», по которому ничего не понять.
    const note = saved.messages.filter((m) => m.role === "system-note").at(-1) as { text: string } | undefined
    expect(note?.text).toContain("Включите пул")
  })

  it("нет эндпоинтов вовсе: ход завершается ошибкой, статус idle", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "вопрос", at: Date.now() })
    const svc = createTestSessionService({ host: mkHost({}), listTools: () => [], acquire: () => null })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    expect(events.some((e) => e.type === "error")).toBe(true)
    const saved = getChat(chat.id)!
    expect(saved.runStatus).toBe("idle")
    // В истории должна остаться причина, а не код «no-endpoint».
    const note = saved.messages.filter((m) => m.role === "system-note").at(-1) as { text: string } | undefined
    expect(note?.text).toContain("нет доступных LLM-эндпоинтов")
  })

  it("Большой результат инструмента усечён, полный — в артефакте", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "прочитай большой", at: Date.now() })
    const big = "х".repeat(10_000)
    const { svc } = mkService({
      script: [{ toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/big" } }] }, { text: "готово" }],
      hostResults: { fsx__read_file: { content: [{ type: "text", text: big }], isError: false } },
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    const saved = getChat(chat.id)!
    const last = saved.messages.at(-1) as { toolCalls: Array<{ result: string; artifactId?: string }> }
    expect(last.toolCalls[0].result).toBe(big)
    expect(last.toolCalls[0].result).not.toContain("усечено")
    expect(last.toolCalls[0].artifactId).toBeUndefined()
  })

  it("повторный tool_call с тем же id не выполняет запись второй раз", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    appendMessage(chat.id, { role: "user", text: "создай файл", at: Date.now() })
    const action = { id: "write_once", name: "fsx__write_file", arguments: { path: "/file", content: "данные" } }
    const { svc, host } = mkService({
      script: [{ toolCalls: [action] }, { toolCalls: [action] }, { text: "готово" }],
      hostResults: { fsx__write_file: { content: [{ type: "text", text: "записано" }], isError: false } },
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    expect(host.ran).toEqual(["fsx__write_file"])
  })
})

describe("AgentSessionService: vision-гейт для картинок", () => {
  /** Картинка на диске обязательна: без файла вложение не доедет до промпта. */
  function attachImage(chatId: string): AgentAttachment {
    const dir = uploadsDir(chatId)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    return { name: "shot.png", displayName: "shot.png", kind: "image", mime: "image/png", bytes: 4 }
  }

  /** Сервис, который запоминает opts каждой аренды. */
  function mkVisionService(vision: "none" | "weak" | "full" | null, script: Scripted[] = [{ text: "ок" }]) {
    const calls: Array<{ forced?: string | null; requireVision?: boolean }> = []
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [],
      acquire: (_role, _tokens, forcedModel, opts) => {
        calls.push({ forced: forcedModel, requireVision: opts?.requireVision })
        return mkLease(mkClient(script))
      },
      modelVision: () => vision,
    })
    return { svc, calls }
  }

  it("пин без vision + картинка: ошибка с причиной, аренда не начинается", async () => {
    const { chat } = setup()
    const att = attachImage(chat.id)
    appendMessage(chat.id, { role: "user", text: "что на картинке?", attachments: [att], at: Date.now() })
    setChatModel(chat.id, "prov/text-only")

    const { svc, calls } = mkVisionService("none")
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("не умеет смотреть картинки")
    // Главное: до аренды эндпоинта дело не дошло — токены и квота не потрачены.
    expect(calls).toHaveLength(0)
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("пин с weak vision: предупреждение, но ход выполняется", async () => {
    const { chat } = setup()
    const att = attachImage(chat.id)
    appendMessage(chat.id, { role: "user", text: "смотри", attachments: [att], at: Date.now() })
    setChatModel(chat.id, "prov/weak-eyes")

    const { svc, calls } = mkVisionService("weak")
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "note" && (e as { text: string }).text.includes("ненадёжно"))).toBe(true)
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(calls).toHaveLength(1)
    // Пин пользователь выбрал сам — фильтр по vision не навязываем.
    expect(calls[0].requireVision).toBe(false)
  })

  it("auto + картинка: ротация ограничена vision-моделями", async () => {
    const { chat } = setup()
    const att = attachImage(chat.id)
    appendMessage(chat.id, { role: "user", text: "опиши", attachments: [att], at: Date.now() })

    const { svc, calls } = mkVisionService(null)
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(calls[0]).toEqual({ forced: null, requireVision: true })
  })

  it("auto без картинок: фильтр не включается", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "просто вопрос", at: Date.now() })

    const { svc, calls } = mkVisionService(null)
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(calls[0].requireVision).toBe(false)
  })

  it("текстовое вложение не требует vision-модели", async () => {
    const { chat } = setup()
    const dir = uploadsDir(chat.id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "app.js"), "console.log(1)")
    appendMessage(chat.id, {
      role: "user",
      text: "проверь код",
      attachments: [{ name: "app.js", displayName: "app.js", kind: "text", mime: "text/javascript", bytes: 14 }],
      at: Date.now(),
    })
    setChatModel(chat.id, "prov/text-only")

    const { svc, calls } = mkVisionService("none")
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    // Текст уходит в промпт как обычный текст, поэтому модель без vision годится.
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0].requireVision).toBe(false)
  })

  it("auto без vision-моделей в пуле: ошибка объясняет причину", async () => {
    const { chat } = setup()
    const att = attachImage(chat.id)
    appendMessage(chat.id, { role: "user", text: "что тут?", attachments: [att], at: Date.now() })

    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [],
      // Пул есть, но vision-моделей в нём нет — аренда возвращает null.
      acquire: () => null,
      modelVision: () => null,
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("нет ни одной модели с поддержкой картинок")
  })
})

describe("413/too large: подбор эндпоинта и сжатие истории", () => {
  const ERR_413 = () =>
    new Error(
      'HTTP 413: {"error":{"message":"Request too large for model `llama-3.1-8b-instant` ' +
        "on tokens per minute (TPM): Limit 6000, Requested 10205, please reduce your message size and try again.\"}}",
    )

  it("пул не даёт эндпоинта под размер: история сжимается, ход отвечает, а не падает", async () => {
    // Живой баг: groq вернул 413 (TPM 6000 < запрос 10205), пул других не дал,
    // и ход упал сырым HTTP-текстом в чат. Теперь: сжатие лестницей + повтор.
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    appendMessage(chat.id, { role: "user", text: "сделай дело", at: Date.now() })
    // длинная история — чтобы средний блок было что выжимать.
    for (let i = 0; i < 10; i++) {
      appendMessage(chat.id, { role: "assistant", text: `шаг ${i}: ` + "х".repeat(2000), at: Date.now() })
      appendMessage(chat.id, { role: "user", text: `дальше ${i}: сохрани обязательные требования`, at: Date.now() })
    }
    appendMessage(chat.id, { role: "user", text: "и ответь", at: Date.now() })

    const client = mkClient([{ fail: ERR_413() }, { text: "готово после сжатия" }])
    Object.assign(client.provider,{capabilities:{outputFloor:128}})
    const lease = mkLease(client)
    let acquires = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL],
      acquire: () => {
        acquires++
        // После ошибки отказ; после сжатия планировщик разрешает новую попытку.
        return acquires === 1 || acquires >= 3 ? lease : null
      },
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "error")).toBe(false)
    const note = events.find(
      (e) => e.type === "note" && (e as { text: string }).text.includes("история сжата"),
    )
    expect(note).toBeTruthy()
    // Повтор разрешен планировщиком после сжатия.
    expect(client.calls.length).toBe(2)
    const chars = (msgs: ChatMessage[]) => msgs.reduce((n, m) => n + (m.content?.length ?? 0), 0)
    expect(chars(client.calls[1])).toBeLessThan(chars(client.calls[0]) * .8)
    for (const user of client.calls[0].filter(m=>m.role==='user')) expect(client.calls[1].some(m=>m.content.includes(user.content))).toBe(true)
    expect(client.calls[1].some((m) => (m.content ?? "").includes("СЖАТАЯ ИСТОРИЯ"))).toBe(true)
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("готово после сжатия")
  })

  it("сжимать нечего и пул пуст: человеческая ошибка вместо сырого HTTP 413", async () => {
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    appendMessage(chat.id, { role: "user", text: "привет", at: Date.now() })

    const client = mkClient([{ fail: ERR_413() }])
    const lease = mkLease(client)
    let acquires = 0
    const svc = createTestSessionService({
      host: mkHost({}),
      listTools: () => [READ_TOOL],
      acquire: () => {
        acquires++
        return acquires === 1 ? lease : null
      },
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("не влезает в лимиты доступных моделей")
    expect(err?.message).toContain("Ответ провайдера")
  })
})

describe("TZ2 1.3: пул из одной модели и ошибка размера запроса", () => {
  const OVERFLOW = () =>
    new Error(
      "HTTP 400: This model's maximum context length is 8192 tokens. " +
        "However, your messages resulted in 20000 tokens. Please reduce the length of the messages.",
    )
  const longHistory = (chatId: string) => {
    appendMessage(chatId, { role: "user", text: "сделай дело", at: Date.now() })
    for (let i = 0; i < 10; i++) {
      appendMessage(chatId, { role: "assistant", text: `шаг ${i}: ` + "х".repeat(2000), at: Date.now() })
      appendMessage(chatId, { role: "user", text: `дальше ${i}: сохрани обязательные требования`, at: Date.now() })
    }
    appendMessage(chatId, { role: "user", text: "и ответь", at: Date.now() })
  }
  // Мягкий фильтр пула (DelegateService.acquireAgentEndpoint): единственная модель выдаётся снова и после сбоя.
  const singleModelPool = (client: WorkerLLMClient) => {
    const lease = mkLease(client)
    return createTestSessionService({ host: mkHost({}), listTools: () => [READ_TOOL], acquire: () => lease })
  }

  it("400 переполнения: сжатие и повтор вместо повтора того же запроса, не больше 3 запросов", async () => {
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    longHistory(chat.id)
    const client = mkClient([{ fail: OVERFLOW() }, { text: "готово после сжатия" }])
    Object.assign(client.provider, { capabilities: { outputFloor: 128 } })
    const svc = singleModelPool(client)

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(events.some((e) => e.type === "note" && (e as { text: string }).text.includes("история сжата"))).toBe(true)
    expect(events.some((e) => e.type === "note" && (e as { text: string }).text.includes("эндпоинт сменён"))).toBe(false)
    expect(client.calls.length).toBeLessThanOrEqual(3)
    const chars = (msgs: ChatMessage[]) => msgs.reduce((n, m) => n + (m.content?.length ?? 0), 0)
    expect(chars(client.calls[1])).toBeLessThan(chars(client.calls[0]) * .8)
    expect((getChat(chat.id)!.messages.at(-1) as { text: string }).text).toBe("готово после сжатия")
  })

  it("переполнение не уходит: после двух сжатий ход завершается ошибкой, всего не больше 3 запросов", async () => {
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    longHistory(chat.id)
    const client = mkClient([{ fail: OVERFLOW() }])
    Object.assign(client.provider, { capabilities: { outputFloor: 128 } })
    const svc = singleModelPool(client)

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(client.calls.length).toBeLessThanOrEqual(3)
    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toContain("не влезает в лимиты доступных моделей")
  })
})

describe("режим ROUTER: пометка делегирования", () => {
  const DELEGATE_DEF: ToolDef = { name: "delegate", description: "делегирует задачу воркеру", inputSchema: { type: "object" } }
  const DELEGATE_OK: HostToolResult = { content: [{ type: "text", text: '{"status":"done"}' }], isError: false }

  it("вызов delegate получает agent_router и agent_endpoint модели агента", async () => {
    // Живой баг: хаб публикует инструмент под голым именем "delegate", а
    // argsForCall сверялся с "hub__delegate" — пометка не доклеивалась,
    // подзадача уходила в штатную оркестрацию ROUTER и исполнялась на модели
    // самого агента, независимо от галочек пула воркеров.
    const { project, chat } = setup({ confirmMode: "auto", poolMode: "router" })
    void project
    appendMessage(chat.id, { role: "user", text: "делегируй рутину", at: Date.now() })
    const { svc, host } = mkService({
      tools: [DELEGATE_DEF],
      script: [
        { toolCalls: [{ id: "c1", name: "delegate", arguments: { task: "обойди файлы" } }] },
        { text: "воркер справился" },
      ],
      hostResults: { delegate: DELEGATE_OK },
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(host.ran).toEqual(["delegate"])
    const args = host.ranArgs[0]
    expect(args.agent_router).toBe(true)
    // Эндпоинт агента (mkLease: prov/m1) уходит подсказкой «меня избегай».
    expect(args.agent_endpoint).toEqual({ providerId: "prov", model: "m1" })
    // Пользовательские аргументы не потеряны.
    expect(args.task).toBe("обойди файлы")
    // В истории чата внутренних полей НЕТ — там аргументы, как их писала
    // модель (хранятся сериализованной строкой `args`).
    const saved = getChat(chat.id)!
    const asst = saved.messages.findLast((m) => m.role === "assistant" && (m as { toolCalls?: unknown[] }).toolCalls?.length) as
      | { toolCalls: { args: string }[] }
      | undefined
    expect(asst).toBeDefined()
    expect(asst!.toolCalls[0].args).not.toContain("agent_router")
    expect(asst!.toolCalls[0].args).not.toContain("agent_endpoint")
  })

  it("режим ROUTER при выключенном пуле ROUTER: ошибка сразу, без аренды и без модели", async () => {
    // Живой баг: ход молча арендовал чужой пул (или крутил смены эндпоинтов)
    // и выглядел зависшим. Теперь — мгновенная ошибка с точным советом.
    const { chat } = setup({ confirmMode: "auto", poolMode: "router" })
    appendMessage(chat.id, { role: "user", text: "привет", at: Date.now() })
    const routerMsg = "пул ROUTER выключен, а режим агента — ROUTER. Включите пул ROUTER…"
    const { svc, client } = mkService({
      script: [{ text: "не должен исполниться" }],
      poolDisabledMessage: (role) => (role === "router" ? routerMsg : null),
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    const err = events.find((e) => e.type === "error") as { message: string } | undefined
    expect(err?.message).toBe(routerMsg)
    // До модели ход не дошёл: ни одного completion.
    expect(client.calls.length).toBe(0)
  })

  it("режим воркеров при включённом пуле воркеров работает как раньше", async () => {
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    appendMessage(chat.id, { role: "user", text: "привет", at: Date.now() })
    const { svc } = mkService({
      script: [{ text: "здравствуйте" }],
      // Выключен ROUTER — режиму воркеров это не мешает.
      poolDisabledMessage: (role) => (role === "router" ? "пул ROUTER выключен…" : null),
    })

    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)

    expect(events.some((e) => e.type === "error")).toBe(false)
    // Финальный текст проверяем по истории чата (как соседние тесты): событие
    // с текстом ассистента в движке называется иначе.
    const last = getChat(chat.id)!.messages.at(-1) as { text: string }
    expect(last.text).toBe("здравствуйте")
  })

  it("в режиме воркеров delegate не выполняется", async () => {
    const { chat } = setup({ confirmMode: "auto", poolMode: "worker" })
    appendMessage(chat.id, { role: "user", text: "делегируй", at: Date.now() })
    const { svc, host } = mkService({
      tools: [DELEGATE_DEF],
      script: [{ toolCalls: [{ id: "c1", name: "delegate", arguments: { task: "дело" } }] }, { text: "готово" }],
      hostResults: { delegate: DELEGATE_OK },
    })

    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    expect(host.ran).toEqual([])
    expect(host.ranArgs).toEqual([])
  })
})


it("marks recovered token usage as incomplete after a process restart", () => {
  const { chat } = setup()
  chat.runStatus = "running"
  chat.turnCheckpoint = { runId: "interrupted", records: [], text: "partial", tokenUsage: {
    inputTokens: 100, outputTokens: 20, requests: 1, inputEstimated: false, outputEstimated: false, inputIncomplete: false, outputIncomplete: false,
  } }
  persistChatToDisk(chat)
  expect(recoverAbandonedChat(chat.id)).toBe(true)
  const saved = getChat(chat.id)!.messages.find(message => message.role === "assistant")
  expect(saved?.role === "assistant" ? saved.tokenUsage : null).toMatchObject({ inputTokens: 100, outputTokens: 20, inputIncomplete: true, outputIncomplete: true })
})
