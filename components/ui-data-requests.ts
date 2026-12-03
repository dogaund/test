import { BoundedCache, jsonBytes } from "@/lib/mcp-hub/bounded-cache"
const saved = new BoundedCache<string, { etag: string | null; data: unknown }>(64, 8 * 1024 ** 2, jsonBytes)
const pending = new Map<string, { controller: AbortController; promise: Promise<unknown> }>()
const consumers = new Map<string, number>()
function requestKey(key: string) { return key === "/api/servers" || key === "/api/logs?limit=200" ? "/api/dashboard" : key }
export function retainUiRequest(key: string): () => void {
  const url = requestKey(key)
  consumers.set(url, (consumers.get(url) ?? 0) + 1)
  return () => {
    const count = (consumers.get(url) ?? 1) - 1
    if (count > 0) consumers.set(url, count)
    else {
      consumers.delete(url)
      const inflight=pending.get(url)
      // Strict Mode re-subscribes in the same tick; do not abort its shared GET.
      queueMicrotask(()=>{if(!consumers.has(url)&&pending.get(url)===inflight)inflight?.controller.abort()})
    }
  }
}
export function abortUiRequests() { for (const entry of pending.values()) entry.controller.abort() }
async function readJson(url: string): Promise<unknown> {
  if (typeof document !== "undefined" && document.hidden) throw new DOMException("Вкладка скрыта", "AbortError")
  const inflight = pending.get(url)
  if (inflight && !inflight.controller.signal.aborted) return inflight.promise
  const controller = new AbortController()
  const promise = (async () => {
    const previous = saved.get(url)
    let response = await fetch(url, { signal: controller.signal, cache: "no-store", headers: previous?.etag ? { "If-None-Match": previous.etag } : {} })
    if (response.status === 304 && previous) return previous.data
    if (response.status === 304) response = await fetch(url, { signal: controller.signal, cache: "no-store" })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error ?? `Ошибка ${response.status}`)
    saved.set(url, { etag: response.headers.get("etag"), data })
    return data
  })().finally(() => { if (pending.get(url)?.controller === controller) pending.delete(url) })
  pending.set(url, { controller, promise })
  return promise
}
/** Shared GET requests only. Mutations and live agent turns use their own signals. */
export async function uiJsonFetcher(key: string) {
  const data = await readJson(requestKey(key))
  if (key === "/api/servers") return (data as { snapshot: unknown }).snapshot
  if (key === "/api/logs?limit=200") return (data as { logs: unknown }).logs
  return data
}
export function clearUiRequestCache() { abortUiRequests(); pending.clear(); saved.clear(); consumers.clear() }
