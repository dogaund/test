import { describe, it, expect, vi, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { accountAgentClient } from "@/lib/mcp-hub/delegate/request-accounting"
import { createWorkerClient, type WorkerLLMClient, type WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
import { HistoryArchive } from "@/lib/mcp-hub/agent/core/history-archive"
import { readChatData, writeChatData } from "@/lib/mcp-hub/agent/chat-storage"
import type { AgentChat } from "@/lib/mcp-hub/agent/types"
import { type EndpointLease, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, getChat } from "@/lib/mcp-hub/agent/store"
import { setupHarness, FakeLLMServer, type Harness } from "./helpers/harness"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { createTestSessionService } from "./helpers/session-harness"
const dirs: string[] = []
function dir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "stability-")); dirs.push(d); return d }
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks() })
const result: WorkerCompletion = { text: "answer", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
function client(complete: WorkerLLMClient["complete"]): WorkerLLMClient { return { provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, complete, probe: async () => ({ ttftMs: 1, genMs: 1, outputTokens: 1 }) } }
function setupChat() {
  const project = createProject({ name: "Test", dir: dir(), dirWasPreexisting: false }), chat = createChat(project.id)
  appendMessage(chat.id, { role: "user", text: "hello", at: 1 }); return chat
}
function leaseFor(c: WorkerLLMClient): EndpointLease {
  return { providerId: "p", model: "m", keyId: "k", contextTokens: 10000, maxOutputTokens: 100, requestTimeoutMs: 10000, noteStart() {}, success() {}, failure() {}, client: c }
}
const host = { logger: { info() {}, warn() {}, error() {} } } /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as never

describe("request ownership", () => {
  it.each(["success", "error", "abort"])("releases exactly once on %s", async outcome => {
    const release = vi.fn(), usage = vi.fn()
    const wrapped = accountAgentClient(client(async () => { if (outcome !== "success") throw new Error(outcome); return result }), { admit: () => release, usage })
    if (outcome === "success") await wrapped.complete({ messages: [] })
    else await expect(wrapped.complete({ messages: [] })).rejects.toThrow(outcome)
    expect(release).toHaveBeenCalledTimes(1); expect(usage).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0)
  })
  it("does not admit an already cancelled request", async () => {
    const abort = new AbortController(); abort.abort(); const admit = vi.fn(), complete = vi.fn()
    await expect(accountAgentClient(client(complete), { admit, usage: vi.fn() }).complete({ messages: [], signal: abort.signal })).rejects.toThrow()
    expect(admit).not.toHaveBeenCalled(); expect(complete).not.toHaveBeenCalled()
  })
  it("releases even when usage persistence throws", async () => {
    const release = vi.fn()
    await expect(accountAgentClient(client(async () => result), { admit: () => release, usage: () => { throw new Error("disk full") } }).complete({ messages: [] })).rejects.toThrow("disk full")
    expect(release).toHaveBeenCalledTimes(1)
  })
})
describe("incremental chat persistence", () => {
  function chat(): AgentChat { return { id: "ac_test", projectId: "ap_test", title: "Test", createdAt: 1, updatedAt: 1, messages: Array.from({ length: 101 }, (_, i) => ({ role: "user", text: `message ${i}`, at: i })) } }
  it("reads legacy and block formats; appending replaces only the tail block", () => {
    const file = path.join(dir(), "chat.json"), c = chat(); fs.writeFileSync(file, JSON.stringify(c)); expect(readChatData(file)).toEqual(c)
    writeChatData(file, c); const first = JSON.parse(fs.readFileSync(file, "utf8"))
    c.messages.push({ role: "user", text: "new", at: 102 }); writeChatData(file, c)
    const second = JSON.parse(fs.readFileSync(file, "utf8"))
    expect(second.messageBlocks.slice(0, 2)).toEqual(first.messageBlocks.slice(0, 2)); expect(fs.readdirSync(file + ".blocks")).toHaveLength(4)
    expect(readChatData(file)).toEqual(c)
  })
  it("failed manifest commit preserves the previous history", () => {
    const file = path.join(dir(), "chat.json"), c = chat(); writeChatData(file, c); const before = readChatData(file)
    c.messages.push({ role: "user", text: "not committed", at: 103 }); const rename = fs.renameSync
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (to === file) throw new Error("ENOSPC"); rename(from, to) })
    expect(() => writeChatData(file, c)).toThrow("ENOSPC"); expect(readChatData(file)).toEqual(before)
  })
  it("reports corruption rather than silently losing history", () => {
    const file = path.join(dir(), "chat.json"); fs.writeFileSync(file, "{"); expect(() => readChatData(file)).toThrow()
  })
})
describe("bounded recoverable archive", () => {
  it("deduplicates and restores blocks after restart", () => {
    const root = dir(), a = new HistoryArchive("task", root), id = a.put("pruned", "tool", "original")
    expect(a.put("pruned", "tool", "original")).toBe(id); expect(new HistoryArchive("task", root).get(id)?.text).toBe("original")
    expect(new HistoryArchive("task", root).put("pruned", "tool", "other")).not.toBe(id)
  })
  it("bounds disk usage and reads blocks evicted from RAM", () => {
    const root = dir(), a = new HistoryArchive("task", root, { memoryBytes: 2048, diskBytes: 8192 }), first = a.put("pruned", "first", "a".repeat(128))
    for (let i = 0; i < 15; i++) a.put("pruned", `tool ${i}`, "b".repeat(128))
    expect(a.get(first)?.text).toBe("a".repeat(128))
    for (let i = 0; i < 100; i++) a.put("pruned", `next ${i}`, "c".repeat(128))
    const total = fs.readdirSync(path.join(root, "task.blocks")).reduce((n, file) => n + fs.statSync(path.join(root, "task.blocks", file)).size, 0)
    expect(total).toBeLessThanOrEqual(8192)
  })
})
describe("live stream recovery", () => {
  it("shows preview before completion and resumes without duplicates", async () => {
    const chat = setupChat(); let release!: () => void; const gate = new Promise<void>(r => { release = r })
    const lease = leaseFor(client(async opts => { opts.onTextDelta?.("live preview"); await gate; return result }))
    const svc = createTestSessionService({ host, listTools: () => [], acquire: () => lease }); svc.startTurn(chat.id)
    const events: AgentEvent[] = [], unsub = svc.subscribe(chat.id, e => events.push(e))!
    await vi.waitFor(() => expect(events.some(e => e.type === "assistant-preview" && e.text === "live preview")).toBe(true))
    const cursor = events.at(-1)!; unsub(); const resumed: AgentEvent[] = []
    svc.subscribe(chat.id, e => resumed.push(e), { runId: cursor.runId!, eventId: cursor.eventId! }); expect(resumed).toHaveLength(0)
    release(); await vi.waitFor(() => expect(svc.isRunning(chat.id)).toBe(false))
    expect(resumed.some(e => e.type === "done")).toBe(true); expect(getChat(chat.id)?.messages.at(-1)).toMatchObject({ text: "answer" })
  })
  it("retains pending confirmation and endpoint after ring buffer expires", async () => {
    const chat = setupChat(); let release!: () => void; const gate = new Promise<void>(r => { release = r })
    const svc = createTestSessionService({ host, listTools: () => [], acquire: () => leaseFor(client(async () => { await gate; return result })) })
    svc.startTurn(chat.id)
    const live: AgentEvent[] = []
    svc.subscribe(chat.id, event => live.push(event))
    await vi.waitFor(() => expect(live.some(event => event.type === 'endpoint')).toBe(true))
    const internals = svc as unknown /* contract-cast: частичный стенд «internals»: заполнены только поля, нужные сценарию */ as { runs: Map<string, unknown>; emit: (run: unknown, event: AgentEvent) => void }, run = internals.runs.get(chat.id)
    internals.emit(run, { type: "confirm-request", callId: "pending", toolName: "write", args: "{}" })
    for (let i = 0; i < 1100; i++) internals.emit(run, { type: "thinking", text: String(i) })
    const replay: AgentEvent[] = []; svc.subscribe(chat.id, e => replay.push(e), { runId: "expired", eventId: 1 })
    const snapshot = replay[0]; expect(snapshot.type).toBe("snapshot")
    if (snapshot.type === "snapshot") {
      expect(snapshot.events.some(e => e.type === "confirm-request" && e.callId === "pending")).toBe(true)
      expect(snapshot.events.some(e => e.type === "endpoint")).toBe(true)
    }
    svc.stopTurn(chat.id); release()
  })
})
describe("real agent lease", () => {
  it("records input/output usage and releases requests", async () => {
    const server = new FakeLLMServer(); await server.start(); server.enqueue({ kind: "text", text: "ok", inputTokens: 42, outputTokens: 7 })
    let h: Harness | undefined
    try {
      h = setupHarness([{ id: "p", baseUrl: server.baseUrl, rpm: 0 }]); const rotator = h.service.getRotatorForTest(), end = vi.spyOn(rotator, "noteRequestEnd"), usage = vi.spyOn(rotator, "noteUsage")
      const lease = h.service.acquireAgentEndpoint("worker", 10)!; expect(lease).toBeTruthy()
      for (let i = 0; i < 3; i++) { lease.noteStart(); await lease.client.complete({ messages: [{ role: "user", content: "hi" }], maxOutputTokens: 10 }) }
      expect(end).toHaveBeenCalledTimes(3); expect(usage).toHaveBeenLastCalledWith("p", "fake-model", "local", 49)
      expect(rotator.snapshot("p", "fake-model", "local")?.windowTokens).toBe(147)
    } finally { h?.cleanup(); await server.stop() }
  })
  it.each(["openai", "anthropic"] as const)("forwards actual %s streaming deltas", async protocol => {
    const server = new FakeLLMServer(protocol); await server.start(); server.enableStreaming(1, 2); server.enqueue({ kind: "text", text: "live streamed answer" })
    try {
      const provider = validateProvider({ id: "p", protocol, baseUrl: server.baseUrl, model: "fake-model", limits: { requestTimeoutMs: 10000, rpm: 0 } })!, deltas: string[] = []
      const response = await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "hi" }], onTextDelta: t => deltas.push(t) })
      expect(deltas.length).toBeGreaterThan(0); expect(deltas.join("")).toBe(response.text)
    } finally { await server.stop() }
  })
  it("reserves concurrent token usage and releases it on abort", async () => {
    const server = new FakeLLMServer(); await server.start(); server.enqueue({ kind: "hang", ms: 1000 })
    const h = setupHarness([{ id: "p", baseUrl: server.baseUrl, rpm: 0, models: [{ id: "fake-model", declaredLimits: { tpm: 1000 } }] }]), abort = new AbortController()
    try {
      const a = h.service.acquireAgentEndpoint("worker", 10)!, b = h.service.acquireAgentEndpoint("worker", 10)!, end = vi.spyOn(h.service.getRotatorForTest(), "noteRequestEnd")
      expect(a).toBeTruthy(); expect(b).toBeTruthy()
      const pending = a.client.complete({ messages: [{ role: "user", content: "hi" }], maxOutputTokens: 700, signal: abort.signal }).catch(e => e)
      await vi.waitFor(() => expect(server.completionCount).toBe(1))
      await expect(b.client.complete({ messages: [{ role: "user", content: "hi" }], maxOutputTokens: 700 })).rejects.toThrow(/квоты/)
      expect(server.completionCount).toBe(1); abort.abort(); await pending; expect(end).toHaveBeenCalledTimes(1)
    } finally { abort.abort(); h.cleanup(); await server.stop() }
  })
})
it("persists message idempotency", () => {
  const chat = setupChat(); appendMessage(chat.id, { role: "user", text: "once", at: 2 }, "request-1"); appendMessage(chat.id, { role: "user", text: "once", at: 2 }, "request-1")
  expect(getChat(chat.id)?.messages).toHaveLength(2); expect(getChat(chat.id)?.requestIds).toEqual(["request-1"])
})

describe("request preview server contract", () => {
  it("previews without acquiring a model and rejects changed context", () => {
    const chat = setupChat(), acquire = vi.fn(() => null)
    const svc = createTestSessionService({ host, listTools: () => [], acquire })
    const preview = svc.prepareRequest(chat.id, "new task", [])
    const selection = {revision:preview.revision,edits:preview.blocks.map(({id,enabled,content})=>({id,enabled,content}))}
    expect(svc.validateRequest(chat.id,"new task",[],undefined,selection).messages.at(-1)?.content).toBe("new task")
    expect(acquire).not.toHaveBeenCalled()
    appendMessage(chat.id,{role:"assistant",text:"Context changed",at:2})
    expect(()=>svc.validateRequest(chat.id,"new task",[],undefined,selection)).toThrow("изменился")
  })
  it("rejects excluding the current task even when history still has users", () => {
    const chat = setupChat(), svc = createTestSessionService({host,listTools:()=>[],acquire:()=>null})
    const preview=svc.prepareRequest(chat.id,"new task",[])
    const edits=preview.blocks.map(b=>({id:b.id,enabled:b.message!==preview.messages.length-1,content:b.content}))
    expect(()=>svc.validateRequest(chat.id,"new task",[],undefined,{revision:preview.revision,edits})).toThrow("текущее сообщение")
  })
})
