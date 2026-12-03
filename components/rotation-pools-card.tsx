"use client"
import { HelpTip } from "./help-tip"

import { useMemo, useState } from "react"
import useSWR from "swr"
import {
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  Gauge,
  Info,
  Eye,
  Layers,
  Loader2,
  Lock,
  Minus,
  Route,
  Search,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { BenchBadgeChip } from "@/components/bench-panel"
import type {
  EndpointCatalogEntry,
  EndpointStatsPublic,
  ProviderHealth,
  RotationPoolPublic,
  RotationStrategy,
} from "@/lib/mcp-hub/delegate/types"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

interface PoolsResponse {
  pools: RotationPoolPublic[]
  catalog: EndpointCatalogEntry[]
}

const STRATEGY_META: Record<RotationStrategy, string> = {
  "adaptive-speed": "adaptive-speed (умная, по токенам/сек)",
  "fastest-tokens": "fastest-tokens (макс. токенов/сек)",
  "least-latency": "least-latency (мин. задержка)",
  failover: "failover (по порядку)",
  "round-robin": "round-robin (по кругу)",
}

const STRATEGY_HINT: Record<RotationStrategy, string> = {
  "adaptive-speed":
    "Сначала эндпоинты калибруются поровну, затем трафик преобладает у быстрейших по токенам/сек; ~exploreRatio вызовов периодически перепроверяют остальных. Учитывает размер контекста.",
  "fastest-tokens": "Всегда выбирается эндпоинт с максимальной измеренной скоростью генерации (токены/сек).",
  "least-latency": "Выбирается эндпоинт с минимальной средней задержкой ответа.",
  failover: "Держимся первого эндпоинта по порядку; переходим к следующему только при деградации/ошибке.",
  "round-robin": "Эндпоинты перебираются по кругу равномерно.",
}

const HEALTH_META: Record<ProviderHealth, { label: string; className: string }> = {
  ok: { label: "ok", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
  "no-key": { label: "нет ключа", className: "bg-muted text-muted-foreground" },
  error: { label: "ошибка", className: "bg-destructive/15 text-destructive" },
  "rate-limited": { label: "rate-limit", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  quota: { label: "квота", className: "bg-destructive/15 text-destructive" },
  // P2/P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2): те же два новых health, что в
  // llm-providers-card.tsx — см. там же комментарий.
  blocked: { label: "заблокирован (регион/сеть)", className: "bg-orange-500/15 text-orange-600 dark:text-orange-400" },
  "provider-busy": { label: "перегружен", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  unknown: { label: "не проверен", className: "bg-muted text-muted-foreground" },
}

/** 128000 → «128K», 1000000 → «1M». */
function formatContext(tokens: number): string {
  if (!tokens || tokens <= 0) return "—"
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

function refKey(providerId: string, model: string, keyId: string): string {
  return `${providerId}\u0000${model}\u0000${keyId}`
}

/** «до 03:00» — локальное время момента (сброс/снятие удержания квоты). */
function formatUntil(epochMs: number): string {
  if (!epochMs || epochMs <= Date.now()) return ""
  return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

/** Относительная задержка до следующей активной пробы: «~45с» / «~3м». */
function formatIn(epochMs: number): string {
  if (!epochMs) return ""
  const ms = epochMs - Date.now()
  if (ms <= 0) return "скоро"
  const s = Math.round(ms / 1000)
  if (s < 90) return `~${s}с`
  return `~${Math.round(s / 60)}м`
}

/** Метки размерностей квоты (TZ-quota §5.2/§5.3). */
const DIM_LABEL: Record<string, string> = { rps: "RPS", rpm: "RPM", tpm: "TPM", rpd: "RPD", "tokens-day": "ток/день", "tokens-week": "ток/нед" }

/** Компактный лимит для узла модели: 30 → «30», 1000000 → «~1M». */
function formatLimit(n: number): string {
  if (n >= 1_000_000) return `~${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 10_000) return `~${Math.round(n / 1_000)}K`
  return `~${n}`
}

/**
 * Минимальный активный короткооконный (rps/rpm/tpm) heldUntil эндпоинта —
 * для бейджа «пауза ~Ns» (§5.2): короткая секундная пауза вместо «квота до завтра».
 */
function minuteHeldUntil(dims: EndpointStatsPublic["quota"]["dims"], now: number): number {
  let m = 0
  for (const d of dims) {
    if (
      (d.dimension === "rps" || d.dimension === "rpm" || d.dimension === "tpm") &&
      d.heldUntil > now &&
      (m === 0 || d.heldUntil < m)
    )
      m = d.heldUntil
  }
  return m
}

/**
 * Профиль лимитов пары провайдер×модель (§5.3): собирается из dims любого ключа
 * модели (лимит общий на пару — P3). Возвращает строку «RPM ~30 · ~1M ток/день
 * (поймано 4×)» или null, если ни одной размерности ещё не поймано.
 */
function modelProfileSummary(
  keyRefs: string[],
  stats: Map<string, EndpointStatsPublic> | undefined,
): string | null {
  if (!stats) return null
  const byDim = new Map<string, { limit: number; hits: number; source: "429" | "headers" | "declared" }>()
  for (const ref of keyRefs) {
    for (const d of stats.get(ref)?.quota.dims ?? []) {
      if (d.limit <= 0) continue
      const cur = byDim.get(d.dimension)
      if (!cur || d.limit > cur.limit) byDim.set(d.dimension, { limit: d.limit, hits: d.hits, source: d.source })
    }
  }
  if (byDim.size === 0) return null
  const order = ["rps", "rpm", "tpm", "rpd", "tokens-day", "tokens-week"]
  const parts: string[] = []
  let totalHits = 0
  let anyHeaders = false
  let anyDeclared = false
  for (const dim of order) {
    const v = byDim.get(dim)
    if (!v) continue
    parts.push(`${DIM_LABEL[dim]} ${formatLimit(v.limit)}`)
    totalHits += v.hits
    if (v.source === "headers") anyHeaders = true
    else if (v.source === "declared") anyDeclared = true
  }
  // Приоритет провенанса — единый порядок declared > headers > 429: вручную > заголовки > обучение.
  const provenance = anyDeclared
    ? "задано вручную"
    : anyHeaders
      ? "из заголовков"
      : totalHits > 0
        ? `поймано ${totalHits}×`
        : `поймано ${totalHits}×`
  return `лимиты: ${parts.join(" · ")} (${provenance})`
}

const STRATEGIES = Object.keys(STRATEGY_META) as RotationStrategy[]

const selectClass =
  "h-8 rounded-md border border-input bg-transparent px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_option]:bg-popover [&_option]:text-popover-foreground"

// ---------------------------------------------------------------------------
// Небольшой чекбокс (в проекте нет ui/checkbox): кнопка с состояниями
// checked / indeterminate / unchecked.
// ---------------------------------------------------------------------------
function TriCheckbox({
  state,
  disabled,
  onToggle,
  label,
}: {
  state: "checked" | "indeterminate" | "unchecked"
  disabled?: boolean
  onToggle: () => void
  label: string
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === "indeterminate" ? "mixed" : state === "checked"}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
        state === "unchecked"
          ? "border-input bg-transparent hover:border-ring"
          : "border-primary bg-primary text-primary-foreground",
        disabled && "opacity-50 cursor-not-allowed",
      )}
    >
      {state === "checked" && <Check className="size-3" />}
      {state === "indeterminate" && <Minus className="size-3" />}
    </button>
  )
}

// ---------------------------------------------------------------------------
// Sticky-тултип с описанием параметра: иконка «i», подсказка не исчезает при
// наведении на саму подсказку (hoverable popup base-ui) — текст можно выделить.
// ---------------------------------------------------------------------------
function InfoTip({ text }: { text: string }) {
  return (
    <TooltipProvider delay={150} closeDelay={200}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="inline-flex shrink-0 text-muted-foreground/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
              aria-label="Что это?"
            />
          }
        >
          <Info className="size-3" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent className="max-w-64 whitespace-pre-line text-left leading-relaxed">{text}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/** Описания параметров пула для sticky-тултипов. */
const PARAM_HINT = {
  sticky:
    "Липкий выбор: в рамках одной задачи воркер держится за уже выбранный эндпоинт и не прыгает между ними без причины (ошибка, деградация). Меньше рассинхрона кэша и стабильнее скорость.",
  explore:
    "Доля «исследовательских» вызовов (0–1) в стратегии adaptive-speed. Например 0.15 = ~15% запросов уходит не на самый быстрый эндпоинт, а на перепроверку остальных, чтобы вовремя заметить, что кто-то стал быстрее.",
  warmup:
    "Сколько успешных вызовов нужно каждому эндпоинту в фазе калибровки, прежде чем стратегия начнёт доверять его замерам скорости и распределять трафик по score.",
  tps: "Вес скорости генерации (токены/сек) в score эндпоинта. Чем выше — тем сильнее выбор склоняется к самым быстрым по выдаче токенов.",
  ttft: "Вес задержки первого токена (time-to-first-token). Чем выше — тем важнее быстрый старт ответа (полезно для интерактивных задач).",
  reliability:
    "Вес надёжности: доля успешных вызовов без ошибок/таймаутов. Чем выше — тем сильнее штрафуются нестабильные эндпоинты.",
  recency:
    "Вес свежести замеров: эндпоинты, которые давно не проверялись, получают бонус, чтобы их метрики не устаревали. Обычно маленький (0.05).",
  autoCompress:
    "На длинных задачах старые сообщения (результаты инструментов) сжимаются в краткую выжимку, чтобы история не переполняла контекстное окно модели.",
  budgetMode:
    "Выкл (burst): дневная/недельная квота тратится свободно — темп сдерживает только минутный пейсер. Вкл (steady): расход выравнивается по окну — к любому моменту израсходовано не больше «лимит × прошедшая доля окна × 1.5», поэтому дневная квота не выгорает за первый час. Задача при обгоне темпа не падает, а ждёт.",
} as const

// ---------------------------------------------------------------------------
// Дерево выбора эндпоинтов: провайдер → модель → ключ.
// selected — множество refKey; onToggleMany переключает набор листьев.
// stats — карта refKey → живые статы (только для существующего пула).
// ---------------------------------------------------------------------------
interface TreeNodeKey {
  keyId: string
  keyLabel: string
  keyPresent: boolean
  contextTokens: number
  ref: string
}
interface TreeNodeModel {
  model: string
  modelLabel: string
  modelEnabled: boolean
  keys: TreeNodeKey[]
}
interface TreeNodeProvider {
  providerId: string
  providerLabel: string
  providerEnabled: boolean
  providerFreeTokens: boolean
  models: TreeNodeModel[]
}

function buildTree(catalog: EndpointCatalogEntry[]): TreeNodeProvider[] {
  const byProvider = new Map<string, TreeNodeProvider>()
  for (const e of catalog) {
    let prov = byProvider.get(e.providerId)
    if (!prov) {
      prov = {
        providerId: e.providerId,
        providerLabel: e.providerLabel,
        providerEnabled: e.providerEnabled,
        providerFreeTokens: e.providerFreeTokens,
        models: [],
      }
      byProvider.set(e.providerId, prov)
    }
    let mod = prov.models.find((m) => m.model === e.model)
    if (!mod) {
      mod = { model: e.model, modelLabel: e.modelLabel, modelEnabled: e.modelEnabled, keys: [] }
      prov.models.push(mod)
    }
    mod.keys.push({
      keyId: e.keyId,
      keyLabel: e.keyLabel,
      keyPresent: e.keyPresent,
      contextTokens: e.contextTokens,
      ref: refKey(e.providerId, e.model, e.keyId),
    })
  }
  return [...byProvider.values()]
}

function EndpointTree({
  catalog,
  selected,
  stats,
  disabled,
  onToggleRefs,
}: {
  catalog: EndpointCatalogEntry[]
  selected: Set<string>
  stats?: Map<string, EndpointStatsPublic>
  disabled?: boolean
  onToggleRefs: (refs: string[], next: boolean) => void
}) {
  const fullTree = useMemo(() => buildTree(catalog), [catalog])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState("")

  // Фильтр дерева (§5 quick action «поиск»): узел остаётся, если совпал провайдер,
  // модель или ключ — совпадение по любому уровню тянет за собой релевантных потомков.
  const tree = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return fullTree
    const out: TreeNodeProvider[] = []
    for (const prov of fullTree) {
      const provHit = prov.providerLabel.toLowerCase().includes(q) || prov.providerId.toLowerCase().includes(q)
      const models: TreeNodeModel[] = []
      for (const mod of prov.models) {
        const modHit = mod.modelLabel.toLowerCase().includes(q) || mod.model.toLowerCase().includes(q)
        if (provHit || modHit) {
          models.push(mod)
          continue
        }
        const keys = mod.keys.filter((k) => k.keyLabel.toLowerCase().includes(q) || k.keyId.toLowerCase().includes(q))
        if (keys.length > 0) models.push({ ...mod, keys })
      }
      if (provHit || models.length > 0) out.push({ ...prov, models })
    }
    return out
  }, [fullTree, query])

  // Наборы refs для быстрых пресетов — считаем по ВИДИМОМУ (отфильтрованному)
  // дереву, чтобы поиск + пресет складывались (напр. «gpt» → «выбрать показанные»).
  const visibleRefs = useMemo(() => tree.flatMap((p) => p.models.flatMap((m) => m.keys.map((k) => k.ref))), [tree])
  const freeRefs = useMemo(
    () => tree.filter((p) => p.providerFreeTokens).flatMap((p) => p.models.flatMap((m) => m.keys.map((k) => k.ref))),
    [tree],
  )
  const enabledRefs = useMemo(
    () =>
      tree
        .filter((p) => p.providerEnabled)
        .flatMap((p) => p.models.filter((m) => m.modelEnabled).flatMap((m) => m.keys.map((k) => k.ref))),
    [tree],
  )
  // «Модель на всех провайдерах»: уникальные имена моделей → все их ключи везде.
  const modelOptions = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const p of tree) {
      for (const m of p.models) {
        const arr = map.get(m.model) ?? []
        for (const k of m.keys) arr.push(k.ref)
        map.set(m.model, arr)
      }
    }
    return [...map.entries()].map(([model, refs]) => ({ model, refs })).sort((a, b) => a.model.localeCompare(b.model))
  }, [tree])

  if (fullTree.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Нет эндпоинтов. Добавьте LLM-воркеры с моделями и ключами в реестре выше.
      </p>
    )
  }

  const toggleCollapse = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const groupState = (refs: string[]): "checked" | "indeterminate" | "unchecked" => {
    const on = refs.filter((r) => selected.has(r)).length
    if (on === 0) return "unchecked"
    if (on === refs.length) return "checked"
    return "indeterminate"
  }

  const disableActions = disabled || visibleRefs.length === 0

  return (
    <div className="flex flex-col gap-2">
      {/* Панель быстрых действий (§5): поиск, пресеты, модель-на-провайдерах */}
      <div className="flex flex-col gap-1.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            disabled={disabled}
            placeholder="Поиск: провайдер, модель или ключ…"
            className="h-8 pl-7 pr-7 text-xs"
            aria-label="Поиск эндпоинтов"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Очистить поиск"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-[11px]"
            disabled={disableActions}
            onClick={() => onToggleRefs(visibleRefs, true)}
          >
            Все ключи{query ? " (показанные)" : ""}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-[11px]"
            disabled={disableActions}
            onClick={() => onToggleRefs(visibleRefs, false)}
          >
            Снять
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-[11px]"
            disabled={disabled || freeRefs.length === 0}
            onClick={() => onToggleRefs(freeRefs, true)}
            title="Выбрать эндпоинты провайдеров с бесплатными токенами"
          >
            Только бесплатные
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2 text-[11px]"
            disabled={disabled || enabledRefs.length === 0}
            onClick={() => onToggleRefs(enabledRefs, true)}
            title="Выбрать только включённые провайдеры и модели"
          >
            Только включённые
          </Button>
          <select
            className={cn(selectClass, "ml-auto max-w-[220px]")}
            disabled={disabled || modelOptions.length === 0}
            value=""
            onChange={(e) => {
              const opt = modelOptions.find((o) => o.model === e.target.value)
              if (opt) onToggleRefs(opt.refs, true)
              e.currentTarget.selectedIndex = 0
            }}
            aria-label="Выбрать модель на всех провайдерах"
          >
            <option value="">+ модель на всех провайдерах…</option>
            {modelOptions.map((o) => (
              <option key={o.model} value={o.model}>
                {o.model} ({o.refs.length})
              </option>
            ))}
          </select>
        </div>
      </div>

      {tree.length === 0 ? (
        <p className="rounded-md border border-border/60 bg-muted/20 p-3 text-xs text-muted-foreground">
          Ничего не найдено по запросу «{query}».
        </p>
      ) : (
        <div className="flex flex-col gap-1 rounded-md border border-border/60 bg-muted/20 p-2">
          {tree.map((prov) => {
        const provRefs = prov.models.flatMap((m) => m.keys.map((k) => k.ref))
        const provState = groupState(provRefs)
        const provCollapsed = collapsed.has(prov.providerId)
        return (
          <div key={prov.providerId} className="flex flex-col">
            <div className="flex items-center gap-1.5 py-0.5">
              <button
                type="button"
                onClick={() => toggleCollapse(prov.providerId)}
                className="text-muted-foreground hover:text-foreground"
                aria-label={provCollapsed ? "Развернуть" : "Свернуть"}
              >
                {provCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
              </button>
              <TriCheckbox
                state={provState}
                disabled={disabled}
                label={`Все эндпоинты ${prov.providerLabel}`}
                onToggle={() => onToggleRefs(provRefs, provState !== "checked")}
              />
              <span className="text-xs font-medium">{prov.providerLabel}</span>
              {!prov.providerEnabled && (
                <Badge variant="outline" className="h-4 px-1 text-[9px]">
                  выкл
                </Badge>
              )}
              <span className="ml-auto text-[10px] text-muted-foreground">
                {provRefs.filter((r) => selected.has(r)).length}/{provRefs.length}
              </span>
            </div>

            {!provCollapsed && (
              <div className="ml-5 flex flex-col gap-0.5 border-l border-border/50 pl-2">
                {prov.models.map((mod) => {
                  const modRefs = mod.keys.map((k) => k.ref)
                  const modState = groupState(modRefs)
                  // §5.3: лимит общий на пару провайдер×модель (P3) — показываем на узле модели.
                  const profile = modelProfileSummary(modRefs, stats)
                  return (
                    <div key={mod.model} className="flex flex-col">
                      <div className="flex items-center gap-1.5 py-0.5">
                        <TriCheckbox
                          state={modState}
                          disabled={disabled}
                          label={`Все ключи модели ${mod.modelLabel}`}
                          onToggle={() => onToggleRefs(modRefs, modState !== "checked")}
                        />
                        <span className="font-mono text-[11px]">{mod.modelLabel}</span>
                        {/* ТЗ бенча §4: бейдж общий для пары провайдер×модель — показываем
                            на узле модели, из статы первого ключа с бейджем. Если пара
                            отложена по лимиту (§3а) — «ждёт дотеста» вместо бейджа, даже при
                            наличии старого: оценка ещё будет пересчитана при дотесте. */}
                        {(() => {
                          const isPending = modRefs.some((r) => stats?.get(r)?.benchPending)
                          if (isPending) {
                            return (
                              <Badge
                                variant="outline"
                                className="h-4 gap-1 border-amber-500/40 bg-amber-500/10 px-1 text-[9px] font-medium text-amber-600 dark:text-amber-400"
                                title="Прогон отложен по лимиту/инфре — модель дотестируется при следующем «Пуске» бенча или автоматически по таймеру"
                              >
                                ждёт дотеста
                              </Badge>
                            )
                          }
                          for (const r of modRefs) {
                            const b = stats?.get(r)?.badge
                            if (b) {
                              const ax = stats?.get(r)?.badgeAxes
                              return <BenchBadgeChip badge={b} axes={ax ?? undefined} />
                            }
                          }
                          return null
                        })()}
                        {!mod.modelEnabled && (
                          <Badge variant="outline" className="h-4 px-1 text-[9px]">
                            выкл
                          </Badge>
                        )}
                        {profile && (
                          <span
                            className="ml-auto rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground"
                            title="Выученный лимит общий для всех ключей пары провайдер×модель (обучение общее, потребление раздельное)"
                          >
                            {profile}
                          </span>
                        )}
                      </div>
                      <div className="ml-5 flex flex-col gap-0.5">
                        {mod.keys.map((k) => {
                          const on = selected.has(k.ref)
                          const st = stats?.get(k.ref)
                          const health = st ? HEALTH_META[st.health] : null
                          return (
                            <div key={k.keyId} className="flex items-center gap-1.5 py-0.5">
                              <TriCheckbox
                                state={on ? "checked" : "unchecked"}
                                disabled={disabled}
                                label={`Эндпоинт ${mod.modelLabel} · ${k.keyLabel}`}
                                onToggle={() => onToggleRefs([k.ref], !on)}
                              />
                              <KeyRoundIcon />
                              <span className="font-mono text-[10px] text-muted-foreground">{k.keyLabel}</span>
                              {!k.keyPresent && (
                                <Badge variant="outline" className="h-4 px-1 text-[9px]">
                                  нет секрета
                                </Badge>
                              )}
                              <span className="text-[9px] text-muted-foreground">· {formatContext(k.contextTokens)}</span>
                              {on && (health || st) && (
                                <span className="ml-auto flex items-center gap-1">
                                  {(() => {
                                    if (!st) return null
                                    const now = Date.now()
                                    const dims = st.quota.dims ?? []
                                    // §5.2: минутная пауза (rpm/tpm) — секунды, жёлтый бейдж «пауза ~Ns».
                                    const mHeld = minuteHeldUntil(dims, now)
                                    if (mHeld > now) {
                                      return (
                                        <span
                                          className="rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium text-amber-600 dark:text-amber-400"
                                          title="Короткий лимит (rps/rpm/tpm) исчерпан — короткая пауза этого ключа"
                                        >
                                          пауза {formatIn(mHeld)}
                                        </span>
                                      )
                                    }
                                    // §5.2: заполненность минуты этого ключа при выученном rpm.
                                    const rpm = dims.find((d) => d.dimension === "rpm" && d.limit > 0)
                                    if (rpm) {
                                      const full = dims
                                        .filter((d) => d.limit > 0)
                                        .map((d) => `${DIM_LABEL[d.dimension]} ${d.used}/${d.limit} (${d.source === "headers" ? "заголовки" : `поймано ${d.hits}×`})`)
                                        .join("\n")
                                      return (
                                        <span
                                          className="rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground"
                                          title={full}
                                        >
                                          rpm {rpm.used}/{rpm.limit}
                                        </span>
                                      )
                                    }
                                    return null
                                  })()}
                                  {st && st.quota.quotaHeldUntil > Date.now() && (
                                    <span
                                      className="rounded bg-destructive/15 px-1 py-0.5 text-[9px] font-medium text-destructive"
                                      title="Эндпоинт удерживается до сброса окна квоты"
                                    >
                                      квота до {formatUntil(st.quota.quotaHeldUntil)}
                                    </span>
                                  )}
                                  {st && st.quota.throttled && st.quota.quotaHeldUntil <= Date.now() && (
                                    <span
                                      className="rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-medium text-amber-600 dark:text-amber-400"
                                      title="Мягкий лимит: скорость упала ниже порога"
                                    >
                                      замедл.{st.quota.throttledTps > 0 ? ` ${st.quota.throttledTps} т/с` : ""}
                                    </span>
                                  )}
                                  {st && st.nextProbeAt > 0 && st.quota.quotaHeldUntil <= Date.now() && (
                                    <span
                                      className="rounded bg-muted px-1 py-0.5 text-[9px] font-medium text-muted-foreground"
                                      title="Следующая активная фоновая проба скорости"
                                    >
                                      проба {formatIn(st.nextProbeAt)}
                                    </span>
                                  )}
                                  {health && (
                                    <span
                                      className={cn("rounded px-1 py-0.5 text-[9px] font-medium", health.className)}
                                      title={st?.healthDetail}
                                    >
                                      {health.label}
                                      {st && st.avgTps > 0 ? ` · ${st.avgTps} т/с` : ""}
                                      {st && st.trafficShare > 0 ? ` · ${Math.round(st.trafficShare * 100)}%` : ""}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function KeyRoundIcon() {
  return <Lock className="size-2.5 text-muted-foreground" aria-hidden="true" />
}

// ---------------------------------------------------------------------------
// Строка пула
// ---------------------------------------------------------------------------
function PoolRow({
  pool,
  catalog,
  onChanged,
}: {
  pool: RotationPoolPublic
  catalog: EndpointCatalogEntry[]
  onChanged: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Роль пула определяет вид карточки: у ROUTER есть тумблер оркестрации,
  // у воркеров его нет (они всегда включены как резервный путь исполнения).
  const isRouter = pool.role === "router"
  const isVision = pool.role === "vision"
  const isSummary = pool.role === "summary"

  // Дерево пула VISION показывает только модели с полноценным зрением: слать
  // скриншот модели без vision бессмысленно, галочка была бы ловушкой.
  const visibleCatalog = useMemo(
    () => (isVision ? catalog.filter((e) => e.vision === "full") : isSummary && pool.freeOnly ? catalog.filter(e=>e.providerFreeTokens) : catalog),
    [catalog, isVision, isSummary, pool.freeOnly],
  )

  const selected = useMemo(
    () => new Set(pool.endpoints.map((e) => refKey(e.providerId, e.model, e.keyId))),
    [pool.endpoints],
  )
  const statsMap = useMemo(
    () => new Map(pool.endpointStats.map((s) => [refKey(s.providerId, s.model, s.keyId), s])),
    [pool.endpointStats],
  )

  async function patch(body: Record<string, unknown>) {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/llm-pools/${encodeURIComponent(pool.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => null)
        throw new Error(b?.error ?? `Ошибка API: ${res.status}`)
      }
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : "не удалось обновить пул")
    } finally {
      setBusy(false)
    }
  }

  function toggleRefs(refs: string[], next: boolean) {
    const set = new Set(selected)
    for (const r of refs) {
      if (next) set.add(r)
      else set.delete(r)
    }
    const endpoints = [...set].map((r) => {
      const [providerId, model, keyId] = r.split("\u0000")
      return { providerId, model, keyId }
    })
    patch({ endpoints })
  }

  return (
    <div className={cn("rounded-lg border border-border/60 bg-card", !pool.enabled && "opacity-60")}>
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-muted-foreground hover:text-foreground"
          aria-label={expanded ? "Свернуть пул" : "Развернуть пул"}
        >
          {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </button>
        {isRouter ? (
          <Route className="size-4 text-primary" aria-hidden="true" />
        ) : isVision ? (
          <Eye className="size-4 text-primary" aria-hidden="true" />
        ) : (
          <Layers className="size-4 text-primary" aria-hidden="true" />
        )}
        {/* Имя не редактируется: пулы системные, их роль задана кодом. */}
        <span className="text-sm font-medium">{pool.name}</span>
        <Badge variant="secondary" className="h-5 gap-1 px-1.5 text-[10px]">
          <Lock className="size-2.5" /> {isRouter ? "оркестраторы" : isVision ? "глаза" : isSummary ? "сводки" : "исполнители"}
        </Badge>
        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
          {pool.strategy}
        </Badge>
        {isRouter && pool.enabled && pool.endpointCount === 0 && (
          <Badge variant="outline" className="h-5 px-1.5 text-[10px] text-amber-600 dark:text-amber-400">
            пусто — работают воркеры
          </Badge>
        )}
        {isVision && pool.enabled && pool.endpointCount === 0 && (
          <Badge variant="outline" className="h-5 px-1.5 text-[10px] text-amber-600 dark:text-amber-400">
            пусто — глаза из пула воркеров
          </Badge>
        )}
        {!pool.enabled && (
          <Badge variant="outline" className="h-5 px-1.5 text-[10px] text-muted-foreground">
            выключен
          </Badge>
        )}
        <span className="ml-auto flex items-center gap-2 text-[11px] text-muted-foreground">
          <span title="Пригодно / всего эндпоинтов">
            {pool.usableCount}/{pool.endpointCount} эндпоинтов
          </span>
          <span title="Минимальный контекст (узкое место)" className="flex items-center gap-0.5">
            <Gauge className="size-3" /> {formatContext(pool.minContextTokens)}
          </span>
        </span>
        {/* Тумблер у обоих пулов: выключить разрешено любой. Когда выключены оба,
            делегирования нет вовсе — Coding Agent просит включить пул, а во
            внешнюю выдачу tools/list инструменты делегирования не попадают. */}
        {busy && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
        <Switch
          checked={pool.enabled}
          disabled={busy}
          onCheckedChange={(v) => patch({ enabled: v })}
          aria-label={
            isSummary ? (pool.enabled ? "Выключить SUMMARY" : "Включить SUMMARY") : isRouter
              ? pool.enabled
                ? "Выключить оркестрацию"
                : "Включить оркестрацию"
              : isVision
                ? pool.enabled
                  ? "Выключить пул VISION"
                  : "Включить пул VISION"
                : pool.enabled
                  ? "Выключить пул воркеров"
                  : "Включить пул воркеров"
          }
          title={
            isSummary ? "Отдельный пул сводок; без перехода на рабочие модели" : isRouter
              ? pool.enabled
                ? "Оркестрация включена: запросы идут через роутер, он раздаёт подзадачи воркерам"
                : "Оркестрация выключена: запросы идут напрямую к воркерам"
              : isVision
                ? pool.enabled
                  ? "Пул VISION включён: скриншоты распознают отмеченные здесь модели"
                  : "Пул VISION выключен: «глазами» служат vision-модели пула воркеров"
                : pool.enabled
                  ? "Воркеры включены: они исполняют задачи делегирования"
                  : "Воркеры выключены: задачи исполнять некому, если не включён ROUTER"
          }
        />
      </div>

      {expanded && (
        <div className="border-t border-border/60 px-3 py-3 flex flex-col gap-3">
          {error && <p className="text-xs text-destructive">{error}</p>}

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">Стратегия</span>
              <select
                value={pool.strategy}
                disabled={busy}
                onChange={(e) => patch({ strategy: e.target.value as RotationStrategy })}
                className={selectClass}
              >
                {STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {STRATEGY_META[s]}
                  </option>
                ))}
              </select>
            </label>

            {pool.strategy === "adaptive-speed" && (
              <label className="flex items-center gap-1.5 text-xs">
                <span className="flex items-center gap-1 text-muted-foreground">
                  explore <InfoTip text={PARAM_HINT.explore} />
                </span>
                <Input
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  defaultValue={pool.exploreRatio}
                  disabled={busy}
                  onBlur={(e) => {
                    const v = Number.parseFloat(e.target.value)
                    if (!Number.isNaN(v) && v !== pool.exploreRatio) patch({ exploreRatio: v })
                  }}
                  className="h-8 w-20 text-xs"
                />
              </label>
            )}

            <label className="flex items-center gap-1.5 text-xs">
              <span className="flex items-center gap-1 text-muted-foreground">
                warmup <InfoTip text={PARAM_HINT.warmup} />
              </span>
              <Input
                type="number"
                min={1}
                max={50}
                step={1}
                defaultValue={pool.warmupSuccesses}
                disabled={busy}
                onBlur={(e) => {
                  const v = Number.parseInt(e.target.value, 10)
                  if (!Number.isNaN(v) && v !== pool.warmupSuccesses) patch({ warmupSuccesses: v })
                }}
                className="h-8 w-16 text-xs"
              />
            </label>

            <span className="ml-auto flex items-center gap-1.5 text-xs">
              <label className="flex cursor-pointer items-center gap-1.5">
                <Switch checked={pool.sticky} disabled={busy} onCheckedChange={(v) => patch({ sticky: v })} aria-label="Sticky" />
                sticky
              </label>
              <InfoTip text={PARAM_HINT.sticky} />
            </span>
          </div>

          {/* §1.6: конфигурируемые веса score-функции adaptive-speed (нормируются к сумме 1). */}
          {pool.strategy === "adaptive-speed" && (
            <div className="flex flex-wrap items-center gap-3 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2">
              <span className="text-[11px] font-medium text-muted-foreground" title="Веса компонентов score эндпоинта (§1.6). Перед применением нормируются к сумме 1; пустые/битые значения — дефолт 0.6/0.2/0.15/0.05.">
                Веса score
              </span>
              {(
                [
                  ["tps", "TPS", pool.scoreWeights?.tps ?? 0.6, PARAM_HINT.tps],
                  ["ttft", "TTFT", pool.scoreWeights?.ttft ?? 0.2, PARAM_HINT.ttft],
                  ["reliability", "надёжн.", pool.scoreWeights?.reliability ?? 0.15, PARAM_HINT.reliability],
                  ["recency", "свежесть", pool.scoreWeights?.recency ?? 0.05, PARAM_HINT.recency],
                ] as const
              ).map(([key, label, value, hint]) => (
                <label key={key} className="flex items-center gap-1 text-[11px]">
                  <span className="flex items-center gap-1 text-muted-foreground">
                    {label} <InfoTip text={hint} />
                  </span>
                  <Input
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    defaultValue={value}
                    disabled={busy}
                    onBlur={(e) => {
                      const v = Number.parseFloat(e.target.value)
                      if (Number.isNaN(v) || v < 0 || v === value) return
                      patch({
                        scoreWeights: {
                          tps: pool.scoreWeights?.tps ?? 0.6,
                          ttft: pool.scoreWeights?.ttft ?? 0.2,
                          reliability: pool.scoreWeights?.reliability ?? 0.15,
                          recency: pool.scoreWeights?.recency ?? 0.05,
                          [key]: v,
                        },
                      })
                    }}
                    className="h-7 w-16 text-[11px]"
                  />
                </label>
              ))}
            </div>
          )}

          <p className="text-[10px] leading-relaxed text-muted-foreground">{STRATEGY_HINT[pool.strategy]}</p>

          {/* §4 Обработка контекста: компактная строка с sticky-тултипом */}
          <div className="flex items-center gap-1.5 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5">
              <Switch
                checked={pool.autoCompressHistory}
                disabled={busy}
                onCheckedChange={(v) => patch({ autoCompressHistory: v })}
                aria-label="Авто-компрессия истории"
              />
              Авто-компрессия истории
            </label>
            <InfoTip text={PARAM_HINT.autoCompress} />
          </div>

          {/* 2.1: режим расходования календарного бюджета окна (burst/steady). */}
          <div className="flex items-center gap-1.5 text-xs">
            <label className="flex cursor-pointer items-center gap-1.5">
              <Switch
                checked={pool.budgetMode === "steady"}
                disabled={busy}
                onCheckedChange={(v) => patch({ budgetMode: v ? "steady" : "burst" })}
                aria-label="Ровный расход квоты"
              />
              Ровный расход квоты (steady)
            </label>
            <InfoTip text={PARAM_HINT.budgetMode} />
          </div>

          <section className="flex flex-col gap-1.5">
            <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Эндпоинты пула
            </h4>
            {isVision && visibleCatalog.length === 0 && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                Среди эндпоинтов реестра нет моделей с полноценным зрением (vision: full) — отметить нечего.
              </p>
            )}
            <EndpointTree
              catalog={visibleCatalog}
              selected={selected}
              stats={statsMap}
              disabled={busy}
              onToggleRefs={toggleRefs}
            />
          </section>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Карточка «Пулы моделей»: ROUTER (оркестраторы) + LLM воркеры (исполнители)
// ---------------------------------------------------------------------------
export function RotationPoolsCard() {
  const { data, error, isLoading, mutate } = useSWR<PoolsResponse>("/api/llm-pools", fetcher, {
    refreshInterval: 5_000,
  })

  const pools = data?.pools ?? []
  const catalog = data?.catalog ?? []
  const workers = pools.filter((p) => p.role === "workers")
  const routers = pools.filter((p) => p.role === "router")
  const visions = pools.filter((p) => p.role === "vision")
  const routerActive = routers.some((p) => p.enabled && p.usableCount > 0)
  const visionActive = visions.some((p) => p.enabled && p.endpointCount > 0)

  return (
    <Card>
      <CardHeader className="space-y-0">
        <CardTitle className="flex items-center gap-2 text-base">
          <Boxes className="size-4 text-primary" aria-hidden="true" />
          Пулы моделей
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {isLoading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Загрузка пулов…
          </div>
        )}
        {error && <p className="py-4 text-sm text-destructive">{(error as Error).message}</p>}

        {!isLoading && !error && (
          <>
            {/* Выключены оба пула — делегирования нет вовсе. Состояние законное,
                но неочевидное, поэтому называем последствия прямо: иначе отказ
                агента и пропавшие инструменты в MCP выглядели бы поломкой. */}
            {/* Пул VISION в проверке не участвует: он «глаза», а не исполнитель —
                включённый VISION при выключенных ROUTER и воркерах ничего не исполняет. */}
            {pools.length > 0 && pools.filter((p) => (p.role === "workers" || p.role === "router")).every((p) => !p.enabled) && (
              <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-700 dark:text-amber-400">
                Все пулы выключены: делегирование недоступно. Coding Agent ответит просьбой включить пул, а по MCP/API
                инструменты делегирования не публикуются — остаётся обычная работа инструментами.
              </p>
            )}
            {/* Порядок секций отражает поток запроса: сначала оркестратор,
                затем исполнители, к которым он обращается. */}
            <section className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium">ROUTER</h3>
                <Badge
                  variant="outline"
                  className={cn(
                    "h-5 px-1.5 text-[10px]",
                    routerActive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
                  )}
                >
                  {routerActive ? "оркестрация включена" : "прямая работа воркеров"}
                </Badge>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {routerActive
                  ? "Запросы получает модель-оркестратор: она сама работает инструментами и раздаёт подзадачи воркерам."
                  : "Пока пул выключен или пуст, запросы идут напрямую к воркерам. Отметьте модели и включите тумблер, чтобы задачи проходили через оркестратора."}
              </p>
              {routers.map((pool) => (
                <PoolRow key={pool.id} pool={pool} catalog={catalog} onChanged={() => mutate()} />
              ))}
            </section>

            <section className="flex flex-col gap-2">
              <h3 className="inline-flex items-center gap-1 text-sm font-medium">LLM воркеры<HelpTip>
                Исполнители: делают работу инструментами. Внутри пула эндпоинты выбираются по стратегии с учётом
                скорости, ошибок и размера контекста. Эти же настройки применяются к пулу ROUTER.
              </HelpTip></h3>
              
              {workers.map((pool) => (
                <PoolRow key={pool.id} pool={pool} catalog={catalog} onChanged={() => mutate()} />
              ))}
            </section>

            <section id="summary-pool" className="flex flex-col gap-2">
              <h3 className="inline-flex items-center gap-1 text-sm font-medium">SUMMARY · Модели сводки<HelpTip>Только подготовка структурированных сводок. Собственная ротация; квоты ключей общие с рабочими моделями. Пустой пул не переключается на другие модели. В стратегии failover приоритет задаётся порядком выбранных эндпоинтов.</HelpTip></h3>
              
              {pools.filter(p=>p.role==="summary").map(pool=><div key={pool.id}>
                <PoolRow pool={pool} catalog={catalog} onChanged={()=>mutate()}/>
                <SummaryPoolControls pool={pool} onChanged={()=>mutate()}/>
              </div>)}
            </section>
            {/* VISION — «глаза»: не исполняет задачи, а распознаёт скриншоты
                для рабочих моделей без зрения. Секция последняя: она
                вспомогательная по отношению к потоку запроса. */}
            <section className="flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium">VISION</h3>
                <Badge
                  variant="outline"
                  className={cn(
                    "h-5 px-1.5 text-[10px]",
                    visionActive ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
                  )}
                >
                  {visionActive ? "выделенные глаза" : "глаза из пула воркеров"}
                </Badge>
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {visionActive
                  ? "Скриншоты из результатов инструментов распознают отмеченные здесь модели — для рабочих моделей без собственного зрения."
                  : "Пока пул выключен или пуст, скриншоты распознают vision-модели пула воркеров. Отметьте модели, чтобы «глазами» служили строго они."}
              </p>
              {visions.map((pool) => (
                <PoolRow key={pool.id} pool={pool} catalog={catalog} onChanged={() => mutate()} />
              ))}
            </section>
          </>
        )}
      </CardContent>
    </Card>
  )
}

function SummaryPoolControls({pool,onChanged}:{pool:RotationPoolPublic;onChanged:()=>unknown}) {
  const [busy,setBusy]=useState(false),[result,setResult]=useState("")
  async function move(index:number,delta:number) {
    const endpoints=[...pool.endpoints],target=index+delta
    if(target<0||target>=endpoints.length)return
    ;[endpoints[index],endpoints[target]]=[endpoints[target],endpoints[index]]
    setBusy(true)
    try {const response=await fetch(`/api/llm-pools/${pool.id}`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({endpoints})});const body=await response.json();if(!response.ok)throw new Error(body.error);onChanged()}catch(error){setResult(String(error))}finally{setBusy(false)}
  }
  async function act(test:boolean,freeOnly?:boolean) {
    setBusy(true)
    try {
      const response=await fetch(test?"/api/agent/token-economy/probe":`/api/llm-pools/${pool.id}`,{method:test?"POST":"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify(test?{}:{freeOnly})})
      const body=await response.json();if(!response.ok)throw new Error(body.error)
      if(test)setResult(`${body.model}: ${body.text}\nВход: ${body.inputTokens}; выход: ${body.outputTokens}`)
      onChanged()
    }catch(error){setResult(String(error))}finally{setBusy(false)}
  }
  return <div className="space-y-2 p-2 text-xs">
    <p>{!pool.enabled?"Выключен":!pool.endpointCount?"Не настроен":pool.usableCount?"Готов":"Ожидает квоту или доступные модели"}</p>
    {pool.endpoints.length>0&&<details><summary>Приоритет моделей для failover</summary>{pool.endpoints.map((entry,index)=><div key={`${entry.providerId}/${entry.model}/${entry.keyId}`} className="my-1 flex items-center gap-2"><span className="min-w-0 flex-1 break-all">{index+1}. {entry.providerId}/{entry.model} · {entry.keyId}</span><button type="button" disabled={busy||index===0} aria-label="Повысить приоритет" onClick={()=>void move(index,-1)}>↑</button><button type="button" disabled={busy||index===pool.endpoints.length-1} aria-label="Понизить приоритет" onClick={()=>void move(index,1)}>↓</button></div>)}</details>}
    <label className="flex gap-2"><input type="checkbox" checked={pool.freeOnly===true} disabled={busy} onChange={e=>void act(false,e.target.checked)}/>Только помеченные как бесплатные (по конфигурации провайдера)</label>
    <button type="button" className="rounded border p-2" disabled={busy||!pool.enabled||!pool.endpointCount} onClick={()=>void act(true)}>Проверить сводку · расходует токены</button>
    {result&&<pre className="max-h-64 overflow-auto whitespace-pre-wrap" role="status">{result}</pre>}
  </div>
}
