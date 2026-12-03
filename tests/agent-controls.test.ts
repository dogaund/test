/**
 * [unit]/[route] Управление агентом: уровень усилий (клиент провайдера, API чата,
 * представление), остановка хода (UI, API, дерево процессов Windows) и
 * ограниченный SSE-транспорт.
 *
 * ARCH5 §4.2: один доменный набор вместо 7 файлов. Модульные vi.mock прежних
 * файлов были взаимоисключающими (agent/wiring, agent/store, node:child_process),
 * поэтому здесь они заменены ДИСПЕТЧЕРОМ: один мок на модуль, поведение задаёт
 * describe через `ctl` в своём beforeEach; по умолчанию — настоящий модуль.
 *  - agent/wiring       → ctl.session (у каждого describe свой сервис/двойник);
 *  - agent/store        → настоящий модуль, getChat/appendMessage/persistChatToDisk
 *                          подменяются только при заданном ctl.store (SSE);
 *  - node:child_process → настоящий модуль, spawn — vi.fn с проходом в настоящий
 *                          spawn (Windows-тест задаёт mockReturnValueOnce);
 *  - manager / api-guard / swr / models-registry.json — как в исходных файлах
 *    (их потребители есть только в своих describe).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import os from "node:os"
import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { NextRequest } from "next/server"
import type { AgentEvent, AgentSessionService } from "@/lib/mcp-hub/agent/session"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { createChat, createProject, getChat, updateProject } from "@/lib/mcp-hub/agent/store"
import { PATCH, GET } from "@/app/api/agent/chats/[id]/route"
import { GET as getMessages, POST as postMessage } from "@/app/api/agent/chats/[id]/message/route"
import { POST as postStop } from "@/app/api/agent/chats/[id]/stop/route"
import { ModelSelector } from "@/components/agent/model-selector"
import { requestChatStop } from "@/components/agent/chat-run-control"
import { runCommand } from "@/lib/mcp-hub/bash-tool"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { lookupModel } from "@/lib/mcp-hub/delegate/models-registry"
import { FakeLLMServer } from "./helpers/fake-llm-server"
import { createTestSessionService } from "./helpers/session-harness"

const ctl = vi.hoisted(() => ({
  session: undefined as unknown,
  store: null as null | { getChat: (id: string) => unknown; appendMessage: (...args: unknown[]) => void; persistChatToDisk: (...args: unknown[]) => void },
}))
const mocks = vi.hoisted(() => ({ list: vi.fn(), running: vi.fn(), cancel: vi.fn(), subscribe: vi.fn() }))

vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => ctl.session }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({ getDelegateService: () => ({ listAgentModels: mocks.list }) }) }))
vi.mock("@/lib/mcp-hub/agent/store", async importOriginal => {
  const real = await importOriginal<typeof import("@/lib/mcp-hub/agent/store")>()
  return {
    ...real,
    getChat: ((id: string) => (ctl.store ? ctl.store.getChat(id) : real.getChat(id))) as typeof real.getChat,
    appendMessage: ((...args: Parameters<typeof real.appendMessage>) => (ctl.store ? ctl.store.appendMessage(...args) : real.appendMessage(...args))) as typeof real.appendMessage,
    persistChatToDisk: ((...args: Parameters<typeof real.persistChatToDisk>) => (ctl.store ? ctl.store.persistChatToDisk(...args) : real.persistChatToDisk(...args))) as typeof real.persistChatToDisk,
  }
})
// ТЗ-АРХ-2 (§3.4): bash-tool → … → system-proxy тянет execFile из node:child_process —
// остальные экспорты настоящие; spawn по умолчанию проходит в настоящий.
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>()
  return { ...real, spawn: vi.fn((...args: Parameters<typeof real.spawn>) => real.spawn(...args)) }
})
vi.mock("../lib/mcp-hub/delegate/models-registry.json", async original => {
  const actual = await original<{ default: Record<string, unknown> }>()
  const { default: fixture } = await import("./fixtures/models-registry.json")
  return { default: { ...actual.default, ...fixture } }
})
vi.mock("swr", () => ({ default: () => ({ data: { role: "worker", models: [
  { id: "p/reasoner", vision: "none", available: true, reasoningOptions: [{ type: "effort", values: ["low", "high"] }] },
  { id: "p/plain", vision: "none", available: true },
] }, mutate: async () => {} }) }))

afterEach(() => { ctl.session = undefined; ctl.store = null })

describe("уровень усилий в клиенте провайдера", () => {
const servers: FakeLLMServer[] = []
afterEach(async () => { for (const server of servers.splice(0)) await server.stop() })

async function setup(protocol: "openai" | "anthropic" = "openai") {
  const server = new FakeLLMServer(protocol)
  await server.start()
  servers.push(server)
  const provider = validateProvider({ id: "p", protocol, baseUrl: server.baseUrl, model: "fake-model" })!
  const model = provider.models.find((m) => m.id === "fake-model")!
  model.reasoningOptions = [{ type: "effort", values: ["low", "medium", "high"] },
    { type: "toggle" }, { type: "budget_tokens", min: 1024, max: 8192 }]
  model.reasoningEffort = "high"
  return { server, provider, model, client: createWorkerClient(provider) }
}
const messages = [{ role: "user" as const, content: "hello" }]

describe("per-chat effort reaches the LLM request", () => {
  it("overrides a request without changing pool defaults or another request", async () => {
    const { server, client, model } = await setup()
    server.enqueue({ kind: "text", text: "one" }, { kind: "text", text: "two" })
    await client.complete({ messages, reasoningEffort: "low" })
    await client.complete({ messages })
    expect(server.requests[0].body.reasoning_effort).toBe("low")
    expect(server.requests[1].body.reasoning_effort).toBe("high")
    expect(model.reasoningEffort).toBe("high")
  })

  it("uses native Anthropic effort and keeps numeric budgets separate", async () => {
    const { server, client } = await setup("anthropic")
    server.enqueue({ kind: "text", text: "one" }, { kind: "text", text: "two" }, { kind: "text", text: "three" })
    await client.complete({ messages, reasoningEffort: "low" })
    await client.complete({ messages, reasoningEffort: 2048, maxOutputTokens: 4096 })
    await client.complete({ messages, reasoningEffort: "off" })
    expect(server.requests[0].body.output_config).toEqual({ effort: "low" })
    expect(server.requests[0].body).not.toHaveProperty("reasoning_effort")
    expect(server.requests[1].body.thinking).toEqual({ type: "enabled", budget_tokens: 2048,block_binding:{prefix_mismatch_behavior:'drop_block'} })
    expect(server.requests[2].body.thinking).toEqual({ type: "disabled" })
  })

  it("rejects levels and budgets absent from this model's catalogue before sending", async () => {
    const { server, client } = await setup()
    for (const reasoningEffort of ["xhigh", "made-up", 10, 9000, 1234.5]) {
      await expect(client.complete({ messages, reasoningEffort })).rejects.toThrow("не поддерживается")
    }
    expect(server.completionCount).toBe(0)
  })

  it("preserves explicit effort if an OpenAI-compatible API rejects only template kwargs", async () => {
    const { server, client } = await setup()
    server.enqueue({ kind: "error", status: 400, body: JSON.stringify({ error: { message: "chat_template_kwargs unsupported" } }) },
      { kind: "text", text: "ok" })
    await client.complete({ messages, reasoningEffort: "low" })
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body).not.toHaveProperty("chat_template_kwargs")
    expect(server.requests[1].body.reasoning_effort).toBe("low")
  })

  it("reports rejection of explicit effort rather than silently ignoring the choice", async () => {
    const { server, client } = await setup()
    server.enqueue({ kind: "error", status: 400, body: JSON.stringify({ error: { message: "reasoning_effort unsupported" } }) })
    await expect(client.complete({ messages, reasoningEffort: "high" })).rejects.toThrow("reasoning_effort")
    expect(server.completionCount).toBe(1)
  })

  it.each([2048, "on"])("does not discard an explicit budget or toggle when kwargs are rejected: %s", async (reasoningEffort) => {
    const { server, client } = await setup()
    server.enqueue({ kind: "error", status: 400, body: JSON.stringify({ error: { message: "chat_template_kwargs unsupported" } }) })
    await expect(client.complete({ messages, reasoningEffort })).rejects.toThrow("chat_template_kwargs")
    expect(server.completionCount).toBe(1)
  })

  it("supports the catalogue's API-default variant", async () => {
    const { server, client, model } = await setup()
    model.reasoningOptions = [{ type: "effort", values: ["none", "default"] }]
    model.reasoningEffort = "none"
    server.enqueue({ kind: "text", text: "ok" })
    await client.complete({ messages, reasoningEffort: "default" })
    expect(server.requests[0].body).not.toHaveProperty("reasoning_effort")
    expect(server.requests[0].body).not.toHaveProperty("chat_template_kwargs")
  })
})
})

describe("запрос остановки из UI", () => {
afterEach(() => vi.unstubAllGlobals())

describe("delivery of a chat stop request", () => {
  it("waits for acknowledgement and retries network and server failures with the same start ID", async () => {
    let acknowledge!: (response: Response) => void
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("connection closed"))
      .mockResolvedValueOnce(Response.json({ error: "temporarily unavailable" }, { status: 503 }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { acknowledge = resolve }))
    vi.stubGlobal("fetch", fetchMock)
    let completed = false
    const stopping = requestChatStop("chat-1", "start-1").then(() => { completed = true })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(completed).toBe(false)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe("/api/agent/chats/chat-1/stop")
      expect(JSON.parse(init.body)).toEqual({ requestId: "start-1" })
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
    acknowledge(Response.json({ ok: true }))
    await stopping
    expect(completed).toBe(true)
  })

  it("reports failure when stopping could not be confirmed", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(requestChatStop("chat-1", null)).rejects.toThrow("offline")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("does not retry a rejected request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ error: "access denied" }, { status: 403 }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(requestChatStop("chat-1", null)).rejects.toThrow("access denied")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
})

describe("API настроек чата: закрепления источников и reasoning (бывш. agent-effort-api)", () => {
  beforeEach(() => {
    ctl.session = { isRunning: mocks.running, reconcileRunStatus: () => {}, cancelEconomy: mocks.cancel }
    mocks.running.mockReset().mockReturnValue(false)
    mocks.list.mockReset().mockReturnValue([{ id: "p/a", reasoningEffort: "high",
      reasoningOptions: [{ type: "effort", values: ["low", "medium", "high"] }, { type: "toggle" }, { type: "budget_tokens", min: 1024, max: 8192 }] }])
  })
  function setupChat() {
    const project = createProject({ name: "effort", dir: os.tmpdir(), dirWasPreexisting: true })
    const chat = createChat(project.id)
    const ctx = { params: Promise.resolve({ id: chat.id }) }
    const patch = (body: unknown) => PATCH(new Request("http://localhost/chat", { method: "PATCH", body: JSON.stringify(body) }), ctx)
    return { project, chat, ctx, patch }
  }

  describe("context source pins API", () => {
    it("accepts current 16-character IDs and legacy full hashes, preserving them on reload", async () => {
      const { chat, ctx, patch } = setupChat()
      const current = '0123456789abcdef', legacy = 'a'.repeat(64)
      expect((await patch({ economyPin: { id: current, on: true } })).status).toBe(200)
      expect((await patch({ economyPin: { id: legacy, on: true } })).status).toBe(200)
      expect((await (await GET(new Request('http://localhost/chat'), ctx)).json()).chat.economyPins).toEqual([current, legacy])
      expect((await patch({ economyPin: { id: current, on: false } })).status).toBe(200)
      expect(getChat(chat.id)?.economyPins).toEqual([legacy])
    })
    it("accepts mixed current and legacy bulk pins and deduplicates them", async () => {
      const { chat, patch } = setupChat()
      const current = 'b'.repeat(16), legacy = 'c'.repeat(64)
      expect((await patch({ economyPins: [current, legacy, current] })).status).toBe(200)
      expect(getChat(chat.id)?.economyPins).toEqual([current, legacy])
    })
    it("rejects malformed IDs without losing existing pins", async () => {
      const { chat, patch } = setupChat()
      const saved = 'd'.repeat(64)
      await patch({ economyPins: [saved] })
      for (const id of ['../source', 'a'.repeat(15), 'a'.repeat(17), 'a'.repeat(63), 'a'.repeat(65), 'Z'.repeat(16)]) {
        expect((await patch({ economyPin: { id, on: true } })).status).toBe(400)
        expect((await patch({ economyPins: [id] })).status).toBe(400)
        expect(getChat(chat.id)?.economyPins).toEqual([saved])
      }
    })
    it("rejects a new pin over the limit rather than silently ignoring it", async () => {
      const { chat, patch } = setupChat()
      const pins = Array.from({ length: 2000 }, (_, index) => index.toString(16).padStart(16, '0'))
      expect((await patch({ economyPins: pins })).status).toBe(200)
      expect((await patch({ economyPin: { id: 'f'.repeat(16), on: true } })).status).toBe(400)
      expect(getChat(chat.id)?.economyPins).toEqual(pins)
      expect((await patch({ economyPin: { id: pins[0], on: true } })).status).toBe(200)
    })
  })
  describe("per-chat reasoning settings", () => {
    it("saves a model and supported effort, reloads them, and leaves another chat unchanged", async () => {
      const { chat, project, ctx, patch } = setupChat()
      const other = createChat(project.id)
      expect((await patch({ model: "p/a", reasoningEffort: "low" })).status).toBe(200)
      const response = await GET(new Request("http://localhost/chat"), ctx)
      expect((await response.json()).chat).toMatchObject({ model: "p/a", reasoningEffort: "low" })
      expect(getChat(chat.id)?.reasoningEffort).toBe("low")
      expect(getChat(other.id)?.reasoningEffort).toBeUndefined()
      expect(mocks.list()[0].reasoningEffort).toBe("high")
    })

    it("resets effort when the model changes or auto is selected", async () => {
      const { chat, patch } = setupChat()
      await patch({ model: "p/a", reasoningEffort: "low" })
      await patch({ model: "p/a" })
      expect(getChat(chat.id)?.reasoningEffort).toBe("low")
      await patch({ model: "p/b" })
      expect(getChat(chat.id)?.reasoningEffort).toBeUndefined()
      await patch({ model: "p/a", reasoningEffort: 2048 })
      await patch({ model: null })
      expect(getChat(chat.id)?.model).toBeUndefined()
      expect(getChat(chat.id)?.reasoningEffort).toBeUndefined()
    })

    it("rejects effort in auto and rejects invalid levels or budgets without changing the chat", async () => {
      const { chat, patch } = setupChat()
      expect((await patch({ reasoningEffort: "low" })).status).toBe(400)
      for (const reasoningEffort of ["xhigh", "made-up", 1, 9000, 1024.5]) {
        expect((await patch({ model: "p/a", reasoningEffort })).status).toBe(400)
        expect(getChat(chat.id)?.model).toBeUndefined()
      }
    })

    it("restores inheritance of pool defaults", async () => {
      const { chat, patch } = setupChat()
      await patch({ model: "p/a", reasoningEffort: "low" })
      expect((await patch({ reasoningEffort: null })).status).toBe(200)
      expect(getChat(chat.id)?.reasoningEffort).toBeUndefined()
      expect(getChat(chat.id)?.model).toBe("p/a")
    })

    it("does not change model settings in an active turn", async () => {
      const { chat, patch } = setupChat()
      await patch({ model: "p/a", reasoningEffort: "low" })
      mocks.running.mockReturnValue(true)
      expect((await patch({ reasoningEffort: "high" })).status).toBe(409)
      expect((await patch({ model: null })).status).toBe(409)
      expect(getChat(chat.id)?.reasoningEffort).toBe("low")
    })

    it("validates against the worker pool in supervisor mode", async () => {
      const { project, patch } = setupChat()
      updateProject(project.id, { settings: { poolMode: "supervisor" } })
      expect((await patch({ model: "p/a", reasoningEffort: "high" })).status).toBe(200)
      expect(mocks.list).toHaveBeenCalledWith("worker")
    })
  })
})

describe("представление уровня усилий (бывш. agent-effort-view)", () => {
  const props = { projectId: "project", onChange: () => {}, onEffortChange: () => {} }
  describe("видимость переключателя effort", () => {
    it("shows the stored choice next to a pinned model", () => {
      const html = renderToStaticMarkup(createElement(ModelSelector, { ...props, value: "p/reasoner", reasoningEffort: "low" }))
      expect(html).toContain('aria-label="выбрать effort"')
      expect(html).toContain("Effort: low")
    })
    it.each([null, "p/plain"])("hides effort in auto or for a model without controls: %s", (value) => {
      const html = renderToStaticMarkup(createElement(ModelSelector, { ...props, value }))
      expect(html).not.toContain('aria-label="выбрать effort"')
    })
  })

  it("matches ChatGPT account models to OpenAI metadata despite a custom connection ID", () => {
    const provider = validateProvider({ id: "my-chatgpt", protocol: "openai", accountAuth: "chatgpt",
      baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-5.4" })!
    expect(provider.models.find((m) => m.id === "gpt-5.4")?.reasoningOptions?.length).toBeGreaterThan(0)
  })

  it("manual model corrections preserve controls from the current database", () => {
    expect(lookupModel("nvidia", "nvidia/nemotron-3-super-120b-a12b")?.reasoningOptions).toContainEqual({ type: "toggle" })
  })
})

describe("API остановки хода (бывш. agent-stop-route)", () => {
  let service: AgentSessionService
  const acquire = vi.fn(() => null)
  beforeEach(() => {
    acquire.mockClear()
    service = createTestSessionService({ host: {} as DelegateHost, listTools: () => [], acquire })
    ctl.session = service
  })
  function setupStop() {
    const project = createProject({ name: "stop", dir: os.tmpdir(), dirWasPreexisting: true })
    const chat = createChat(project.id)
    return { chat, ctx: { params: Promise.resolve({ id: chat.id }) } }
  }

  describe("chat stop API", () => {
    it("cancels a message even if Stop arrives before its POST body", async () => {
      const { chat, ctx } = setupStop()
      let release!: (value: unknown) => void
      const pendingBody = new Promise((resolve) => { release = resolve })
      const message = new Request("http://localhost/message", { method: "POST" })
      vi.spyOn(message, "json").mockReturnValue(pendingBody)
      const sending = postMessage(message as NextRequest, ctx)
      const stopped = await postStop(new Request("http://localhost/stop", {
        method: "POST", body: JSON.stringify({ requestId: "pending-start" }),
      }) as NextRequest, ctx)
      expect(stopped.status).toBe(200)
      release({ text: "must not start", requestId: "pending-start" })
      expect((await sending).status).toBe(409)
      expect(service.isRunning(chat.id)).toBe(false)
      expect(acquire).not.toHaveBeenCalled()
      expect(getChat(chat.id)?.messages).toEqual([])
      expect(service.startTurn(chat.id, { requestId: "pending-start" })).toBe(false)
    })

    it("acknowledges repeated stops of an already idle chat", async () => {
      const { ctx } = setupStop()
      for (let i = 0; i < 2; i++) {
        const response = await postStop(new Request("http://localhost/stop", { method: "POST" }) as NextRequest, ctx)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true })
      }
    })

    it("does not create cancellation records for a missing chat", async () => {
      const response = await postStop(new Request("http://localhost/stop", { method: "POST" }) as NextRequest,
        { params: Promise.resolve({ id: "missing" }) })
      expect(response.status).toBe(404)
    })
  })
})

describe("Windows command cancellation", () => {
  it("terminates the process tree with taskkill /T /F", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    Object.defineProperty(process, "platform", { value: "win32" })
    const child = Object.assign(new EventEmitter(), {
      pid: 1234, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(),
    })
    const killer = new EventEmitter()
    vi.mocked(spawn).mockReturnValueOnce(child /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as never).mockReturnValueOnce(killer /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as never)
    const controller = new AbortController()
    try {
      const running = runCommand({ command: "Start-Sleep 60", cwd: process.cwd() }, {
        allowedDirectories: [], dirsEnforced: false, signal: controller.signal,
      })
      const stopped = expect(running).rejects.toThrow()
      controller.abort()
      await stopped
      expect(spawn).toHaveBeenLastCalledWith("taskkill", ["/pid", "1234", "/T", "/F"], { windowsHide: true })
      // A broken taskkill launch must not become an unhandled error.
      killer.emit("error", new Error("unavailable"))
      expect(child.kill).toHaveBeenCalledWith("SIGKILL")
    } finally {
      Object.defineProperty(process, "platform", platform)
    }
  })
})

describe("ограниченный SSE-транспорт (бывш. agent-sse-route-stability)", () => {
  beforeEach(() => {
    ctl.session = { subscribe: mocks.subscribe }
    ctl.store = { getChat: () => ({ id: "chat" }), appendMessage: () => {}, persistChatToDisk: () => {} }
  })
  afterEach(() => { vi.useRealTimers(); mocks.subscribe.mockReset() })
  describe("bounded SSE transport", () => {
    it("forwards cursor, delivers error plus done and cleans synchronous replay", async () => {
      vi.useFakeTimers(); const unsubscribe = vi.fn()
      mocks.subscribe.mockImplementation((_id: string, sink: (e: AgentEvent) => void) => {
        sink({ type: "error", message: "failed", runId: "run", eventId: 2 }); sink({ type: "done", status: "idle", runId: "run", eventId: 3 }); return unsubscribe
      })
      const response = await getMessages(new Request("http://localhost/api/agent/chats/chat/message?runId=run&after=1") as NextRequest, { params: Promise.resolve({ id: "chat" }) }), body = await response.text()
      expect(body).toContain('"type":"error"'); expect(body).toContain('"type":"done"'); expect(mocks.subscribe.mock.calls[0][2]).toEqual({ runId: "run", eventId: 1 })
      expect(unsubscribe).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0)
    })
    it("disconnects a slow subscriber with a bounded queue", async () => {
      vi.useFakeTimers(); const unsubscribe = vi.fn()
      mocks.subscribe.mockImplementation((_id: string, sink: (e: AgentEvent) => void) => { for (let i = 0; i < 6000; i++) sink({ type: "thinking", text: "x".repeat(1024), runId: "run", eventId: i }); return unsubscribe })
      const response = await getMessages(new Request("http://localhost/api/agent/chats/chat/message") as NextRequest, { params: Promise.resolve({ id: "chat" }) })
      expect((await response.text()).length).toBeLessThan(4 * 1024 ** 2 + 2048); expect(unsubscribe).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0)
    })
  })
})
