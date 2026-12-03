"use client"

import { useEffect, useRef, useState } from "react"
import type { AgentAttachment } from "@/lib/mcp-hub/agent/types"
import type { RequestMetrics } from "@/lib/mcp-hub/agent/request-metrics"

export function useRequestMetrics({ chatId, text, attachments, planMode, model, reasoningEffort, revision, streaming, enabled }: {
  chatId: string; text: string; attachments: AgentAttachment[]; planMode: boolean; model: string | null
  reasoningEffort?: string | number | null; revision: number; streaming: boolean; enabled: boolean
}) {
  const [data, setData] = useState<RequestMetrics | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")
  const [refresh, setRefresh] = useState(0)
  const sequence = useRef(0)
  useEffect(() => {
    const stale = (event: Event) => { if ((event as CustomEvent).detail === chatId) setRefresh(value => value + 1) }
    window.addEventListener("agent-request-stale", stale)
    const timer = enabled ? setInterval(() => { if (!document.hidden) setRefresh(value => value + 1) }, streaming ? 2000 : 15000) : undefined
    return () => { window.removeEventListener("agent-request-stale", stale); clearInterval(timer) }
  }, [chatId, enabled, streaming])
  useEffect(() => {
    if (!enabled) return
    const current = ++sequence.current
    const controller = new AbortController()
    queueMicrotask(() => { if (!controller.signal.aborted) setBusy(true) })
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/agent/chats/${chatId}/request-preview`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, attachments, planMode, metricsOnly: true }), signal: controller.signal,
        })
        const value = await response.json()
        if (!response.ok) throw Error(value.error ?? "Не удалось рассчитать состав запроса")
        if (controller.signal.aborted || sequence.current !== current) return
        setData(value); setError("")
      } catch (cause) {
        if (!controller.signal.aborted && sequence.current === current) setError(cause instanceof Error ? cause.message : "Не удалось рассчитать контекст")
      } finally { if (!controller.signal.aborted && sequence.current === current) setBusy(false) }
    }, 300)
    return () => { clearTimeout(timer); controller.abort() }
  }, [chatId, text, attachments, planMode, model, reasoningEffort, revision, streaming, enabled, refresh])
  return { data, busy, error }
}
