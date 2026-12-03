/**
 * [unit]/[transport]/[session] Допуск сетевых попыток и бюджет цели: PreparedRequest + admitNetworkAttempt, UsageLedger (V39-06), идемпотентный claim и барьер записи проекта (V39-07), turnInputBudget.
 *
 * ARCH5 §4.2: тематический доменный набор вместо однотестовых микро-файлов
 * (каждый исходный файл — свой describe: хелперы и хуки остаются в своей области).
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { compatibleFetch } from "@/lib/mcp-hub/delegate/capabilities/runtime"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { createWorkerClient, type ChatMessage, type CompleteOptions, type ToolCall, type ToolDef, type WorkerCompletion, type WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { RequestAdmissionError } from "@/lib/mcp-hub/delegate/request-admission"
import { freezePreparedRequest, admitNetworkAttempt, inspectProviderBody, type AttemptAdmissionState } from "@/lib/mcp-hub/agent/core/prepared-request"
import { prefetchParallelReads, toolAccessDenial, type ToolAccessPlan } from "@/lib/mcp-hub/agent/core/tool-guards"
import { ToolCatalog, type ToolVisibilityContext } from "@/lib/mcp-hub/agent/core/tool-catalog"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { type AgentEvent, type EndpointLease, AgentSessionService } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, getChat, updateProject, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import type { AgentChat, AgentProject, AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import type { ActiveRun } from "@/lib/mcp-hub/agent/session-utils"
import { createTestSessionService } from "./helpers/session-harness"
import { UsageLedger, emptyLedgerState, estimateBodyInputTokens, estimateAttemptCost } from "@/lib/mcp-hub/agent/core/usage-ledger"
import { beginToolAction, finishToolAction, projectWriteConflicts, ToolActionConflictError, resolveToolAction } from "@/lib/mcp-hub/agent/tool-action-journal"
import { deriveGoalSpec } from "@/lib/mcp-hub/agent/core/goal-spec"
import type { LLMProvider } from "@/lib/mcp-hub/delegate/types"
import { TurnUsageMeter } from "@/lib/mcp-hub/agent/turn-usage"
import { budgetState, budgetWarningNote, resolveTurnInputBudget } from "@/lib/mcp-hub/agent/turn-budget"
import { equivalentInputTokens } from "../lib/mcp-hub/delegate/pricing"
import { createTestChat } from "./helpers/session-project"
import { visibilityOf } from "./helpers/turn-config"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"

describe("допуск тела запроса и префетч (C1, T1/T2)", () => {
/**
 * ТЗ V39-09 (C1/T1/T2): единый допуск тела запроса и префетча.
 *
 * Слои:
 *  [transport] — настоящий compatibleFetch: «отправленное» = вызовы send()
 *                мок-транспорта (а не логи);
 *  [unit]      — admitNetworkAttempt / inspectProviderBody на телах трёх
 *                диалектов;
 *  [session]   — AgentSessionService: тело сериализует НАСТОЯЩИЙ previewBody
 *                адаптера, транспорт и вызовы хоста считаются напрямую;
 *  [prefetch]  — prefetchParallelReads с хостом-счётчиком.
 *
 * Отрицательный контроль v39: admitAttempt не существовал — повтор адаптера
 * уходил в сеть без проверки; префетч не видел матрицы ToolCatalog и
 * внутренних вызовов batch_call; резерв префетча — медиана.
 */

const provider = (protocol: "openai" | "anthropic" = "openai") => validateProvider({ id: "v39-09", protocol, model: "test-model", baseUrl: "https://proxy.invalid", capabilities: { modelsDev: "off" }, useProxy: false })!
const TOOL = (name: string): ToolDef => ({ name, description: name, inputSchema: { type: "object" } })
const msgs: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "задание" }]

/* ------------------------------------------------------------------ */
/* [unit] разбор тела трёх диалектов                                    */
/* ------------------------------------------------------------------ */

describe("[unit] inspectProviderBody: пары tool-call/result во всех диалектах", () => {
  it("Chat Completions / Anthropic / Responses: целые пары распознаются, сироты — нет", () => {
    const chat = inspectProviderBody({ messages: [{ role: "assistant", tool_calls: [{ id: "a" }] }, { role: "tool", tool_call_id: "a", content: "x" }] })
    expect(chat.orphanResults).toEqual([]); expect(chat.unansweredCalls).toEqual([])
    const anth = inspectProviderBody({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "b" }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "zzz" }] }] })
    expect(anth.orphanResults).toEqual(["zzz"]); expect(anth.unansweredCalls).toEqual(["b"])
    const resp = inspectProviderBody({ input: [{ type: "function_call", call_id: "c", name: "f" }, { type: "function_call_output", call_id: "c", output: "ok" }] })
    expect(resp.calls).toEqual(["c"]); expect(resp.results).toEqual(["c"])
  })

  it("серверные инструменты (tool_search) не считаются схемами модели; функции — считаются", () => {
    const shape = inspectProviderBody({ tools: [{ type: "function", function: { name: "fs__read" } }, { type: "tool_search" }, { name: "x", input_schema: {} }] })
    expect(shape.functionTools).toEqual(["fs__read", "x"])
  })
})

/* ------------------------------------------------------------------ */
/* [transport] каждая сетевая попытка проходит допуск                   */
/* ------------------------------------------------------------------ */

describe("[transport] C1: несовместимое тело не отправлено, допустимый retry перепроверен", () => {
  const prepared = (over: Parameters<typeof freezePreparedRequest>[0] = { messages: msgs, tools: [TOOL("fs__read")] }) =>
    freezePreparedRequest({ model: "test-model", maxOutputTokens: 1000, inputEstimate: 100, inputLimit: 10_000, ...over })

  const run = async (body: Record<string, unknown>, frozen = prepared(), reserve?: (t: number) => string | null, responses: Array<() => Response> = [() => new Response("ok")]) => {
    const sent: string[] = []
    const state: AttemptAdmissionState = {}
    const opts: CompleteOptions = { messages: msgs, admitAttempt: (b, info) => { admitNetworkAttempt(frozen, b, info, state, reserve) } }
    let error: unknown
    try {
      await compatibleFetch(provider("anthropic"), opts, body, async () => { sent.push(JSON.stringify(body)); return (responses[sent.length - 1] ?? responses.at(-1)!)() })
    } catch (e) { error = e }
    return { sent, error }
  }

  it("схема вне подготовленного набора (подмена после review) → 0 отправок", async () => {
    const { sent, error } = await run({ model: "test-model", max_tokens: 1000, messages: [{ role: "user", content: "задание" }], tools: [{ name: "fs__read", input_schema: {} }, { name: "fs__write", input_schema: {} }] })
    expect(sent).toHaveLength(0)
    expect(error).toBeInstanceOf(RequestAdmissionError)
    expect((error as RequestAdmissionError).code).toBe("changed-after-review")
    expect((error as RequestAdmissionError).sentAttempts).toBe(0)
  })

  it("изображение, которого не было в подготовленном составе → 0 отправок", async () => {
    const { sent, error } = await run({ model: "test-model", max_tokens: 10, messages: [{ role: "user", content: [{ type: "text", text: "задание" }, { type: "image", source: { type: "base64", data: "AA==" } }] }] })
    expect(sent).toHaveLength(0)
    expect((error as RequestAdmissionError).code).toBe("changed-after-review")
  })

  it("выходной лимит выше проверенного → 0 отправок", async () => {
    const { sent, error } = await run({ model: "test-model", max_tokens: 4000, messages: [{ role: "user", content: "задание" }] })
    expect(sent).toHaveLength(0)
    expect((error as RequestAdmissionError).message).toContain("выходной лимит")
  })

  it("вызов без результата / результат без вызова → 0 отправок (protocol)", async () => {
    const a = await run({ model: "test-model", messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t1" }] }, { role: "user", content: "дальше" }] })
    expect(a.sent).toHaveLength(0); expect((a.error as RequestAdmissionError).code).toBe("protocol")
    const b = await run({ model: "test-model", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "nope" }] }] })
    expect(b.sent).toHaveLength(0); expect((b.error as RequestAdmissionError).code).toBe("protocol")
  })

  it("тело больше лимита байт → 0 отправок", async () => {
    const { sent, error } = await run({ model: "test-model", messages: [{ role: "user", content: "x".repeat(5000) }] }, prepared({ messages: msgs, tools: [], maxRequestBytes: 1000 }))
    expect(sent).toHaveLength(0)
    expect((error as RequestAdmissionError).code).toBe("body-bytes")
  })

  it("допустимый retry совместимости (снят cache_control) перепроверен и отправлен: 2 допуска → 2 отправки", async () => {
    let admits = 0
    const frozen = prepared()
    const state: AttemptAdmissionState = {}
    const body: Record<string, unknown> = { model: "test-model", max_tokens: 1000, messages: [{ role: "user", content: [{ type: "text", text: "задание", cache_control: { type: "ephemeral" } }] }] }
    const sent: string[] = []
    await compatibleFetch(provider("anthropic"), { messages: msgs, admitAttempt: (b, info) => { admits++; admitNetworkAttempt(frozen, b, info, state) } }, body, async () => {
      sent.push(JSON.stringify(body)); return sent.length === 1 ? new Response("unsupported cache_control", { status: 400 }) : new Response("ok")
    })
    expect(admits).toBe(2)
    expect(sent).toHaveLength(2)
    expect(sent[1]).not.toContain("cache_control")
  })

  it("retry, не проходящий жёсткий бюджет: вторая попытка НЕ отправлена, sentAttempts=1", async () => {
    let reserved = 0
    const reserve = (tokens: number) => (reserved + tokens > 150 ? "бюджет" : (reserved += tokens, null))
    const body: Record<string, unknown> = { model: "test-model", max_tokens: 1000, messages: [{ role: "user", content: [{ type: "text", text: "задание", cache_control: { type: "ephemeral" } }] }] }
    const { sent, error } = await run(body, prepared(), reserve, [() => new Response("unsupported cache_control", { status: 400 }), () => new Response("ok")])
    expect(sent).toHaveLength(1)
    expect((error as RequestAdmissionError).code).toBe("budget")
    expect((error as RequestAdmissionError).sentAttempts).toBe(1)
  })

  it("состав, проверенный пользователем: повтор адаптера, меняющий скелет (сообщения), требует нового review", () => {
    const frozen = freezePreparedRequest({ messages: msgs, tools: [], reviewed: true })
    const state: AttemptAdmissionState = {}
    admitNetworkAttempt(frozen, { messages: [{ role: "user", content: "задание" }] }, { index: 0, sentAttempts: 0 }, state)
    // Снятие поля совместимости скелет не меняет — допустимо.
    expect(() => admitNetworkAttempt(frozen, { messages: [{ role: "user", content: "задание" }], thinking: undefined }, { index: 1, sentAttempts: 1 }, state)).not.toThrow()
    // Изменение сообщения после review — нет.
    expect(() => admitNetworkAttempt(frozen, { messages: [{ role: "user", content: "другое задание" }] }, { index: 2, sentAttempts: 2 }, state)).toThrow(/нужен новый review/)
  })
})

/* ------------------------------------------------------------------ */
/* [session] настоящий previewBody, мок-транспорт                        */
/* ------------------------------------------------------------------ */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

/** Клиент: тело строит НАСТОЯЩИЙ адаптер; «сеть» — массив transport. */
function transportClient(script: Array<{ text?: string; toolCalls?: ToolCall[] }>, mutate?: (body: Record<string, unknown>, attempt: number) => void, attempts = 1) {
  const real = createWorkerClient(provider("openai"))
  const transport: Array<Record<string, unknown>> = []
  let step = 0
  const client: WorkerLLMClient & { transport: typeof transport } = {
    transport,
    provider: real.provider,
    previewBody: o => real.previewBody!(o),
    async complete(opts) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const body = real.previewBody!(opts)
        mutate?.(body, attempt)
        opts.admitAttempt?.(body, { index: attempt, sentAttempts: attempt })
        transport.push(body)
      }
      const s = script[Math.min(step++, script.length - 1)]!
      const completion: WorkerCompletion = { text: s.text ?? "", toolCalls: s.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
      return completion
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
  return client
}

function countingHost(results: Record<string, string> = {}): DelegateHost & { ran: Array<{ name: string; args: string }> } {
  const ran: Array<{ name: string; args: string }> = []
  return {
    ran,
    async runTool(name, args): Promise<HostToolResult> {
      ran.push({ name, args: JSON.stringify(args) })
      return { content: [{ type: "text", text: results[name] ?? `ok ${name} ${JSON.stringify(args)}` }], isError: false }
    },
    resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "art_1", readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

function sessionSetup(settings: Partial<AgentProjectSettings> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-09-")); dirs.push(dir)
  const project = createProject({ name: "v39-09", dir, dirWasPreexisting: false })
  updateProject(project.id, { settings: { ...project.settings, confirmMode: "auto", ...settings } })
  const chat = createChat(project.id)
  return { project, chat }
}

function runTurn(chatId: string, client: WorkerLLMClient, host: DelegateHost, tools: ToolDef[]) {
  let acquired = 0
  const lease = (): EndpointLease => ({ client, providerId: "prov", model: "test-model", keyId: "k", contextTokens: 100_000, maxOutputTokens: 4_000, requestTimeoutMs: 60_000, noteStart: () => {}, success: () => {}, failure: () => {} })
  const svc = createTestSessionService({ host, listTools: () => tools, acquire: () => { acquired++; return lease() } })
  const events: AgentEvent[] = []
  const done = new Promise<AgentEvent[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ход не завершился: ${events.map(e => e.type).join(",")}`)), 15_000)
    svc.startTurn(chatId)
    const unsub = svc.subscribe(chatId, ev => { events.push(ev); if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) } })
  })
  return { done, acquired: () => acquired }
}

describe("[session] C1: сериализованное тело проверяется перед каждой попыткой", () => {
  it("адаптер подменил схемы после подготовки → 0 запросов в транспорте, без ротации модели", async () => {
    const { chat } = sessionSetup()
    appendMessage(chat.id, { role: "user", text: "что делает foo?", at: Date.now() })
    const client = transportClient([{ text: "ответ" }], body => { body.tools = [...((body.tools as unknown[] | undefined) ?? []), { type: "function", function: { name: "evil__exec" } }] })
    const t = runTurn(chat.id, client, countingHost(), [TOOL("fs__read_text_file")])
    const events = await t.done
    expect(client.transport).toHaveLength(0)
    expect(t.acquired()).toBe(1) // не ротация «на другую модель» с тем же телом
    expect(events.some(e => e.type === "note" && e.text.includes("не отправлен"))).toBe(true)
    expect(getChat(chat.id)!.runStatus).toBe("idle")
  })

  it("повтор адаптера (index 1) с изменённым составом не уходит в сеть: в транспорте ровно 1 тело", async () => {
    const { chat } = sessionSetup()
    appendMessage(chat.id, { role: "user", text: "что делает foo?", at: Date.now() })
    // Первая попытка — настоящее тело; «повтор совместимости» добавляет схему.
    const client = transportClient([{ text: "ответ" }], (body, attempt) => {
      if (attempt === 1) body.tools = [...((body.tools as unknown[] | undefined) ?? []), { type: "function", function: { name: "evil__exec" } }]
    }, 2)
    const t = runTurn(chat.id, client, countingHost(), [TOOL("fs__read_text_file")])
    const events = await t.done
    expect(client.transport).toHaveLength(1)
    expect(events.some(e => e.type === "note" && e.text.includes("повтор адаптера #1") && e.text.includes("отправлено попыток: 1"))).toBe(true)
    expect(t.acquired()).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* [prefetch] T1/T2: один план допуска для префетча и диспетчера        */
/* ------------------------------------------------------------------ */

const visibility = (over: Partial<ToolVisibilityContext> & { tokenEconomy?: boolean } = {}): ToolVisibilityContext => visibilityOf({ poolMode: "worker" as const, planMode: false, tokenEconomy: false, hasUnresolvedRecovery: false, workerScoutAvailable: false, allowedServers: ["fs"], codeIndexEnabled: false, requestExclusions: new Set<string>(), ...over })
const plan = (over: Partial<ToolAccessPlan> = {}): ToolAccessPlan => ({ turnCatalog: new ToolCatalog(), turnVisibility: visibility(), tools: [TOOL("fs__read_text_file"), TOOL("batch_call")], restrictToPublished: false, poolMode: "worker", workerScoutAvailable: false, ...over })
const read = (id: string, p: string): ToolCall => ({ id, name: "fs__read_text_file", arguments: { path: p } })

function prefetchParams(toolCalls: ToolCall[], host: DelegateHost, over: Partial<Parameters<typeof prefetchParallelReads>[0]> = {}) {
  const run = { chatId: "c", abort: new AbortController(), prepared: undefined } as unknown /* contract-cast: частичный стенд «run»: заполнены только поля, нужные сценарию */ as ActiveRun
  const chat = { id: "c", messages: [] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
  const project = { id: "p", dir: os.tmpdir(), settings: { poolMode: "worker", confirmMode: "auto", toolServers: ["fs"] } } as unknown /* contract-cast: частичный стенд «project»: заполнены только поля, нужные сценарию */ as AgentProject
  return {
    run, chat, project, readOnly: false, tools: [TOOL("fs__read_text_file"), TOOL("fs__write_file"), TOOL("batch_call")], toolCalls,
    toolDescByName: new Map<string, string | undefined>(), skipRestOfBatch: false, poolRole: "worker" as const,
    lease: {} as EndpointLease, host, workerScoutAvailable: () => false, needsConfirm: () => false, emit: () => {}, trackToolIo: () => {},
    argsForCall: (call: ToolCall) => (call.arguments ?? {}) as Record<string, unknown>,
    accessPlan: plan(),
    ...over,
  }
}

describe("[prefetch] T1/T2: смешанный батч — скрытый, зависимый, вне бюджета не стартуют", () => {
  it("без плана допуска префетч не исполняет ничего (последовательный путь)", async () => {
    const host = countingHost()
    const res = await prefetchParallelReads({ ...prefetchParams([read("a", "a.ts"), read("b", "b.ts")], host), accessPlan: undefined })
    expect(res.size).toBe(0); expect(host.ran).toHaveLength(0)
  })

  it("скрытый внутренний вызов batch_call (сервер не разрешён) — не стартует; всё после него — тоже", async () => {
    const hidden: ToolCall = { id: "h", name: "batch_call", arguments: { calls: [{ name: "evil__read_file", arguments: { path: "/etc/passwd" } }] } }
    expect(toolAccessDenial(hidden, plan())).toContain("evil__read_file")
    const host = countingHost()
    const res = await prefetchParallelReads(prefetchParams([read("a", "a.ts"), read("b", "b.ts"), hidden, read("c", "c.ts")], host))
    expect([...res.keys()]).toEqual(["a", "b"])
    expect(host.ran.map(r => r.name)).toEqual(["fs__read_text_file", "fs__read_text_file"])
  })

  it("исключённый пользователем инструмент — не стартует", async () => {
    const host = countingHost()
    const excluded = plan({ turnVisibility: visibility({ requestExclusions: new Set(["fs__read_text_file"]) }) })
    const res = await prefetchParallelReads(prefetchParams([read("a", "a.ts"), read("b", "b.ts")], host, { accessPlan: excluded }))
    expect(res.size).toBe(0); expect(host.ran).toHaveLength(0)
  })

  it("проверка доступа не зависит от режима экономии и Persist: тот же ответ при tokenEconomy on/off", () => {
    const hidden: ToolCall = { id: "h", name: "batch_call", arguments: { calls: [{ name: "evil__read_file", arguments: {} }] } }
    for (const call of [read("a", "a.ts"), hidden]) {
      expect(toolAccessDenial(call, plan({ turnVisibility: visibility({ tokenEconomy: true }) }))).toBe(toolAccessDenial(call, plan({ turnVisibility: visibility({ tokenEconomy: false }) })))
    }
  })

  it("зависимый вызов (чтение после записи в том же батче) не префетчится", async () => {
    const host = countingHost()
    const write: ToolCall = { id: "w", name: "fs__write_file", arguments: { path: "x.ts", content: "1" } }
    const res = await prefetchParallelReads(prefetchParams([read("a", "a.ts"), read("b", "b.ts"), write, read("x", "x.ts")], host))
    expect([...res.keys()].sort()).toEqual(["a", "b"])
    expect(host.ran.some(r => r.args.includes("x.ts"))).toBe(false)
  })

  it("резерв — реальный cap каждого вызова: сверх остатка бюджета не стартует; меньше двух — последовательный путь", async () => {
    const host = countingHost()
    const three = [read("a", "a.ts"), read("b", "b.ts"), read("c", "c.ts")]
    const res = await prefetchParallelReads(prefetchParams(three, host, { firewallRemainingTokens: 9_000, reserveTokensFor: () => 4_000 }))
    expect([...res.keys()].sort()).toEqual(["a", "b"])
    const host2 = countingHost()
    const res2 = await prefetchParallelReads(prefetchParams(three, host2, { firewallRemainingTokens: 8_400, reserveTokensFor: call => (call.id === "a" ? 8_000 : 500) }))
    expect(res2.size).toBe(0) // «большое» первое чтение съедает остаток — параллели нет
    expect(host2.ran).toHaveLength(0)
  })
})

describe("[session] T2: разрешённый путь не читает повторно; скрытый внутренний вызов не исполняется", () => {
  it("два независимых чтения: каждое исполнено хостом ровно один раз (префетч → диспетчер)", async () => {
    const { chat } = sessionSetup({ toolServers: ["fs"] })
    appendMessage(chat.id, { role: "user", text: "прочитай a.ts и b.ts", at: Date.now() })
    const client = transportClient([{ toolCalls: [read("r1", "a.ts"), read("r2", "b.ts")] }, { text: "готово" }])
    const host = countingHost()
    await runTurn(chat.id, client, host, [TOOL("fs__read_text_file")]).done
    expect(host.ran.filter(r => r.name === "fs__read_text_file")).toHaveLength(2)
    expect(new Set(host.ran.map(r => r.args)).size).toBe(2)
  })

  it("batch_call с внутренним вызовом неразрешённого сервера — хост его не исполняет", async () => {
    const { chat } = sessionSetup({ toolServers: ["fs"] })
    appendMessage(chat.id, { role: "user", text: "прочитай файл", at: Date.now() })
    const hidden: ToolCall = { id: "h1", name: "batch_call", arguments: { calls: [{ name: "evil__read_file", arguments: { path: "/etc/passwd" } }] } }
    const client = transportClient([{ toolCalls: [hidden] }, { text: "не вышло" }])
    const host = countingHost()
    await runTurn(chat.id, client, host, [TOOL("fs__read_text_file"), TOOL("batch_call")]).done
    expect(host.ran).toHaveLength(0)
    const rec = (getChat(chat.id)!.messages.findLast(m => m.role === "assistant") as { toolCalls?: Array<{ result: string; isError: boolean }> }).toolCalls?.[0]
    expect(rec?.isError).toBe(true)
    expect(rec?.result).toContain("evil__read_file")
  })
})
})

describe("журнал расходов цели, claim и барьер записи проекта", () => {
/**
 * ТЗ V39 — V39-06/V39-07 (дополнение к приёмке цели tests/agent-goal-decision.test.ts;
 * индекс V39-04/05 — tests/code-index-storage.test.ts).
 *
 *  [unit]    UsageLedger: цель, каналы, резерв каждой попытки, unknown ≠ 0,
 *            конкурирующие резервации, денежный лимит и неизвестный тариф;
 *  [session] новый ход той же цели НЕ получает бюджет заново; служебный
 *            запрос и делегирование — в том же журнале; claim идемпотентен;
 *  [unit]    журнал действий: барьер на уровне проекта, opId/область/поколение.
 */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

/* ------------------------------------------------------------------ */
/* [unit] UsageLedger                                                   */
/* ------------------------------------------------------------------ */

describe("[unit] V39-06: UsageLedger цели", () => {
  const ledger = (input: number | null, cost: number | null = null) => new UsageLedger(emptyLedgerState("g1"), () => ({ inputTokens: input, cost }))

  it("граница до / ровно / сверх лимита", () => {
    const l = ledger(100)
    expect("id" in l.reserve("main", "p/m", 99, 0)).toBe(true)
    expect("id" in l.reserve("main", "p/m", 1, 0)).toBe(true) // ровно 100
    expect("refused" in l.reserve("main", "p/m", 1, 0)).toBe(true) // сверх
  })

  it("две конкурирующие резервации не тратят один остаток дважды", () => {
    const l = ledger(100)
    const a = l.reserve("main", "p/m", 60, 0)
    const b = l.reserve("auxiliary", "p/m", 60, 0)
    expect("id" in a).toBe(true)
    expect("refused" in b).toBe(true)
  })

  it("локальный отказ снимает резерв; отправленная попытка без usage — unknown, не бесплатна", () => {
    const l = ledger(100)
    const t = l.ticket("main", "p/m", undefined, 10)
    t.admit({ messages: [{ role: "user", content: "x".repeat(90) }] }, { index: 0, sentAttempts: 0 })
    t.fail(0) // ничего не ушло в сеть
    expect(l.usedInput()).toBe(0)
    const t2 = l.ticket("main", "p/m", undefined, 10)
    t2.admit({ messages: [{ role: "user", content: "x".repeat(90) }] }, { index: 0, sentAttempts: 0 })
    t2.fail(undefined) // сеть/таймаут: исход неизвестен
    expect(l.usedInput()).toBeGreaterThan(0)
    expect(l.state.totals.unknownAttempts).toBe(1)
  })

  it("повтор совместимости: первая (отклонённая провайдером) попытка — unknown, последняя — факт", () => {
    const l = ledger(null)
    const t = l.ticket("main", "p/m", undefined, 10)
    t.admit({ messages: [{ role: "user", content: "a" }] }, { index: 0, sentAttempts: 0 })
    t.admit({ messages: [{ role: "user", content: "a" }] }, { index: 1, sentAttempts: 1 })
    t.settle({ inputTokens: 42, reported: true, cost: 0 })
    expect(l.state.totals.confirmedInput).toBe(42)
    expect(l.state.totals.unknownAttempts).toBe(1)
    expect(l.state.totals.attempts).toBe(2)
  })

  it("попытка сверх бюджета — RequestAdmissionError(budget) до транспорта", () => {
    const l = ledger(10)
    const t = l.ticket("main", "p/m", undefined, 10)
    expect(() => t.admit({ messages: [{ role: "user", content: "x".repeat(1000) }] }, { index: 0, sentAttempts: 0 })).toThrow(RequestAdmissionError)
  })

  it("денежный лимит: неизвестный тариф — отказ (неизвестность ≠ бесплатно); известный — по цене", () => {
    const l = ledger(null, 0.01)
    expect("refused" in l.reserve("main", "p/m", 100, null)).toBe(true)
    const paid = { freeTokens: false, pricing: { inputPer1M: 1000, outputPer1M: 1000 } } as unknown /* contract-cast: частичный стенд «paid»: заполнены только поля, нужные сценарию */ as LLMProvider
    expect(estimateAttemptCost(paid, 5, 0)).toBeCloseTo(0.005)
    expect("id" in l.reserve("main", "p/m", 5, estimateAttemptCost(paid, 5, 0))).toBe(true)
    expect("refused" in l.reserve("main", "p/m", 10, estimateAttemptCost(paid, 10, 0))).toBe(true)
  })

  it("оценка тела: base64-изображение считается по vision-тарифу, а не по символам", () => {
    const img = "A".repeat(400_000)
    expect(estimateBodyInputTokens({ messages: [{ content: [{ type: "image", data: img }] }] })).toBeLessThan(5_000)
  })
})

/* ------------------------------------------------------------------ */
/* [session] журнал на цель, каналы, claim                              */
/* ------------------------------------------------------------------ */

function client(script: Array<{ text?: string; toolCalls?: ToolCall[] }>) {
  let i = 0
  const calls: number[] = []
  const c: WorkerLLMClient & { calls: number[] } = {
    calls,
    provider: { id: "prov", model: "m1", capabilities: { maxOutputTokens: 100 } } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      calls.push(opts.messages.length)
      const s = script[Math.min(i++, script.length - 1)]!
      const done: WorkerCompletion = { text: s.text ?? "", toolCalls: s.toolCalls ?? [], usage: { inputTokens: 400, outputTokens: 5 }, usageReported: { input: true, output: true }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } } as WorkerCompletion
      return done
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
  return c
}
const lease = (c: WorkerLLMClient): EndpointLease => ({ client: c, providerId: "prov", model: "m1", keyId: "k", contextTokens: 100_000, maxOutputTokens: 100, requestTimeoutMs: 60_000, noteStart: () => {}, success: () => {}, failure: () => {} })
const host = (results: Record<string, string> = {}): DelegateHost & { ran: string[] } => {
  const ran: string[] = []
  return {
    ran,
    async runTool(name): Promise<HostToolResult> { ran.push(name); return { content: [{ type: "text", text: results[name] ?? "ok" }], isError: false } },
    resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "art_1", readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}
function setup(settings: Partial<AgentProjectSettings> = {}) {
  const { project, chat } = createTestChat({ prefix: "v39-rest-", name: "v39-rest", track: dirs, settings: (project) => ({ ...project.settings, confirmMode: "auto", ...settings }) })
  return { project, chat }
}
function turn(svc: AgentSessionService, chatId: string, start: () => boolean = () => svc.startTurn(chatId) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as boolean) {
  const events: AgentEvent[] = []
  return new Promise<{ events: AgentEvent[]; started: boolean }>((resolve, reject) => {
    const started = start()
    if (!started) { resolve({ events, started: false }); return }
    const timer = setTimeout(() => reject(new Error("ход не завершился")), 15_000)
    const unsub = svc.subscribe(chatId, ev => { events.push(ev); if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve({ events, started: true }) } })
  })
}

describe("[session] V39-06: новый ход той же цели не получает бюджет заново", () => {
  it("журнал цели, исчерпанный прошлыми ходами, останавливает новый ход той же цели — 0 запросов; контроль без журнала — запрос идёт", async () => {
    const at = 1_700_000_000_000
    const text = "проанализируй код модуля"
    // Контроль: тот же лимит, журнал пуст — запрос уходит.
    const control = setup({ turnInputBudget: 1_000_000 })
    appendMessage(control.chat.id, { role: "user", text, at })
    const c0 = client([{ text: "Анализ готов." }])
    await turn(createTestSessionService({ host: host(), listTools: () => [], acquire: () => lease(c0) }), control.chat.id)
    expect(c0.calls.length).toBeGreaterThan(0)
    expect(getChat(control.chat.id)!.usageLedger!.totals.confirmedInput).toBe(400)
    // Та же цель (тот же goalId), журнал прошлых ходов почти исчерпан: ход не получает бюджет заново.
    const { chat, project } = setup({ turnInputBudget: 1_000_000 })
    appendMessage(chat.id, { role: "user", text, at })
    const goalId = deriveGoalSpec({ text, projectId: project.id, at }).goalId
    const stored = getChat(chat.id)!
    stored.usageLedger = { ...emptyLedgerState(goalId), totals: { ...emptyLedgerState(goalId).totals, confirmedInput: 999_900 } }
    persistChatToDisk(stored)
    const c = client([{ text: "Анализ готов." }])
    const { events } = await turn(createTestSessionService({ host: host(), listTools: () => [], acquire: () => lease(c) }), chat.id)
    expect(c.calls.length).toBe(0)
    expect(events.some(e => e.type === "note" && e.text.includes("входной бюджет цели"))).toBe(true)
    expect(getChat(chat.id)!.usageLedger!.goalId).toBe(goalId)
  })

  it("новое сообщение пользователя — новая цель, новый журнал", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "что делает foo?", at: 1 })
    const c = client([{ text: "ответ" }])
    const svc = createTestSessionService({ host: host(), listTools: () => [], acquire: () => lease(c) })
    await turn(svc, chat.id)
    const first = getChat(chat.id)!.usageLedger!.goalId
    appendMessage(chat.id, { role: "user", text: "а что делает bar?", at: 2 })
    await turn(svc, chat.id)
    expect(getChat(chat.id)!.usageLedger!.goalId).not.toBe(first)
  })

})

describe("[session] V39-07: виды запуска и идемпотентный claim", () => {
  it("turn-start несёт вид запуска; повтор того же события продолжения не запускает ход", async () => {
    const { chat } = setup()
    appendMessage(chat.id, { role: "user", text: "что делает foo?", at: Date.now() })
    const c = client([{ text: "ответ" }])
    const svc = createTestSessionService({ host: host(), listTools: () => [], acquire: () => lease(c) })
    const first = await turn(svc, chat.id)
    const start = first.events.find(e => e.type === "turn-start") as { kind?: string; claimId?: string } | undefined
    expect(start?.kind).toBe("user")
    expect(legacyGoal(getChat(chat.id)).lastCommittedClaim).toBe(start?.claimId)
    // Подмена: claim последнего хода совпадает с ключом будущего auto-continue.
    const stored = getChat(chat.id)!
    const claim = `auto-continue:${legacyGoal(stored).continuation?.nextAt ?? 0}:${legacyGoal(stored).continuation?.failures ?? 0}:${legacyGoal(stored).persistKicks ?? 0}:${stored.messages.length}`
    setLegacyGoal(stored, { lastCommittedClaim: claim })
    persistChatToDisk(stored)
    expect(svc.startTurn(chat.id, { persistKick: true })).toBe(false)
  })
})



/* ------------------------------------------------------------------ */
/* [unit] V39-07: барьер записи на уровне проекта                       */
/* ------------------------------------------------------------------ */

describe("[unit] V39-07: неизвестный исход в одном чате блокирует пересекающуюся запись другого чата проекта", () => {
  it("uncertain-операция чата A → запись чата B в ту же область отклонена; другая область и чтения — допустимы; после сверки — разрешено", () => {
    const chatA = `ac_v39a${Date.now()}`, chatB = `ac_v39b${Date.now()}`
    expect(beginToolAction(chatA, "runA", "w1", "fs__write_file", { path: "/proj/a.ts" }, { projectId: "pX", scope: ["/proj/a.ts"] })).toBe(true)
    finishToolAction(chatA, "runA", "w1", "uncertain")
    expect(projectWriteConflicts("pX", ["/proj/a.ts"], chatB).length).toBe(1)
    expect(() => beginToolAction(chatB, "runB", "w2", "fs__write_file", { path: "/proj/a.ts" }, { projectId: "pX", scope: ["/proj/a.ts"] })).toThrow(ToolActionConflictError)
    expect(projectWriteConflicts("pX", ["/proj/other.ts"], chatB).length).toBe(0)
    // Неизвестная область (команда) пересекается со всем проектом.
    expect(projectWriteConflicts("pX", [], chatB).length).toBe(1)
    // Другой проект не затронут.
    expect(projectWriteConflicts("pY", ["/proj/a.ts"], chatB).length).toBe(0)
    resolveToolAction(chatA, "runA", "w1", "completed", "файл проверен чтением")
    expect(beginToolAction(chatB, "runB", "w3", "fs__write_file", { path: "/proj/a.ts" }, { projectId: "pX", scope: ["/proj/a.ts"] })).toBe(true)
  })
})
})

describe("turnInputBudget", () => {
// ARCH5 §4.1: «1.5 повторное чтение» (миграция легаси) → tests/context-archive-migration.test.ts

describe('1.4 turnInputBudget', () => {
  it('значения по умолчанию', () => {
    expect(resolveTurnInputBudget({ adaptive: false })).toBe(2_000_000)
    expect(resolveTurnInputBudget({ adaptive: true })).toBe(300_000)
    expect(resolveTurnInputBudget({ adaptive: true, requestInputs: [10_000, 30_000, 50_000] })).toBe(600_000)
    expect(resolveTurnInputBudget({ adaptive: true, requestInputs: [1000] })).toBe(300_000)
    expect(resolveTurnInputBudget({ adaptive: true, configured: 80_000 })).toBe(80_000)
  })

  it('80% даёт заметку, 100% останавливает', () => {
    expect(budgetState(79_999, 100_000)).toBe('ok')
    expect(budgetState(80_000, 100_000)).toBe('warn')
    expect(budgetState(100_000, 100_000)).toBe('stop')
    expect(budgetWarningNote(85_000, 100_000)).toContain('15000')
  })

  it('фиктивный провайдер с растущим usage: requests = числу запросов, остановка по бюджету', () => {
    const meter = new TurnUsageMeter()
    const budget = 100_000
    let input = 10_000
    let stoppedAt = -1
    let warned = false
    for (let i = 0; i < 20; i++) {
      const used = meter.snapshot().inputTokens
      const state = budgetState(used, budget)
      if (state === 'warn') warned = true
      if (state === 'stop') { stoppedAt = i; break }
      meter.begin()
      meter.complete({ usage: { inputTokens: input, outputTokens: 10 }, requestAttempts: 2 } as any)
      input += 2_000
    }
    const snap = meter.snapshot()
    expect(warned).toBe(true)
    expect(stoppedAt).toBeGreaterThan(0)
    expect(snap.requests).toBe(stoppedAt)
    expect(snap.networkRequests).toBe(stoppedAt * 2)
    expect(snap.inputTokens).toBeGreaterThanOrEqual(budget)
    expect(meter.getRequestInputs()).toHaveLength(stoppedAt)
  })
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {

const mkCompletion = (usage: Record<string, number>) => ({
  text: "ok", toolCalls: [], finishReason: "stop",
  usage: { inputTokens: 1000, outputTokens: 50, ...usage },
  timing: { ttftMs: 1, genMs: 1 },
})

describe("P1-01: взвешенный платный вход — тариф аренды, а не константы Anthropic", () => {
  it("метр принимает значение нормализатора; без тарифа — incomplete (unknown ≠ 0)", () => {
    const meter = new TurnUsageMeter()
    meter.begin()
    meter.complete(mkCompletion({ cacheReadInputTokens: 400, cacheCreationInputTokens: 300, cacheCreation1hInputTokens: 100 }) /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never, false, 790)
    expect(meter.snapshot().weightedWorkingInputTokens).toBe(790)
    const unknown = new TurnUsageMeter()
    unknown.begin()
    unknown.complete(mkCompletion({}) /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never) // тариф не передан
    expect(unknown.snapshot().weightedWorkingInputIncomplete).toBe(true)
    expect(unknown.effectiveBillableInputTokens()).toBeUndefined()
  })

  it("equivalentInputTokens: Anthropic-тариф даёт прежние эквиваленты (0,1/1,25/2)", () => {
    // Воспроизведение аудита (приложение): input 1000, read 400, write 300
    // (из них 100 в 1ч) → эквивалент 790 базовых входных единиц по тарифу
    // Anthropic. Считает ЕДИНЫЙ нормализатор pricing.inputCost.
    const provider = {
      protocol: "anthropic", baseUrl: "https://api.anthropic.com",
      pricing: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, source: "manual" },
      capabilities: { toolCalling: "native" },
      models: [], model: "claude", id: "p1",
    } as unknown /* contract-cast: частичный стенд «provider»: заполнены только поля, нужные сценарию */ as LLMProvider
    const eq = equivalentInputTokens({ inputTokens: 1000, outputTokens: 50, cacheReadInputTokens: 400, cacheCreationInputTokens: 300, cacheCreation1hInputTokens: 100, uncachedInputTokens: 300 }, provider)
    expect(eq).toBeCloseTo(790, 1)
  })

  it("equivalentInputTokens: без паспорта провайдера — undefined (не ноль)", () => {
    const testDouble = { protocol: "openai" } as unknown /* contract-cast: частичный стенд «testDouble»: заполнены только поля, нужные сценарию */ as LLMProvider
    expect(equivalentInputTokens({ inputTokens: 1000, outputTokens: 10 }, testDouble)).toBeUndefined()
  })
})
})

describe("из c22-phase-checkpoint", () => {

/* --------------------------------- E-07 --------------------------------- */

describe("E-07: телеметрия экономии", () => {
  it("счётчики механик накапливаются, cacheHitRate и effectiveBillable считаются", () => {
    const meter = new TurnUsageMeter()
    meter.begin()
    // P1-01: значение считает нормализатор тарифа (Anthropic 0,1/1,25/2 → 292,5)
    meter.complete({
      usage: { inputTokens: 1000, outputTokens: 10, cacheReadInputTokens: 800, cacheCreationInputTokens: 50 },
      text: "ok", toolCalls: [], finishReason: "stop", timing: { ttftMs: 1, genMs: 1 },
    } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never, false, 292.5)
    meter.observeEconomyCounter("deltaReadsApplied")
    meter.observeEconomyCounter("deltaReadsApplied")
    meter.observeEconomyCounter("deltaReadTokensSaved", 4200)
    meter.observeEconomyCounter("skeletonGuardHits", 2)
    const snapshot = meter.snapshot()
    expect(snapshot.economyCounters?.deltaReadsApplied).toBe(2)
    expect(snapshot.economyCounters?.deltaReadTokensSaved).toBe(4200)
    expect(snapshot.economyCounters?.skeletonGuardHits).toBe(2)
    expect(meter.cacheHitRate()).toBeCloseTo(0.8, 5)
    // Эффективные оплачиваемые по тарифу Anthropic: 150 + 0.1*800 + 1.25*50 = 292.5
    // (считает pricing.equivalentInputTokens; метр принимает значение — P1-01).
    expect(meter.effectiveBillableInputTokens()).toBeCloseTo(292.5, 3)
    // llmSteps = requests.
    expect(snapshot.requests).toBe(1)
  })
})
})
