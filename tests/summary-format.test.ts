import { readSummaryTranscript } from "./summary-transcript"
import { describe, expect, it } from 'vitest'
import type { ChatMessage, WorkerCompletion } from '@/lib/mcp-hub/delegate/llm-client'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
import { newEconomyBudget, optimizeMessages, restoreEconomyMessages, sourceId, validateSummary, type EconomyOptions } from '@/lib/mcp-hub/agent/token-economy'
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"

const empty = { goal: [], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
const messages: ChatMessage[] = [
  { role: 'user', content: 'Требования к реализации ' + 'a'.repeat(5000) },
  { role: 'assistant', content: 'Результат выполнения ' + 'b'.repeat(5000) },
  { role: 'user', content: 'Последний запрос остаётся дословно' },
  { role: 'assistant', content: 'Последний ответ остаётся дословно' },
]
function options(overrides: Partial<EconomyOptions> = {}): EconomyOptions {
  return {
    chatId: 'summary_format', messages, tools: [], pins: [], forceSummary: true,
    profile: { ...resolveTokenEconomy(), rules: false, summary: true, cache: false },
    contextTokens: 32000, summaryWindow: 32000, maxOutputTokens: 20000,
    policy: defaultEconomyPolicy(32000, 20000, messages, []),
    budget: newEconomyBudget(), ...overrides,
  }
}
function response(input: ChatMessage[], overrides: Partial<WorkerCompletion> = {}) {
  const sources = readSummaryTranscript(input[1].content) as Array<{ id: string }>
  const completion: WorkerCompletion = {
    text: JSON.stringify({ ...empty, goal: [{ text: 'Реализовать требования пользователя', sources: [sources[0].id], status: 'unknown' }] }),
    toolCalls: [], finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 100 }, timing: { ttftMs: null, genMs: null }, ...overrides,
  }
  return { completion, model: 'test', cost: 0 }
}

describe('сводка: незавершённый и невалидный ответ модели', () => {
  it.each(['length', 'max_tokens', 'max_output_tokens', 'incomplete'])('не принимает даже валидный JSON при finishReason=%s', async finishReason => {
    const limits: number[] = []
    const requests: ChatMessage[][] = []
    const budget = newEconomyBudget()
    const result = await optimizeMessages(options({ budget, generate: async (input, maxOutput) => {
      limits.push(maxOutput)
      requests.push(structuredClone(input))
      return response(input, limits.length === 1 ? { finishReason, usage: { inputTokens: 100, outputTokens: 1000 } } : {})
    } }))
    expect(limits).toHaveLength(2)
    expect(limits[0]).toBeGreaterThan(0)
    expect(limits.every(limit=>Number.isFinite(limit) && limit>1000 && limit<32000)).toBe(true)
    expect(requests[1][0].content).toContain('Предыдущая попытка не прошла проверку')
    expect(requests[1][1].content).toBe(requests[0][1].content)
    expect(result.summaries).toHaveLength(1)
    expect(budget.outputTokens).toBe(1100)
    expect(budget.requests).toBe(2)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(restoreEconomyMessages(result.messages)).toEqual(messages)
  })

  it.each([
    '{"goal":[{"text":"Незавершённая строка',
    '{"goal":[{"text":"неэкранированная\nстрока"}]}',
    'Сводка готова, но JSON отсутствует',
    'null',
    '[]',
  ])('пересоздаёт сводку из оригиналов после некорректного ответа %s', async invalid => {
    let calls = 0
    const result = await optimizeMessages(options({ generate: async input => {
      calls++
      return response(input, calls === 1 ? { text: invalid } : {})
    } }))
    expect(calls).toBe(2)
    expect(result.summaries).toHaveLength(1)
    expect(result.status).toBe('Сводка подготовлена')
    expect(result.summaries[0].content).not.toContain(invalid)
  })

  it('использует короткие ссылки только внутри запроса и сохраняет полные исходные идентификаторы в метаданных', async () => {
    const result = await optimizeMessages(options({ generate: async input => {
      const sources = readSummaryTranscript(input[1].content)
      expect(sources.map((source: { id: string }) => source.id)).toEqual(['s1', 's2'])
      expect(input[1].content).not.toContain(sourceId(messages[0]))
      return response(input)
    } }))
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(result.summaries[0].content).not.toContain('s1')
    expect(result.summaries[0].content).not.toMatch(/[a-f0-9]{64}/)
  })

  it('не превышает предел вывода выбранной модели при повторе', async () => {
    const limits: number[] = []
    const result = await optimizeMessages(options({ summaryOutputLimit: 1000, generate: async (input, output) => {
      limits.push(output)
      return response(input, limits.length === 1 ? { text: '{"goal":', finishReason: 'length' } : {})
    } }))
    expect(limits).toEqual([1000, 1000])
    expect(result.summaries).toHaveLength(1)
  })

  it('при исчерпанном лимите запросов оставляет оригиналы и не выводит ошибку JSON.parse', async () => {
    const base = options()
    let calls = 0
    const result = await optimizeMessages({ ...base, profile: { ...base.profile, maxRequests: 1 }, generate: async input => {
      calls++
      return response(input, { text: '{"goal":[{"text":"Незавершённая строка' })
    } })
    expect(calls).toBe(1)
    expect(result.summaries).toHaveLength(0)
    expect(result.messages).toEqual(messages)
    expect(result.status).toContain('некорректный JSON')
    expect(result.status).not.toMatch(/Unterminated|position|SyntaxError|line \d/)
  })

  it('повторяет повреждённый JSON транспортного ответа с учётом отправленного запроса', async () => {
    let calls = 0
    const budget = newEconomyBudget()
    const result = await optimizeMessages(options({ budget, generate: async input => {
      if (++calls === 1) throw Object.assign(new SyntaxError('Unterminated string in JSON at position 1173 (line 25 column 22)'), { summarySent: true })
      return response(input)
    } }))
    expect(calls).toBe(2)
    expect(result.summaries).toHaveLength(1)
    expect(budget.failedInputTokens).toBeGreaterThan(0)
    expect(budget.unknownCostRequests).toBe(1)
  })

  it('не передаёт сырой JSON.parse сбой провайдера в уведомление после трёх отказов', async () => {
    let calls = 0
    const result = await optimizeMessages(options({ generate: async () => {
      calls++
      throw Object.assign(new SyntaxError('Unterminated string in JSON at position 1173 (line 25 column 22)'), { summarySent: true })
    } }))
    expect(calls).toBe(3)
    expect(result.summaries).toHaveLength(0)
    expect(result.messages).toEqual(messages)
    expect(result.status).toContain('Провайдер вернул повреждённый или обрезанный ответ')
    expect(result.status).not.toMatch(/Unterminated|position|SyntaxError/)
  })

  it('три неудачные генерации не сохраняются как успешная выжимка', async () => {
    let calls = 0
    const result = await optimizeMessages(options({ generate: async input => {
      calls++
      return response(input, { text: '{"goal":[{"text":"unfinished' })
    } }))
    expect(calls).toBe(3)
    expect(result.summaries).toHaveLength(0)
    expect(result.messages).toEqual(messages)
    expect(result.status).not.toMatch(/Unterminated|position|SyntaxError/)
  })

  it('отмена во время исправления не применяет поздний ответ', async () => {
    const abort = new AbortController()
    let calls = 0
    const result = await optimizeMessages(options({ signal: abort.signal, generate: async input => {
      calls++
      if (calls === 1) return response(input, { text: '{"goal":' })
      abort.abort()
      return response(input)
    } }))
    expect(calls).toBe(2)
    expect(result.summaries).toHaveLength(0)
    expect(result.messages).toEqual(messages)
    expect(result.status).toContain('отменена')
  })

  it('проверяет кодовые строки, кавычки и переносы без эвристического исправления JSON', () => {
    const text = 'Сохранить путь C:\\work\\file.ts и строку "quoted"\nбез потери требований'
    expect(validateSummary(JSON.stringify({ ...empty, constraints: [{ text, sources: ['s1'], status: 'unknown' }] }), ['s1'], 1000)).toContain(text)
    expect(() => validateSummary('{"goal":[{"text":"unfinished', ['s1'], 1000)).toThrow('некорректный JSON')
    expect(() => validateSummary(JSON.stringify({ ...empty, goal: [{ text: 'x', sources: ['invented'], status: 'unknown' }] }), ['s1'], 1000)).toThrow('источники')
  })
})
