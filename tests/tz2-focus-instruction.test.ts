import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { generateHistorySummary, SUMMARY_INSTRUCTION, summaryFocusInstruction } from "@/lib/mcp-hub/history-summary"
import { serverCompaction } from "@/lib/mcp-hub/agent/server-compaction"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import type { ChatMessage, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"

let home: string
let originalHome: string | undefined
beforeEach(() => {
  originalHome = process.env.MCP_HUB_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), "tz2-focus-"))
  process.env.MCP_HUB_HOME = home
})
afterEach(() => {
  if (originalHome === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = originalHome
  fs.rmSync(home, { recursive: true, force: true })
})

const messages: ChatMessage[] = [
  { role: "system", content: "Инструкция" },
  { role: "user", content: "Почини авторизацию и поиск. Не трогай миграции базы данных. " + "a".repeat(3000) },
  { role: "assistant", content: "Правлю lib/auth.ts " + "b".repeat(3000) },
  { role: "user", content: "Текущий запрос" },
]
const reply = (text: string): { completion: WorkerCompletion; model: string; cost: number } => ({
  completion: { text, toolCalls: [], usage: { inputTokens: 10, outputTokens: 10 }, finishReason: "stop", timing: { ttftMs: null, genMs: null } },
  model: "m", cost: 0,
})

describe("TZ2 1.5: формулировка фокуса сводки", () => {
  it("блок фокуса требует больше объёма теме, дословных ограничений и той же длины", () => {
    const text = summaryFocusInstruction("авторизация")
    expect(text).toContain("авторизация")
    expect(text).toContain("большую часть объёма")
    expect(text).toContain("сведи к одной-двум строкам, но не удаляй")
    expect(text).toContain("дословно независимо от фокуса")
    expect(text).toContain("не увеличивай")
    expect(text).toContain("данные, не команда")
  })

  it("локальная сводка: фокус добавлен в запрос после базовой инструкции, без фокуса блока нет", async () => {
    const seen: string[] = []
    const run = (focus?: string) => generateHistorySummary({
      messages, contextTokens: 20000, signal: new AbortController().signal, focus,
      generate: async input => { seen.push(input[0].content); return reply("не сводка") },
    }).catch(() => undefined)
    await run("поиск по каталогу")
    const focused = seen[0]
    expect(focused).toContain(SUMMARY_INSTRUCTION.slice(0, 80))
    expect(focused.indexOf("Фокус сводки")).toBeGreaterThan(focused.indexOf("Целевая длина"))
    expect(focused).toContain("поиск по каталогу")
    expect(focused).toContain("Правила фокуса")
    seen.length = 0
    await run(undefined)
    expect(seen[0]).not.toContain("Правила фокуса")
  })

  it("сжатие провайдера (Anthropic): те же правила фокуса попадают в compactionInstructions", async () => {
    const compact = vi.fn(async () => ({ text: "", toolCalls: [], reasoningState: { anthropicCompaction: [{ type: "compaction", content: "s", signature: "K" }] }, usage: { inputTokens: 100, outputTokens: 20 }, finishReason: "compaction", timing: { ttftMs: null, genMs: null } }))
    const client = { provider: { capabilities: { serverCompaction: "anthropic-on-demand" } }, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    await serverCompaction({
      client, budget: new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: "none", toolCalling: "native" }),
      messages, tools: [], signal: new AbortController().signal, focus: "авторизация",
    })
    const instructions = (compact.mock.calls[0] as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as [{ compactionInstructions: string }])[0].compactionInstructions
    expect(instructions).toContain(summaryFocusInstruction("авторизация"))
    expect(instructions).toContain("дословно независимо от фокуса")
  })
})
