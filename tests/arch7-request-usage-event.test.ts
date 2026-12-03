/**
 * S21, Д3 (ТЗ §2.3): контрактное тестирование события request-usage.
 *
 * Дефект s20: стенд X8 слушал событие step_finish, которое хаб НЕ испускает
 * (grep -rn "step_finish" lib app → 0) — continuationCacheHitRate был null во
 * всех 608 прогонах. S21 добавляет событие request-usage; этот тест фиксирует
 * КОНТРАКТ испускания: на каждый завершённый запрос — ровно одно событие,
 * kind верен для первого запроса, раунда инструмента, автопродолжения и
 * auxiliary-запроса; providerId/model — фактический обслуживавший клиент.
 *
 * Тестируется meteredCompletion (единая точка: meterComplete) напрямую, с
 * минимальными двойниками клиента и meter — без подъёма хаба (интеграционная
 * проверка живьём — в tests/arch7-ab-arm-delivery.test.ts, РП-1.12).
 */
import { describe, it, expect } from "vitest"
import { meteredCompletion } from "../lib/mcp-hub/agent/core/turn-transport"
import { TurnUsageMeter } from "../lib/mcp-hub/agent/turn-usage"
import type { WorkerCompletion } from "../lib/mcp-hub/protocol"
import type { ActiveRun, AgentEvent } from "../lib/mcp-hub/agent/session-types"

function fakeCompletion(input: number, cacheRead = 0): WorkerCompletion {
  // contract-cast: минимальный двойник WorkerCompletion для контрактного теста испускания
  return { text: "", usage: { inputTokens: input, outputTokens: 5, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: 0 }, requestAttempts: 1 } as unknown as WorkerCompletion // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
}

function fakeClient(providerId: string, model: string) {
  const provider = { id: providerId, model, freeTokens: true, pricing: null }
  return { // contract-cast: двойник для контрактного теста meterComplete (S21, многострочный объект)
    provider,
    complete: async () => { throw new Error("не должен вызываться напрямую: admission обернёт") },
  } as never // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
}

function fakeOptions() {
  // completeWithAdmission строит PreparedRequest из messages/tools — даём
  // минимально валидные (freezePreparedRequest читает их синхронно).
  return { messages: [{ role: "user", content: "x" }], tools: [] } as never // contract-cast: минимальный CompleteOptions для freezePreparedRequest
}

function fakeRun(turnKind?: "user" | "auto-continue" | "transient-retry"): ActiveRun {
  return { // contract-cast: двойник для контрактного теста meterComplete (S21, многострочный объект)
    chatId: "c1", abort: new AbortController(), events: [], runId: "r1", sequence: 0,
    controls: new Map(), previewText: "", usageMeter: new TurnUsageMeter(),
    turnKind,
  } as unknown as ActiveRun // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
}

describe("S21 Д3: событие request-usage (meteredCompletion)", () => {
  it("на каждый запрос — ровно одно событие с фактическим провайдером/моделью", async () => {
    const run = fakeRun()
    const events: AgentEvent[] = []
    const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
    const client = fakeClient("nvidia", "nvidia/nemotron-3.5-super-vl-120b-a12b")
    // completeWithAdmission вызывает client.complete — подменяем на успех
    ;(client as { complete: unknown }).complete = async () => fakeCompletion(100, 30)
    await meteredCompletion(port, run, client, fakeOptions())
    const usage = events.filter(e => e.type === "request-usage")
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ type: "request-usage", providerId: "nvidia", model: "nvidia/nemotron-3.5-super-vl-120b-a12b", input: 100, cacheRead: 30, kind: "first" })
  })

  it("второй запрос того же хода — kind=tool-round (НЕ continuation: раунды инструментов идут без паузы TTL)", async () => {
    const run = fakeRun("user")
    const events: AgentEvent[] = []
    const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
    const client = fakeClient("nvidia", "m")
    ;(client as { complete: unknown }).complete = async () => fakeCompletion(200, 150)
    await meteredCompletion(port, run, client, fakeOptions())
    await meteredCompletion(port, run, client, fakeOptions())
    const kinds = events.filter(e => e.type === "request-usage").map(e => (e as { kind: string }).kind)
    expect(kinds).toEqual(["first", "tool-round"])
  })

  it("первый запрос автопродолжения — kind=auto-continuation (в знаменатель X8)", async () => {
    const run = fakeRun("auto-continue")
    const events: AgentEvent[] = []
    const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
    const client = fakeClient("nvidia", "m")
    ;(client as { complete: unknown }).complete = async () => fakeCompletion(300, 0)
    await meteredCompletion(port, run, client, fakeOptions())
    expect(events.find(e => e.type === "request-usage")).toMatchObject({ kind: "auto-continuation" })
  })

  it("auxiliary-запрос — kind=auxiliary, в знаменатель X8 не входит", async () => {
    const run = fakeRun("user")
    const events: AgentEvent[] = []
    const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
    const client = fakeClient("nvidia", "m")
    ;(client as { complete: unknown }).complete = async () => fakeCompletion(50, 0)
    await meteredCompletion(port, run, client, fakeOptions(), true)
    expect(events.find(e => e.type === "request-usage")).toMatchObject({ kind: "auxiliary" })
  })

  it("провал запроса НЕ испускает request-usage (нет usage — нет события)", async () => {
    const run = fakeRun()
    const events: AgentEvent[] = []
    const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
    const client = fakeClient("nvidia", "m")
    ;(client as { complete: unknown }).complete = async () => { throw new Error("network") }
    await expect(meteredCompletion(port, run, client, fakeOptions())).rejects.toThrow("network")
    expect(events.filter(e => e.type === "request-usage")).toHaveLength(0)
  })
})

describe("ARCH7 реплей: событие model-call (MCP_HUB_TRACE_MODEL_CALLS)", () => {
  async function run(env: string | undefined) {
    const saved = process.env.MCP_HUB_TRACE_MODEL_CALLS
    if (env === undefined) delete process.env.MCP_HUB_TRACE_MODEL_CALLS; else process.env.MCP_HUB_TRACE_MODEL_CALLS = env
    try {
      const r = fakeRun("user")
      const events: AgentEvent[] = []
      const port = { emit: (_r: ActiveRun, e: AgentEvent) => { events.push(e) }, logger: { warn: () => {} } }
      const client = fakeClient("dahl", "m")
      ;(client as { complete: unknown }).complete = async () => ({ ...fakeCompletion(100), text: "ответ", toolCalls: [{ id: "t1", name: "read_file_range", arguments: { path: "a.ts" } }] })
      await meteredCompletion(port, r, client, fakeOptions())
      return events
    } finally {
      if (saved === undefined) delete process.env.MCP_HUB_TRACE_MODEL_CALLS; else process.env.MCP_HUB_TRACE_MODEL_CALLS = saved
    }
  }

  it("включено — ровно один model-call сразу после request-usage, с текстом и вызовами модели", async () => {
    const events = await run("1")
    const types = events.map(e => e.type).filter(t => t === "request-usage" || t === "model-call")
    expect(types).toEqual(["request-usage", "model-call"])
    expect(events.find(e => e.type === "model-call")).toMatchObject({ kind: "first", text: "ответ", toolCalls: [{ id: "t1", name: "read_file_range", arguments: { path: "a.ts" } }], messages: 1 })
  })

  it("выключено по умолчанию — model-call не испускается (golden и SSE не меняются)", async () => {
    const events = await run(undefined)
    expect(events.some(e => e.type === "model-call")).toBe(false)
  })
})
