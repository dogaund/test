/**
 * ТЗ(12) B1: ошибка до исполнения вызова не оставляет неразрешённого действия
 * и не блокирует запись; настоящий обрыв по-прежнему закрывает запись.
 */
import { describe, it, expect, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ChatMessage, ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, hasWriteTool, NO_WRITE_PROMPT, NO_WRITE_WARNING, recoveryRefusalNote, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { appendMessage, createChat, createProject, getChat, updateProject } from "@/lib/mcp-hub/agent/store"
import { unresolvedToolActions } from "@/lib/mcp-hub/agent/tool-action-journal"
import { parseBatchArgs } from "@/lib/mcp-hub/batch-call"
import { PreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import { createTestSessionService } from "./helpers/session-harness"
import { mkLease } from "./helpers/session-fixtures"

type Scripted = { text?: string; toolCalls?: ToolCall[] }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
const BATCH_TOOL: ToolDef = { name: "batch_call", description: "пакет", inputSchema: { type: "object" } }

function mkClient(script: Scripted[]): WorkerLLMClient {
  let i = 0
  return {
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      if (opts.signal?.aborted) throw new Error("aborted")
      const step = script[Math.min(i++, script.length - 1)]
      const completion: WorkerCompletion = {
        text: step.text ?? "",
        toolCalls: step.toolCalls ?? [],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: "stop",
        timing: { ttftMs: 5, genMs: 10 },
      }
      void (opts.messages as ChatMessage[])
      return completion
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}


function run(script: Scripted[], runTool: (name: string, args: Record<string, unknown>) => Promise<HostToolResult>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pre-exec-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  updateProject(project.id, { settings: { confirmMode: "auto" } })
  const chat = createChat(project.id)
  appendMessage(chat.id, { role: "user", text: "запиши", at: Date.now() })
  const ran: string[] = []
  const host: DelegateHost = {
    async runTool(name, args) { ran.push(name); return runTool(name, (args ?? {}) as Record<string, unknown>) },
    resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "a", readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const client = mkClient(script)
  const svc = createTestSessionService({ host, listTools: () => [WRITE_TOOL, BATCH_TOOL], acquire: () => mkLease(client) })
  return { svc, chat, ran }
}

function done(svc: AgentSessionService, chatId: string): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(() => reject(new Error("timeout")), 5_000)
    const unsub = svc.subscribe(chatId, (ev) => {
      events.push(ev)
      if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) }
    })
  })
}

const write = (id: string): ToolCall => ({ id, name: "fsx__write_file", arguments: { path: "/x", content: "y" } })
const ok: HostToolResult = { content: [{ type: "text", text: "записано" }], isError: false }

describe("batch_call: разбор аргументов", () => {
  it("принимает calls в виде JSON-строки с массивом", () => {
    const parsed = parseBatchArgs({ calls: JSON.stringify([{ name: "a__b", arguments: { x: 1 } }]) })
    expect(parsed.calls).toEqual([{ name: "a__b", arguments: { x: 1 } }])
  })
  it("ошибки разбора — PreExecutionError", () => {
    for (const bad of [{ calls: "не json" }, { calls: [] }, { calls: [{}] }, { calls: [{ name: "batch_call" }] }]) {
      expect(() => parseBatchArgs(bad as Record<string, unknown>)).toThrow(PreExecutionError)
    }
  })
})

describe("журнал действий и ошибки до исполнения", () => {
  it("batch_call с неразбираемой строкой не оставляет неразрешённого действия, следующая запись проходит", async () => {
    let calls = 0
    const { svc, chat, ran } = run(
      [
        { toolCalls: [{ id: "b1", name: "batch_call", arguments: { calls: "не json" } }] },
        { toolCalls: [write("w1")] },
        { text: "готово" },
      ],
      async (name, args) => {
        calls++
        if (name === "batch_call") parseBatchArgs(args)
        return ok
      },
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    expect(unresolvedToolActions(chat.id)).toEqual([])
    expect(ran).toEqual(["batch_call", "fsx__write_file"])
    expect(calls).toBe(2)
    const ends = events.filter((e) => e.type === "tool-end") as Array<{ ok: boolean; result: string }>
    expect(ends[0].ok).toBe(false)
    expect(ends[1].ok).toBe(true)
    expect(ends.some((e) => e.result.includes("Сначала установи результат"))).toBe(false)
  })

  it("тайм-аут пишущего вызова даёт uncertain и закрывает запись до recovery__resolve", async () => {
    const { svc, chat, ran } = run(
      [{ toolCalls: [write("w1")] }, { toolCalls: [write("w2")] }, { text: "стоп" }],
      async () => { throw new Error("timeout: сервер не ответил") },
    )
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    expect(unresolvedToolActions(chat.id).map((a) => a.status)).toEqual(["uncertain"])
    expect(ran).toEqual(["fsx__write_file"])
    const refused = (events.filter((e) => e.type === "tool-end") as Array<{ result: string }>).filter((e) => e.result.includes("Сначала установи результат"))
    expect(refused).toHaveLength(1)
    expect(getChat(chat.id)).toBeTruthy()
  })

  it("5 отказов подряд останавливают ход с recovery-stuck", async () => {
    // ТЗ-АРХ-2 (P0-5 / A-11): отказы recovery теперь видны loopGuard — при
    // ВКЛЮЧЁННОМ loop-guard повторяющиеся отказы останавливаются им раньше
    // (порог подсказки/стопа ниже RECOVERY_STOP_AFTER). recovery-stuck —
    // самостоятельный предохранитель: проверяем его с выключенным loop-guard.
    // Явный пустой список методик в settings.json = выбор владельца «ничего
    // не включено» (дефолт с loop-guard не применяется).
    const settingsFile = path.join(process.env.MCP_HUB_HOME!, "settings.json")
    const hadSettings = fs.existsSync(settingsFile)
    const prevSettings = hadSettings ? fs.readFileSync(settingsFile, "utf8") : null
    fs.writeFileSync(settingsFile, JSON.stringify({ experiments: [] }))
    try {
    const script: Scripted[] = [{ toolCalls: [write("w1")] }]
    for (let i = 2; i <= 8; i++) script.push({ toolCalls: [write(`w${i}`)] })
    const { svc, chat } = run(script, async () => { throw new Error("timeout: сервер не ответил") })
    svc.startTurn(chat.id)
    const events = await done(svc, chat.id)
    expect(events.some((e) => e.type === "note" && e.text.includes("recovery-stuck"))).toBe(true)
    const refused = (events.filter((e) => e.type === "tool-end") as Array<{ result: string }>).filter((e) => e.result.includes("Сначала установи результат"))
    expect(refused).toHaveLength(5)
    expect(refused[2].result).toContain("recovery__resolve с runId=")
    expect(refused[1].result).not.toContain("Подсказка:")
    } finally {
      if (prevSettings === null) fs.rmSync(settingsFile, { force: true })
      else fs.writeFileSync(settingsFile, prevSettings)
    }
  })
})

describe("recoveryRefusalNote", () => {
  const pending = [{ runId: "r", callId: "c" }]
  it("подсказка с 3-го отказа, остановка на 5-м", () => {
    expect(recoveryRefusalNote(2, pending)).toEqual({ note: "", stop: false })
    expect(recoveryRefusalNote(3, pending).note).toContain('runId="r"')
    expect(recoveryRefusalNote(5, pending).stop).toBe(true)
  })
})

describe("предупреждение об отсутствии записи (1.3)", () => {
  it("hasWriteTool: мета-обёртки не считаются записью", () => {
    expect(hasWriteTool([{ name: "batch_call" }, { name: "fsx__read_file" }])).toBe(false)
    expect(hasWriteTool([{ name: "fsx__read_file" }, { name: "fsx__write_file" }])).toBe(true)
  })
  it("без пишущего инструмента: заметка в чате и строка в системном промпте", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no-write-"))
    const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    appendMessage(chat.id, { role: "user", text: "привет", at: Date.now() })
    const seen: string[] = []
    const client: WorkerLLMClient = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete(opts) {
        seen.push(String(opts.messages[0].content))
        return { text: "ок", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
      },
      async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
    }
    const host: DelegateHost = { async runTool() { return ok }, resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "a", readArtifact: () => null, logger: { info: () => {}, warn: () => {}, error: () => {} } }
    const svc = createTestSessionService({ host, listTools: () => [{ name: "fsx__read_file", description: "r", inputSchema: { type: "object" } }], acquire: () => mkLease(client) })
    const emitted: AgentEvent[] = []
    const original = (svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { emit: (run: unknown, ev: AgentEvent) => void }).emit.bind(svc)
    vi.spyOn(svc as unknown /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as { emit: (run: unknown, ev: AgentEvent) => void }, "emit").mockImplementation((run, ev) => { emitted.push(ev); original(run, ev) })
    svc.startTurn(chat.id)
    await vi.waitFor(() => expect(emitted.some((e) => e.type === "done")).toBe(true), { timeout: 4_000 })
    console.log("EV", seen.length)
    expect(emitted.some((e) => e.type === "note" && e.text === NO_WRITE_WARNING)).toBe(true)
    expect(seen[0]).toContain(NO_WRITE_PROMPT)
  })
})
