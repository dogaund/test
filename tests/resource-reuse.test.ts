import http from "node:http"
import { once } from "node:events"
import { afterEach, expect, it } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { ResourceGate } from "@/lib/mcp-hub/resource-gate"
import { llmApiFetch, closeLlmConnections } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { writeLlmProxy } from "@/lib/mcp-hub/config"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"

const servers: http.Server[] = []
afterEach(async () => {
  closeLlmConnections()
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
})
async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler); servers.push(server)
  server.listen(0, "127.0.0.1"); await once(server, "listening")
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done }); return { promise, resolve } }

it("bounds heavy work and removes cancelled queued operations before they can run", async () => {
  const gate = new ResourceGate(2), held = deferred(), started: number[] = []
  const one = gate.run(async () => { started.push(1); await held.promise })
  const two = gate.run(async () => { started.push(2); await held.promise })
  const controller = new AbortController()
  const cancelled = gate.run(async () => { started.push(3) }, controller.signal)
  const four = gate.run(async () => { started.push(4) })
  await new Promise<void>((resolve) => setImmediate(resolve)); expect(started).toEqual([1, 2])
  controller.abort(new Error("stopped")); await expect(cancelled).rejects.toThrow("stopped")
  held.resolve(); await Promise.all([one, two, four]); expect(started).toEqual([1, 2, 4])
})

it("bounds the queue and releases slots after a failed operation", async () => {
  const gate = new ResourceGate(1, 1), held = deferred()
  const first = gate.run(async () => { await held.promise; throw new Error("failure") })
  const queued = gate.run(async () => 2)
  await expect(gate.run(async () => 3)).rejects.toThrow("заполнена")
  held.resolve(); await expect(first).rejects.toThrow("failure"); expect(await queued).toBe(2)
})

it("reuses TCP connections for sequential provider requests", async () => {
  writeLlmProxy({ enabled: false, url: "", bypassLocalhost: true })
  const sockets = new Set<unknown>()
  const { url } = await listen((request, response) => { sockets.add(request.socket); response.end("ok") })
  for (let i = 0; i < 5; i++) {
    expect(await (await llmApiFetch(url)).text()).toBe("ok")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  expect(sockets.size).toBeLessThan(5)
})

it.each(["openai", "anthropic"] as const)("cancels a %s response body when the LLM stream ends before the HTTP connection", async (protocol) => {
  writeLlmProxy({ enabled: false, url: "", bypassLocalhost: true })
  const closed = deferred()
  const { url } = await listen((_request, response) => {
    response.on("close", closed.resolve)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.write(protocol === "openai" ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: [DONE]\n\n' :
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\ndata: {"type":"message_stop"}\n\n')
  })
  const provider = validateProvider({ id: "local", protocol, baseUrl: url, model: "test", limits: { requestTimeoutMs: 1000, maxConcurrent: 1, rpm: 0 } })!
  const result = await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "test" }] })
  expect(result.text).toBe("ok")
  await closed.promise
})

it("MCP timeout cancels the real handler rather than only rejecting a wrapper promise", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = new Server({ name: "timeout-test", version: "1" }, { capabilities: { tools: {} } })
  const cancelled = deferred()
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "wait", inputSchema: { type: "object" } }] }))
  server.setRequestHandler(CallToolRequestSchema, async (_request, context) => {
    await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => { cancelled.resolve(); resolve() }, { once: true }))
    return { content: [] }
  })
  const client = new Client({ name: "test", version: "1" })
  await server.connect(serverTransport); await client.connect(clientTransport)
  try {
    await expect(client.callTool({ name: "wait", arguments: {} }, undefined, { timeout: 30, maxTotalTimeout: 30 })).rejects.toThrow(/timed out/i)
    await cancelled.promise
  } finally { await client.close() }
})
