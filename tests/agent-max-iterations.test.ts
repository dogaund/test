/**
 * Предел итераций Coding Agent за ход: настройка хаба (плитка «Настройки»),
 * приоритет проектной настройки, заводской дефолт и персистентность конфига.
 *
 * Движок тестируется на моках (как agent-session.test.ts): модель всегда
 * отвечает tool-вызовом, поэтому ход живёт ровно до предела итераций —
 * заметка «достигнут предел итераций (N)» и есть проверяемое поведение.
 */
import { describe, it, expect, afterEach } from "vitest"
import type { ChatMessage, ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { AgentSessionService, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { DEFAULT_AGENT_MAX_ITERATIONS } from "@/lib/mcp-hub/defaults/agent-limits"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { readConfig, resolveAgentMaxIterations, writeAgentMaxIterations } from "@/lib/mcp-hub/config"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createTestStand } from "./helpers/session-harness"
import { collectEvents, fakeHost, mkLease } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

// ---------------------------------------------------------------------------
// Моки (компактная копия helpers из agent-session.test.ts)
// ---------------------------------------------------------------------------

function mkClient(script: { toolCalls?: ToolCall[] }[]): WorkerLLMClient & { calls: ChatMessage[][] } {
  let i = 0
  const calls: ChatMessage[][] = []
  return {
    calls,
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      calls.push(opts.messages.map((m) => ({ ...m })))
      const step = script[Math.min(i, script.length - 1)]
      i++
      if (opts.signal?.aborted) throw new Error("aborted")
      const completion: WorkerCompletion = {
        text: "",
        // ТЗ-АРХ-1 (A-11): уникальные id и РАЗЛИЧНЫЕ аргументы на каждый
        // вызов — как у реальной модели. Раньше тест молча ехал на повторе
        // того же call.id (ветка идемпотентности не наблюдалась loop-guard'ом
        // — обход A-11 закрыт), а одинаковые чтения теперь честно ловятся
        // защитой петель. Ход до iteration-limit обязан иметь живое
        // разнообразие вызовов.
        toolCalls: (step.toolCalls ?? []).map((call, index) => ({
          ...call,
          id: `${call.id}-${i}-${index}`,
          arguments: { ...call.arguments, path: `/f-${i}-${index}.ts` },
        })),
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: "stop",
        timing: { ttftMs: 5, genMs: 10 },
      }
      return completion
    },
    async probe() {
      return { ttftMs: 1, genMs: 1, outputTokens: 1 }
    },
  }
}


function mkHost() { return fakeHost({}, { fallback: { content: [{ type: "text", text: "ок" }], isError: false } }) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const READ_CALL: ToolCall = { id: "r1", name: "fsx__read_file", arguments: { path: "/p/a.txt" } }

function mkService(hubMaxIterations?: () => number | null) {
  const { svc, client } = createTestStand({ client: mkClient([{ toolCalls: [READ_CALL] }]), host: mkHost(), listTools: () => [READ_TOOL], leaseEach: mkLease, deps: { hubMaxIterations } })
  return { svc, client }
}

function setup(settings?: Partial<AgentProjectSettings>) {
  const { chat } = createTestChat({ prefix: "agent-iter-", settings, userText: "работай" })
  return { chat }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 5_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/** Прогон бесконечного tool-цикла до принудительного завершения хода. */
async function runUntilLimit(svc: AgentSessionService, chatId: string) {
  svc.startTurn(chatId)
  return collectUntilDone(svc, chatId)
}

// ---------------------------------------------------------------------------
// Движок: приоритеты предела итераций
// ---------------------------------------------------------------------------

describe("предел итераций хода Coding Agent", () => {
  it("настройка хаба (hubMaxIterations) обрывает ход своим числом", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    const { svc, client } = mkService(() => 3)

    const events = await runUntilLimit(svc, chat.id)

    expect(events.some((e) => e.type === "note" && e.text === "достигнут предел итераций (3) — ход завершён принудительно")).toBe(true)
    // Ровно 3 LLM-запроса: на 4-й цикл не вышел.
    expect(client.calls.length).toBe(3)
  })

  it("проектная настройка maxIterations сильнее настройки хаба", async () => {
    const { chat } = setup({ confirmMode: "auto", maxIterations: 2 })
    const { svc, client } = mkService(() => 5)

    const events = await runUntilLimit(svc, chat.id)

    expect(events.some((e) => e.type === "note" && e.text.includes("достигнут предел итераций (2)"))).toBe(true)
    expect(client.calls.length).toBe(2)
  })

  it("без настройки хаба действует заводской дефолт", async () => {
    const { chat } = setup({ confirmMode: "auto" })
    const { svc, client } = mkService()

    const events = await runUntilLimit(svc, chat.id)

    expect(events.some((e) => e.type === "note" && e.text.includes(`достигнут предел итераций (${DEFAULT_AGENT_MAX_ITERATIONS})`))).toBe(true)
    expect(client.calls.length).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
  })
})

// ---------------------------------------------------------------------------
// Конфиг: персистентность и нормализация
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** Изолированный «домашний каталог хаба» — чтобы запись не мешала другим тестам файла. */
function isolatedHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-iter-"))
  const prev = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = dir
  cleanups.push(() => {
    if (prev === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

describe("конфиг: agentMaxIterations", () => {
  it("writeAgentMaxIterations сохраняет значение, readConfig отдаёт его", () => {
    isolatedHome()
    writeAgentMaxIterations(7)
    expect(readConfig().agentMaxIterations).toBe(7)
  })

  it("null (кнопка «Сброс») резолвится в заводской дефолт", () => {
    isolatedHome()
    writeAgentMaxIterations(7)
    writeAgentMaxIterations(null)
    expect(readConfig().agentMaxIterations).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
  })

  it("мусор в settings.json не ломает конфиг — резолвится в дефолт", () => {
    isolatedHome()
    expect(resolveAgentMaxIterations(null)).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
    expect(resolveAgentMaxIterations("много")).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
    expect(resolveAgentMaxIterations(0)).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
    expect(resolveAgentMaxIterations(-5)).toBe(DEFAULT_AGENT_MAX_ITERATIONS)
    expect(resolveAgentMaxIterations(12.9)).toBe(12)
    expect(resolveAgentMaxIterations(40)).toBe(40)
  })
})
