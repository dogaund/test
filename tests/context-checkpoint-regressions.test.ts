import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { ContextBudget, TokenCalibration } from '@/lib/mcp-hub/agent/context-budget'
import { ContextPolicy } from '@/lib/mcp-hub/agent/context-policy'
import { recallSource, releaseRecallPins } from '@/lib/mcp-hub/agent/context-recall'
import { artifactStatus, deleteArtifacts, readSavedArtifact, retrofitArtifacts, saveArtifact } from '@/lib/mcp-hub/agent/context-artifacts'
import { sourceId, replaceGroup, restoreEconomyMessages } from '@/lib/mcp-hub/agent/summary-selection'
import { previewEconomy } from '@/lib/mcp-hub/agent/token-economy'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
import { serverCompaction } from '@/lib/mcp-hub/agent/server-compaction'
import { currentContextState } from '@/lib/mcp-hub/agent/context-state'
import { normalizeUsage } from '@/lib/mcp-hub/delegate/capabilities/usage-normalizer'
import { estimateTextTokens } from '@/lib/mcp-hub/agent/token-estimate'
import type { AgentChat } from '@/lib/mcp-hub/agent/types'
import type { ChatMessage, WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"

const scopes: string[] = []
const scope = () => { const id = `reg_${randomUUID()}`; scopes.push(id); return id }
afterEach(async () => { await Promise.all(scopes.splice(0).map(deleteArtifacts)) })
const budget = () => new ContextBudget({ maxContextTokens: 200000, maxOutputTokens: 4000, vision: 'none', toolCalling: 'native' })

describe('checkpoint correctness regressions', () => {
  it('paginates original lines and giant lines without data loss', () => {
    const message: ChatMessage = { role: 'tool', content: ['first', 'large '.repeat(2000), 'third', '', 'last'].join('\n') }
    const id = sourceId(message), restored = new Map<number, string>()
    let offset = 0, lineOffset = 0, finished = false
    for (let page = 0; page < 150; page++) {
      const result = recallSource([message], { id, unit: 'lines', offset, lineOffset }, undefined, 1200, 300)
      expect(estimateTextTokens(result)).toBeLessThanOrEqual(300)
      for (const line of result.split('\n').slice(1)) {
        const match = /^(\d+): (.*)$/.exec(line)
        expect(match).not.toBeNull()
        const number = Number(match![1])
        restored.set(number, (restored.get(number) ?? '') + match![2])
      }
      const next = /nextOffset: (null|\d+)/.exec(result)![1]
      if (next === 'null') { finished = true; break }
      const nextLine = Number(/nextLineOffset: (\d+)/.exec(result)![1])
      expect(Number(next) > offset || nextLine > lineOffset).toBe(true)
      offset = Number(next); lineOffset = nextLine
    }
    expect(finished).toBe(true)
    expect([...restored.values()].join('\n')).toBe(message.content)
  })

  it('search pagination uses source line numbers rather than filtered indices', () => {
    const message: ChatMessage = { role: 'tool', content: 'skip\nerror one\nskip\nerror two\nskip' }, id = sourceId(message)
    const first = recallSource([message], { id, pattern: 'error', unit: 'lines', limit: 1 })
    expect(first).toContain('2: error one')
    expect(first).toContain('nextOffset: 3')
    expect(recallSource([message], { id, pattern: 'error', unit: 'lines', offset: 3, limit: 1 })).toContain('4: error two')
  })

  it('persists an eviction tombstone and serializes concurrent artifact operations', async () => {
    const chat = scope(), first = await saveArtifact(chat, 'a'.repeat(60), 100)
    const [text, second] = await Promise.all([readSavedArtifact(chat, first), saveArtifact(chat, 'b'.repeat(60), 100)])
    expect(text).toBe('a'.repeat(60))
    expect(await artifactStatus(chat, first)).toBe('evicted')
    expect(await readSavedArtifact(chat, first)).toBeNull()
    expect(await artifactStatus(chat, second)).toBe('available')
  })

  it('retrofits legacy oversized results only after saving complete bytes', async () => {
    const chat = scope(), text = 'source data\n'.repeat(30000)
    const [result] = await retrofitArtifacts(chat, [{ role: 'tool', toolName: 'grep', content: text }], 1000, 8192)
    expect(result.economyArtifactId).toMatch(/^art_/)
    expect(estimateTextTokens(result.content)).toBeLessThanOrEqual(1000)
    expect(await readSavedArtifact(chat, result.economyArtifactId!)).toBe(text)
  })

  it('releases recall pins without releasing user pins', () => {
    const messages: ChatMessage[] = [{ role: 'tool', content: 'recalled', economyPinned: true, economyRecallPinned: true }, { role: 'user', content: 'constraint', economyPinned: true }]
    const released = releaseRecallPins(messages)
    expect(released[0].economyPinned).toBe(false)
    expect(released[1].economyPinned).toBe(true)
    expect(messages[0].economyPinned).toBe(true)
  })

  it('does not resurrect compacted history below the trigger', () => {
    const original: ChatMessage = { role: 'assistant', content: 'historical data '.repeat(1000) }
    const summary: ChatMessage = { role: 'user', content: 'saved summary', economySummary: 'saved', economyOriginals: [original] }
    const messages = [{ role: 'system' as const, content: 'system' }, summary, { role: 'user' as const, content: 'new request' }]
    const result = previewEconomy({ chatId: 'reg_view', messages, tools: [], pins: [], profile: { ...resolveTokenEconomy(), cache: false }, contextTokens: 200000, maxOutputTokens: 4000, contextBudget: budget(), policy: defaultEconomyPolicy(200000, 4000, messages, []) })
    expect(result.messages).toEqual(messages)
  })

  it('preserves user wording beside a summary and restores without duplicates', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'Never remove tests' }, { role: 'assistant', content: 'work '.repeat(200) }, { role: 'user', content: 'continue' }]
    const summary = { id: 'sum', content: 'summary', sourceIds: messages.slice(0, 2).map(sourceId), sourceTokens: 300, model: 'test', createdAt: 0, inputTokens: 0, outputTokens: 0, profileRevision: 3 }
    const compacted = replaceGroup(messages, summary)
    expect(compacted[0].content).toContain('Never remove tests')
    expect(compacted[0].content.indexOf('Never remove tests')).toBeLessThan(compacted[0].content.indexOf('[Сводка прошлой истории.'))
    expect(compacted.filter(message=>message.role==='user' && !message.economySummary).map(message=>message.content)).toEqual(['continue'])
    expect(restoreEconomyMessages(compacted)).toEqual(messages)
  })

  it('honors explicit model null instead of provider compaction fallback', async () => {
    const compact = vi.fn()
    const client = { compact, provider: { model: 'm', models: [{ id: 'm', serverCompaction: null }], capabilities: { serverCompaction: 'anthropic-on-demand' } } } as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    expect(await serverCompaction({ client, budget: budget(), messages: [], tools: [], signal: new AbortController().signal })).toBeNull()
    expect(compact).not.toHaveBeenCalled()
  })

  it('renders task checkboxes and the actual goal without JSON state', () => {
    const chat = { messages: [{ role: 'user', text: 'Preserve all constraints' }], tasks: [{ text: 'Read', status: 'done' }, { text: 'Edit', status: 'in-progress' }, { text: 'Verify', status: 'todo' }] } as AgentChat
    const state = currentContextState(chat, [], '/tmp', 'abc', { limit: 200000 })
    expect(state).toContain('Preserve all constraints [msg:abc]')
    expect(state).toContain('[x] 1. Read / [>] 2. Edit / [ ] 3. Verify')
    expect(state).not.toContain('"status"')
  })

  it('bounds in-memory calibration samples', () => {
    const calibration = new TokenCalibration()
    for (let index = 0; index < 2000; index++) calibration.observe({ kind: 'ascii', estimated: 200, actual: 220 })
    expect(calibration.export()).toHaveLength(500)
  })

  it('sums TTL buckets from provider compaction iterations', () => {
    const usage = normalizeUsage({ input_tokens: 0, output_tokens: 0, iterations: [{ input_tokens: 10, cache_creation_input_tokens: 20, cache_creation: { ephemeral_5m_input_tokens: 20 }, output_tokens: 2 }, { input_tokens: 5, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 30 }, output_tokens: 3 }] })
    expect(usage).toMatchObject({ inputTokens: 65, outputTokens: 5, cacheCreation5mInputTokens: 20, cacheCreation1hInputTokens: 30 })
  })

  // ТЗ-3 (B9): C в economy = clamp(.05*L, 6000, 20000) — таблица пересчитана
  it.each([[32000,24000,14400,22400],[128000,68800,36800,44800],[200000,84000,44000,54000],[400000,158333,78333,98333],[1000000,228333,137000,168333]])('matches the economy formula at L=%d', (L,T,R,B) => {
    const snapshot = { ...budget().snapshot(1000), inputLimit:L }
    expect(ContextPolicy(snapshot, {}, 'economy')).toMatchObject({ T, R, B })
  })
})
