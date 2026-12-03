"use client"

import { useState } from "react"
import useSWR from "swr"
import { FlaskConical, Loader2, Pause, Play, RotateCcw, Square } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

/** Проекция BenchRunState с сервера (bench-runner.ts). */
interface BenchPairView {
  pair: string
  state: string
  badge?: string | null
  axes?: {
    p: number
    k: number
    r: number
    pDen?: number
    kDen?: number
    rDen?: number
    kRu?: number
    kRuDen?: number
    kEn?: number
    kEnDen?: number
  }
  resumeAt?: number
  deferKind?: "quota" | "infra"
}

interface BenchRunView {
  runId: string
  status: "running" | "paused" | "done" | "cancelled"
  startedAt: number
  finishedAt: number
  progress: {
    pairsTotal: number
    pairsDone: number
    pairsDeferred: number
    currentPair: string
    currentSieve: number
    currentTask: string
  }
  pairs: BenchPairView[]
}

interface BenchResponse {
  run: BenchRunView | null
}

/** Бейджи §4: цвет соответствует смыслу (reference — лучший, dead — мёртвый). */
const BADGE_META: Record<string, { label: string; className: string }> = {
  reference: { label: "reference", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  capable: { label: "capable", className: "bg-sky-500/15 text-sky-600 dark:text-sky-400" },
  basic: { label: "basic", className: "bg-muted text-muted-foreground" },
  weak: { label: "weak", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  dead: { label: "dead", className: "bg-destructive/15 text-destructive" },
}

/** Статусы пар §3а: pending → running → done | quota-deferred | skipped-*. */
const PAIR_STATE_LABEL: Record<string, string> = {
  pending: "в очереди",
  running: "идёт",
  done: "готово",
  "quota-deferred": "квота — отложена",
  "skipped-no-tools": "без tools — пропущена",
  "skipped-dead": "мёртвая — пропущена",
  "skipped-badged": "есть бейдж — пропущена",
}

const SIEVE_LABEL = ["S0 связность", "S1 протокол", "S2 знания", "S3 рассуждение"]

/**
 * Подпись состояния пары. Для отложенных — честная тройная развилка:
 * отсрочка истекла → «ждёт пересдачи» (раннер дойдёт до неё сам, никакой
 * квоты уже нет); infra → «сбой провайдера — отложена»; иначе — квота.
 * Без этого лавина breaker рисовала «квота» на десятках пар полностью
 * рабочего провайдера (9.08.2026).
 */
function pairStateLabel(p: BenchPairView): string {
  if (p.state === "quota-deferred") {
    if ((p.resumeAt ?? 0) <= Date.now()) return "ждёт пересдачи"
    if (p.deferKind === "infra") return "сбой провайдера — отложена"
    return "квота — отложена"
  }
  return PAIR_STATE_LABEL[p.state] ?? p.state
}

/**
 * Оси силы модели. Знаменатели (pDen…) — фактический счёт прогона: UI берёт долю
 * value/den. kRu/kEn — знание, разбитое по языку набора (k = kRu + kEn). Легаси-
 * строки из БД без знаменателей → голое число без шкалы; без kRu/kEn показываем
 * знание одной общей шкалой.
 */
type ChipAxes = {
  p: number
  k: number
  r: number
  pDen?: number
  kDen?: number
  rDen?: number
  kRu?: number
  kRuDen?: number
  kEn?: number
  kEnDen?: number
}

type AxisRow = { key: string; label: string; value: number; den?: number; full: number; hint: string }

/**
 * Строит список осей под конкретный набор. Всего бенч меряет три способности —
 * послушность (P), знание (K) и рассуждение (R); здесь знание дополнительно
 * раскладывается по языку (рус/англ), если данные есть. `full` — каноническая
 * шкала оси (сколько сегментов): послушность 6, знание 6 (по 3 на язык),
 * рассуждение 8; по ней же бенч выставляет бейдж (badgeFromScore).
 */
function axisRows(a: ChipAxes): AxisRow[] {
  const rows: AxisRow[] = [
    {
      key: "p",
      label: "Послушность",
      value: a.p,
      den: a.pDen,
      full: 6,
      hint: "следование формату отчёта и инструкции инструмента (протокол)",
    },
  ]
  // Знание: раздельные шкалы по языку, если прогон их записал; иначе — общая.
  if (a.kRuDen != null || a.kEnDen != null) {
    rows.push({
      key: "kRu",
      label: "Знание рус.",
      value: a.kRu ?? 0,
      den: a.kRuDen,
      full: 3,
      hint: "корректность ответов на русскоязычных задачах",
    })
    rows.push({
      key: "kEn",
      label: "Знание англ.",
      value: a.kEn ?? 0,
      den: a.kEnDen,
      full: 3,
      hint: "корректность ответов на англоязычных задачах",
    })
  } else {
    rows.push({
      key: "k",
      label: "Знания",
      value: a.k,
      den: a.kDen,
      full: 6,
      hint: "фактическая корректность ответов",
    })
  }
  rows.push({
    key: "r",
    label: "Рассуждение",
    value: a.r,
    den: a.rDen,
    full: 8,
    hint: "многошаговые задачи и логика",
  })
  return rows
}

const BADGE_HINT: Record<string, string> = {
  reference: "эталон — уверенно проходит все оси",
  capable: "уверенно решает знания и рассуждение",
  basic: "базовый уровень — простые задачи",
  // Бейдж weak ставится по знанию/рассуждению (badgeFromScore): послушность
  // (протокол) на weak НЕ влияет намеренно — модель может отвечать верно, но
  // ломать формат отчёта, и это не делает её слабой для задач.
  weak: "слаба в знаниях или рассуждении",
  dead: "нерабочая как воркер",
}

/**
 * Порядок бейджей от сильного к слабому (§4). Нужен, чтобы в карточке показать
 * шкалу серьёзности: basic ВЫШЕ weak (частая путаница — weak звучит мягче, но
 * это хуже basic). weak ставится за провал знаний/рассуждения, даже если
 * послушность и знания высоки.
 */
const BADGE_ORDER = ["reference", "capable", "basic", "weak", "dead"] as const

/**
 * Одна ось силы модели: подпись, счёт n/full и сегментная шкала (§4).
 *
 * Три состояния, чтобы «не тестировалось» не выглядело как «завалено 0/8»:
 *  - den > 0 (свежий прогон): реальная доля value/den → сегменты закрашены точно.
 *  - den нет, но value > 0 (легаси): балл уже считался против канонической шкалы,
 *    рисуем value/full как есть.
 *  - den нет и value = 0: ось не запускалась — вердикт бейджа решён раньше (по
 *    знаниям), поэтому показываем «не запускалась» без полосы, а не ложный 0/full
 *    (это НЕ обрыв по лимиту — у таких пар отдельный бейдж «ждёт дотеста»).
 */
function AxisBar({
  label,
  value,
  den,
  full,
  hint,
}: {
  label: string
  value: number
  den?: number
  full: number
  hint: string
}) {
  const hasRealDen = typeof den === "number" && den > 0
  const untested = !hasRealDen && value <= 0
  const effDen = hasRealDen ? (den as number) : full
  const filled = Math.max(0, Math.min(full, Math.round((Math.min(value, effDen) / effDen) * full)))
  return (
    <div
      className="flex flex-col gap-1"
      title={
        untested
          ? `${hint} — ось не запускалась: вердикт бейджа был решён раньше (по знаниям). Это не обрыв по лимиту.`
          : hint
      }
    >
      <div className="flex items-center justify-between gap-3 text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        {untested ? (
          <span className="text-muted-foreground/70" title="ось не запускалась (вердикт решён раньше)">
            не запускалась
          </span>
        ) : (
          <span className="font-mono tabular-nums text-foreground">
            {filled}/{full}
          </span>
        )}
      </div>
      <div
        className={cn(
          "flex gap-0.5 rounded-full border border-border bg-muted/40 p-0.5",
          untested && "opacity-40",
        )}
        aria-hidden
      >
        {Array.from({ length: full }, (_, i) => (
          <span
            key={i}
            className={cn(
              "h-1.5 flex-1 first:rounded-l-full last:rounded-r-full",
              !untested && i < filled ? "bg-primary" : "bg-muted",
            )}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * Чип бейджа бенча с ховер-карточкой «сила модели» (§4). Оси — послушность (P),
 * знание (K, при наличии данных раздельно рус/англ) и рассуждение (R) —
 * показываются сегментными шкалами n/full. Без осей (unrated или легаси-строка)
 * карточка не строится — остаётся простой title, чтобы чип всегда был безопасен.
 */
export function BenchBadgeChip({ badge, axes }: { badge?: string | null; axes?: ChipAxes | null }) {
  if (!badge) return null
  const meta = BADGE_META[badge]
  if (!meta) return null
  const chipClass = cn("rounded px-1 py-0.5 text-[9px] font-medium", meta.className)
  if (!axes) {
    return (
      <span className={chipClass} title="Бейдж бенча (§4)">
        {meta.label}
      </span>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        className={cn(chipClass, "cursor-help border-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-ring")}
      >
        {meta.label}
      </TooltipTrigger>
      <TooltipContent className="w-60 flex-col items-stretch gap-2 bg-popover p-3 text-popover-foreground">
        <span className="text-xs font-medium text-foreground">Сила модели · {meta.label}</span>
        <p className="text-[11px] leading-snug text-muted-foreground">{BADGE_HINT[badge] ?? "бейдж бенча"}</p>
        <div className="flex items-center gap-1 border-t border-border pt-2 text-[9px] text-muted-foreground">
          {BADGE_ORDER.map((b, i) => (
            <span key={b} className="flex items-center gap-1">
              {i > 0 && <span className="opacity-50">›</span>}
              <span className={cn(b === badge ? "font-semibold text-foreground" : "opacity-60")}>{b}</span>
            </span>
          ))}
        </div>
        <div className="flex flex-col gap-2">
          {axisRows(axes).map((a) => (
            <AxisBar key={a.key} label={a.label} value={a.value} den={a.den} full={a.full} hint={a.hint} />
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Панель каскадного бенч-прогона (§3а + §10 шаг 5): пуск/пауза/стоп,
 * прогресс по парам и ситам, итоговые бейджи, галочка benchAutoResume.
 */
export function BenchPanel({
  benchAutoResume,
  onToggleSetting,
}: {
  benchAutoResume: boolean
  onToggleSetting: (key: "benchAutoResume", value: boolean) => Promise<void>
}) {
  const { data, error, mutate } = useSWR<BenchResponse>("/api/delegate/bench", fetcher, {
    refreshInterval: (latest) => (latest?.run?.status === "running" ? 3000 : 15000),
  })
  const [busy, setBusy] = useState(false)
  const [toggling, setToggling] = useState<string | null>(null)
  const run = data?.run ?? null

  const act = async (action: "start" | "pause" | "stop" | "restart") => {
    // Перетестирование сбрасывает весь накопленный прогресс — спрашиваем явно.
    if (action === "restart" && !window.confirm("Перетестировать все пары с нуля? Текущие бейджи будут пересчитаны.")) {
      return
    }
    setBusy(true)
    try {
      const res = await fetch("/api/delegate/bench", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      })
      if (res.ok) await mutate()
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (key: "benchAutoResume", value: boolean) => {
    setToggling(key)
    try {
      await onToggleSetting(key, value)
    } finally {
      setToggling(null)
    }
  }

  const running = run?.status === "running"
  const paused = run?.status === "paused"
  const pct = run && run.progress.pairsTotal > 0 ? Math.round((run.progress.pairsDone / run.progress.pairsTotal) * 100) : 0

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <FlaskConical className="size-4" />
          Бенч моделей
          {running && (
            <Badge variant="default" className="gap-1 text-[10px]">
              <Loader2 className="size-3 animate-spin" />
              идёт
            </Badge>
          )}
          {paused && (
            <Badge variant="secondary" className="text-[10px]">
              пауза
            </Badge>
          )}
          <span className="ml-auto flex items-center gap-1">
            {!running && (
              <Button size="sm" variant="outline" className="h-7 gap-1 bg-transparent" disabled={busy} onClick={() => act("start")}>
                <Play className="size-3" />
                {paused ? "Продолжить" : "Пуск"}
              </Button>
            )}
            {!running && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1 bg-transparent"
                disabled={busy}
                title="Полный перебенч: все пары с нуля, включая уже получившие бейдж"
                onClick={() => act("restart")}
              >
                <RotateCcw className="size-3" />
                Перетестировать
              </Button>
            )}
            {running && (
              <Button size="sm" variant="outline" className="h-7 gap-1 bg-transparent" disabled={busy} onClick={() => act("pause")}>
                <Pause className="size-3" />
                Пауза
              </Button>
            )}
            {(running || paused) && (
              <Button size="sm" variant="outline" className="h-7 gap-1 bg-transparent" disabled={busy} onClick={() => act("stop")}>
                <Square className="size-3" />
                Стоп
              </Button>
            )}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {error && <p className="text-xs text-destructive">{String(error.message ?? error)}</p>}

        {run && (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span className="tabular-nums">
                {run.progress.pairsDone}/{run.progress.pairsTotal} пар
              </span>
              {run.progress.pairsDeferred > 0 && <span>· отложено по квоте: {run.progress.pairsDeferred}</span>}
              {running && run.progress.currentPair && (
                <span className="truncate">
                  · сейчас: <span className="font-mono">{run.progress.currentPair}</span> —{" "}
                  {SIEVE_LABEL[run.progress.currentSieve] ?? `сито ${run.progress.currentSieve}`}
                </span>
              )}
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full rounded bg-primary transition-all" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}

        {run && run.pairs.length > 0 && (
          <div className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
            {run.pairs.map((p) => (
              <div key={p.pair} className="flex items-center gap-2 py-0.5 text-[11px]">
                <span className="min-w-0 flex-1 truncate font-mono">{p.pair}</span>
                <BenchBadgeChip badge={p.badge} axes={p.axes} />
                <span
                  className={cn(
                    "shrink-0 text-[10px]",
                    p.state === "running" ? "text-primary" : "text-muted-foreground",
                  )}
                >
                  {pairStateLabel(p)}
                </span>
              </div>
            ))}
          </div>
        )}

        {!run && !error && (
          <p className="text-xs text-muted-foreground">
            Прогона ещё не было. Пуск прогонит все включённые пары через каскад сит (связность → протокол → знания →
            рассуждение) и присвоит бейджи.
          </p>
        )}

        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="bench-auto-resume" className="text-xs font-normal text-muted-foreground">
              Автодоиспытание пар, отложенных по квоте (§3а)
            </Label>
            <Switch
              id="bench-auto-resume"
              checked={benchAutoResume}
              disabled={toggling === "benchAutoResume"}
              onCheckedChange={(v) => toggle("benchAutoResume", v)}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
