import fs from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createWorkerClient, ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import { messagesFailure } from "@/lib/mcp-hub/delegate/messages-response"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { writeLoggingSettings } from "@/lib/mcp-hub/config"

const key = "private-api-credential", prompt = "private user prompt"
let writes: string[] = []
beforeEach(() => {
  vi.stubEnv("MESSAGES_TEST_KEY", key)
  writes = []
  vi.spyOn(fs, "appendFileSync").mockImplementation((_path, data) => { writes.push(String(data)) })
  writeLoggingSettings({ enabled: true, level: "debug" })
})
afterEach(() => { writeLoggingSettings({ enabled: true, level: "info" }); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })
const frame = (value: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(value)}\n\n`
const start = { type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 0 } } }
const end = frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) + frame({ type: "message_stop" })
function stream(text: string, split = false) {
  const bytes = new TextEncoder().encode(text)
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
    else controller.enqueue(bytes)
    controller.close()
  } })
  return new Response(body, { headers: { "content-type": "text/event-stream", "request-id": "trace-stream-1" } })
}
function client(response: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response))
  return createWorkerClient(validateProvider({ id: "messages-test", protocol: "anthropic", apiKeyEnv: "MESSAGES_TEST_KEY", baseUrl: "http://messages.invalid", model: "GLM-5.3" })!)
}
const complete = (response: Response) => client(response).complete({ messages: [{ role: "user", content: prompt }] })

describe("Messages responses and embedded provider failures", () => {
  it("surfaces HTTP 200 business errors instead of returning an empty answer", async () => {
    let error: ProviderError | undefined
    try { await complete(Response.json({ code: 3007, msg: "verification rejected" }, { headers: { "x-request-id": "trace-business-1" } })) }
    catch (caught) { error = caught as ProviderError }
    expect(error).toBeInstanceOf(ProviderError)
    expect(error!.status).toBe(403)
    expect(error!.responseDetails).toMatchObject({ httpStatus: 200, providerCode: "3007", requestId: "trace-business-1" })
    expect(error!.message).toMatch(/HTTP 200.*3007.*verification rejected/)
    expect(error!.message).toContain("Диагностика:")
  })
  it("explains 3012 as security verification and retains the real HTTP 405", async () => {
    await expect(complete(Response.json({ code: 3012, msg: "request has been blocked due to unusual activity" }, { status: 405 }))).rejects.toMatchObject({ status: 403, responseDetails: { providerCode: "3012", httpStatus: 405 }, message: expect.stringContaining("заблокировал запрос проверкой безопасности") })
  })
  it("detects a nested business failure on a finish event, not inside model text", () => {
    expect(messagesFailure({ type: "finish", providerMetadata: { response: { body: { success: false, code: 3008, msg: "busy" } } } })).toMatchObject({ code: "3008", status: 429 })
    expect(messagesFailure({ type: "error", error: { code: "PROVIDER_BUSINESS_ERROR", response: { body: { code: 3007, msg: "verify" } } } })).toMatchObject({ code: "3007" })
    expect(messagesFailure({ content: [{ type: "text", text: '{"code":3007,"success":false}' }] })).toBeNull()
  })
  it("distinguishes exhausted quota, busy limits and ordinary HTTP infrastructure errors", async () => {
    await expect(complete(Response.json({ code: 1005, msg: "exhausted" }))).rejects.toMatchObject({ status: 402, responseDetails: { providerCode: "1005", httpStatus: 200 } })
    await expect(complete(Response.json({ code: 3008, msg: "busy" }))).rejects.toMatchObject({ status: 429 })
    await expect(complete(Response.json({ code: 2007, msg: "http error" }, { status: 500 }))).rejects.toMatchObject({ status: 500, responseDetails: { httpStatus: 500 } })
  })
  it("does not ignore an error event after the HTTP headers have already returned 200", async () => {
    await expect(complete(stream(frame(start) + frame({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })))).rejects.toMatchObject({ status: 529 })
  })
  it("honors a named SSE error even when its JSON lacks type:error", async () => {
    await expect(complete(stream(frame({ code: 3007, msg: "verify" }, "error")))).rejects.toMatchObject({ status: 403, responseDetails: { providerCode: "3007" } })
  })
  it("reads nonempty text from content_block_start", async () => {
    const onTextDelta = vi.fn()
    const answer = await client(stream(frame(start) + frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Initial answer" } }) + end)).complete({ messages: [{ role: "user", content: prompt }], onTextDelta })
    expect(answer.text).toBe("Initial answer"); expect(onTextDelta).toHaveBeenCalledExactlyOnceWith("Initial answer")
  })
  it("preserves tool input supplied in the starting block", async () => {
    const answer = await complete(stream(frame(start) + frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "read_file", input: { path: "app.ts" } } }) + end))
    expect(answer.toolCalls).toEqual([{ id: "call", name: "read_file", arguments: { path: "app.ts" } }])
  })
  it("collects streamed thinking without losing the final answer", async () => {
    const answer = await complete(stream(frame(start) + frame({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Start " } }) + frame({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thinking" } }) + frame({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Final answer" } }) + end))
    expect(answer.text).toBe("Final answer"); expect(answer.reasoning).toBe("Start thinking")
    expect(answer.usage).toEqual({ inputTokens: 7, outputTokens: 3, uncachedInputTokens: 7, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, observedCacheFields: false, cacheTtl: "5m" })
    expect(writes.join("\n")).not.toContain("Start thinking")
  })
  it("keeps the existing reasoning-only fallback consistent between JSON and SSE", async () => {
    const answer = await complete(stream(frame(start) + frame({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Only visible provider reasoning" } }) + end))
    expect(answer.text).toBe("Only visible provider reasoning")
    expect(answer.responseDiagnostics?.thinkingChars).toBeGreaterThan(0)
  })
  it("joins multiline SSE data and handles CRLF/fragmented UTF-8", async () => {
    const multi = 'event: content_block_delta\r\ndata: {"type":"content_block_delta",\r\ndata: "index":0,"delta":{"type":"text_delta","text":"Привет 🌍"}}\r\n\r\n'
    const answer = await complete(stream(frame(start) + multi + end, true))
    expect(answer.text).toBe("Привет 🌍"); expect(answer.responseDiagnostics?.invalidJson).toBe(0)
  })
  it("rejects a truncated stream instead of returning partial text/tool arguments", async () => {
    await expect(complete(stream(frame(start) + frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } })))).rejects.toThrow("поток оборвался")
    await expect(complete(stream(frame(start) + frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "write_file" } }) + frame({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } }) + end))).rejects.toThrow("неполные аргументы")
  })
  it("rejects a corrupted frame even if the stream later reports a successful finish", async () => {
    await expect(complete(stream(frame(start) + frame({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "write_file", input: {} } }) + 'data: {broken\n\n' + end))).rejects.toThrow("повреждённые данные")
  })
  it("cancels the response reader after an embedded error and propagates user cancellation", async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(frame({ type: "error", error: { type: "overloaded_error", message: "busy" } }))) }, cancel })
    await expect(complete(new Response(body, { headers: { "content-type": "text/event-stream" } }))).rejects.toMatchObject({ status: 529 })
    expect(cancel).toHaveBeenCalledOnce()
    const controller = new AbortController()
    const worker = client(stream(""))
    vi.stubGlobal("fetch", vi.fn(async (_url, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }))))
    const pending = worker.complete({ messages: [{ role: "user", content: prompt }], signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ status: 0 })
  })
  it("distinguishes malformed JSON, wrong protocol and ping-only streams", async () => {
    await expect(complete(new Response("<html>error</html>"))).rejects.toThrow("не является JSON")
    await expect(complete(Response.json({ choices: [{ message: { content: "wrong protocol" } }] }))).rejects.toThrow("формат Chat Completions")
    await expect(complete(stream(frame({ type: "ping" })))).rejects.toThrow("не содержит событий Messages")
  })
  it("unwraps successful business envelopes and preserves genuinely empty diagnostics", async () => {
    const ok = await complete(Response.json({ code: 0, data: { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } }))
    expect(ok.text).toBe("ok")
    const empty = await complete(Response.json({ content: [], stop_reason: "end_turn", usage: { output_tokens: 0 } }))
    expect(empty.text).toBe(""); expect(empty.responseDiagnostics).toMatchObject({ mode: "json", finishReason: "end_turn" })
    expect(writes.some(line => line.includes('"outcome":"empty"'))).toBe(true)
  })
  it("respects disabled logging and never logs prompts, credentials or raw answer bodies", async () => {
    await complete(Response.json({ content: [{ type: "text", text: "private reply" }], stop_reason: "end_turn" }))
    await expect(complete(Response.json({ code: 3007, msg: `rejected ${key}` }))).rejects.not.toThrow(key)
    expect(writes.join("\n")).not.toContain(key)
    expect(writes.join("\n")).not.toContain(prompt)
    expect(writes.join("\n")).not.toContain("private reply")
    const count = writes.length
    writeLoggingSettings({ enabled: false, level: "debug" })
    await expect(complete(Response.json({ code: 3007, msg: "rejected" }))).rejects.toThrow("3007")
    expect(writes).toHaveLength(count)
  })
})
