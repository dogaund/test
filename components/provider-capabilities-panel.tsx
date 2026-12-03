"use client"
import { useState } from "react"
import useSWR, { useSWRConfig } from "swr"
import type { CapabilityProfile, CapabilitySource } from "@/lib/mcp-hub/delegate/capabilities/types"
const sources: Record<CapabilitySource, string> = { override: "вручную", learned: "выучено", "models.dev": "models.dev", known: "известный профиль", default: "по умолчанию" }
interface CapabilityData {
  observedAt: number
  promptCaching: "auto" | false | "5m" | "1h"
  modelsDev: "auto" | "snapshot-only" | "off"
  models: Array<{ model: string; profile: CapabilityProfile; checkedAt: Record<string, number>; retries: Record<string, number>; pricing: { source?: string; updatedAt?: string | null }; cache: { support: string; savings24h: number; disabledUntil?: number; suggest1h: boolean } }>
}
async function fetcher(url: string): Promise<CapabilityData> { const res = await fetch(url); if (!res.ok) throw new Error("Не удалось получить возможности провайдера"); return { ...await res.json(), observedAt: Date.now() } }
export function ProviderCapabilitiesPanel({ providerId }: { providerId: string }) {
  const url = `/api/llm-providers/${encodeURIComponent(providerId)}/capabilities`
  const { data, error, mutate } = useSWR<CapabilityData>(url, fetcher, { refreshInterval: 30_000 })
  const { mutate: mutateGlobal } = useSWRConfig()
  const [busy, setBusy] = useState(false), [actionError, setActionError] = useState("")
  async function change(patch?: Record<string, unknown>) {
    setBusy(true); setActionError("")
    try {
      const res = await fetch(patch ? `/api/llm-providers/${encodeURIComponent(providerId)}` : url, { method: patch ? "PATCH" : "DELETE", headers: { "content-type": "application/json" }, ...(patch ? { body: JSON.stringify(patch) } : {}) })
      if (!res.ok) { const body = await res.json().catch(() => null); throw new Error(body?.error ?? "Не удалось сохранить настройку") }
      await Promise.all([mutate(), mutateGlobal("/api/llm-providers")])
    } catch (err) { setActionError(err instanceof Error ? err.message : "Ошибка настройки") } finally { setBusy(false) }
  }
  return <section className="flex flex-col gap-3 rounded border border-border bg-background p-3 text-sm text-foreground" aria-label="Возможности провайдера">
    <h4 className="font-medium">Определено автоматически</h4>
    {error && <p role="alert" className="text-destructive">{error.message}</p>}
    {actionError && <p role="alert" className="text-destructive">{actionError}</p>}
    {!data && !error && <p role="status" className="text-muted-foreground">Загрузка возможностей…</p>}
    {data && <>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2">Кеш промптов
          <select className="rounded border border-border bg-background px-2 py-1 text-foreground" disabled={busy} value={String(data.promptCaching)} onChange={event => void change({ promptCaching: event.target.value === "false" ? false : event.target.value })}>
            <option value="auto">Авто</option><option value="5m">Всегда 5m</option><option value="1h">Всегда 1h</option><option value="false">Выключен</option>
          </select>
        </label>
        <label className="flex items-center gap-2">models.dev
          <select className="rounded border border-border bg-background px-2 py-1 text-foreground" disabled={busy} value={data.modelsDev} onChange={event => void change({ capabilities: { modelsDev: event.target.value } })}>
            <option value="auto">Автообновление</option><option value="snapshot-only">Только снимок</option><option value="off">Выключен</option>
          </select>
        </label>
        <button type="button" disabled={busy} className="rounded border border-border px-3 py-1 disabled:opacity-50" onClick={() => void change()}>Сбросить выученное</button>
      </div>
      <div className="flex max-h-80 flex-col gap-3 overflow-y-auto">
        {data.models.map(entry => {
          const source = (field: string) => `${sources[entry.profile.source[field] ?? "default"]}${entry.profile.source[field] === "learned" && entry.checkedAt[field] ? ` (${new Date(entry.checkedAt[field]).toLocaleDateString("ru-RU")})` : ""}`
          const status = (entry.cache.disabledUntil ?? 0) > data.observedAt ? "временно отключён: не окупается" : entry.cache.support === "unsupported" ? "шлюз не поддерживает" : entry.cache.support === "ignored" ? "шлюз игнорирует маркеры" : entry.cache.support === "supported" ? "поддерживается" : "ожидает наблюдений"
          return <article key={entry.model} className="flex flex-col gap-1">
            <h5 className="break-all font-medium">{entry.model}</h5>
            <p>Кеш: {entry.profile.promptCache.mode} · {status} · экономия за 24 ч ≈ ${entry.cache.savings24h.toFixed(4)} <span className="text-muted-foreground">({source("promptCache.mode")})</span></p>
            <p>Reasoning: {entry.profile.reasoning.request} <span className="text-muted-foreground">({source("reasoning.request")})</span>; возврат: {entry.profile.reasoning.roundTrip} <span className="text-muted-foreground">({source("reasoning.roundTrip")})</span></p>
            <p>Usage: {entry.profile.usage.dialect} <span className="text-muted-foreground">({source("usage.dialect")})</span></p>
            {entry.pricing.source && <p className="text-muted-foreground">Цены: {entry.pricing.source === "models.dev" ? "models.dev" : "вручную"}{entry.pricing.updatedAt ? ` (${new Date(entry.pricing.updatedAt).toLocaleDateString("ru-RU")})` : ""}</p>}
            {Object.entries(entry.retries).length > 0 && <p className="text-muted-foreground">Автоповторы: {Object.entries(entry.retries).map(([reason, count]) => `${reason}: ${count}`).join(" · ")}</p>}
            {entry.cache.suggest1h && <p className="text-muted-foreground">Паузы между ходами чаще 5 минут: 1h может быть выгоднее.</p>}
          </article>
        })}
      </div>
    </>}
  </section>
}
