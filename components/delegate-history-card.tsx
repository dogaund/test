"use client"

import { useMemo, useState } from "react"
import { useNow } from "@/hooks/use-now"
import useSWR from "swr"
import { CalendarClock, ChevronLeft, ChevronRight, Database, GitBranch, History, Loader2 } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"


// --- Типы ответов API (read-only проекции БД, ТЗ §4.2) -----------------------
interface HistoryRow {
  bucket: number
  stateKey: string
  poolId: string | null
  providerId: string
  model: string
  tasksOk: number
  tasksFail: number
  tokensIn: number
  tokensOut: number
  genMsSum: number
  ttftMsSum: number
  ttftN: number
  avgTps: number
  avgTtftMs: number
}
interface HistoryResponse {
  granularity: "hour" | "day"
  from: number
  to: number
  rows: HistoryRow[]
  firstDataAt: number | null
}
interface SwitchRow {
  at: number
  taskId: string | null
  poolId: string | null
  reason: string
  cause: string | null
  detail: string | null
  from: { providerId: string; model: string; keyId: string } | null
  to: { providerId: string; model: string; keyId: string } | null
}
interface SwitchesResponse {
  from: number
  to: number
  limit: number
  offset: number
  total: number
  rows: SwitchRow[]
}

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

// --- Периоды (ТЗ §4.3) -------------------------------------------------------
type PeriodId = "today" | "7d" | "30d" | "year"
interface Period {
  id: PeriodId
  label: string
  granularity: "hour" | "day"
  from: (now: number) => number
}
const DAY = 24 * 60 * 60 * 1000
const PERIODS: Period[] = [
  { id: "today", label: "Сегодня", granularity: "hour", from: (now) => Math.floor(now / DAY) * DAY },
  { id: "7d", label: "7 дней", granularity: "hour", from: (now) => now - 7 * DAY },
  { id: "30d", label: "30 дней", granularity: "hour", from: (now) => now - 30 * DAY },
  { id: "year", label: "Год", granularity: "day", from: (now) => now - 365 * DAY },
]

const SWITCH_PAGE = 25

const REASON_LABEL: Record<string, string> = {
  initial: "старт",
  "rate-limit": "429",
  "failover-5xx": "5xx failover",
  "preflight-failed": "предполётная проба",
  reassign: "переназначение",
  "sticky-break": "смена эндпоинта",
  "context-overflow": "не влез контекст",
  explore: "explore",
  speed: "скорость",
  "model-switch": "смена модели",
}

function fmtDate(at: number): string {
  return new Date(at).toLocaleDateString("ru-RU", { day: "2-digit", month: "short", year: "numeric" })
}
function fmtBucket(at: number, granularity: "hour" | "day"): string {
  const d = new Date(at)
  return granularity === "hour"
    ? d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })
}
function fmtDateTime(at: number): string {
  return new Date(at).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
}

// --- Агрегация строк роллапа по бакету (суммируем по всем эндпоинтам) ---------
interface BucketAgg {
  bucket: number
  tokensOut: number
  genMsSum: number
  ttftMsSum: number
  ttftN: number
  tasksOk: number
  tasksFail: number
}
function aggregateByBucket(rows: HistoryRow[]): BucketAgg[] {
  const map = new Map<number, BucketAgg>()
  for (const r of rows) {
    let a = map.get(r.bucket)
    if (!a) {
      a = { bucket: r.bucket, tokensOut: 0, genMsSum: 0, ttftMsSum: 0, ttftN: 0, tasksOk: 0, tasksFail: 0 }
      map.set(r.bucket, a)
    }
    a.tokensOut += r.tokensOut
    a.genMsSum += r.genMsSum
    a.ttftMsSum += r.ttftMsSum
    a.ttftN += r.ttftN
    a.tasksOk += r.tasksOk
    a.tasksFail += r.tasksFail
  }
  return [...map.values()].sort((x, y) => x.bucket - y.bucket)
}

// --- Мини-график: линия (TPS) ------------------------------------------------
function LineChart({
  buckets,
  granularity,
  value,
  unit,
  color,
  label,
}: {
  buckets: BucketAgg[]
  granularity: "hour" | "day"
  value: (b: BucketAgg) => number
  unit: string
  color: string
  label: string
}) {
  const pts = buckets.map((b) => ({ at: b.bucket, v: value(b) }))
  if (pts.length === 0) {
    return <p className="text-xs text-muted-foreground">Нет данных за выбранный период.</p>
  }
  const W = 640
  const H = 160
  const padL = 38
  const padR = 8
  const padT = 10
  const padB = 20
  const minAt = pts[0].at
  const maxAt = pts[pts.length - 1].at
  const maxV = Math.max(...pts.map((p) => p.v), 1)
  const spanAt = Math.max(1, maxAt - minAt)
  const x = (at: number) => padL + ((at - minAt) / spanAt) * (W - padL - padR)
  const y = (v: number) => padT + (1 - v / maxV) * (H - padT - padB)
  const yTicks = [0, maxV / 2, maxV]
  const d =
    pts.length === 1
      ? null
      : pts.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
        <span className="tabular-nums text-[11px] font-medium" style={{ color }}>
          {pts[pts.length - 1].v}
          {unit}
        </span>
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[520px]" role="img" aria-label={label}>
          {yTicks.map((t, i) => (
            <g key={i}>
              <line x1={padL} y1={y(t)} x2={W - padR} y2={y(t)} stroke="var(--color-border)" strokeWidth={1} strokeDasharray="3 3" />
              <text x={padL - 6} y={y(t) + 3} textAnchor="end" className="fill-muted-foreground" style={{ fontSize: 9 }}>
                {Math.round(t)}
              </text>
            </g>
          ))}
          <text x={padL} y={H - 6} textAnchor="start" className="fill-muted-foreground" style={{ fontSize: 9 }}>
            {fmtBucket(minAt, granularity)}
          </text>
          <text x={W - padR} y={H - 6} textAnchor="end" className="fill-muted-foreground" style={{ fontSize: 9 }}>
            {fmtBucket(maxAt, granularity)}
          </text>
          {d ? (
            <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
          ) : (
            <circle cx={x(pts[0].at)} cy={y(pts[0].v)} r={2.5} fill={color} />
          )}
          {d && pts.map((p, i) => <circle key={i} cx={x(p.at)} cy={y(p.v)} r={1.5} fill={color} />)}
        </svg>
      </div>
    </div>
  )
}

// --- Основная карточка -------------------------------------------------------
export function DelegateHistoryCard() {
  const [period, setPeriod] = useState<PeriodId>("7d")
  const [page, setPage] = useState(0)

  // Не `useMemo(() => Date.now())`: мемо обязан быть чистым, а такой вызов даёт
  // разный результат при равных зависимостях (правило react-hooks/purity).
  const now = useNow()
  const active = PERIODS.find((p) => p.id === period)!
  const from = active.from(now)
  const to = now

  const historyKey = `/api/delegate/stats/history?from=${from}&to=${to}&granularity=${active.granularity}`
  const { data: history, error: historyErr, isLoading: historyLoading } = useSWR<HistoryResponse>(historyKey, fetcher, {
    refreshInterval: 30_000,
  })

  const switchesKey = `/api/delegate/stats/switches?from=${from}&to=${to}&limit=${SWITCH_PAGE}&offset=${page * SWITCH_PAGE}`
  const { data: switches, isLoading: switchesLoading } = useSWR<SwitchesResponse>(switchesKey, fetcher, {
    refreshInterval: 30_000,
  })

  const buckets = useMemo(() => aggregateByBucket(history?.rows ?? []), [history])
  const totals = useMemo(() => {
    let ok = 0
    let fail = 0
    let tokensOut = 0
    for (const b of buckets) {
      ok += b.tasksOk
      fail += b.tasksFail
      tokensOut += b.tokensOut
    }
    return { ok, fail, tokensOut, total: ok + fail }
  }, [buckets])

  const totalSwitches = switches?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(totalSwitches / SWITCH_PAGE))

  function selectPeriod(id: PeriodId) {
    setPeriod(id)
    setPage(0)
  }

  return (
    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="size-4 text-primary" aria-hidden="true" />
            История ротации
          </CardTitle>
          {history?.firstDataAt ? (
            <Badge variant="outline" className="gap-1 text-[11px] font-normal text-muted-foreground">
              <Database className="size-3" aria-hidden="true" />
              данные с {fmtDate(history.firstDataAt)}
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Период статистики">
          {PERIODS.map((p) => (
            <Button
              key={p.id}
              type="button"
              size="sm"
              variant={p.id === period ? "default" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => selectPeriod(p.id)}
            >
              {p.label}
            </Button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {historyLoading && !history && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Загрузка истории…
          </div>
        )}
        {historyErr && <p className="py-2 text-sm text-destructive">{(historyErr as Error).message}</p>}

        {history && (
          <>
            {/* Сводка за период */}
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="Задач" value={totals.total.toLocaleString("ru-RU")} />
              <Stat
                label="Успешность"
                value={totals.total > 0 ? `${Math.round((totals.ok / totals.total) * 100)}%` : "—"}
              />
              <Stat label="Токенов сген." value={totals.tokensOut.toLocaleString("ru-RU")} />
              <Stat label="Свитчей" value={totalSwitches.toLocaleString("ru-RU")} />
            </dl>

            <section className="flex flex-col gap-3">
              <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <CalendarClock className="size-3.5" aria-hidden="true" /> Средневзвешенная скорость и успешность
              </h3>
              <LineChart
                buckets={buckets}
                granularity={active.granularity}
                value={(b) => (b.genMsSum > 0 ? Math.round(((b.tokensOut * 1000) / b.genMsSum) * 10) / 10 : 0)}
                unit=" т/с"
                color="var(--color-primary)"
                label="Скорость генерации (токены/сек)"
              />
              <LineChart
                buckets={buckets}
                granularity={active.granularity}
                value={(b) => {
                  const t = b.tasksOk + b.tasksFail
                  return t > 0 ? Math.round((b.tasksOk / t) * 100) : 0
                }}
                unit="%"
                color="var(--color-success)"
                label="Успешность задач (%)"
              />
            </section>

            {/* Журнал свитчей из БД с пагинацией */}
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h3 className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  <GitBranch className="size-3.5" aria-hidden="true" /> Журнал свитчей
                </h3>
                {totalSwitches > 0 && (
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="size-6"
                      disabled={page <= 0}
                      onClick={() => setPage((p) => Math.max(0, p - 1))}
                      aria-label="Предыдущая страница"
                    >
                      <ChevronLeft className="size-3.5" />
                    </Button>
                    <span className="tabular-nums">
                      {page + 1} / {pageCount}
                    </span>
                    <Button
                      type="button"
                      size="icon"
                      variant="outline"
                      className="size-6"
                      disabled={page >= pageCount - 1}
                      onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                      aria-label="Следующая страница"
                    >
                      <ChevronRight className="size-3.5" />
                    </Button>
                  </div>
                )}
              </div>
              {switchesLoading && !switches ? (
                <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" /> Загрузка журнала…
                </div>
              ) : (switches?.rows.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground">За выбранный период свитчей не было.</p>
              ) : (
                <ul className="flex flex-col gap-1.5" aria-label="Журнал свитчей за период">
                  {switches!.rows.map((e, i) => (
                    <li
                      key={`${e.at}-${i}`}
                      className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-medium">
                          {REASON_LABEL[e.reason] ?? e.reason}
                        </Badge>
                        {e.to && (
                          <span className="font-mono text-[11px] font-medium">
                            {e.to.providerId} · {e.to.model}
                          </span>
                        )}
                        <span className="ml-auto tabular-nums text-[10px] text-muted-foreground">{fmtDateTime(e.at)}</span>
                      </div>
                      {e.detail && <p className="text-[11px] text-muted-foreground">{e.detail}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </CardContent>
    </Card>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
      <dt className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="tabular-nums text-sm font-semibold">{value}</dd>
    </div>
  )
}
