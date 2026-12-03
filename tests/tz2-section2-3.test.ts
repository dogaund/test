import { describe, expect, it, vi } from 'vitest'
import { serverCompaction } from '@/lib/mcp-hub/agent/server-compaction'
import { ContextBudget } from '@/lib/mcp-hub/agent/context-budget'
import { generateHistorySummary } from '@/lib/mcp-hub/history-summary'
import type { ChatMessage, WorkerCompletion, WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'

const history = (): ChatMessage[] => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'fixed' }]
  for (let index = 0; index < 8; index++) messages.push({ role: 'user', content: `вопрос ${index} ` + 'x'.repeat(2000) }, { role: 'assistant', content: `ответ ${index} ` + 'y'.repeat(2000) })
  messages.push({ role: 'user', content: 'текущий вопрос' })
  return messages
}
const completion = (finishReason: string, extra: Partial<WorkerCompletion> = {}): WorkerCompletion =>
  ({ text: '', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20 }, finishReason, timing: { ttftMs: null, genMs: null }, ...extra }) as WorkerCompletion
const budget = () => new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: 'none', toolCalling: 'native' })

describe('TZ2 п. 2: endpoint молча игнорирует compaction', () => {
  it('нет блока compaction и applied_edits пуст: провайдер помечается, идёт локальная сводка, повтора нет', async () => {
    const compact = vi.fn(async () => completion('end_turn', { text: 'обычный ответ' }))
    const provider = { capabilities: { serverCompaction: 'anthropic-on-demand' } }
    const client = { provider, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    const skips: string[] = []
    const run = () => serverCompaction({ client, budget: budget(), messages: history(), tools: [], signal: new AbortController().signal, onSkip: reason => skips.push(reason) })

    expect(await run()).toBeNull()
    expect(compact).toHaveBeenCalledTimes(1)
    expect(skips).toEqual(['compaction_ignored'])
    expect(provider.capabilities.serverCompaction).toBeNull()

    expect(await run()).toBeNull()
    expect(compact).toHaveBeenCalledTimes(1)
  })

  it('настоящий блок compaction не считается игнорированием', async () => {
    const compact = vi.fn(async () => completion('compaction', { reasoningState: { anthropicCompaction: [{ type: 'compaction', content: 's', signature: 'K' }] } /* contract-cast: частичное поле «reasoningState» стенда: сценарий читает лишь его часть */ as never }))
    const provider = { capabilities: { serverCompaction: 'anthropic-on-demand' } }
    const client = { provider, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    const result = await serverCompaction({ client, budget: budget(), messages: history(), tools: [], signal: new AbortController().signal })
    expect(result).not.toBeNull()
    expect(provider.capabilities.serverCompaction).toBe('anthropic-on-demand')
  })

  it('applied_edits непустой: провайдер сжатие применил, отключать нельзя', async () => {
    const compact = vi.fn(async () => completion('end_turn', { contextManagement: { appliedEdits: [{ type: 'compact_20260112' }] } }))
    const provider = { capabilities: { serverCompaction: 'anthropic-on-demand' } }
    const client = { provider, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    await serverCompaction({ client, budget: budget(), messages: history(), tools: [], signal: new AbortController().signal })
    expect(provider.capabilities.serverCompaction).toBe('anthropic-on-demand')
  })
})

describe('TZ2 п. 3.3: 429 во время сжатия', () => {
  const validSummary = '<summary>\n1. Исходный запрос\nзадача\n7. Текущая работа\nидёт\n8. Следующий шаг\nпродолжить\n</summary>'
  const reply = (text: string) => ({ completion: completion('stop', { text }), model: 'm', cost: 0 })
  const rateLimited = (retryAfterMs: number | null) => Object.assign(new Error('rate limited'), { status: 429, retryAfterMs })

  it('два 429 подряд с Retry-After повторяются, история не меняется', async () => {
    const messages = history()
    const before = JSON.stringify(messages)
    let calls = 0
    const result = await generateHistorySummary({
      messages, contextTokens: 200000, signal: new AbortController().signal,
      generate: async () => { calls++; if (calls <= 2) throw rateLimited(1); return reply(validSummary) },
    })
    expect(calls).toBe(3)
    expect(result.summary.content).toContain('Исходный запрос')
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('429 без Retry-After — отказ по квоте: один запрос, без повтора', async () => {
    let calls = 0
    await expect(generateHistorySummary({
      messages: history(), contextTokens: 200000, signal: new AbortController().signal,
      generate: async () => { calls++; throw rateLimited(null) },
    })).rejects.toMatchObject({ status: 429 })
    expect(calls).toBe(1)
  })

  it('три 429 подряд: ошибка наружу после трёх попыток, история не меняется', async () => {
    const messages = history()
    const before = JSON.stringify(messages)
    let calls = 0
    await expect(generateHistorySummary({
      messages, contextTokens: 200000, signal: new AbortController().signal,
      generate: async () => { calls++; throw rateLimited(1) },
    })).rejects.toMatchObject({ status: 429 })
    expect(calls).toBe(3)
    expect(JSON.stringify(messages)).toBe(before)
  })

  it('отмена во время ожидания Retry-After прерывает сжатие сразу', async () => {
    const controller = new AbortController()
    let calls = 0
    const started = performance.now()
    const pending = generateHistorySummary({
      messages: history(), contextTokens: 200000, signal: controller.signal,
      generate: async () => { calls++; throw rateLimited(10_000) },
    })
    setTimeout(() => controller.abort(new Error('cancelled')), 30)
    await expect(pending).rejects.toThrow()
    expect(calls).toBe(1)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
