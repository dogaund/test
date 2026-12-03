import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { ProxyAgent } from "undici"
import { writeLlmProxy } from "@/lib/mcp-hub/config"
import { chatGptAccess, chatGptLoginStatus, disconnectChatGpt, hasChatGptSession, startChatGptLogin } from "@/lib/mcp-hub/delegate/chatgpt-auth"
import { validateProvider, isKeyPresent, usableKeys } from "@/lib/mcp-hub/delegate/providers-config"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"

const originalHome = process.env.MCP_HUB_HOME
const originalFetch = globalThis.fetch
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-web-auth-"))
process.env.MCP_HUB_HOME = temp

afterEach(() => { disconnectChatGpt(); writeLlmProxy({ enabled: false, url: "", bypassLocalhost: true }); vi.stubGlobal("fetch", originalFetch) })
afterAll(() => { fs.rmSync(temp, { recursive: true, force: true }); if (originalHome === undefined) delete process.env.MCP_HUB_HOME; else process.env.MCP_HUB_HOME = originalHome })

it("keeps a provider's direct connection throughout device login even with the global proxy on", async () => {
  writeLlmProxy({ enabled: true, url: "http://user:secret@127.0.0.1:3128", bypassLocalhost: true })
  const dispatchers: unknown[] = []
  vi.useFakeTimers()
  try {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      dispatchers.push((init as RequestInit & { dispatcher?: unknown })?.dispatcher)
      if (url.endsWith("/usercode")) return Response.json({ device_auth_id: "direct-device", user_code: "DIRECT", interval: "1" })
      if (url.endsWith("/deviceauth/token")) return Response.json({ authorization_code: "code", code_verifier: "verifier" })
      return Response.json({ access_token: "direct-access", refresh_token: "refresh", expires_in: 3600 })
    }))
    const login = await startChatGptLogin(false)
    expect(login.connection.mode).toBe("direct")
    expect(JSON.stringify(login.connection)).not.toContain("secret")
    vi.setSystemTime(Date.now() + 4000)
    expect(await chatGptLoginStatus()).toEqual({ status: "connected", justConnected: true })
    expect(dispatchers).toHaveLength(3)
    expect(dispatchers.every(dispatcher => !(dispatcher instanceof ProxyAgent))).toBe(true)
  } finally { vi.useRealTimers() }
})

it("browser code creates a private session and makes the account endpoint usable", async () => {
  let polls = 0
  const authDispatchers: unknown[] = []
  writeLlmProxy({ enabled: true, url: "http://127.0.0.1:3128", bypassLocalhost: true })
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    authDispatchers.push((init as RequestInit & { dispatcher?: unknown })?.dispatcher)
    if (url.endsWith("/usercode")) return Response.json({ device_auth_id: "device", user_code: "TEST-CODE", interval: "1" })
    if (url.endsWith("/deviceauth/token")) {
      polls++
      return Response.json({ authorization_code: "auth-code", code_verifier: "verifier" })
    }
    if (url.endsWith("/oauth/token")) return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 })
    throw new Error(`unexpected URL: ${url}`)
  }))
  expect(await startChatGptLogin()).toMatchObject({ code: "TEST-CODE", url: "https://auth.openai.com/codex/device" })
  expect(await chatGptLoginStatus()).toEqual({ status: "waiting" })
  // Аудит тестов ARCH4 (§4): вместо реального ожидания 3,1 с — виртуальные
  // часы, как в соседнем кейсе (HTTP уже замокан; nextPoll сравнивается с
  // Date.now() в chatgpt-auth.ts).
  vi.useFakeTimers()
  try {
    vi.setSystemTime(Date.now() + 3100)
    expect(await chatGptLoginStatus()).toEqual({ status: "connected", justConnected: true })
  } finally { vi.useRealTimers() }
  expect(polls).toBe(1)
  expect(hasChatGptSession()).toBe(true)
  expect((await chatGptAccess()).token).toBe("access")
  fs.writeFileSync(path.join(temp, "chatgpt-auth.local.json"), JSON.stringify({ access: "access", refresh: "refresh", expires: Date.now() + 1000 }), { mode: 0o600 })
  expect((await chatGptAccess()).token).toBe("access")
  expect(authDispatchers).toHaveLength(4)
  expect(authDispatchers.every((dispatcher) => dispatcher instanceof ProxyAgent)).toBe(true)
  expect(fs.statSync(path.join(temp, "chatgpt-auth.local.json")).mode & 0o777).toBe(0o600)
  const provider = validateProvider({ id: "chatgpt-account", protocol: "openai", accountAuth: "chatgpt",
    baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-5.4" })!
  expect(isKeyPresent(provider)).toBe(true)
  expect(usableKeys(provider).map((key) => key.id)).toEqual(["account"])
  disconnectChatGpt()
  expect(isKeyPresent(provider)).toBe(false)
})

it("Codex Responses adapter maps native tool calls and tool results without an API key", async () => {
  fs.writeFileSync(path.join(temp, "chatgpt-auth.local.json"), JSON.stringify({ access: "fake-access", refresh: "refresh", expires: Date.now() + 3600_000 }), { mode: 0o600 })
  const requests: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = []
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) })
    const result = { type: "response.completed", response: { status: "completed", output: [
      { type: "function_call", call_id: "call-1", name: "fs__read", arguments: '{"path":"a"}' },
    ], usage: { input_tokens: 12, output_tokens: 9 } } }
    return new Response(`data: ${JSON.stringify(result)}\n\n`, { headers: { "content-type": "text/event-stream" } })
  }))
  const provider = validateProvider({ id: "chatgpt-account", protocol: "openai", accountAuth: "chatgpt",
    baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-5.4" })!
  const active = provider.models.find((model) => model.id === provider.model)!
  active.reasoningOptions = [{ type: "effort", values: ["low", "medium", "high"] }]
  active.reasoningEffort = "medium"
  const answer = await createWorkerClient(provider).complete({ reasoningEffort: "high", messages: [
    { role: "system", content: "Read the file" }, { role: "user", content: "open a" },
  ], tools: [{ name: "fs__read", description: "read", inputSchema: { type: "object" } }] })
  expect(answer.toolCalls).toEqual([{ id: "call-1", name: "fs__read", arguments: { path: "a" } }])
  expect(answer.usage).toEqual({ inputTokens: 12, outputTokens: 9, uncachedInputTokens: 12, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, observedCacheFields: false })
  expect(answer.usageReported).toEqual({ input: true, output: true })
  expect(requests[0].url).toBe("https://chatgpt.com/backend-api/codex/responses")
  expect(requests[0].headers.get("authorization")).toBe("Bearer fake-access")
  expect(requests[0].body).toMatchObject({ store: false, stream: true, instructions: "Read the file" })
  expect(requests[0].body.reasoning).toEqual({ effort: "high" })
  expect(active.reasoningEffort).toBe("medium")
})
