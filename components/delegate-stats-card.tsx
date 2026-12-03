"use client"

import { useMemo } from "react"
import useSWR from "swr"
import { ArrowRight, GitBranch, Loader2, TrendingUp } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { DelegateStatsPublic, EndpointRef, SwitchEntry, SwitchReason, TpsSample } from "@/lib/mcp-hub/delegate/types"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

const REASON_META: Record<SwitchReason, { label: string; className: string }> = {
  initial: { label: "старт", className: "bg-muted text-muted-foreground" },
  "rate-limit": { label: "429 rate-limit", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  quota: { label: "квота", className: "bg-destructive/15 text-destructive" },
  rate: { label: "минутный лимит", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  slowdown: { label: "замедление", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  "failover-5xx": { label: "5xx failover", className: "bg-destructive/15 text-destructive" },
  "preflight-failed": { label: "предполётная проба", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  reassign: { label: "переназначение", className: "bg-primary/15 text-primary" },
  "sticky-break": { label: "смена эндпоинта", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  "context-overflow": { label: "не влез контекст", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  explore: { label: "explore", className: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  speed: { label: "скорость", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  "model-switch": { label: "смена модели", className: "bg-rose-500/15 text-rose-600 dark:text-rose-400" },
}

/** Палитра линий графика TPS (различимые, приглушённые). */
const LINE_COLORS = [
  "var(--color-primary)",
  "var(--color-success)",
  "var(--color-warning)",
  "oklch(0.6 0.13 240)",
  "oklch(0.62 0.16 20)",
  "oklch(0.6 0.12 300)",
]

function endpointKey(ref: Pick<EndpointRef, "providerId" | "model" | "keyId">): string {
  return `${ref.providerId}\u0000${ref.model}\u0000${ref.keyId}`
}

function endpointLabel(ref: Pick<EndpointRef, "providerId" | "model" | "keyId">): string {
  return `${ref.providerId} · ${ref.model}${ref.keyId && ref.keyId !== "local" ? ` · ${ref.keyId}` : ""}`
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

// ---------------------------------------------------------------------------
// График TPS: многолинейный SVG по эндпоинтам (§6.3)
// ---------------------------------------------------------------------------
interface Series {
  key: string
  label: string
  color: string
  points: TpsSample[]
  latest: number
}

function buildSeries(tps: TpsSample[]): Series[] {
  const byEndpoint = new Map<string, TpsSample[]>()
  for (const s of tps) {
    const k = endpointKey(s)
    const arr = byEndpoint.get(k)
    if (arr) arr.push(s)
    else byEndpoint.set(k, [s])
  }
  return [...byEndpoint.entries()].map(([key, points], i) => ({
    key,
    label: endpointLabel(points[0]),
    color: LINE_COLORS[i % LINE_COLORS.length],
    points,
    latest: points[points.length - 1]?.tps ?? 0,
  }))
}

function TpsChart({ tps }: { tps: TpsSample[] }) {
  const series = useMemo(() => buildSeries(tps), [tps])

  if (tps.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Пока нет замеров скорости. График появится после первых завершённых задач воркеров.
      </p>
    )
  }

  const W = 640
  const H = 180
  const padL = 34
  const padR = 8
  const padT = 10
  const padB = 20
  const minAt = Math.min(...tps.map((s) => s.at))
  const maxAt = Math.max(...tps.map((s) => s.at))
  const maxTps = Math.max(...tps.map((s) => s.tps), 1)
  const spanAt = Math.max(1, maxAt - minAt)

  const x = (at: number) => padL + ((at - minAt) / spanAt) * (W - padL - padR)
  const y = (v: number) => padT + (1 - v / maxTps) * (H - padT - padB)

  const yTicks = [0, maxTps / 2, maxTps]

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full min-w-[520px]"
          role="img"
          aria-label="График скорости генерации (токены/сек) по эндпоинтам во времени"
        >
          {/* Сетка + подписи оси Y */}
          {yTicks.map((t, i) => (
            <g key={i}>
              <line x1={padL} y1={y(t)} x2={W - padR} y2={y(t)} stroke="var(--color-border)" strokeWidth={1} strokeDasharray="3 3" />
              <text x={padL - 6} y={y(t) + 3} textAnchor="end" className="fill-muted-foreground" style={{ fontSize: 9 }}>
                {Math.round(t)}
              </text>
            </g>
          ))}
          {/* Подписи оси X (начало/конец) */}
          <text x={padL} y={H - 6} textAnchor="start" className="fill-muted-foreground" style={{ fontSize: 9 }}>
            {formatTime(minAt)}
          </text>
          <text x={W - padR} y={H - 6} textAnchor="end" className="fill-muted-foreground" style={{ fontSize: 9 }}>
            {formatTime(maxAt)}
          </text>
          {/* Линии по эндпоинтам */}
          {series.map((s) => {
            if (s.points.length === 1) {
              const p = s.points[0]
              return <circle key={s.key} cx={x(p.at)} cy={y(p.tps)} r={2.5} fill={s.color} />
            }
            const d = s.points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)},${y(p.tps).toFixed(1)}`).join(" ")
            return (
              <g key={s.key}>
                <path d={d} fill="none" stroke={s.color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
                {s.points.map((p, i) => (
                  <circle key={i} cx={x(p.at)} cy={y(p.tps)} r={1.5} fill={s.color} />
                ))}
              </g>
            )
          })}
        </svg>
      </div>
      {/* Легенда */}
      <ul className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Легенда графика">
        {series.map((s) => (
          <li key={s.key} className="flex items-center gap-1.5 text-[11px]">
            <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: s.color }} aria-hidden="true" />
            <span className="font-mono text-muted-foreground">{s.label}</span>
            <span className="tabular-nums font-medium">{s.latest} т/с</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Журнал свитчей (§3.3)
// ---------------------------------------------------------------------------
function SwitchLog({ switches }: { switches: SwitchEntry[] }) {
  if (switches.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Свитчей эндпоинтов пока не было. Здесь появятся все смены модели/ключа/провайдера с причинами.
      </p>
    )
  }
  // Новые сверху.
  const rows = [...switches].reverse()
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Журнал свитчей эндпоинтов">
      {rows.map((e, i) => {
        const meta = REASON_META[e.reason]
        return (
          <li key={`${e.at}-${i}`} className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Badge variant="outline" className={cn("h-5 px-1.5 text-[10px] font-medium", meta.className)}>
                {meta.label}
              </Badge>
              <span className="font-mono text-[11px]">
                {e.from ? endpointLabel(e.from) : "—"}
              </span>
              <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" />
              <span className="font-mono text-[11px] font-medium">{endpointLabel(e.to)}</span>
              <span className="ml-auto tabular-nums text-[10px] text-muted-foreground">{formatTime(e.at)}</span>
            </div>
            <p className="text-[11px] text-muted-foreground">{e.detail}</p>
          </li>
        )
      })}
    </ul>
  )
}

// ---------------------------------------------------------------------------
// Карточка «Скорость и свитчи воркеров»
// ---------------------------------------------------------------------------
export function DelegateStatsCard() {
  const { data, error, isLoading } = useSWR<DelegateStatsPublic>("/api/delegate/stats", fetcher, {
    refreshInterval: 5_000,
  })

  const switches = data?.switches ?? []
  const tps = data?.tps ?? []

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <TrendingUp className="size-4 text-primary" aria-hidden="true" />
          Скорость и свитчи воркеров
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {isLoading && !data && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Загрузка статистики…
          </div>
        )}
        {error && <p className="py-2 text-sm text-destructive">{(error as Error).message}</p>}

        {data && (
          <>
            <section className="flex flex-col gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <TrendingUp className="size-3.5" aria-hidden="true" /> Скорость генерации (токены/сек)
              </h3>
              <TpsChart tps={tps} />
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <GitBranch className="size-3.5" aria-hidden="true" /> Журнал свитчей эндпоинтов
                {switches.length > 0 && (
                  <span className="ml-1 rounded bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                    {switches.length}
                  </span>
                )}
              </h3>
              <div className="max-h-80 overflow-y-auto pr-1">
                <SwitchLog switches={switches} />
              </div>
            </section>
          </>
        )}
      </CardContent>
    </Card>
  )
}
