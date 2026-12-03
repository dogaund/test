import { afterEach, beforeEach, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readSummaryTranscript } from "./summary-transcript"
import type { ChatMessage, WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { newEconomyBudget, optimizeMessages, type EconomyOptions } from "@/lib/mcp-hub/agent/token-economy"
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"
import { generateHistorySummary, SummaryFormatError } from "@/lib/mcp-hub/history-summary"

let home: string
let originalHome: string | undefined
beforeEach(() => {
  originalHome = process.env.MCP_HUB_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), "summary-format-exhausted-"))
  process.env.MCP_HUB_HOME = home
})
afterEach(() => {
  if (originalHome === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = originalHome
  fs.rmSync(home, { recursive: true, force: true })
})

const messages: ChatMessage[] = [
  { role: "system", content: "Инструкция" },
  { role: "user", content: "Исходная задача " + "a".repeat(5000) },
  { role: "assistant", content: "Промежуточный ответ " + "b".repeat(5000) },
  { role: "user", content: "Уточнение" },
  { role: "assistant", content: "Принято" },
  { role: "user", content: "Текущий запрос" },
]
const sections = { constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
const reply = (text: string, finishReason = "stop"): { completion: WorkerCompletion; model: string; cost: number } => ({
  completion: { text, toolCalls: [], usage: { inputTokens: 100, outputTokens: 50 }, finishReason, timing: { ttftMs: null, genMs: null } },
  model: "nemotron", cost: 0,
})
const invalidReplies: Array<[string, string]> = [
  ["не JSON", "здесь рассуждение вместо сводки"],
  ["JSON без секций", JSON.stringify({ note: "нет секций" })],
  ["пустая структура", JSON.stringify({ goal: [], ...sections })],
]
function options(overrides: Partial<EconomyOptions> = {}): EconomyOptions {
  return {
    chatId: "chat_format_exhausted", messages, tools: [], pins: [], contextTokens: 20000, summaryWindow: 20000, maxOutputTokens: 256, forceSummary: true,
    policy: defaultEconomyPolicy(20000, 256, messages, []),
    profile: { ...resolveTokenEconomy(), rules: false, summary: true, cache: true, keepExchanges: 2, minSourceTokens: 256 },
    budget: newEconomyBudget(), ...overrides,
  }
}

describe("TZ2 1.4: сводка трижды неверного формата", () => {
  for (const [name, text] of invalidReplies) {
    it(`${name}: три попытки, история не изменена, пользователь получает понятный статус`, async () => {
      const budget = newEconomyBudget()
      let calls = 0
      const before = JSON.stringify(messages)
      const result = await optimizeMessages(options({ budget, generate: async () => { calls++; return reply(text) } }))

      expect(calls).toBe(3)
      expect(budget.requests).toBe(3)
      expect(result.summaries).toHaveLength(0)
      expect(result.needsSummary).toBe(true)
      expect(result.messages.map(message => message.content)).toEqual(messages.map(message => message.content))
      expect(JSON.stringify(messages)).toBe(before)
      expect(result.status).toContain("Сводка не подготовлена")
      expect(result.status).toContain("история не изменена")
    })
  }

  it("код и деталь ошибки доступны для отчёта: finishReason и форма ответа", async () => {
    const schema: string[] = []
    await expect(generateHistorySummary({
      messages, contextTokens: 20000, signal: new AbortController().signal,
      generate: async () => reply("{}", "tool_calls"),
      onError: error => { if (error instanceof SummaryFormatError) schema.push(`${error.code}:${error.detail}`) },
    })).rejects.toBeInstanceOf(SummaryFormatError)
    expect(schema).toEqual(Array(3).fill("schema:finishReason=tool_calls"))

    const shapes: Array<string | undefined> = []
    await expect(generateHistorySummary({
      messages, contextTokens: 20000, signal: new AbortController().signal,
      generate: async () => reply("рассуждение без структуры"),
      onError: error => { if (error instanceof SummaryFormatError) shapes.push(error.detail) },
    })).rejects.toBeInstanceOf(SummaryFormatError)
    expect(shapes).toHaveLength(3)
    expect(shapes[0]).toContain("начало другое")
  })

  it("после двух неверных ответов третий верный принимается", async () => {
    let calls = 0
    const result = await optimizeMessages(options({ generate: async input => {
      calls++
      if (calls < 3) return reply("не сводка")
      const ids = readSummaryTranscript(input[1].content) as Array<{ id: string }>
      return reply(JSON.stringify({ goal: [{ text: "Сохранить задачу", sources: [ids[0].id], status: "unknown" }], ...sections }))
    } }))
    expect(calls).toBe(3)
    expect(result.summaries).toHaveLength(1)
  })
})
