"use client"

import { useEffect, useRef, useState } from "react"
import useSWR from "swr"
import { RefreshCw } from "lucide-react"
import { HelpTip } from "../help-tip"
import { OpenAiIcon } from "./openai-icon"
import type { AccountQuotaResult } from "@/lib/mcp-hub/delegate/chatgpt-rate-limits"
import { quotaWindowLabel, quotaResetLabel } from "@/lib/mcp-hub/delegate/quota-display"

async function fetchJson(url: string) {
  const response = await fetch(url, { cache: "no-store" })
  if (!response.ok) throw Error(`Лимиты недоступны: HTTP ${response.status}`)
  return response.json()
}
export function ChatGptQuota({ model, projectId, streaming }: { model: string | null; projectId: string | null; streaming: boolean }) {
  const { data: pool } = useSWR<{ models: Array<{id: string}> }>(!model && projectId ? `/api/agent/models?projectId=${encodeURIComponent(projectId)}` : null, fetchJson)
  const enabled = model?.startsWith("chatgpt-account/") || !model && pool?.models.some(item => item.id.startsWith("chatgpt-account/"))
  const { data, error, mutate, isValidating } = useSWR<AccountQuotaResult>(enabled ? "/api/agent/chatgpt-rate-limits?refresh=1" : null, fetchJson, {
    refreshInterval: 60_000, dedupingInterval: 10_000, refreshWhenHidden: false, refreshWhenOffline: false, shouldRetryOnError: false,
  })
  const [now, setNow] = useState(() => Date.now())
  const previousStreaming = useRef(streaming)
  useEffect(() => {
    if (!enabled) return
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 30_000)
    return () => clearInterval(timer)
  }, [enabled])
  useEffect(() => {
    if (enabled && previousStreaming.current && !streaming) { setNow(Date.now()); void mutate() }
    previousStreaming.current = streaming
  }, [enabled, streaming, mutate])
  if (!enabled) return null
  const buckets = data?.data?.buckets ?? []
  const slug = model?.slice(model.indexOf("/") + 1)
  const bucket = buckets.find(item => item.model === slug) ?? buckets.find(item => item.limitId === "codex") ?? buckets[0]
  const windows = [bucket?.primary, bucket?.secondary].filter(item => item != null)
  const stale = !!error || data?.state === "stale"
  const failure = error ? String(error) : data?.error
  return <div aria-label="Лимиты аккаунта ChatGPT" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border/60 px-2 py-1 text-[11px]">
    <HelpTip label="О лимитах ChatGPT" className="ml-0" icon={<OpenAiIcon className="size-4 text-white"/>}>
      Общие квоты Codex/Work связанного аккаунта, включая использование этой квоты в других приложениях. Это не счётчик токенов текущего чата. {data?.data?.planType ? `План: ${data.data.planType}. ` : ""}
      Обновляются раз в минуту и после завершения ответа. {data?.fetchedAt ? `Данные от ${new Date(data.fetchedAt).toLocaleTimeString("ru-RU")}. ` : ""}
      {stale ? "Показаны последние известные значения. " : ""}{failure ?? ""}
    </HelpTip>
    {windows.map((window, index) => {
      const remaining = Math.max(0, Math.min(100, 100 - window.usedPercent))
      const expired = window.resetsAt !== null && window.resetsAt * 1000 <= now
      return <span key={index} className={`inline-flex flex-wrap items-center gap-1.5 ${stale || expired ? "text-muted-foreground" : ""}`}>
        <span>{quotaWindowLabel(window)}</span><strong className="tabular-nums">{Math.round(remaining)}%</strong>
        <span role="progressbar" aria-label={`${quotaWindowLabel(window)}: осталось`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} className="h-1 w-10 overflow-hidden rounded bg-muted"><span className={`block h-full ${stale || expired ? "bg-muted-foreground" : remaining <= 10 ? "bg-destructive" : "bg-primary"}`} style={{ width: `${remaining}%` }} /></span>
        <span className="tabular-nums text-muted-foreground">{quotaResetLabel(window.resetsAt, now)}</span>
      </span>
    })}
    {!windows.length && <span role="status" className="text-muted-foreground">{failure ? data?.state === "disconnected" ? "Нужен вход" : "Лимиты недоступны" : "Загрузка лимитов…"}</span>}
    {stale && windows.length > 0 && <span className="text-amber-500">Устарело</span>}
    {data?.data?.ordinaryUsageAllowed === false && <span className="text-destructive">Использование ограничено</span>}
    <button type="button" aria-label="Обновить лимиты ChatGPT" disabled={isValidating} onClick={() => { setNow(Date.now()); void mutate() }} className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-50"><RefreshCw aria-hidden="true" className={`size-3 ${isValidating ? "animate-spin" : ""}`} /></button>
  </div>
}
