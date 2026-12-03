import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { getHubHome } from '@/lib/mcp-hub/cache-dir'
import { invalidateContextJournal, readContextLedger, bumpContextCounter, recordContextEvent, recordContextUsage } from '@/lib/mcp-hub/agent/context-journal'

const ids: string[] = []
const scope = () => { const id = `journal_${randomUUID()}`; ids.push(id); return id }
const directory = (id: string) => path.join(getHubHome(), 'agent', 'context', id)
const event = { reason: 'порог', engine: 'локально', before: 10000, after: 3000, cost: 0.001, stages: ['observations'] }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(ids.splice(0).map(id => fs.rm(directory(id), { recursive: true, force: true }))) })

describe('context cost journal', () => {
  it('serializes concurrent updates, retains 200 events and preserves aggregate costs', async () => {
    const id = scope()
    await Promise.all(Array.from({ length: 205 }, () => recordContextEvent(id, event)))
    const ledger = await readContextLedger(id)
    expect(ledger.events).toHaveLength(200)
    expect(new Set(ledger.events.map(item => item.id)).size).toBe(200)
    expect(ledger.compactionCost).toBeCloseTo(0.205)
    expect(ledger.netSavings).toBeNull()
    expect(ledger.pendingRewrite).toBe(true)
    expect((await fs.stat(path.join(directory(id), 'journal.json'))).mode & 0o777).toBe(0o600)
  })

  it('charges only the first rewrite and accepts TTL-specific monetary cost', async () => {
    const id = scope()
    await recordContextEvent(id, event)
    await recordContextUsage(id, { savedTokens: 7000, cacheWriteTokens: 1000, cacheReadPrice: 0.3, cacheWritePrice: 3.75, cacheWriteCost: 0.006 })
    await recordContextUsage(id, { savedTokens: 7000, cacheWriteTokens: 500, cacheReadPrice: 0.3, cacheWritePrice: 3.75, cacheWriteCost: 0.003 })
    const ledger = await readContextLedger(id)
    expect(ledger.cacheRewriteCost).toBe(0.006)
    expect(ledger.grossSavings).toBeCloseTo(0.0042)
    expect(ledger.netSavings).toBeCloseTo(0.0042 - 0.001 - 0.006)
    expect(ledger.currency).toBe('USD')
  })

  it('keeps pending rewrite through a cache-read-only request', async () => {
    const id = scope()
    await recordContextEvent(id, event)
    await recordContextUsage(id, { savedTokens: 0, cacheWriteTokens: 0, cacheWritePrice: 3.75 })
    expect((await readContextLedger(id)).pendingRewrite).toBe(true)
    await recordContextUsage(id, { savedTokens: 0, cacheWriteTokens: 100, cacheWritePrice: 3.75 })
    expect((await readContextLedger(id)).pendingRewrite).toBe(false)
  })

  it('does not turn missing tariffs into zero cost', async () => {
    const id = scope()
    await recordContextEvent(id, { ...event, cost: null })
    await recordContextUsage(id, { savedTokens: 10, cacheWriteTokens: 100 })
    const ledger = await readContextLedger(id)
    expect(ledger.unknownCostOperations).toBe(3)
    expect(ledger.netSavings).toBeNull()
  })

  it('reloads state after a module restart', async () => {
    const id = scope()
    await recordContextEvent(id, event)
    vi.resetModules()
    const restarted = await import('@/lib/mcp-hub/agent/context-journal')
    expect((await restarted.readContextLedger(id)).events).toEqual((await readContextLedger(id)).events)
  })

  it.each(['{bad json', JSON.stringify({ events: null }), JSON.stringify({ events: [], grossSavings: -1 })])('preserves corrupt data and reports unavailable: %s', async text => {
    const id = scope(), target = path.join(directory(id), 'journal.json')
    await fs.mkdir(directory(id), { recursive: true })
    await fs.writeFile(target, text)
    expect(await readContextLedger(id)).toMatchObject({ available: false, netSavings: null })
    await expect(recordContextEvent(id, event)).rejects.toBeDefined()
    expect(await fs.readFile(target, 'utf8')).toBe(text)
  })

  it('does not resurrect a deleted chat from queued or late updates', async () => {
    const id = scope()
    const writes = Promise.all(Array.from({ length: 20 }, () => recordContextEvent(id, event)))
    invalidateContextJournal(id)
    await fs.rm(directory(id), { recursive: true, force: true })
    await writes
    await recordContextEvent(id, event)
    await expect(fs.stat(directory(id))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('recovers its queue after an I/O failure without losing existing history', async () => {
    const id = scope()
    await recordContextEvent(id, event)
    const write = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'))
    await expect(recordContextEvent(id, event)).rejects.toThrow('disk full')
    write.mockRestore()
    await recordContextEvent(id, event)
    expect((await readContextLedger(id)).events).toHaveLength(2)
    expect((await fs.readdir(directory(id))).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('rejects nonfinite and negative monetary values', async () => {
    const id = scope()
    await expect(recordContextEvent(id, { ...event, cost: NaN })).rejects.toBeDefined()
    await expect(recordContextUsage(id, { savedTokens: 1, cacheWriteTokens: 1, cacheReadPrice: -1 })).rejects.toBeDefined()
    expect((await readContextLedger(id)).events).toEqual([])
  })
  it('records T17 metrics on the latest compaction event', async () => {
    const id = scope()
    await recordContextEvent(id, event)
    await recordContextUsage(id, { prefixRewriteTokens: 500, savedTokens: 7000, cacheWriteTokens: 4000, cacheReadPrice: 0.5, cacheWritePrice: 5, cacheWriteCost: 0.02 })
    await bumpContextCounter(id, 'rereadAfterCompaction'); await bumpContextCounter(id, 'rereadAfterCompaction'); await bumpContextCounter(id, 'recallMiss')
    for (let i = 0; i < 12; i++) await recordContextUsage(id, { savedTokens: 1000, cacheWriteTokens: 0, cacheReadPrice: 1 })
    const [last] = (await readContextLedger(id)).events.slice(-1)
    expect(last.prefixRewriteTokens).toBe(500)
    expect(last.compactionCost).toBeCloseTo(0.021)
    expect(last.rereadAfterCompaction).toBe(2)
    expect(last.recallMiss).toBe(1)
    expect(last.savedIterations).toBe(10)
    expect(last.compactionSaved).toBeCloseTo(7000 * 0.5 / 1e6 + 9 * 1000 / 1e6)
  })
})
