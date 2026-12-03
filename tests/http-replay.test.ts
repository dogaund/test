import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkerClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { diffRequest, installReplayFetch, loadFixture } from './helpers/replay-fetch'

const policy = { owner: 'provider', T: 60000, C: 8000, S: 4000, H: 1000, L: 200000, shouldCompact: false } /* contract-cast: частичный стенд «policy»: заполнены только поля, нужные сценарию */ as never
const tool = { name: 'read_file', description: 'x', inputSchema: { type: 'object', properties: {} } }
const anthropic = (capabilities: Record<string, unknown>) => createWorkerClient(validateProvider({
  id: 'a', protocol: 'anthropic', apiKeyEnv: 'REPLAY_KEY', baseUrl: 'https://api.anthropic.com', model: 'claude-test', capabilities: { modelsDev: 'snapshot-only', ...capabilities },
} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!)
const openai = (serverCompaction: string) => createWorkerClient(validateProvider({
  id: 'o', protocol: 'openai', apiKeyEnv: 'REPLAY_KEY', baseUrl: 'https://api.openai.com/v1', model: 'gpt-test', capabilities: { modelsDev: 'snapshot-only', serverCompaction },
} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!)
const messages = [{ role: 'user' as const, content: 'hi' }]
const history = { thinking: { thinkingClearing: true, toolClearing: true } }

beforeEach(() => { vi.stubEnv('REPLAY_KEY', 'k') })
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('record/replay: HTTP-фикстуры сжатия контекста', () => {
  it('anthropic-threshold-compaction', async () => {
    const replay = installReplayFetch([loadFixture('anthropic-threshold-compaction')])
    const completion = await anthropic({ serverCompaction: 'anthropic-threshold', contextManagement: history.thinking }).complete({ messages, tools: [tool], contextPolicy: policy } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    replay.assertReplayed()
    expect(completion.usage.outputTokens).toBeGreaterThan(0)
  })
  it('anthropic-on-demand-compaction', async () => {
    const replay = installReplayFetch([loadFixture('anthropic-on-demand-compaction')])
    // Аудит тестов ARCH4 (§5.3): прежде результат compact() вообще не
    // проверялся (pass при нуле assertions — поймано requireAssertions).
    // Реальный контракт on-demand компакции: сводка пришла блоком compaction,
    // итерация учтена в usage (150k входных на входе сводки).
    const compacted = await anthropic({ serverCompaction: 'anthropic-on-demand' }).compact!({ messages } /* contract-cast: частичный стенд аргумента вызова: заполнены только поля, которые читает сценарий */ as never)
    replay.assertReplayed()
    expect(compacted.reasoningState?.anthropicCompaction?.length ?? 0).toBeGreaterThan(0)
    // Итерация компакции учтена в usage: 150k входных потрачено на сводку.
    expect(compacted.usage.inputTokens).toBe(150000)
    expect(compacted.usage.outputTokens).toBe(3000)
  })
  it('anthropic-threshold-rejected: 400 → повтор без compact, clear_* на месте', async () => {
    const replay = installReplayFetch([loadFixture('anthropic-threshold-rejected-1'), loadFixture('anthropic-threshold-rejected-2')])
    const completion = await anthropic({ serverCompaction: 'anthropic-threshold', contextManagement: history.thinking }).complete({ messages, tools: [tool], contextPolicy: policy } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    replay.assertReplayed()
    expect(completion.text).toBe('ok')
  })
  it('openai-inline-compaction', async () => {
    const replay = installReplayFetch([loadFixture('openai-inline-compaction')])
    const completion = await openai('openai-inline').complete({ messages, contextPolicy: policy } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    replay.assertReplayed()
    expect(completion.reasoningState?.responsesReasoning?.some(item => item.type === 'compaction')).toBe(true)
  })
  it('openai-responses-compact-endpoint', async () => {
    const replay = installReplayFetch([loadFixture('openai-responses-compact-endpoint')])
    const completion = await openai('openai-endpoint').compact!({ messages } /* contract-cast: частичный стенд аргумента вызова: заполнены только поля, которые читает сценарий */ as never)
    replay.assertReplayed()
    expect(completion.reasoningState?.responsesReasoning?.[0].type).toBe('compaction')
  })
  it('несовпадение даёт понятный diff', () => {
    const fixture = loadFixture('anthropic-threshold-compaction')
    const problems = diffRequest(fixture, 'https://api.anthropic.com/v1/messages', { 'anthropic-beta': 'context-management-2025-06-27' }, { context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } })
    expect(problems.join('\n')).toContain('header anthropic-beta')
    expect(problems.join('\n')).toContain('body context_management.edits[*].type')
  })
})
