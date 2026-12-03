import { expect, it, vi } from 'vitest'
import { latestToolExchangeBoundary, serverCompaction, serverCompactionRange } from '@/lib/mcp-hub/agent/server-compaction'
import { ContextBudget } from '@/lib/mcp-hub/agent/context-budget'
import { estimateTextTokens } from '@/lib/mcp-hub/agent/token-estimate'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
import type { ChatMessage, WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'

const longTurn = (pairs: number): ChatMessage[] => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'fixed' }, { role: 'user', content: 'сделай большую задачу' }]
  for (let index = 0; index < pairs; index++) messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `c${index}`, name: 'read', arguments: {} }] } as ChatMessage, { role: 'tool', toolName: 'read', toolCallId: `c${index}`, content: 'результат '.repeat(200) } as ChatMessage)
  messages.push({ role: 'assistant', content: 'почти готово' })
  return messages
}

it('21.3: без флага длинный ход даёт пустой диапазон', () => {
  expect(serverCompactionRange(longTurn(60))).toBeNull()
})
it('21.3: 1 сообщение пользователя + 60 пар → диапазон не пуст, хвост ≤ tailBudget, tool_use закрыты', () => {
  const messages = longTurn(60), tailBudget = 8000
  const range = serverCompactionRange(messages, undefined, { tailBudget })
  expect(range).not.toBeNull()
  expect(range!.needsBridge).toBe(true)
  const tail = messages.slice(range!.end)
  expect(tail.reduce((sum, message) => sum + estimateTextTokens(message.content) + (message.toolCalls ? estimateTextTokens(JSON.stringify(message.toolCalls)) : 0), 0)).toBeLessThanOrEqual(tailBudget)
  expect(messages[range!.end].toolCalls?.length).toBeGreaterThan(0)
  const calls = new Set(tail.flatMap(message => (message.toolCalls ?? []).map(call => call.id)))
  const results = new Set(tail.filter(message => message.role === 'tool').map(message => message.toolCallId))
  for (const id of calls) expect(results.has(id) || false).toBe(true)
  expect(messages[range!.end - 1].role).toBe('tool')
})
it('21.3: граница не найдена, если хвост не умещается', () => {
  expect(latestToolExchangeBoundary(longTurn(5), 1, 1)).toBe(-1)
})
it('21.3/2.3: после блока сжатия сразу идёт assistant tool_use, без user-моста', async () => {
  const messages = longTurn(60)
  const compact = vi.fn(async () => ({ text: '', toolCalls: [], reasoningState: { anthropicCompaction: [{ type: 'compaction', content: 's', signature: 'K' }] }, usage: { inputTokens: 100, outputTokens: 20 }, finishReason: 'compaction', timing: { ttftMs: null, genMs: null } }))
  const client = { provider: { capabilities: { serverCompaction: 'anthropic-on-demand' } }, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
  const result = await serverCompaction({ client, budget: new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: 'none', toolCalling: 'native' }), messages, tools: [], signal: new AbortController().signal, tailBudget: 8000, inTurn: true })
  const body = result!.filter(message => message.role !== 'system')
  expect(body[0].reasoningState?.anthropicCompaction).toHaveLength(1)
  expect(body[1].role).toBe('assistant')
  expect(body[1].toolCalls?.length).toBeGreaterThan(0)
  expect(body[0].economyInTurn).toBe(true)
  expect(body[0].economyGoal?.text).toBe('сделай большую задачу')
})
it('21.3: флаг inTurnServerCompaction по умолчанию выключен', () => {
  expect(resolveTokenEconomy({}).inTurnServerCompaction).toBe(false)
})
import { currentContextState } from '@/lib/mcp-hub/agent/context-state'
import { collectAttachmentLabels } from '@/lib/mcp-hub/agent/server-compaction'
it('19.7: вложения из сжимаемого диапазона попадают в <state>, не более 10', async () => {
  const messages = longTurn(20)
  for (let index = 0; index < 12; index++) messages[1 + index].images = [{ mimeType: 'image/png', data: 'x', url: `art_${index}` }]
  const compact = vi.fn(async () => ({ text: '', toolCalls: [], reasoningState: { anthropicCompaction: [{ type: 'compaction', content: 's', signature: 'K' }] }, usage: { inputTokens: 100, outputTokens: 20 }, finishReason: 'compaction', timing: { ttftMs: null, genMs: null } }))
  const client = { provider: { capabilities: { serverCompaction: 'anthropic-on-demand' } }, compact } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
  const result = await serverCompaction({ client, budget: new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 16000, vision: 'none', toolCalling: 'native' }), messages, tools: [], signal: new AbortController().signal, tailBudget: 4000, inTurn: true })
  const replacement = result!.find(message => message.economySummary === 'server-compaction')!
  expect(replacement.economyAttachments!.length).toBeLessThanOrEqual(10)
  const state = currentContextState({ messages: [{ role: 'user', text: 'x', at: 0 }] } /* contract-cast: частичный стенд аргумента currentContextState: заполнены только поля, которые читает сценарий */ as never, [], '/', undefined, { attachments: collectAttachmentLabels([replacement]), notes: 'n' })
  expect(state).toContain('Вложения до сжатия (перечитай при необходимости):')
  expect(state).toContain('art_')
})
