import { afterEach, expect, it, vi } from 'vitest'
import { clearUiRequestCache, retainUiRequest, uiJsonFetcher } from '@/components/ui-data-requests'

afterEach(() => { clearUiRequestCache(); vi.unstubAllGlobals() })

it('retains the in-flight GET across Strict Mode cleanup and immediate remount', async () => {
  let signal: AbortSignal | undefined
  let resolve!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn((_url, options) => {
    signal=options.signal
    return new Promise<Response>(done=>{resolve=done})
  }))
  const release=retainUiRequest('/api/servers')
  const first=uiJsonFetcher('/api/servers')
  release()
  const releaseAgain=retainUiRequest('/api/servers')
  const second=uiJsonFetcher('/api/servers')
  await Promise.resolve()
  expect(signal?.aborted).toBe(false)
  resolve(Response.json({snapshot:{initialized:true}}))
  expect(await first).toEqual({initialized:true})
  expect(await second).toEqual({initialized:true})
  expect(fetch).toHaveBeenCalledTimes(1)
  releaseAgain()
})
