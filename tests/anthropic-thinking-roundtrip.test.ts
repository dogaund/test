import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createWorkerClient, type ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { protocolHistory } from "@/lib/mcp-hub/agent/protocol-history"
let server: Server | undefined, home = ""
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "thinking-test-")); vi.stubEnv("MCP_HUB_CACHE_DIR", home) })
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined } vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })
describe("native signed thinking tool loop", () => {
  it.each([false, true])("replays three tool iterations without a 400 (SSE=%s)", async stream => {
    const requests: Array<Record<string, unknown>> = []
    server = createServer(async (req, res) => {
      let raw = ""
      for await (const chunk of req) raw += chunk.toString()
      const body = JSON.parse(raw), iteration = requests.length
      requests.push(body)
      const assistants = body.messages.filter((message: { role: string }) => message.role === "assistant")
      for (const [index, message] of assistants.entries()) if (message.content[0]?.type !== "thinking" || message.content[0]?.signature !== `signature-${index}`) {
        res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "Expected thinking or redacted_thinking, but found tool_use" } })); return
      }
      if (iteration === 3) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ content: [{ type: "text", text: "done" }], usage: { input_tokens: 200, output_tokens: 10 }, stop_reason: "end_turn" })); return }
      const thinking = { type: "thinking", thinking: `opaque-${iteration}`, signature: `signature-${iteration}` }, redacted = { type: "redacted_thinking", data: `redacted-${iteration}` }, tool = { type: "tool_use", id: `call-${iteration}`, name: "read", input: {} }
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" })
      if (!stream) { res.end(JSON.stringify({ content: [thinking, redacted, tool], usage: { input_tokens: 200, output_tokens: 10 }, stop_reason: "tool_use" })); return }
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 200, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinking.thinking } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signature-" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: String(iteration) } },
        { type: "content_block_stop", index: 0 }, { type: "content_block_start", index: 1, content_block: redacted },
        { type: "content_block_stop", index: 1 }, { type: "content_block_start", index: 2, content_block: tool },
        { type: "content_block_stop", index: 2 }, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } }, { type: "message_stop" },
      ]
      res.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""))
    })
    server.listen(0, "127.0.0.1"); await once(server, "listening")
    const p = validateProvider({ id: "thinking", model: "test", protocol: "anthropic", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, useProxy: false, capabilities: { modelsDev: "off" } })!
    p.models[0].reasoningEffort = 1024; p.models[0].reasoningOptions = [{ type: "budget_tokens", min: 1024 }]
    const client = createWorkerClient(p), messages: ChatMessage[] = [{ role: "user", content: "Inspect three files" }]
    for (let iteration = 0; iteration < 3; iteration++) {
      const response = await client.complete({ messages, tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }], maxOutputTokens: 4096 })
      expect(response.thinkingBlocks).toEqual([{ type: "thinking", thinking: `opaque-${iteration}`, signature: `signature-${iteration}` }, { type: "redacted_thinking", data: `redacted-${iteration}` }])
      messages.push({ role: "assistant", content: response.text, toolCalls: response.toolCalls, reasoningState: response.reasoningState, thinkingBlocks: response.thinkingBlocks }, { role: "tool", content: "file content", toolCallId: response.toolCalls[0].id, toolName: "read" })
    }
    const final = await client.complete({ messages, tools: [{ name: "read", description: "read", inputSchema: { type: "object" } }], maxOutputTokens: 4096 })
    expect(final.text).toBe("done"); expect(requests).toHaveLength(4)
    expect(requests.map(body => body.thinking)).toEqual(Array.from({ length: 4 }, () => ({ type: "enabled", budget_tokens: 1024, block_binding:{prefix_mismatch_behavior:'drop_block'} })))
    const persisted = protocolHistory(messages.slice(1))!
    expect(persisted.filter(message => message.role === "assistant").every(message => message.reasoningState?.thinkingBlocks?.length === 2)).toBe(true)
  })
})
