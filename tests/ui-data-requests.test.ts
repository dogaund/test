import { afterEach, expect, it, vi } from "vitest"
import { abortUiRequests, clearUiRequestCache, retainUiRequest, uiJsonFetcher } from "@/components/ui-data-requests"
import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { visibleInterval } from "@/hooks/visible-interval"
afterEach(() => { clearUiRequestCache(); vi.unstubAllGlobals(); vi.useRealTimers() })

it("combines simultaneous status and log requests into one dashboard request", async () => {
  const fetcher = vi.fn(async () => Response.json({ snapshot: { servers: ["one"] }, logs: { entries: ["entry"] } }))
  vi.stubGlobal("fetch", fetcher)
  const [status, logs] = await Promise.all([uiJsonFetcher("/api/servers"), uiJsonFetcher("/api/logs?limit=200")])
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith("/api/dashboard", expect.any(Object))
  expect(status).toEqual({ servers: ["one"] }); expect(logs).toEqual({ entries: ["entry"] })
})

it("sends a validator and preserves object identity when nothing changed", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ value: 1 }, { headers: { etag: '"one"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
  vi.stubGlobal("fetch", fetcher)
  const first = await uiJsonFetcher("/api/config"), second = await uiJsonFetcher("/api/config")
  expect(second).toBe(first)
  expect(fetcher.mock.calls[1][1].headers).toEqual({ "If-None-Match": '"one"' })
})

it("does not abort a shared request until its last consumer leaves", async () => {
  let signal: AbortSignal | undefined
  vi.stubGlobal("fetch", vi.fn((_url, options) => {
    signal = options.signal
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(new DOMException("abort", "AbortError"))))
  }))
  const releaseOne = retainUiRequest("/api/servers"), releaseTwo = retainUiRequest("/api/logs?limit=200")
  const response = uiJsonFetcher("/api/servers")
  releaseOne(); expect(signal?.aborted).toBe(false)
  releaseTwo(); await expect(response).rejects.toMatchObject({ name: "AbortError" })
})

it("refuses hidden-tab reads and can cancel background reads", async () => {
  const document = new EventTarget() as EventTarget & { hidden: boolean }; document.hidden = true
  vi.stubGlobal("document", document)
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher)
  await expect(uiJsonFetcher("/api/config")).rejects.toMatchObject({ name: "AbortError" })
  expect(fetcher).not.toHaveBeenCalled()
  abortUiRequests()
})

it("stops presentation timers while hidden and refreshes immediately when visible", () => {
  vi.useFakeTimers()
  const document = new EventTarget() as EventTarget & { hidden: boolean }; document.hidden = false
  vi.stubGlobal("document", document)
  const tick = vi.fn(), stop = visibleInterval(tick, 1000)
  vi.advanceTimersByTime(2000); expect(tick).toHaveBeenCalledTimes(2)
  document.hidden = true; document.dispatchEvent(new Event("visibilitychange"))
  vi.advanceTimersByTime(5000); expect(tick).toHaveBeenCalledTimes(2)
  document.hidden = false; document.dispatchEvent(new Event("visibilitychange")); expect(tick).toHaveBeenCalledTimes(3)
  stop(); vi.advanceTimersByTime(2000); expect(tick).toHaveBeenCalledTimes(3)
})

it("returns 304 only for the exact current JSON representation", async () => {
  const first = conditionalJson(new Request("http://localhost/api/config"), { value: 1 })
  const request = new Request("http://localhost/api/config", { headers: { "if-none-match": first.headers.get("etag")! } })
  const unchanged = conditionalJson(request, { value: 1 })
  expect(unchanged.status).toBe(304); expect(await unchanged.text()).toBe("")
  expect(conditionalJson(request, { value: 2 }).status).toBe(200)
})
