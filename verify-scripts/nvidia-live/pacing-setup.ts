/**
 * Паузы для живых прогонов NVIDIA: запросы к integrate.api.nvidia.com идут по одному
 * с минимальным интервалом, 429 и 503 повторяются с учётом Retry-After и нарастающей паузой.
 * Настройка: NVIDIA_MIN_GAP_MS (по умолчанию 4000), NVIDIA_MAX_RETRIES (по умолчанию 4).
 */
const HOST = 'integrate.api.nvidia.com'
const minGapMs = Number(process.env.NVIDIA_MIN_GAP_MS ?? 4000)
const maxRetries = Number(process.env.NVIDIA_MAX_RETRIES ?? 4)
const realFetch = globalThis.fetch.bind(globalThis)

let chain: Promise<unknown> = Promise.resolve()
let lastFinished = 0
let cooldownUntil = 0

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const timer = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason) }, { once: true })
})

const targetsNvidia = (input: RequestInfo | URL) => {
  try { return new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname === HOST } catch { return false }
}

const retryAfterMs = (response: Response) => {
  const header = response.headers.get('retry-after')
  const seconds = header ? Number(header) : NaN
  return Number.isFinite(seconds) ? seconds * 1000 : 0
}

async function pacedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const wait = Math.max(lastFinished + minGapMs, cooldownUntil) - Date.now()
    if (wait > 0) await sleep(wait + Math.random() * 500, init?.signal ?? undefined)
    const response = await realFetch(input, init)
    lastFinished = Date.now()
    if ((response.status !== 429 && response.status !== 503) || attempt >= maxRetries) return response
    const pause = Math.max(retryAfterMs(response), 15_000 * 2 ** attempt)
    cooldownUntil = Date.now() + pause
    console.warn(`[nvidia-pacing] ${response.status}, пауза ${Math.round(pause / 1000)} с (попытка ${attempt + 1}/${maxRetries})`)
    await response.body?.cancel().catch(() => {})
  }
}

globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (!targetsNvidia(input)) return realFetch(input, init)
  const run = chain.then(() => pacedFetch(input, init))
  chain = run.catch(() => {})
  return run
}) as typeof fetch
