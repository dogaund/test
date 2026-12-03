import { beforeEach, describe, expect, it, vi } from 'vitest'

const compactContext = vi.fn(async () => ({ ok: true }))

vi.mock('@/lib/mcp-hub/api-guard', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/api-guard')>()), guardDashboardRequest: async () => null }))
vi.mock('@/lib/mcp-hub/agent/store', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/store')>()), getChat: () => ({ id: 'chat-1' }) }))
vi.mock('@/lib/mcp-hub/agent/wiring', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/wiring')>()), agentSession: () => ({ compactContext }) }))
vi.mock('@/lib/mcp-hub/config', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/config')>()), readSettings: () => ({}) }))
vi.mock('@/lib/mcp-hub/agent/token-economy-settings', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/token-economy-settings')>()), resolveTokenEconomy: () => ({}) }))
vi.mock('@/lib/mcp-hub/agent/token-economy-store', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/token-economy-store')>()), 
  readEconomyMetrics: () => null, readEconomyPreparation: () => null, acknowledgeEconomyInterruption: () => {},
  readSummary: () => null, removeSummary: () => {},
}))
vi.mock('@/lib/mcp-hub/agent/context-journal', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/context-journal')>()), readContextLedger: async () => [] }))
vi.mock('@/lib/mcp-hub/agent/manual-compaction', async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/manual-compaction')>()), manualCompactionDisplay: () => null, restoreManualCompaction: () => {} }))

const { POST } = await import('@/app/api/agent/chats/[id]/economy/route')

const call = (body: unknown) =>
  POST(new Request('http://127.0.0.1/api/agent/chats/chat-1/economy', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), { params: Promise.resolve({ id: 'chat-1' }) })

beforeEach(() => compactContext.mockClear())

describe('POST economy: фокус ручного сжатия', () => {
  it('фокус длиннее 2000 символов → 400, сжатие не запускается', async () => {
    const response = await call({ compact: true, focus: 'а'.repeat(2001) })
    expect(response.status).toBe(400)
    expect(compactContext).not.toHaveBeenCalled()
  })

  it.each([123, true, {}, ['x'], null])('фокус не строка (%j) → 400', async focus => {
    const response = await call({ compact: true, focus })
    expect(response.status).toBe(400)
    expect(compactContext).not.toHaveBeenCalled()
  })

  it('пустая и пробельная строка → сжатие без фокуса', async () => {
    for (const focus of ['', '   \n ']) {
      const response = await call({ compact: true, focus })
      expect(response.status).toBe(200)
    }
    expect(compactContext.mock.calls.every(args => (args as unknown[])[3] === undefined)).toBe(true)
  })

  it('ровно 2000 символов проходит, фокус обрезается по краям', async () => {
    const response = await call({ compact: true, focus: `  ${'б'.repeat(1990)}  ` })
    expect(response.status).toBe(200)
    expect((compactContext.mock.calls[0] as unknown[])[3]).toBe('б'.repeat(1990))
  })

  it('фокус уходит и при «Снять закрепления и сжать»', async () => {
    await call({ compact: true, resetPins: true, focus: 'auth' })
    expect(compactContext).toHaveBeenCalledWith('chat-1', expect.anything(), true, 'auth')
  })

  it('resetPins не булево → 400', async () => {
    expect((await call({ compact: true, resetPins: 'yes' })).status).toBe(400)
  })
})
