import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkerClient, type ChatMessage, type WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { ContextBudget } from '@/lib/mcp-hub/agent/context-budget'
import { serverCompaction } from '@/lib/mcp-hub/agent/server-compaction'

const TURNS = 4
const RECORD = process.env.RECORD === '1'
const tool = { name: 'lookup', description: 'Returns a long report', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }
const report = (turn: number) => `Report ${turn}. ` + 'The cache stores immutable blobs keyed by content hash; eviction is LRU. '.repeat(110)
const policy = (T: number) => ({ owner: 'provider', T, C: 400, S: 300, H: 100, L: 200000, shouldCompact: false }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never

function recorder() {
  const original = globalThis.fetch
  const dir = path.join(__dirname, '..', '..', 'tests', 'fixtures', 'http', 'recorded')
  let n = 0
  if (!RECORD) return () => {}
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await original(input, init)
    const body = await response.clone().text()
    fs.mkdirSync(dir, { recursive: true })
    const headers = { ...(init?.headers as Record<string, string>) }
    delete headers.authorization; delete headers['x-api-key']
    const scrubbed = body.replace(/"(id|request_id)":"[^"]*"/g, '"$1":"redacted"')
    fs.writeFileSync(path.join(dir, `${Date.now()}-${n++}.json`), JSON.stringify({ request: { url: String(input), headers, body: init?.body ? JSON.parse(String(init.body)) : null }, response: { status: response.status, body: scrubbed } }, null, 2))
    return response
  })
  return () => vi.unstubAllGlobals()
}

function conversation(turns: number): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: 'Compaction canary. Reply in under 20 words.' }]
  for (let turn = 1; turn <= turns; turn++) {
    messages.push({ role: 'user', content: `Turn ${turn}: look up the cache report and summarise it.` })
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `call_${turn}`, name: 'lookup', arguments: { q: `r${turn}` } }] })
    messages.push({ role: 'tool', content: report(turn), toolCallId: `call_${turn}`, toolName: 'lookup' })
  }
  return messages
}
const client = (protocol: 'anthropic' | 'openai', model: string, apiKeyEnv: string, serverCompaction: string): WorkerLLMClient => createWorkerClient(validateProvider({
  id: `canary-${protocol}`, protocol, apiKeyEnv, model, baseUrl: protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1',
  capabilities: { serverCompaction, contextManagement: { thinkingClearing: false } },
} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!)

let restore = () => {}
afterEach(() => restore())

describe.skipIf(!process.env.ANTHROPIC_API_KEY)('canary: Anthropic compaction', () => {
  it('on-demand compaction works, capability stays set, cache is read afterwards', async () => {
    restore = recorder()
    const llm = client('anthropic', process.env.CANARY_ANTHROPIC_MODEL ?? 'claude-haiku-4-5', 'ANTHROPIC_API_KEY', 'anthropic-on-demand')
    const budget = new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 4096, outputFloor: 1024, toolCalling: 'native', vision: 'none' })
    const messages = conversation(TURNS)
    const first = await llm.complete({ messages, tools: [tool], maxOutputTokens: 256, cacheKey: 'canary' })
    expect(first.usage.inputTokens).toBeGreaterThan(1000)
    const compacted = await serverCompaction({ client: llm, budget, messages, tools: [tool], signal: AbortSignal.timeout(180000) })
    expect(compacted).not.toBeNull()
    expect(budget.estimate(compacted!, [tool])).toBeLessThan(budget.estimate(messages, [tool]))
    expect(llm.provider.capabilities.serverCompaction).not.toBeNull()
    const warm = await llm.complete({ messages: compacted!, tools: [tool], maxOutputTokens: 256, cacheKey: 'canary' })
    const next = await llm.complete({ messages: compacted!, tools: [tool], maxOutputTokens: 256, cacheKey: 'canary' })
    expect(warm.finishReason).toBeTruthy()
    expect(next.usage.cacheReadInputTokens ?? 0).toBeGreaterThan(0)
  }, 300000)
})

describe.skipIf(!process.env.OPENAI_API_KEY)('canary: OpenAI inline compaction', () => {
  it('compact_threshold=1000 triggers a compaction item, capability stays set, cache is read afterwards', async () => {
    restore = recorder()
    const llm = client('openai', process.env.CANARY_OPENAI_MODEL ?? 'gpt-5-mini', 'OPENAI_API_KEY', 'openai-inline')
    const messages = conversation(TURNS)
    let compactions = 0, previous: Awaited<ReturnType<typeof llm.complete>> | undefined
    for (let turn = 0; turn < TURNS; turn++) {
      const completion = await llm.complete({ messages: [...messages, { role: 'user', content: `Follow-up ${turn}: one word.` }], tools: [tool], maxOutputTokens: 512, cacheKey: 'canary', contextPolicy: policy(1000) } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
      expect(completion.finishReason).not.toMatch(/^(failed|error)$/)
      if (completion.reasoningState?.responsesReasoning?.some(item => item.type === 'compaction')) {
        compactions++
        if (completion.usage.contextInputTokens !== undefined) expect(completion.usage.contextInputTokens).toBeLessThan(completion.usage.inputTokens)
      }
      if (previous && compactions) expect(completion.usage.cacheReadInputTokens ?? 0).toBeGreaterThan(0)
      previous = completion
    }
    expect(compactions).toBeGreaterThanOrEqual(1)
    expect(llm.provider.capabilities.serverCompaction).not.toBeNull()
  }, 300000)
})
