import { describe, expect, it } from 'vitest'
import { registryProviderId } from '@/lib/mcp-hub/delegate/llm-client'
import { lookupModel } from '@/lib/mcp-hub/delegate/models-registry'

describe('реестр моделей ищется по хосту эндпоинта', () => {
  it('провайдер с произвольным id на integrate.api.nvidia.com получает запись nvidia', () => {
    const id = registryProviderId({ id: 'my-nim', baseUrl: 'https://integrate.api.nvidia.com/v1' })
    expect(id).toBe('nvidia')
    const hit = lookupModel(id, 'nvidia/nemotron-3-ultra-550b-a55b')
    expect(hit?.source).toBe('provider')
    expect(hit?.context).toBeGreaterThanOrEqual(1_000_000)
  })
  it('без хоста в таблице остаётся id оператора, битый URL не падает', () => {
    expect(registryProviderId({ id: 'custom', baseUrl: 'https://llm.example.com/v1' })).toBe('custom')
    expect(registryProviderId({ id: 'custom', baseUrl: 'not a url' })).toBe('custom')
  })
  it('старое поведение: по id «my-nim» остаётся консенсус с заниженным окном', () => {
    const hit = lookupModel('my-nim', 'nvidia/nemotron-3-ultra-550b-a55b')
    expect(hit?.source).toBe('consensus')
    expect(hit?.context).toBeLessThan(1_000_000)
  })
})

describe('discoverModels для черновика без id (кнопка «Найти модели»)', () => {
  it('окно и effort берутся из записи nvidia по хосту, а не из консенсуса', async () => {
    const { vi } = await import('vitest')
    const { discoverModels } = await import('@/lib/mcp-hub/delegate/llm-client')
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'nvidia/nemotron-3-ultra-550b-a55b', object: 'model' }] }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const view = { protocol: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: 'k', apiKeyEnv: '', limits: { requestTimeoutMs: 5000 } } /* contract-cast: частичный стенд «view»: заполнены только поля, нужные сценарию */ as never
      const models = await discoverModels(view)
      const found = models.find(model => model.id === 'nvidia/nemotron-3-ultra-550b-a55b')
      expect(found?.contextTokens).toBeGreaterThanOrEqual(1_000_000)
      expect(found?.registrySource).not.toBe('consensus')
    } finally { vi.unstubAllGlobals() }
  })
})

describe('оверрайд окна nemotron-3.5-super-vl-120b-a12b (reports/overflow-live.json)', () => {
  it('окно 1 000 000 из живого замера главнее снимка (1 048 576)', () => {
    const hit = lookupModel('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')
    expect(hit?.context).toBe(1_000_000)
  })
})
