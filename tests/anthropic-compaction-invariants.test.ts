import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import { serverCompaction } from "@/lib/mcp-hub/agent/server-compaction"
import { compactionErrorCode, endsWithPendingToolUse, enforceOnDemandInvariants, stripTaskBudgetRemaining } from "@/lib/mcp-hub/delegate/capabilities/anthropic-betas"
import { setCompactionRetryDelayMs } from "@/lib/mcp-hub/delegate/capabilities/runtime"
import { normalizeUsage } from "@/lib/mcp-hub/delegate/capabilities/usage-normalizer"
import { createWorkerClient, type ChatMessage, type WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"

const okResponse = () => Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } })
const block = (signature: string) => ({ type: "compaction", content: `summary ${signature}`, signature })
const compactionMessage = (signature: string, origin: "on-demand" | "threshold"): ChatMessage => ({ role: "assistant", content: "", reasoningState: { anthropicCompaction: [block(signature)], anthropicCompactionOrigin: origin } })

function makeProvider(id: string, extra: Record<string, unknown> = {}) {
  return validateProvider({ id, protocol: "anthropic", apiKeyEnv: "INV_TEST_KEY", baseUrl: "http://inv.invalid", model: "claude-test", capabilities: { serverCompaction: "anthropic-on-demand", ...extra } } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
}

beforeEach(() => { vi.stubEnv("INV_TEST_KEY", "k"); setCompactionRetryDelayMs(0) })
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); setCompactionRetryDelayMs(1500) })

describe("19.1 usage только с compaction", () => {
  it("нет итерации message → contextInputTokens не определён", () => {
    const usage = normalizeUsage({ input_tokens: 0, output_tokens: 0, iterations: [{ type: "compaction", input_tokens: 144, output_tokens: 276 }] }, "anthropic")
    expect(usage.inputTokens).toBe(144)
    expect(usage.contextInputTokens).toBeUndefined()
    expect(usage.compactionOnly).toBe(true)
  })
  it("есть итерация message → размер контекста берётся из неё", () => {
    const usage = normalizeUsage({ iterations: [{ type: "compaction", input_tokens: 900, output_tokens: 50 }, { type: "message", input_tokens: 120, output_tokens: 10 }] }, "anthropic")
    expect(usage.contextInputTokens).toBe(120)
    expect(usage.compactionOnly).toBeUndefined()
  })
  it("ContextBudget.observe не калибруется по ответу compactionOnly", () => {
    const budget = new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: "none", toolCalling: "native" })
    const messages: ChatMessage[] = [{ role: "user", content: "hello" }]
    const before = budget.estimate(messages, [])
    budget.observe(messages, [], { text: "", toolCalls: [], usage: normalizeUsage({ iterations: [{ type: "compaction", input_tokens: 5000, output_tokens: 10 }] }, "anthropic"), finishReason: "compaction", timing: { ttftMs: null, genMs: null } } /* contract-cast: частичный стенд аргумента observe: заполнены только поля, которые читает сценарий */ as never)
    expect(budget.estimate(messages, [])).toBe(before)
  })
})

describe("19.3 инварианты истории", () => {
  it("два on-demand блока → один, последний, первым сообщением", () => {
    const history = [
      { role: "assistant", content: [block("old")] },
      { role: "user", content: "q1" },
      { role: "assistant", content: [block("new"), { type: "text", text: "tail" }] },
      { role: "user", content: "q2" },
    ]
    const { messages, repaired } = enforceOnDemandInvariants(history)
    expect(repaired).toBe(true)
    expect(messages[0]).toEqual({ role: "assistant", content: [block("new")] })
    expect(JSON.stringify(messages).match(/"type":"compaction"/g)).toHaveLength(1)
    expect(messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "tail" }] })
  })
  it("корректная история не меняется", () => {
    const history = [{ role: "assistant", content: [block("only")] }, { role: "user", content: "q" }]
    const { messages, repaired } = enforceOnDemandInvariants(history)
    expect(repaired).toBe(false)
    expect(messages).toEqual(history)
  })
  it("threshold-блок не переставляется, on-demand блок уходит байт в байт, вставки идут после него", async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return okResponse() }))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const threshold = makeProvider("inv-threshold", { serverCompaction: "anthropic-threshold" })
    await createWorkerClient(threshold).complete({ messages: [{ role: "user", content: "a" }, compactionMessage("T1", "threshold"), { role: "user", content: "b" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    expect(JSON.stringify(bodies[0].messages).match(/"type":"compaction"/g)).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()

    const onDemand = makeProvider("inv-ondemand")
    await createWorkerClient(onDemand).complete({ messages: [compactionMessage("D1", "on-demand"), { role: "user", content: "next" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    const sent = (bodies[1].messages as Array<{ content: unknown[] }>)[0].content[0] as Record<string, unknown>
    const clean = { ...sent }
    delete clean.cache_control
    expect(JSON.stringify(clean)).toBe(JSON.stringify(block("D1")))
  })
  it("stripTaskBudgetRemaining удаляет только remaining", () => {
    const body = { output_config: { effort: "high", task_budget: { type: "tokens", total: 1000, remaining: 400 } } }
    expect(stripTaskBudgetRemaining(body)).toBe(true)
    expect(body.output_config.task_budget).toEqual({ type: "tokens", total: 1000 })
    expect(stripTaskBudgetRemaining(body)).toBe(false)
  })
})

describe("19.4 / 19.5 on-demand compaction", () => {
  const budget = () => new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: "none", toolCalling: "native" })
  const history = (): ChatMessage[] => [
    { role: "system", content: "fixed" },
    { role: "user", content: "old q " + "x ".repeat(4000) },
    { role: "assistant", content: "old a " + "y ".repeat(4000) },
    { role: "user", content: "current" },
  ]
  const completion = (finishReason: string, withBlock = finishReason === "compaction") => ({ text: "", toolCalls: [], reasoningState: withBlock ? { anthropicCompaction: [block("S")] } : undefined, usage: { inputTokens: 100, outputTokens: 20 }, finishReason, timing: { ttftMs: null, genMs: null } })
  const clientWith = (compact: ReturnType<typeof vi.fn>) => ({ provider: { capabilities: { serverCompaction: "anthropic-on-demand" } }, compact }) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as WorkerLLMClient

  it("endsWithPendingToolUse распознаёт tool_use без результата", () => {
    expect(endsWithPendingToolUse([{ role: "user" }, { role: "assistant", toolCalls: [{}] }])).toBe(true)
    expect(endsWithPendingToolUse([{ role: "user" }, { role: "assistant" }])).toBe(false)
  })
  it("stop_reason tool_use → один повтор с усиленной инструкцией, успех возвращает сводку", async () => {
    const compact = vi.fn().mockResolvedValueOnce(completion("tool_use")).mockResolvedValueOnce(completion("compaction"))
    const result = await serverCompaction({ client: clientWith(compact), budget: budget(), messages: history(), tools: [], signal: new AbortController().signal })
    expect(compact).toHaveBeenCalledTimes(2)
    expect(compact.mock.calls[0][0].compactionInstructions).toContain("Не вызывай инструменты")
    expect(result).not.toBeNull()
  })
  it("второй tool_use → null и событие с stop_reason", async () => {
    const compact = vi.fn().mockResolvedValue(completion("tool_use"))
    const skipped: string[] = []
    const result = await serverCompaction({ client: clientWith(compact), budget: budget(), messages: history(), tools: [], signal: new AbortController().signal, onSkip: reason => skipped.push(reason) })
    expect(compact).toHaveBeenCalledTimes(2)
    expect(result).toBeNull()
    expect(skipped).toEqual(["tool_use"])
  })
  it.each(["refusal", "end_turn"])("stop_reason %s → null без повтора", async reason => {
    const compact = vi.fn().mockResolvedValue(completion(reason, false))
    const result = await serverCompaction({ client: clientWith(compact), budget: budget(), messages: history(), tools: [], signal: new AbortController().signal })
    expect(result).toBeNull()
    expect(compact).toHaveBeenCalledTimes(1)
  })
  it("model_context_window_exceeded → один повтор без архива обработанных запросов (TZ.md §3), успех возвращает сводку", async () => {
    const compact = vi.fn().mockResolvedValueOnce(completion("model_context_window_exceeded", false)).mockResolvedValueOnce(completion("compaction"))
    const result = await serverCompaction({ client: clientWith(compact), budget: budget(), messages: history(), tools: [], signal: new AbortController().signal })
    expect(compact).toHaveBeenCalledTimes(2)
    expect(compact.mock.calls[0][0].compactionInstructions).toContain("processed:")
    expect(compact.mock.calls[1][0].compactionInstructions).not.toContain("processed:")
    expect(result).not.toBeNull()
  })
  it("второй model_context_window_exceeded → null со skip-причиной, история не меняется", async () => {
    const compact = vi.fn().mockResolvedValue(completion("model_context_window_exceeded", false))
    const skipped: string[] = []
    const result = await serverCompaction({ client: clientWith(compact), budget: budget(), messages: history(), tools: [], signal: new AbortController().signal, onSkip: reason => skipped.push(reason) })
    expect(compact).toHaveBeenCalledTimes(2)
    expect(result).toBeNull()
    expect(skipped).toEqual(["model_context_window_exceeded"])
  })
})

describe("19.2 коды ошибок", () => {
  const errorBody = (code: string) => ({ error: { type: "api_error", message: "x", details: { error_code: code } } })
  it("compactionErrorCode читает error.details.error_code", () => {
    expect(compactionErrorCode(errorBody("compaction_unavailable"))).toBe("compaction_unavailable")
    expect(compactionErrorCode({})).toBeUndefined()
  })
  it("529 compaction_unavailable → один повтор, capabilities.serverCompaction не меняется", async () => {
    let calls = 0
    vi.stubGlobal("fetch", vi.fn(async () => (calls++ === 0 ? new Response(JSON.stringify(errorBody("compaction_unavailable")), { status: 529 }) : okResponse())))
    const provider = makeProvider("inv-529")
    await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "hi" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    expect(calls).toBe(2)
    expect(provider.capabilities.serverCompaction).toBe("anthropic-on-demand")
  })
  it("529 дважды → без бесконечных повторов", async () => {
    let calls = 0
    vi.stubGlobal("fetch", vi.fn(async () => { calls++; return new Response(JSON.stringify(errorBody("compaction_unavailable")), { status: 529 }) }))
    await createWorkerClient(makeProvider("inv-529b")).complete({ messages: [{ role: "user", content: "hi" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never).catch(() => undefined)
    expect(calls).toBe(2)
  })
  it("400 compaction_signature_invalid → без повтора и без смены serverCompaction", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    let calls = 0
    vi.stubGlobal("fetch", vi.fn(async () => { calls++; return new Response(JSON.stringify(errorBody("compaction_signature_invalid")), { status: 400 }) }))
    const provider = makeProvider("inv-sig")
    await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "hi" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never).catch(() => undefined)
    expect(calls).toBe(1)
    expect(provider.capabilities.serverCompaction).toBe("anthropic-on-demand")
    expect(error).toHaveBeenCalled()
  })
  it("400 «requires anthropic-beta: compact-2026-09-04» → повтор с on-demand флагом", async () => {
    const headers: Array<Record<string, string>> = []
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>)
      return headers.length === 1 ? new Response(JSON.stringify({ error: { message: "requires anthropic-beta: compact-2026-09-04" } }), { status: 400 }) : okResponse()
    }))
    const provider = makeProvider("inv-beta")
    await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "hi" }] } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    expect(headers).toHaveLength(2)
    expect(headers[1]["anthropic-beta"]).toContain("compact-2026-09-04")
    expect(provider.capabilities.serverCompaction).toBe("anthropic-on-demand")
  })
})

describe("19.8 on-demand исключает threshold", () => {
  it("on-demand + owner provider → в теле нет compact_20260112", async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return okResponse() }))
    const provider = makeProvider("inv-owner", { contextManagement: { thinkingClearing: true } })
    const policy = { owner: "provider", T: 60000, C: 8000, S: 4000, H: 1000, L: 200000, shouldCompact: false } /* contract-cast: частичный стенд «policy»: заполнены только поля, нужные сценарию */ as never
    await createWorkerClient(provider).complete({ messages: [compactionMessage("O1", "on-demand"), { role: "user", content: "x" }], contextPolicy: policy } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    expect(JSON.stringify(bodies[0])).not.toContain("compact_20260112")
  })
})
