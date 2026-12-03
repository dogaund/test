"use client"
import { useEffect, useMemo, useState } from "react"
import { SWRConfig, type Middleware, type State } from "swr"
import { BoundedCache, jsonBytes } from "@/lib/mcp-hub/bounded-cache"
import { abortUiRequests, retainUiRequest, uiJsonFetcher } from "./ui-data-requests"

const quietReads: Middleware = (next) => function useQuietReads(key, fetcher, config) {
  useEffect(() => typeof key === "string" && key.startsWith("/api/") ? retainUiRequest(key) : undefined, [key])
  return next(key, typeof key === "string" && key.startsWith("/api/") && fetcher ? uiJsonFetcher as typeof fetcher : fetcher, config)
}
export function UiDataProvider({ children }: { children: React.ReactNode }) {
  const [cache] = useState(() => new BoundedCache<string, State>(100, 32 * 1024 ** 2, (state) => jsonBytes(state.data) + 512))
  const options = useMemo(() => ({
    provider: () => cache,
    use: [quietReads], refreshWhenHidden: false, refreshWhenOffline: false,
    dedupingInterval: 1500, focusThrottleInterval: 5000,
    isPaused: () => typeof document !== "undefined" && document.hidden,
    shouldRetryOnError: (error: Error) => error.name !== "AbortError",
  }), [cache])
  useEffect(() => {
    const pause = () => { if (document.hidden || !navigator.onLine) abortUiRequests() }
    document.addEventListener("visibilitychange", pause); window.addEventListener("offline", pause)
    return () => { document.removeEventListener("visibilitychange", pause); window.removeEventListener("offline", pause) }
  }, [])
  return <SWRConfig value={options}>{children}</SWRConfig>
}
