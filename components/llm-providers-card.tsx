"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { useNow } from "@/hooks/use-now"
import useSWR, { useSWRConfig } from "swr"
import { AlertTriangle, BadgeCheck, Bot, Check, ChevronDown, Coins, Eye, EyeOff, Layers, Gauge, KeyRound, Loader2, Pencil, Plus, Radio, ShieldAlert, Sparkles, Trash2, TrendingDown, UnlockKeyhole, Wrench, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { TooltipProvider } from "@/components/ui/tooltip"
import { BenchBadgeChip } from "@/components/bench-panel"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import type {
  ModelDiscoveryResult,
  ModelHealth,
  ProviderHealth,
  QuotaStats,
  ProviderKeyPublic,
  ProviderModel,
  ProviderProtocol,
  ProviderPublic,
  QuotaDimension,
  QuotaDimStatsPublic,
  RotationStrategy,
  ToolCallingMode,
  VisionCapability,
} from "@/lib/mcp-hub/delegate/types"
import { REQUEST_TIMEOUT_DEFAULT_MS } from "@/lib/mcp-hub/delegate/types"
import { WebProviderConnect } from "@/components/web-provider-connect"
import { ProviderCapabilitiesPanel } from "@/components/provider-capabilities-panel"
import type { ReasoningOption, RegistryHit } from "@/lib/mcp-hub/delegate/models-registry"
import type { SpeedSampleRow } from "@/lib/mcp-hub/delegate/persistence"
import { resolveEffective, SOURCE_PRIORITY } from "@/lib/mcp-hub/delegate/limits"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

/**
 * Паспорт модели из реестра models.dev (тот же lookup, что применяет
 * нормализация конфига) — для автозаполнения полей при добавлении модели.
 * Ошибки глотаем: автозаполнение — best-effort, поля остаются пустыми.
 */
async function lookupRegistry(providerId: string, modelId: string): Promise<RegistryHit | null> {
  try {
    const res = await fetch(
      `/api/models-registry/lookup?provider=${encodeURIComponent(providerId)}&model=${encodeURIComponent(modelId)}`,
    )
    if (!res.ok) return null
    return ((await res.json()) as { hit: RegistryHit | null }).hit
  } catch {
    return null
  }
}

interface ProvidersResponse {
  providers: ProviderPublic[]
  proxyEnabled: boolean
  defaults: { maxIterations: number; maxRetries: number; taskTimeoutMs: number; maxPoolConcurrency: number }
}

/**
 * Значения по умолчанию полей формы. Показываются как placeholder (НЕ value);
 * если поле оставлено пустым — подставляются при сохранении.
 */
const FIELD_DEFAULTS = {
  baseUrl: "http://localhost:1234/v1",
  contextTokens: 200_000,
  maxOutputTokens: 4_096,
  // Д28: канонический дефолт из общего модуля, а не локальная копия. Раньше тут
  // стояло 1_000 — это МИНИМУМ валидатора, а не дефолт: форма подставляла его в
  // конфиг, и запросы обрывались через 1 с (`request-timeout`), хотя провайдер
  // отвечает за сотни миллисекунд и дольше.
  requestTimeoutMs: REQUEST_TIMEOUT_DEFAULT_MS,
  maxConcurrent: 2,
  rpm: 30,
} as const

let draftSeq = 0
const nextUid = () => `d${Date.now().toString(36)}${(draftSeq++).toString(36)}`

/** Черновик API-ключа: оператор вводит сам секрет напрямую. */
interface DraftKey {
  /** Стабильный id (сохраняется как keys[].id → probe по keyId). */
  id: string
  /** Сырой API-ключ (сам секрет). */
  value: string
}

/**
 * Н8: размерности объявленных лимитов, редактируемые в карточке модели.
 * Порядок = порядок полей в форме.
 */
const DECLARED_DIMS: ReadonlyArray<{ dim: QuotaDimension; label: string }> = [
  { dim: "rps", label: "RPS" },
  { dim: "rpm", label: "RPM" },
  { dim: "tpm", label: "TPM" },
  // Н3 п.5: часовое/недельное окна запросов ведутся ротацией, поэтому оператор
  // должен иметь возможность объявить их лимиты заранее (засев профиля).
  { dim: "rph", label: "RPH" },
  { dim: "rpd", label: "RPD" },
  { dim: "rpw", label: "RPW" },
  { dim: "tokens-day", label: "ток/день" },
  { dim: "tokens-week", label: "ток/нед" },
]

type DeclaredLimitsDraft = Partial<Record<QuotaDimension, string>>

/** Черновик модели: собственные способности и лимиты (per-model). */
interface DraftModel {
  uid: string
  id: string
  vision: VisionCapability
  contextTokens: string
  maxOutputTokens: string
  requestTimeoutMs: string
  /**
   * Н8: известные оператору лимиты (строки полей формы; пустые → не заданы).
   * Д34: единственное место, где задаются лимиты модели, включая минутный. Раньше
   * рядом жило отдельное поле `rpm`, и один и тот же лимит редактировался двумя
   * полями формы, расходившимися при правке одного из них.
   */
  declaredLimits: DeclaredLimitsDraft
  /**
   * Выбранная глубина размышления. В черновике всегда строка (как остальные
   * поля формы): для budget_tokens парсится в число при отправке, пустая строка
   * означает «по умолчанию провайдера».
   */
  reasoningEffort: string
  /**
   * Автопараметр из реестра: чем у этой модели можно управлять. Не редактируется,
   * носится через форму только чтобы отрисовать правильный контрол. Пусто —
   * управления нет, контрол не показываем.
   */
  reasoningOptions?: ReasoningOption[]
  /**
   * «Свежий» черновик — создан кнопкой добавления, а не загружен из конфига.
   * Только у таких автозаполнение из реестра меняет vision: у загруженных
   * значение пришло из конфига и приоритетнее реестра.
   */
  fresh?: boolean
  /** Оператор выбрал vision вручную — автозаполнение его больше не трогает. */
  visionTouched?: boolean
}

/** Н8: ProviderModel.declaredLimits → строки формы. */
function declaredToDraft(dl: ProviderModel["declaredLimits"]): DeclaredLimitsDraft {
  const out: DeclaredLimitsDraft = {}
  if (dl) for (const { dim } of DECLARED_DIMS) if (dl[dim] != null) out[dim] = String(dl[dim])
  return out
}

/**
 * Н8: строки формы → ProviderModel.declaredLimits.
 * Пустое поле → ось не задана (undefined). Явный 0 → безлимит (сохраняем как 0,
 * rotation заморозит обучение по оси). Отрицательные/нечисловые игнорируем.
 */
function draftToDeclared(d: DeclaredLimitsDraft | undefined): ProviderModel["declaredLimits"] | undefined {
  if (!d) return undefined
  const out: NonNullable<ProviderModel["declaredLimits"]> = {}
  let any = false
  for (const { dim } of DECLARED_DIMS) {
    const raw = (d[dim] ?? "").trim()
    if (raw === "") continue
    const n = Number.parseInt(raw, 10)
    if (Number.isFinite(n) && n >= 0) {
      out[dim] = n
      any = true
    }
  }
  return any ? out : undefined
}

/**
 * Подписи уровней размышления. Набор уровней задаёт РЕЕСТР (у каждой модели
 * свой), здесь только перевод известных значений; неизвестный уровень
 * показывается как есть — так новый уровень в models.dev не превратится в пустой
 * пункт.
 */
const EFFORT_LABELS: Record<string, string> = {
  none: "без размышления",
  minimal: "минимальное",
  low: "низкое",
  medium: "среднее",
  high: "высокое",
  xhigh: "очень высокое",
  max: "максимальное",
}

const effortLabel = (value: string): string => EFFORT_LABELS[value] ?? value

/**
 * Строка формы → значение для конфига. Для budget_tokens нужно ЧИСЛО (бюджет
 * токенов), для effort/toggle — строка. Пустая строка и мусор → undefined
 * («по умолчанию провайдера, ничего не отправляем»).
 */
function draftToEffort(raw: string, options: ReasoningOption[] | undefined): string | number | undefined {
  const value = raw.trim()
  if (!value || !options?.length) return undefined
  if (reasoningKind(options)?.type === "budget_tokens") {
    const n = Number.parseInt(value, 10)
    return Number.isFinite(n) ? n : undefined
  }
  return value
}

/** Первая опция каждого вида — на большем нам в UI ничего не нужно. */
function reasoningKind(options: ReasoningOption[] | undefined): ReasoningOption | undefined {
  return options?.[0]
}

/** Человекочитаемая сводка выбора для свёрнутой строки модели. */
function effortSummary(value: string, kind: ReasoningOption | undefined): string | null {
  if (!value || !kind) return null
  if (kind.type === "toggle") return value === "on" ? "думает" : "без размышления"
  if (kind.type === "budget_tokens") return `бюджет ${value}`
  return `думает: ${effortLabel(value)}`
}

/**
 * Форма провайдера. Ключи и модели — управляемые списки: у каждой модели свои
 * настройки, у каждого ключа/модели — своя кнопка «Проверить подключение».
 */
interface ProviderForm {
  id: string
  label: string
  protocol: ProviderProtocol
  baseUrl: string
  toolCalling: ToolCallingMode
  freeTokens: boolean
  useProxy: boolean
  /** Настройки фоновых проб (round-trip: диалог их не меняет, но сохраняет). */
  probes: { enabled: boolean; intervalMinutes: number; preflightEnabled: boolean; preflightFreshnessMinutes: number }
  rotation: RotationStrategy
  maxConcurrent: string
  declaredLimits: DeclaredLimitsDraft
  keys: DraftKey[]
  models: DraftModel[]
}

/** Состояние проверки подключения одного элемента (ключа/модели). */
interface TestState {
  status: "testing" | "ok" | "error"
  message?: string
}

const makeDraftKey = (value = ""): DraftKey => ({ id: `k${nextUid()}`, value })
const makeDraftModel = (): DraftModel => ({
  uid: nextUid(),
  id: "",
  vision: "none",
  contextTokens: "",
  maxOutputTokens: "",
  requestTimeoutMs: "",
  declaredLimits: {},
  reasoningEffort: "",
  fresh: true,
})

const EMPTY_FORM: ProviderForm = {
  id: "",
  label: "",
  protocol: "openai",
  baseUrl: "",
  toolCalling: "native",
  freeTokens: true,
  useProxy: true,
  probes: { enabled: true, intervalMinutes: 60, preflightEnabled: false, preflightFreshnessMinutes: 60 },
  rotation: "adaptive-speed",
  maxConcurrent: "",
  declaredLimits: {},
  keys: [makeDraftKey()],
  models: [],
}

/** Клиентская проверка localhost baseUrl (провайдер без ключа). */
function isLocalUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname
    return host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1"
  } catch {
    return false
  }
}

/** Число из строки поля, иначе значение по умолчанию (пустое поле → дефолт). */
function numOrDefault(value: string, fallback: number): number {
  const trimmed = value.trim()
  if (!trimmed) return fallback
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

const HEALTH_META: Record<ProviderHealth, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  ok: { label: "ok", variant: "default" },
  "no-key": { label: "нет ключей", variant: "outline" },
  error: { label: "ошибка", variant: "destructive" },
  "rate-limited": { label: "rate-limit", variant: "destructive" },
  quota: { label: "квота", variant: "destructive" },
  // P2 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2): 403 с не-JSON телом (геоблок/Cloudflare) —
  // отдельно от "нет ключей", чтобы не отправлять оператора искать проблему в ключах.
  blocked: { label: "заблокирован (регион/сеть)", variant: "destructive" },
  // P5 (§5.2 P5): 429 "service overload" — временная перегрузка провайдера, не лимит
  // аккаунта; экспоненциальный backoff, а не ожидание квотного окна.
  "provider-busy": { label: "перегружен", variant: "destructive" },
  unknown: { label: "не проверен", variant: "secondary" },
}

const VISION_META: Record<VisionCapability, { label: string; className: string }> = {
  none: { label: "vision: нет", className: "bg-muted text-muted-foreground" },
  weak: { label: "vision: слабое", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" },
  full: { label: "vision: полное", className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" },
}

const PROTOCOL_LABEL: Record<ProviderProtocol, string> = {
  openai: "OpenAI (/v1/chat/completions)",
  anthropic: "Anthropic (/v1/messages)",
}

/** Компактное представление размера контекста: 128000 → «128K», 1000000 → «1M». */
function formatContext(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

/** Одна модель из результата обнаружения (§2.6): id + необязательный «паспорт». */
type DiscoveredItem = ModelDiscoveryResult["models"][number]

/** Ответ /discover-limits: лимиты по каждой модели из API и/или заголовков. */
type LimitDiscoveryResult = {
  ok: boolean
  apiPerModel?: Record<string, Partial<Record<QuotaDimension, number>>>
  headerPerModel?: Record<string, Partial<Record<QuotaDimension, { limit?: number }>>>
}

/**
 * Каскад источников (Дет.4): объединяет текущий черновик лимитов модели с
 * обнаруженными значениями. Три инварианта:
 *   1. ручной ввод (непустое поле) НИКОГДА не затирается;
 *   2. API точнее заголовков — fromApi имеет приоритет над fromHdr;
 *   3. пустой ответ ничего не меняет (повторный прогон безопасен).
 */
export function mergeDeclaredLimits(
  current: DeclaredLimitsDraft,
  fromApi?: Partial<Record<QuotaDimension, number>>,
  fromHdr?: Partial<Record<QuotaDimension, { limit?: number }>>,
): DeclaredLimitsDraft {
  if (!fromApi && !fromHdr) return current
  const next: DeclaredLimitsDraft = { ...current }
  for (const { dim } of DECLARED_DIMS) {
    if (next[dim]?.trim()) continue
    const val = fromApi?.[dim] ?? fromHdr?.[dim]?.limit
    if (val != null) next[dim] = String(val)
  }
  return next
}

/**
 * Vision-способность из «паспорта» /models (§2.6 п.1). Стандартный список
 * моделей отдаёт лишь булев признак vision, поэтому true → «полное», иначе
 * оставляем «нет» (оператор при желании уточнит на «слабое»).
 */
function visionFromFeatures(features?: DiscoveredItem["features"]): VisionCapability {
  return features?.vision ? "full" : "none"
}

/**
 * Подсказки к обнаруженной модели: что удалось снять из «паспорта» /models
 * (§2.6 п.1) — размер контекста, лимит вывода, поддержка vision. Показываются
 * приглушённо в чипе, чтобы оператор видел, какие поля подставятся сами.
 */
function DiscoveredHints({ m }: { m: DiscoveredItem }) {
  const ctx = formatContext(m.contextTokens)
  const out = formatContext(m.maxOutputTokens)
  return (
    <span className="text-muted-foreground">
      {ctx && <> · {ctx}</>}
      {out && <> · out {out}</>}
      {m.features?.vision && <> · vision</>}
    </span>
  )
}

/** Как formatContext, но всегда возвращает строку (0 → «0»). Для счётчиков токенов. */
function formatTokens(tokens: number): string {
  if (!tokens || tokens <= 0) return "0"
  return formatContext(tokens) ?? String(tokens)
}

/** «до 03:00» — локальное время момента сброса/снятия удержания. */
function formatUntil(epochMs: number): string {
  if (!epochMs || epochMs <= Date.now()) return ""
  return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

/** «до 03:00:12» — включает секунды (для минутных rpm/tpm удержаний). */
function formatUntilSec(epochMs: number): string {
  if (!epochMs || epochMs <= Date.now()) return ""
  return new Date(epochMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
}

/** Человекочитаемая метка размерности квоты (§5.1). */
const DIM_LABEL: Record<string, string> = {
  rps: "RPS",
  rpm: "RPM",
  tpm: "TPM",
  // Н3 п.5: часовое и недельное окна ведутся всегда — значит и в UI они должны
  // быть видны, иначе оператор не поймёт, почему модель молчит до конца часа/недели.
  rph: "RPH",
  rpd: "RPD",
  rpw: "RPW",
  "tokens-day": "ток/день",
  "tokens-week": "ток/нед",
}

/**
 * Компактный рендер запросных размерностей (§5.1, Н3 п.5): `RPM 12/30`,
 * `RPH 40/100/час`, `RPW 900/2000/нед`. При активном удержании — жёлтый бейдж
 * `RPM: до HH:MM:SS` (для минутных окон с секундами, для остальных ЧЧ:ММ).
 * Токеновые календарные размерности выводит отдельный блок ниже.
 */
function DimChip({ dim }: { dim: QuotaStats["dims"][number] }) {
  const now = useNow()
  const label = DIM_LABEL[dim.dimension] ?? dim.dimension
  // Секундное окно rps в части формата удержания ведёт себя как минутные:
  // нужен вывод с секундами, иначе «до ЧЧ:ММ» бессмыслен для окна в 1 с.
  const isMinute = dim.dimension === "rps" || dim.dimension === "rpm" || dim.dimension === "tpm"
  // Н3 п.5: удержание показываем для любой размерности. Для минутных окон нужны
  // секунды, для часовых/суточных/недельных достаточно ЧЧ:ММ.
  if (dim.heldUntil > now) {
    const until = isMinute ? formatUntilSec(dim.heldUntil) : formatUntil(dim.heldUntil)
    return (
      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-px font-medium text-amber-600 dark:text-amber-400">
        {label}: до {until}
      </span>
    )
  }
  const unit = isMinute
    ? "/мин"
    : dim.dimension === "rph"
      ? "/час"
      : dim.dimension === "rpd" || dim.dimension === "tokens-day"
        ? "/день"
        : dim.dimension === "rpw" || dim.dimension === "tokens-week"
          ? "/нед"
          : ""
  // Н8: ось помечена оператором как безлимитная (ручной 0). Enforcement её не
  // блокирует, обучение по ней заморожено — показываем ∞ и бейдж «вручную».
  if (dim.unlimited) {
    return (
      <span
        className="inline-flex items-center gap-1"
        title={`${label}: ${dim.used}${unit} — лимит снят вручную (безлимит)`}
      >
        <span>{label} {dim.used}/∞{unit}</span>
        <SourceBadge source="declared" />
      </span>
    )
  }
  // Д34: источник лимита виден прямо в чипе, а не только в подсказке. Без этого
  // нельзя отличить «выучено у провайдера» от «взято из конфига»: для Groq RPM
  // никогда не приходит в заголовках и живёт только как declared, тогда как RPD и
  // TPM приходят с сервера. Оператору важно видеть это для КАЖДОЙ модели — по ним
  // он понимает, какой цифре верить и какую стоит перепроверить.
  const srcTitle =
    dim.source === "headers"
      ? "из заголовков провайдера"
      : dim.source === "declared"
        ? "объявлено в конфиге (провайдер эту размерность не сообщает)"
        : `выучено по ${dim.hits} пойманным 429`
  // Д73: источник — цветной бейдж, а не инлайн-текст. Оператор с одного взгляда
  // видит, какой цифре верить: заголовки (сервер) авторитетны, 429 — эмпирика,
  // конфиг — ручной ввод. accountWideHint помечает лимит как ОБЩИЙ провайдерский.
  return (
    <span className="inline-flex items-center gap-1" title={`${label}: ${dim.used} из ${dim.limit} — ${srcTitle}`}>
      <span>{label} {dim.used}/{dim.limit}{unit}</span>
      <SourceBadge source={dim.source} />
      {dim.accountWideHint ? (
        <span
          className="rounded bg-amber-500/15 px-1 text-[9px] font-medium text-amber-600 dark:text-amber-400"
          title={`Похоже на ОБЩИЙ лимит провайдера: 429 приходил при суммарном потреблении ключа ~${dim.accountWideHint}, хотя эта модель потребила мало. Задайте лимит провайдера вручную.`}
        >
          общий?
        </span>
      ) : null}
    </span>
  )
}

/** Д73: есть ли в наборе dims хоть одно значение указанного источника. */
function dimsHaveSource(dims: QuotaDimStatsPublic[] | undefined, src: "headers" | "429") {
  return !!dims?.some((d) => d.bySource?.[src])
}

/** Д73: есть ли в черновике ручных лимитов хоть одно непустое значение. */
function hasAnyDeclaredDraft(draft: DeclaredLimitsDraft | undefined) {
  return !!draft && Object.values(draft).some((v) => v != null && String(v).trim() !== "")
}

/**
 * Д73: одна кнопка-дропдаун удаления лимитов по источнику (заменяет прежний
 * «Hard reset»). Пункт неактивен (серый), если лимитов такого источника нет.
 * Используется и для провайдера целиком, и для отдельной модели.
 */
/**
 * Д73: кнопка «Обновить лимиты» — переиспользуется на трёх уровнях (провайдер,
 * все модели, конкретная модель). Запрашивает лимиты у API/заголовков и заполняет
 * пустые поля; ручной ввод не затирается.
 */
function RefreshLimitsButton({
  busy,
  onClick,
  compact,
  title,
}: {
  busy: boolean
  onClick: () => void
  compact?: boolean
  title?: string
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn("h-7 gap-1.5 px-2 text-[11px]", compact && "h-6 px-1.5")}
      disabled={busy}
      onClick={onClick}
      title={title ?? "Запросить лимиты у API/заголовков провайдера и заполнить пустые поля"}
    >
      {busy ? <Loader2 className="size-3 animate-spin" /> : <Gauge className="size-3" />}
      Обновить
    </Button>
  )
}

/**
 * Управление глубиной размышления. Вид контрола диктует РЕЕСТР, а не наши
 * догадки: у одних моделей уровни (и наборы разные — low/medium/high против
 * none/high/max), у других только вкл/выкл, у третьих числовой бюджет токенов.
 * Модель без опций управления не получает контрол вовсе — иначе UI обещал бы
 * то, чего эндпоинт не умеет.
 *
 * Везде есть пункт «По умолчанию» (пустое значение): он означает «ничего не
 * отправлять» и отличается от явного «без размышления».
 */
function ReasoningEffortField({
  value,
  options,
  onChange,
}: {
  value: string
  options: ReasoningOption[] | undefined
  onChange: (value: string) => void
}) {
  const kind = reasoningKind(options)
  if (!kind) return null

  if (kind.type === "budget_tokens") {
    const min = kind.min ?? 0
    const max = kind.max
    return (
      <label className="flex flex-col gap-1 text-[10px] text-muted-foreground">
        <span className="flex items-center gap-1">
          Бюджет размышления
          <HintIcon
            hint={`Сколько токенов модель может потратить на размышление перед ответом (диапазон ${min}…${max ?? "∞"}${
              min < 0 ? ", отрицательное = без ограничения" : ""
            }). Пусто — умолчание провайдера. Большой бюджет повышает качество на сложных задачах, но замедляет ответ и расходует токены.`}
          />
        </span>
        <Input
          type="number"
          min={min}
          {...(max != null ? { max } : {})}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="по умолчанию"
          className="h-8 text-xs"
          aria-label="Бюджет токенов на размышление"
        />
      </label>
    )
  }

  return (
    <label className="flex flex-col gap-1 text-[10px] text-muted-foreground">
      <span className="flex items-center gap-1">
        Размышление
        <HintIcon
          hint={
            kind.type === "toggle"
              ? "Эта модель умеет только включать и выключать размышление — уровней у неё нет (набор берётся из реестра models.dev). «По умолчанию» ничего не отправляет провайдеру."
              : "Глубина размышления перед ответом. Набор уровней у каждой модели свой и берётся из реестра models.dev. Чем выше — тем лучше на сложных задачах, но медленнее и дороже по токенам. «По умолчанию» ничего не отправляет провайдеру."
          }
        />
      </span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={selectClass}
        aria-label="Глубина размышления"
      >
        <option value="">По умолчанию</option>
        {kind.type === "toggle" ? (
          <>
            <option value="on">включено</option>
            <option value="off">выключено</option>
          </>
        ) : (
          kind.values.map((v) => (
            <option key={v} value={v}>
              {effortLabel(v)}
            </option>
          ))
        )}
      </select>
    </label>
  )
}

function DeleteLimitsDropdown({
  avail,
  busy,
  onDelete,
  compact,
}: {
  avail: Record<"headers" | "429" | "declared", boolean>
  busy: boolean
  onDelete: (sources: Array<"429" | "headers" | "declared">) => void
  compact?: boolean
}) {
  const none = !avail.headers && !avail["429"] && !avail.declared
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={busy || none}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              "h-7 gap-1.5 px-2 text-[11px] border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive",
              compact && "h-6 px-1.5",
            )}
            title="Удалить выученные/ручные лимиты по выбранному источнику"
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
            {compact ? "Удалить" : "Удалить лимиты"}
            <ChevronDown className="size-3 opacity-70" />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="min-w-52 text-[11px]">
        <DropdownMenuItem disabled={!avail.headers} onClick={() => onDelete(["headers"])}>
          Из заголовков / API
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!avail["429"]} onClick={() => onDelete(["429"])}>
          Полученные обучением (429)
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!avail.declared} onClick={() => onDelete(["declared"])}>
          Введённые вручную
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={none}
          onClick={() => onDelete(["headers", "429", "declared"])}
          className="text-destructive focus:text-destructive"
        >
          Всё
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Д73: провайдерский срез размерности — сводит рантайм всех моделей в один dim.
 * Провайдерский лимит из заголовков/429 сам по себе не выучивается (см. диалог),
 * поэтому показываем ЗНАНИЕ ПО МОДЕЛЯМ: источник известен, если известен хоть у
 * одной модели; значение — минимум (консервативный общий потолок). Эффективный
 * источник — по приоритету declared > headers > 429 (единый resolveEffective).
 */
function aggregateProviderDim(
  modelHealth: ModelHealth[],
  dimension: QuotaDimension,
): QuotaDimStatsPublic | undefined {
  const bySource: NonNullable<QuotaDimStatsPublic["bySource"]> = {}
  let accountWideHint: number | undefined
  for (const h of modelHealth) {
    const d = h.quota.dims?.find((x) => x.dimension === dimension)
    if (!d || (d.limit <= 0 && !d.unlimited)) continue
    for (const s of ["headers", "declared", "429"] as const) {
      const v = d.bySource?.[s]
      if (!v) continue
      const prev = bySource[s]
      if (!prev || v.limit < prev.limit) bySource[s] = { ...v }
    }
    if (d.accountWideHint && (accountWideHint === undefined || d.accountWideHint < accountWideHint)) {
      accountWideHint = d.accountWideHint
    }
  }
  const won = resolveEffective(bySource)
  if (!won) return undefined
  return {
    dimension,
    limit: won.limit,
    used: 0,
    source: won.source,
    unlimited: won.unlimited || undefined,
    hits: 0,
    heldUntil: 0,
    resetAt: 0,
    bySource,
    accountWideHint,
  }
}

/**
 * Д73: под полем ввода лимита — эффективный источник (победивший) + ВСЕ известные
 * значения по источникам. `dim` берётся из рантайм-телеметрии модели (bySource).
 * Ничего не рисуем, если рантайм ничего не знает об этой размерности.
 */
function LimitSourceBadges({ dim }: { dim?: QuotaDimStatsPublic }) {
  if (!dim || dim.limit <= 0) return null
  const bs = dim.bySource ?? {}
  const order = [...SOURCE_PRIORITY]
  const known = order.filter((s) => bs[s])
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-1">
      <SourceBadge source={dim.source} />
      {known.length > 0 ? (
        <span className="text-[9px] text-muted-foreground/70" title="Все известные значения по источникам">
          {known.map((s) => `${SRC_SHORT[s]} ${bs[s]!.limit}`).join(" · ")}
        </span>
      ) : null}
      {dim.accountWideHint ? (
        <span
          className="rounded bg-amber-500/15 px-1 text-[9px] font-medium text-amber-600 dark:text-amber-400"
          title={`Похоже на ОБЩИЙ лимит провайдера (429 при суммарном потреблении ключа ~${dim.accountWideHint}). Задайте лимит провайдера вручную.`}
        >
          общий?
        </span>
      ) : null}
    </span>
  )
}

const SRC_SHORT: Record<"429" | "headers" | "declared", string> = {
  headers: "сервер",
  declared: "вручную",
  "429": "обучено",
}

/** Д73: цветной бейдж источника лимита (headers/declared/429). */
function SourceBadge({ source }: { source: "429" | "headers" | "declared" }) {
  const map = {
    headers: { text: "сервер", cls: "bg-sky-500/15 text-sky-600 dark:text-sky-400", title: "из заголовков/API провайдера" },
    declared: { text: "вручную", cls: "bg-violet-500/15 text-violet-600 dark:text-violet-400", title: "введено оператором" },
    "429": { text: "обучено", cls: "bg-orange-500/15 text-orange-600 dark:text-orange-400", title: "выучено по пойманным 429" },
  } as const
  const m = map[source]
  return (
    <span className={`rounded px-1 text-[9px] font-medium ${m.cls}`} title={m.title}>
      {m.text}
    </span>
  )
}

/**
 * Сводка квоты для строки модели (§6.2): «45 ток/с · ~1M ток/день ·
 * 640K / ~1M (64%)» + статус OK / замедлена / квота до HH:MM.
 * Читается как «работает в день, пока не потребит ~1 млн токенов, после — 10 ток/с».
 */
function QuotaSummary({ quota }: { quota: QuotaStats }) {
  const now = useNow()
  const held = quota.quotaHeldUntil > now
  const learned = quota.learnedQuotaTokens > 0
  const pct = learned ? Math.min(100, Math.round((quota.windowTokens / quota.learnedQuotaTokens) * 100)) : 0
  // Всё потребление окна — фоновые пробы (реального трафика ещё не было): пробы
  // прибавляются и к windowTokens, и к probeTokens, поэтому числа совпадают.
  const allWindowIsProbes = !learned && quota.windowTokens > 0 && quota.probeTokens >= quota.windowTokens
  // Показываем только известные размерности (limit>0). Д34: сюда добавлены и
  // токеновые календарные (`tokens-day`/`tokens-week`) — суточный лимит токенов
  // Groq в заголовках не присылает, он живёт только как declared, и без чипа
  // оператор не увидел бы его вовсе. Легаси-блок «~N ток/окно» ниже показывает
  // ДРУГУЮ величину (learnedQuotaTokens, выученную по 429 на ключе), поэтому
  // дублирования нет.
  const REQUEST_DIMS = ["rpm", "tpm", "rph", "rpd", "rpw", "tokens-day", "tokens-week"] as const
  const shortDims = (quota.dims ?? []).filter(
    (d) => (d.limit > 0 || d.heldUntil > now) && (REQUEST_DIMS as readonly string[]).includes(d.dimension),
  )
  const hasWindow = quota.windowTokens > 0 || learned || quota.throttled || held || quota.probeTokens > 0 || shortDims.length > 0
  if (!hasWindow) return null

  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
      {/* Статус */}
      {held ? (
        <span className="inline-flex items-center gap-1 rounded bg-destructive/15 px-1 py-px font-medium text-destructive">
          <ShieldAlert className="size-3" />
          квота до {formatUntil(quota.quotaHeldUntil)}
        </span>
      ) : quota.throttled ? (
        <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1 py-px font-medium text-amber-600 dark:text-amber-400">
          <TrendingDown className="size-3" />
          замедлена{quota.throttledTps > 0 ? `: ${quota.throttledTps} ток/с` : ""}
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1 py-px font-medium text-emerald-600 dark:text-emerald-400">
          <BadgeCheck className="size-3" />
          OK
        </span>
      )}

      {/* Минутные/запросные размерности (§5.1): RPM 12/30 · TPM · RPD */}
      {shortDims.map((d) => (
        <DimChip key={d.dimension} dim={d} />
      ))}

      {/* Выученный лимит и прогресс окна */}
      {learned ? (
        <span title={`Автообучено по ${quota.quotaHits} пойманным квотным 429`}>
          ~{formatTokens(quota.learnedQuotaTokens)} ток/окно · {formatTokens(quota.windowTokens)} / ~
          {formatTokens(quota.learnedQuotaTokens)} ({pct}%)
        </span>
      ) : quota.windowTokens > 0 ? (
        // «Окно» — общее потребление квотного окна (пробы + реальные задачи), а
        // probeTokens — сколько из этого ушло на фоновые пробы. Когда реальных
        // задач ещё нет, окно = целиком пробы, поэтому раньше выводились два
        // одинаковых числа. Схлопываем их в одну строку в этом случае.
        allWindowIsProbes ? (
          <span title="Потребление квотного окна — целиком фоновые пробы скорости (реальных задач ещё не было). Лимит не пойман.">
            {formatTokens(quota.windowTokens)} ток за окно · только пробы · лимит не пойман
          </span>
        ) : (
          <span title="Общее потребление текущего квотного окна (пробы + задачи). Лимит ещё не пойман.">
            {formatTokens(quota.windowTokens)} ток за окно · лимит не пойман
          </span>
        )
      ) : null}

      {/* Доля токенов окна, ушедшая на фоновые пробы — показываем ТОЛЬКО когда есть
          и реальный трафик (иначе это дублировало бы «за окно»). Формулировка «из
          них» подчёркивает, что это часть окна, а не отдельный счётчик. */}
      {quota.probeTokens > 0 && !allWindowIsProbes && (
        <span
          className="text-muted-foreground/70"
          title="Токены (не количество) из потребления окна, потраченные на фоновые пробы скорости"
        >
          из них ~{formatTokens(Math.min(quota.probeTokens, quota.windowTokens))} на пробы
        </span>
      )}
    </p>
  )
}

function toForm(p: ProviderPublic): ProviderForm {
  return {
    id: p.id,
    label: p.label,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    toolCalling: p.capabilities.toolCalling,
    freeTokens: p.freeTokens,
    useProxy: p.useProxy !== false,
    probes: {
      enabled: p.probes.enabled,
      intervalMinutes: p.probes.intervalMinutes,
      preflightEnabled: p.probes.preflightEnabled,
      preflightFreshnessMinutes: p.probes.preflightFreshnessMinutes,
    },
    rotation: p.rotation,
    maxConcurrent: String(p.limits.maxConcurrent),
    declaredLimits: declaredToDraft(p.limits.declaredLimits),
    keys: p.keys.length > 0 ? p.keys.map((k) => ({ id: k.id, value: k.apiKey ?? "" })) : [makeDraftKey()],
    models: p.models.map((m) => ({
      uid: nextUid(),
      id: m.id,
      vision: m.vision ?? p.capabilities.vision,
      contextTokens: m.contextTokens != null ? String(m.contextTokens) : "",
      maxOutputTokens: m.maxOutputTokens != null ? String(m.maxOutputTokens) : "",
      requestTimeoutMs: m.requestTimeoutMs != null ? String(m.requestTimeoutMs) : "",
      declaredLimits: declaredToDraft(m.declaredLimits),
      reasoningEffort: m.reasoningEffort != null ? String(m.reasoningEffort) : "",
      reasoningOptions: m.reasoningOptions,
    })),
  }
}

/**
 * Собирает тело запроса из формы. Пустые числовые поля заменяются дефолтами
 * (§placeholder → fallback). Ключи/модели — массивы; первичные model/apiKeyEnv
 * берутся из первого элемента (валидатор их всё равно выводит из массивов).
 */
function formToPayload(f: ProviderForm) {
  const baseUrl = f.baseUrl.trim() || FIELD_DEFAULTS.baseUrl
  const keys = f.keys
    .filter((k) => k.value.trim())
    .map((k) => ({ id: k.id, apiKey: k.value.trim(), apiKeyEnv: "", enabled: true }))
  const models = f.models
    .filter((m) => m.id.trim())
    .map((m) => ({
      id: m.id.trim(),
      enabled: true,
      vision: m.vision,
      contextTokens: numOrDefault(m.contextTokens, FIELD_DEFAULTS.contextTokens),
      maxOutputTokens: numOrDefault(m.maxOutputTokens, FIELD_DEFAULTS.maxOutputTokens),
      requestTimeoutMs: numOrDefault(m.requestTimeoutMs, FIELD_DEFAULTS.requestTimeoutMs),
      declaredLimits: draftToDeclared(m.declaredLimits),
      // budget_tokens — число, остальные виды — строка. Пусто = «по умолчанию».
      reasoningEffort: draftToEffort(m.reasoningEffort, m.reasoningOptions),
    }))
  return {
    id: f.id.trim(),
    // Отдельного «названия» больше нет — оно всегда совпадает с id (slug).
    label: f.id.trim(),
    protocol: f.protocol,
    baseUrl,
    apiKeyEnv: "",
    apiKey: keys[0]?.apiKey ?? "",
    model: models[0]?.id ?? "",
    rotation: f.rotation,
    freeTokens: f.freeTokens,
    useProxy: f.useProxy,
    probes: f.probes,
    keys,
    models,
    capabilities: {
      vision: models[0]?.vision ?? "none",
      toolCalling: f.toolCalling,
      maxContextTokens: FIELD_DEFAULTS.contextTokens,
      maxOutputTokens: FIELD_DEFAULTS.maxOutputTokens,
    },
    limits: {
      // Провайдер-уровневые лимиты — как fallback; в рантайме действуют per-model.
      requestTimeoutMs: models[0] ? numOrDefault(f.models[0].requestTimeoutMs, FIELD_DEFAULTS.requestTimeoutMs) : FIELD_DEFAULTS.requestTimeoutMs,
      maxConcurrent: numOrDefault(f.maxConcurrent, FIELD_DEFAULTS.maxConcurrent),
      // Провайдер-уровневые declaredLimits: ручной ввод оператора из блока «Лимиты
      // провайдера». Дефолт для моделей без собственного лимита.
      declaredLimits: draftToDeclared(f.declaredLimits),
      // легаси-rpm держим синхронным с declaredLimits.rpm провайдера.
      rpm: numOrDefault(f.declaredLimits.rpm ?? "", FIELD_DEFAULTS.rpm),
    },
  }
}

/** Сериализация пулов для PATCH (публичные поля keyPresent/health игнорируются валидатором). */
function serializeModels(models: ProviderModel[]) {
  return models.map((m) => ({
    id: m.id,
    label: m.label,
    contextTokens: m.contextTokens,
    enabled: m.enabled,
    vision: m.vision,
    maxOutputTokens: m.maxOutputTokens,
    requestTimeoutMs: m.requestTimeoutMs,
    pricing: m.pricing,
    declaredLimits: m.declaredLimits,
    // Обязательно носим: этой сериализацией идут и посторонние PATCH (вкл/выкл
    // модели, правка пулов), и без поля выбор оператора стёрся бы молча.
    reasoningEffort: m.reasoningEffort,
    // Выученная способность «модель не умеет инструменты» (бейдж «без tools»).
    // Ставится автоматически при 400 no-tools и хранится в models[]. Без неё
    // в этой сериализации ЛЮБОЙ модельный PATCH (даже вкл/выкл одной модели)
    // переслал бы весь массив без supportsTools, а серверный normalizeModels
    // сбросил бы его в undefined — и бейдж слетал бы разом со ВСЕХ моделей
    // провайдера. Носим явно, чтобы вердикт держался.
    supportsTools: m.supportsTools,
  }))
}

function serializeKeys(keys: ProviderKeyPublic[]) {
  return keys.map((k) => ({ id: k.id, label: k.label, apiKeyEnv: k.apiKeyEnv, apiKey: k.apiKey, enabled: k.enabled }))
}

/** Маскирует секрет: показывает последние 4 символа, остальное — точками. */
function maskSecret(secret: string): string {
  const s = secret.trim()
  if (!s) return "—"
  if (s.length <= 4) return "•".repeat(s.length)
  return `${"•".repeat(Math.min(s.length - 4, 24))}${s.slice(-4)}`
}

async function patchProvider(id: string, patch: Record<string, unknown>) {
  const res = await fetch(`/api/llm-providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  })
  // Раньше ответ игнорировался: отклонённый валидацией патч (400) выглядел как
  // «кнопка ничего не делает». Пробрасываем ошибку, чтобы run() её показал.
  if (!res.ok) {
    const detail = await res.json().catch(() => null)
    throw new Error(detail?.error ?? `Не удалось сохранить (HTTP ${res.status})`)
  }
}

interface LLMProvidersCardProps {
  /**
   * Разрешены ли LLM-воркеры (hub__delegate/hub__task_status) для внешних
   * подключений /api/mcp. При выключении инструменты делегирования исчезают из
   * внешнего tools/list и их вызов через /api/mcp блокируется (внутренний путь
   * сохраняется). По умолчанию включено.
   */
  delegateExternalEnabled?: boolean
  onDelegateExternalEnabledChange?: (enabled: boolean) => void | Promise<void>
}

export function LLMProvidersCard({
  delegateExternalEnabled = true,
  onDelegateExternalEnabledChange,
}: LLMProvidersCardProps = {}) {
  const { data, error, mutate, isLoading } = useSWR<ProvidersResponse>("/api/llm-providers", fetcher, {
    refreshInterval: 5000,
  })
  const providers = data?.providers ?? []
  // §5.7: членство провайдера в пулах — для ссылки «участвует в пулах: …».
  const { data: poolsData } = useSWR<{
    pools: Array<{ id: string; name: string; enabled?: boolean; endpoints: Array<{ providerId: string }> }>
  }>("/api/llm-pools", fetcher, { refreshInterval: 15000 })
  // Выключенный пул участием не считается: `resolvePool` подменяет его дефолтным,
  // задачи на нём не исполняются и пробы (Д25) его эндпоинты не трогают. Показать
  // такой пул как «участвует» значило бы обещать ротацию, которой не будет.
  const poolNamesOf = (providerId: string): string[] =>
    (poolsData?.pools ?? [])
      .filter((pool) => pool.enabled !== false && pool.endpoints.some((e) => e.providerId === providerId))
      .map((pool) => pool.name)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<ProviderForm>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  // Результаты «Проверить подключение» по элементам: ключ `key:<id>` / `model:<id>`.
  const [itemTests, setItemTests] = useState<Record<string, TestState>>({})

  const openCreate = () => {
    setEditingId(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setItemTests({})
    setDialogOpen(true)
  }

  const openEdit = (p: ProviderPublic) => {
    setEditingId(p.id)
    setForm(toForm(p))
    setFormError(null)
    setItemTests({})
    setDialogOpen(true)
  }

  /** Общая валидация формы перед сохранением/проверкой. Возвращает текст ошибки или null. */
  const validateForm = (): string | null => {
    if (!form.id.trim()) return "id обязателен (slug [a-z0-9-])"
    if (!/^[a-z0-9-]+$/.test(form.id.trim())) return "id должен быть slug из строчных букв, цифр и дефисов"
    const baseUrl = form.baseUrl.trim() || FIELD_DEFAULTS.baseUrl
    if (!/^https?:\/\//.test(baseUrl)) return "baseUrl должен быть http(s)-URL"
    if (form.models.filter((m) => m.id.trim()).length === 0) return "нужна хотя бы одна модель"
    return null
  }

  const submitForm = async () => {
    const err = validateForm()
    if (err) {
      setFormError(err)
      return
    }
    setFormError(null)
    setPending(true)
    try {
      const isEdit = editingId !== null
      const url = isEdit ? `/api/llm-providers/${encodeURIComponent(editingId!)}` : "/api/llm-providers"
      const res = await fetch(url, {
        method: isEdit ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(formToPayload(form)),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setFormError(body?.error ?? `Ошибка API: ${res.status}`)
        return
      }
      void mutate()
      setDialogOpen(false)
    } finally {
      setPending(false)
    }
  }

  /**
   * Проверка подключения конкретного ключа/модели. Probe требует сохранённого
   * провайдера, поэтому сначала выполняем upsert черновика (POST — идемпотентный
   * по id), затем пингуем нужную пару «модель × ключ».
   */
  const testItem = async (tkey: string, opts: { model?: string; keyId?: string }) => {
    const err = validateForm()
    if (err) {
      setFormError(err)
      return
    }
    setFormError(null)
    setItemTests((t) => ({ ...t, [tkey]: { status: "testing" } }))
    try {
      const id = form.id.trim()
      const save = await fetch("/api/llm-providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(formToPayload(form)),
      })
      if (!save.ok) {
        const body = await save.json().catch(() => null)
        setItemTests((t) => ({ ...t, [tkey]: { status: "error", message: body?.error ?? `Ошибка API: ${save.status}` } }))
        return
      }
      if (editingId === null) setEditingId(id) // теперь провайдер существует — дальше PATCH
      const res = await fetch(`/api/llm-providers/${encodeURIComponent(id)}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(opts),
      })
      const result = (await res.json()) as { health: ProviderHealth; detail?: string }
      setItemTests((t) => ({
        ...t,
        [tkey]: {
          status: result.health === "ok" ? "ok" : "error",
          message: `${HEALTH_META[result.health].label}${result.detail ? `: ${result.detail}` : ""}`,
        },
      }))
      void mutate()
    } catch (e) {
      setItemTests((t) => ({ ...t, [tkey]: { status: "error", message: e instanceof Error ? e.message : String(e) } }))
    }
  }

  /**
   * Лёгкая валидация для ОБНАРУЖЕНИЯ моделей (§2.6): нужны только baseUrl и ключ
   * (или локальный URL). Модели НЕ требуются — весь смысл дискавери в том, чтобы
   * заполнить пустой список, поэтому правило «хотя бы одна модель» здесь неуместно.
   */
  const validateForDiscovery = (): string | null => {
    const baseUrl = form.baseUrl.trim() || FIELD_DEFAULTS.baseUrl
    if (!/^https?:\/\//.test(baseUrl)) return "baseUrl должен быть http(s)-URL"
    const hasKey = form.keys.some((k) => k.value.trim())
    if (!hasKey && !isLocalUrl(baseUrl)) return "нужен API-ключ для запроса списка моделей"
    return null
  }

  /**
   * Обнаружение моделей из диалога. Использует ad-hoc эндпоинт
   * POST /api/llm-providers/discover: запрашивает /models прямо по черновику
   * (baseUrl + протокол + ключ) БЕЗ сохранения провайдера и без модели. Так
   * список можно получить при создании нового провайдера, когда моделей ещё нет.
   */
  const discoverItems = async (keyValue?: string): Promise<ModelDiscoveryResult> => {
    const err = validateForDiscovery()
    if (err) {
      setFormError(err)
      return { ok: false, models: [], known: [], error: err }
    }
    setFormError(null)
    const baseUrl = form.baseUrl.trim() || FIELD_DEFAULTS.baseUrl
    // Явный ключ таба (дискавери по каждому ключу) либо первый заполненный.
    const apiKey = keyValue ?? form.keys.find((k) => k.value.trim())?.value.trim() ?? ""
    const known = form.models.map((m) => m.id.trim()).filter(Boolean)
    const res = await fetch("/api/llm-providers/discover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol: form.protocol, baseUrl, apiKey, known }),
    })
    return (await res.json()) as ModelDiscoveryResult
  }

  // Каскад автозаполнения лимитов (API провайдера -> заголовки проб). Возвращает
  // лимиты по каждой модели; UI мержит их в поля, не затирая ручной ввод.
  const discoverLimits = async (models?: string[]): Promise<LimitDiscoveryResult> => {
    const id = form.id.trim()
    if (!id) return { ok: false }
    const firstKey = form.keys.find((k) => k.value.trim())?.id
    const res = await fetch(`/api/llm-providers/${encodeURIComponent(id)}/discover-limits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keyId: firstKey, models }),
    })
    if (!res.ok) return { ok: false }
    return (await res.json()) as LimitDiscoveryResult
  }

  // Д73: сброс лимитов ПО ИСТОЧНИКАМ (дропдаун удаления). sources выбирает, что
  // стереть: заголовки/API, обучение (429), ручной ввод — или всё сразу.
  const resetLimits = async (
    sources: Array<"429" | "headers" | "declared">,
    model?: string,
    scope?: "provider" | "all-models",
  ): Promise<boolean> => {
    const id = form.id.trim()
    if (!id) return false
    const res = await fetch(`/api/llm-providers/${encodeURIComponent(id)}/reset-limits`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sources, model, scope }),
    })
    if (res.ok && sources.includes("declared")) {
      // Ручной ввод очищен в конфиге — подтягиваем свежую форму.
      void mutate()
    }
    return res.ok
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4 flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-sm flex items-center gap-2">
          <Bot className="size-4 text-muted-foreground" />
          LLM-воркеры (провайдеры)
        </CardTitle>
        <Button size="sm" className="h-8" onClick={openCreate}>
          <Plus className="size-3.5" />
          Добавить
        </Button>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          Слабые модели, которым хаб делегирует подзадачи через{" "}
          <code className="font-mono">hub__delegate</code>. У провайдера может быть несколько моделей и ключей —
          хаб ротирует пары «модель × ключ» и ведёт здоровье/статистику по каждой. Ключ вводится напрямую и
          по умолчанию скрыт — откройте «глазиком» при необходимости.
        </p>

        <div className="flex items-start justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2.5">
          <div className="flex flex-col gap-0.5">
            <Label htmlFor="delegate-external" className="text-xs font-medium">
              Разрешить для внешних подключений
            </Label>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Когда включено, <code className="font-mono">hub__delegate</code>/
              <code className="font-mono">hub__task_status</code> публикуются во внешний{" "}
              <code className="font-mono">/api/mcp</code>. Выключите, чтобы убрать воркеров из{" "}
              <code className="font-mono">tools/list</code> и не засорять контекст внешнего клиента —
              внутренний агент-роутер продолжит ими пользоваться.
            </p>
          </div>
          <Switch
            id="delegate-external"
            checked={delegateExternalEnabled}
            onCheckedChange={(checked) => void onDelegateExternalEnabledChange?.(checked)}
            disabled={!onDelegateExternalEnabledChange}
            aria-label="Разрешить LLM-воркеров для внешних подключений"
          />
        </div>

        <WebProviderConnect onConnected={() => void mutate()} />

        {error && !data ? (
          <p className="text-xs text-destructive">
            {error instanceof Error ? error.message : "Не удалось загрузить провайдеров"}
          </p>
        ) : isLoading && !data ? (
          <p className="text-xs text-muted-foreground">Загрузка реестра провайдеров…</p>
        ) : providers.length === 0 ? (
          <p className="text-xs text-muted-foreground rounded-md bg-muted/50 px-2.5 py-2">
            Провайдеры не настроены. Пока список пуст, инструмент{" "}
            <code className="font-mono">hub__delegate</code> не публикуется.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {providers.map((p) => (
              <ProviderPanel
                key={p.id}
                provider={p}
                poolNames={poolNamesOf(p.id)}
                proxyEnabled={data?.proxyEnabled === true}
                onEdit={() => openEdit(p)}
                onMutate={() => void mutate()}
              />
            ))}
          </ul>
        )}
      </CardContent>

      {/*
        key меняется на каждом открытии, поэтому диалог монтируется заново и его
        локальное состояние (режимы правки, показ ключей, результаты обнаружения)
        начинается с чистого листа БЕЗ сбрасывающих useEffect по [open].
      */}
      <ProviderDialog
        key={dialogOpen ? `open-${editingId ?? "new"}` : "closed"}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        isEdit={editingId !== null}
        form={form}
        setForm={setForm}
        error={formError}
        pending={pending}
        itemTests={itemTests}
        onTest={testItem}
        onDiscover={discoverItems}
        onDiscoverLimits={discoverLimits}
        onResetLimits={resetLimits}
        onSubmit={submitForm}
        modelHealth={editingId ? (providers.find((p) => p.id === editingId)?.modelHealth ?? []) : []}
      />
    </Card>
  )
}

/** Формат времени HH:MM (или с секундами) для осей/подсказок графика. */
function fmtClock(ms: number, withSeconds = false): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  if (!withSeconds) return `${hh}:${mm}`
  return `${hh}:${mm}:${String(d.getSeconds()).padStart(2, "0")}`
}

/** Компактное «сколько назад» для времени замера: «12 сек / 5 мин / 3 ч / 2 дн назад». */
function fmtAgo(atMs: number, nowMs: number = Date.now()): string {
  const sec = Math.max(0, Math.round((nowMs - atMs) / 1000))
  if (sec < 60) return `${sec} сек назад`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} мин назад`
  const hrs = Math.round(min / 60)
  if (hrs < 24) return `${hrs} ч назад`
  const days = Math.round(hrs / 24)
  return `${days} дн назад`
}

/** Формат «DD.MM HH:MM» для длинных окон, «HH:MM» — для коротких (по размаху окна). */
function fmtAxisTime(ms: number, spanMs: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  if (spanMs > 36 * 3600_000) {
    const dd = String(d.getDate()).padStart(2, "0")
    const mo = String(d.getMonth() + 1).padStart(2, "0")
    return `${dd}.${mo} ${hh}:${mm}`
  }
  return `${hh}:${mm}`
}

/** Ключ выбранного окна графика скорости. */
type SpeedRangeKey = "hour" | "day" | "week" | "month" | "year" | "custom"

/** Пресеты окна графика: подпись, размер в часах (кроме произвольного) и текст для заголовка. */
// Стабильная ссылка на пустой список: используется как производное значение
// в SpeedHistoryDialog, чтобы каждый рендер не создавал новый массив.
const EMPTY_SAMPLES: SpeedSampleRow[] = []

const SPEED_RANGES: { key: SpeedRangeKey; label: string; hours?: number; caption: string }[] = [
  { key: "hour", label: "Час", hours: 1, caption: "последний час" },
  { key: "day", label: "День", hours: 24, caption: "последние 24 ч" },
  { key: "week", label: "Неделя", hours: 24 * 7, caption: "последнюю неделю" },
  { key: "month", label: "Месяц", hours: 24 * 30, caption: "последний месяц" },
  { key: "year", label: "Год", hours: 24 * 365, caption: "последний год" },
  { key: "custom", label: "Свои", caption: "выбранный период" },
]

/**
 * График истории скорости модели во времени. Тянет ряд замеров (пробы + задачи)
 * с /api/llm-providers/[id]/speed и рисует лёгкий SVG-линейный график: линия
 * тренда по всем валидным точкам, точки раскрашены по источнику (проба/задача),
 * при наведении — подсказка со временем, скоростью и типом замера. Окно
 * выбирается кнопками (час/день/неделя/месяц/год) или произвольным периодом.
 */
function SpeedHistoryDialog({
  providerId,
  model,
  onClose,
}: {
  providerId: string
  model: string | null
  onClose: () => void
}) {
  const [hover, setHover] = useState<number | null>(null)
  const [rangeKey, setRangeKey] = useState<SpeedRangeKey>("day")
  const [customFrom, setCustomFrom] = useState("")
  const [customTo, setCustomTo] = useState("")
  // Применённый произвольный период (epoch ms). null — ждём нажатия «Применить».
  const [applied, setApplied] = useState<{ from: number; to: number } | null>(null)

  // Произвольный период до нажатия «Применить» — не состояние, а ВЫВОД из
  // (rangeKey, applied). Раньше пустой список писался в состояние прямо из
  // эффекта (react-hooks/set-state-in-effect): лишний каскадный рендер, а при
  // переключении на «Произвольный» во время незавершённого запроса loading мог
  // остаться true навсегда, потому что cleanup отменял ответ.
  const pendingCustom = rangeKey === "custom" && !applied

  // Загрузка через SWR — конвенция проекта (см. fetcher выше). Раньше это был
  // useEffect с ручным fetch: setLoading/setError прямо в эффекте
  // (react-hooks/set-state-in-effect), плюс самодельные cancelled-флаги против
  // гонок. SWR делает это сам и вдобавок кэширует и дедуплицирует запросы.
  // key = null означает "не запрашивать": диалог закрыт или произвольный период
  // ещё не применён.
  const speedKey =
    !model || pendingCustom
      ? null
      : `/api/llm-providers/${encodeURIComponent(providerId)}/speed?model=${encodeURIComponent(model)}&${
          rangeKey === "custom" && applied
            ? `from=${applied.from}&to=${applied.to}`
            : `hours=${SPEED_RANGES.find((r) => r.key === rangeKey)?.hours ?? 24}`
        }`
  const {
    data: speedData,
    error: speedError,
    isLoading,
  } = useSWR<{ samples?: SpeedSampleRow[] }>(speedKey, fetcher, { revalidateOnFocus: false })

  const samples = speedData?.samples ?? EMPTY_SAMPLES
  const loading = isLoading
  const error = speedError instanceof Error ? speedError.message : null

  // Геометрия графика.
  const W = 680
  const H = 260
  const padL = 46
  const padR = 14
  const padT = 16
  const padB = 30
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const valid = samples.filter((s) => s.tps != null) as (SpeedSampleRow & { tps: number })[]
  const probeCount = samples.filter((s) => s.kind === "probe").length
  const taskCount = samples.filter((s) => s.kind === "task").length
  const tMin = samples.length ? samples[0].at : 0
  const tMax = samples.length ? samples[samples.length - 1].at : 1
  const tSpan = Math.max(1, tMax - tMin)
  const tpsVals = valid.map((s) => s.tps)
  const yMax = tpsVals.length ? Math.max(...tpsVals) * 1.15 : 1
  const yMin = 0
  const avgTps = tpsVals.length ? Math.round((tpsVals.reduce((a, b) => a + b, 0) / tpsVals.length) * 10) / 10 : 0
  const minTps = tpsVals.length ? Math.min(...tpsVals) : 0
  const maxTps = tpsVals.length ? Math.max(...tpsVals) : 0
  const lastTps = valid.length ? valid[valid.length - 1].tps : 0

  const xOf = (at: number) => padL + ((at - tMin) / tSpan) * plotW
  const yOf = (tps: number) => padT + (1 - (tps - yMin) / (yMax - yMin || 1)) * plotH

  const linePath = valid.map((s, i) => `${i === 0 ? "M" : "L"} ${xOf(s.at).toFixed(1)} ${yOf(s.tps).toFixed(1)}`).join(" ")

  // Сглаженный тренд — скользящая медиана 5 замеров (та же оценка, что и в
  // детекторе замедления): гасит шумовые выбросы мгновенного TPS коротких
  // генераций и показывает реальную динамику скорости.
  const SMOOTH_WINDOW = 5
  const smoothedVals = valid.map((_, i) => {
    const from = Math.max(0, i - SMOOTH_WINDOW + 1)
    const win = valid.slice(from, i + 1).map((s) => s.tps).sort((a, b) => a - b)
    const mid = Math.floor(win.length / 2)
    return win.length % 2 === 1 ? win[mid] : (win[mid - 1] + win[mid]) / 2
  })
  const smoothPath = valid
    .map((s, i) => `${i === 0 ? "M" : "L"} ${xOf(s.at).toFixed(1)} ${yOf(smoothedVals[i]).toFixed(1)}`)
    .join(" ")
  const lastSmoothed = smoothedVals.length ? Math.round(smoothedVals[smoothedVals.length - 1] * 10) / 10 : 0

  const gridYs = [0, yMax / 2, yMax]

  // При большом числе точек отдельные маркеры/хит-зоны не рисуем (тяжело для SVG
  // и визуально сливаются) — остаётся линия тренда и сырая ломаная.
  const showDots = valid.length <= 400
  const hovered = showDots && hover != null ? valid[hover] : null

  // Текст окна для заголовка и признак «ждём период» для произвольного диапазона.
  const activeRange = SPEED_RANGES.find((r) => r.key === rangeKey)
  const rangeCaption =
    rangeKey === "custom" && applied
      ? `${new Date(applied.from).toLocaleString()} — ${new Date(applied.to).toLocaleString()}`
      : (activeRange?.caption ?? "выбранный период")
  const customPending = rangeKey === "custom" && !applied

  return (
    <Dialog open={model != null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-[720px]">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm">{model}</DialogTitle>
          <DialogDescription>
            Скорость генерации во времени за {rangeCaption}. Точки — отдельные замеры (пробы и реальные задачи),
            яркая линия — сглаженный тренд по скользящей медиане: одиночные выбросы коротких генераций не в счёт.
          </DialogDescription>
        </DialogHeader>

        {/* Выбор окна: час/день/неделя/месяц/год или произвольный период. */}
        <div className="flex flex-wrap items-center gap-1.5">
          {SPEED_RANGES.map((r) => (
            <Button
              key={r.key}
              type="button"
              size="sm"
              variant={rangeKey === r.key ? "default" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setRangeKey(r.key)}
            >
              {r.label}
            </Button>
          ))}
        </div>
        {rangeKey === "custom" && (
          <div className="flex flex-wrap items-end gap-2 rounded-md border border-border bg-muted/20 p-2">
            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              С
              <Input
                type="datetime-local"
                value={customFrom}
                max={customTo || undefined}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="h-8 w-[190px] text-xs"
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              По
              <Input
                type="datetime-local"
                value={customTo}
                min={customFrom || undefined}
                onChange={(e) => setCustomTo(e.target.value)}
                className="h-8 w-[190px] text-xs"
              />
            </label>
            <Button
              type="button"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={!customFrom || !customTo}
              onClick={() => {
                const from = new Date(customFrom).getTime()
                const to = new Date(customTo).getTime()
                if (Number.isFinite(from) && Number.isFinite(to) && to > from) setApplied({ from, to })
              }}
            >
              Применить
            </Button>
          </div>
        )}

        {customPending ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            Укажите начало и конец периода и нажмите «Применить».
          </p>
        ) : loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Загрузка замеров…
          </div>
        ) : error ? (
          <p className="py-12 text-center text-sm text-destructive">{error}</p>
        ) : valid.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            Нет замеров скорости за {rangeCaption}. Они появляются после проб или задач с этой моделью — попробуйте
            расширить окно.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {/* Сводка */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span>
                замеров: <span className="text-foreground">{valid.length}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full bg-muted-foreground/60" />
                пробы: <span className="text-foreground">{probeCount}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block size-2 rounded-full bg-primary" />
                задачи: <span className="text-foreground">{taskCount}</span>
              </span>
              <span>
                мин/сред/макс:{" "}
                <span className="text-foreground">
                  {minTps} / {avgTps} / {maxTps}
                </span>{" "}
                ток/с
              </span>
              <span>
                посл.: <span className="text-foreground">{lastTps}</span> ток/с
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-0.5 w-4 rounded-full bg-primary" />
                тренд (медиана 5): <span className="text-foreground">{lastSmoothed}</span> ток/с
              </span>
            </div>

            {/* SVG-график */}
            <div className="rounded-md border border-border bg-muted/20 p-2">
              <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`График скорости модели ${model}`}>
                {/* Сетка + подписи Y */}
                {gridYs.map((g, i) => (
                  <g key={i}>
                    <line
                      x1={padL}
                      y1={yOf(g)}
                      x2={W - padR}
                      y2={yOf(g)}
                      className="stroke-border"
                      strokeWidth={1}
                      strokeDasharray={i === 0 ? undefined : "3 3"}
                    />
                    <text x={padL - 6} y={yOf(g) + 3} textAnchor="end" className="fill-muted-foreground text-[9px]">
                      {Math.round(g)}
                    </text>
                  </g>
                ))}
                {/* Подписи X (начало/конец окна) */}
                <text x={padL} y={H - 10} textAnchor="start" className="fill-muted-foreground text-[9px]">
                  {fmtAxisTime(tMin, tSpan)}
                </text>
                <text x={W - padR} y={H - 10} textAnchor="end" className="fill-muted-foreground text-[9px]">
                  {fmtAxisTime(tMax, tSpan)}
                </text>

                {/* Сырые замеры — тонкая приглушённая ломаная */}
                <path d={linePath} fill="none" className="stroke-muted-foreground/25" strokeWidth={1} />

                {/* Сглаженный тренд (медиана 5) — основная линия */}
                <path d={smoothPath} fill="none" className="stroke-primary" strokeWidth={2} strokeLinejoin="round" />

                {/* Точки замеров (при большом числе — не рисуем, остаётся линия тренда) */}
                {showDots &&
                  valid.map((s, i) => (
                    <circle
                      key={i}
                      cx={xOf(s.at)}
                      cy={yOf(s.tps)}
                      r={hover === i ? 4 : 2.5}
                      className={s.kind === "task" ? "fill-primary" : "fill-muted-foreground/70"}
                    />
                  ))}

                {/* Вертикальная направляющая при наведении */}
                {hovered && (
                  <line
                    x1={xOf(hovered.at)}
                    y1={padT}
                    x2={xOf(hovered.at)}
                    y2={padT + plotH}
                    className="stroke-foreground/30"
                    strokeWidth={1}
                  />
                )}

                {/* Прозрачные хит-зоны для наведения */}
                {showDots &&
                  valid.map((s, i) => (
                    <circle
                      key={`hit-${i}`}
                      cx={xOf(s.at)}
                      cy={yOf(s.tps)}
                      r={9}
                      fill="transparent"
                      onMouseEnter={() => setHover(i)}
                      onMouseLeave={() => setHover((h) => (h === i ? null : h))}
                    />
                  ))}
              </svg>
            </div>

            {/* Подсказка по наведённой точке */}
            <p className="h-4 text-center text-xs text-muted-foreground">
              {hovered ? (
                <>
                  <span className="text-foreground">{fmtAxisTime(hovered.at, tSpan)}</span> ·{" "}
                  <span className="text-foreground">{hovered.tps} ток/с</span> ·{" "}
                  {hovered.kind === "task" ? "задача" : "проба"}
                  {hovered.keyId ? ` · ключ ${hovered.keyId}` : ""}
                </>
              ) : showDots ? (
                "наведите на точку для деталей"
              ) : (
                `точек много (${valid.length}) — показан только тренд`
              )}
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** Раскрываемая панель одного провайдера: шапка + модели + ключи + ротация. */
function ProviderPanel({
  provider,
  poolNames,
  proxyEnabled,
  onEdit,
  onMutate,
}: {
  provider: ProviderPublic
  /** Имена пулов ротации, где участвуют эндпоинты провайдера (§5.7). */
  poolNames: string[]
  proxyEnabled: boolean
  onEdit: () => void
  onMutate: () => void
}) {
  // Подстраховка для проекций, пришедших без настроек проб (старый кэш реестра):
  // гарантируем probes, чтобы UI не падал, а тумблер/интервал имели дефолты.
  const p: ProviderPublic = {
    ...provider,
    probes: provider.probes ?? { enabled: true, intervalMinutes: 60, preflightEnabled: false, preflightFreshnessMinutes: 60 },
  }
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  // Ошибка последнего действия (patch/delete). Показывается в шапке карточки,
  // чтобы отклонённая сервером операция не выглядела как «кнопка молчит».
  const [actionError, setActionError] = useState<string | null>(null)
  const [unblockResult, setUnblockResult] = useState<string | null>(null)
  const { mutate: mutateAll } = useSWRConfig()
  const [probingModel, setProbingModel] = useState<string | null>(null)
  const [newModel, setNewModel] = useState("")
  const [newKeyEnv, setNewKeyEnv] = useState("")
  const [revealedKeys, setRevealedKeys] = useState<Set<string>>(new Set())
  const [discovering, setDiscovering] = useState(false)
  // Результаты дискавери ПО КЛЮЧАМ: у разных ключей (аккаунтов) может быть
  // разный доступ к моделям. Табы нумеруются страницами (1, 2, …) — компактнее
  // имён ключей; какой это ключ, видно в title таба.
  const [discoveryByKey, setDiscoveryByKey] = useState<Record<string, ModelDiscoveryResult>>({})
  const [discoveryTab, setDiscoveryTab] = useState<string | null>(null)
  const discovery = discoveryTab !== null ? (discoveryByKey[discoveryTab] ?? null) : null
  // Модель, для которой открыт график истории скорости (null — закрыт).
  const [speedModel, setSpeedModel] = useState<string | null>(null)
  // Время как состояние: ниже оно нужно для вычисления «проба просрочена».
  // Прямой Date.now() в теле рендера сделал бы рендер нечистым (react-hooks/purity).
  const now = useNow()
  // Прогресс ручного прогона проб по всем моделям × ключам (null — не идёт).
  const [probeAllProgress, setProbeAllProgress] = useState<{ done: number; total: number } | null>(null)

  const health = HEALTH_META[p.health]
  // Д46: бейдж провайдера — агрегат по моделям (лучшая способность), а не
  // устаревшее ручное поле capabilities.vision. Если моделей нет — фолбэк на него.
  const visionRank: Record<VisionCapability, number> = { none: 0, weak: 1, full: 2 }
  const bestVision = p.models.reduce<VisionCapability>(
    (acc, m) => (visionRank[m.vision ?? "none"] > visionRank[acc] ? (m.vision ?? "none") : acc),
    p.models.length > 0 ? "none" : p.capabilities.vision,
  )
  const vision = VISION_META[bestVision]
  const modelHealthOf = (id: string): ModelHealth | undefined => p.modelHealth.find((m) => m.model === id)

  // Д32: модели, чей замер просрочен НАМНОГО (>3 интервалов) при включённых пробах.
  // Порог с запасом, чтобы не мигать на обычном разбросе расписания: пробы
  // разносятся во времени и пропускаются, пока провайдер занят реальной задачей.
  // Показываем только измеримый факт (что и насколько просрочено); угадывать
  // причину в интерфейсе нельзя — она видна в истории проб.
  const staleProbeModels = p.modelHealth
    .filter((m) => m.lastSampleAt > 0 && now - m.lastSampleAt > p.probes.intervalMinutes * 60_000 * 3)
    .map((m) => `${m.model} — ${fmtAgo(m.lastSampleAt)}`)

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setActionError(null)
    setUnblockResult(null)
    try {
      await fn()
      onMutate()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Не удалось выполнить действие")
    } finally {
      setBusy(false)
    }
  }

  const toggleProvider = (enabled: boolean) => run(() => patchProvider(p.id, { enabled }))
  const toggleFree = (freeTokens: boolean) => run(() => patchProvider(p.id, { freeTokens }))
  const toggleProxy = (useProxy: boolean) => run(() => patchProvider(p.id, { useProxy }))
  const unblock = (model?: string) => {
    setExpanded(true)
    setUnblockResult(null)
    return run(async () => {
      const response = await fetch(`/api/llm-providers/${encodeURIComponent(p.id)}/unblock`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(model ? { model } : {}),
      })
      const result = await response.json()
      if (!response.ok || !result.ok) throw Error(result.error ?? "Не удалось снять локальные блокировки")
      const remaining = (result.remaining ?? []) as Array<{ model: string; reason: string }>
      setUnblockResult(`Локальные блокировки ${model ? `модели ${model}` : "провайдера"} сняты. Проверка подключения не запускалась.${result.persisted ? "" : " Сохранить сброс на диск пока не удалось; после перезапуска блокировка может вернуться."}${remaining.length ? ` Остались ограничения: ${remaining.map(item => `${item.model ? item.model + ": " : ""}${item.reason}`).join("; ")}.` : " Можно повторить запрос в чате."} Ограничения на стороне провайдера не снимаются.`)
      await mutateAll(key => typeof key === "string" && key.startsWith("/api/agent/models"))
    })
  }

  // §пробы (per-provider): вкл/выкл фоновых проб и их интервал (минуты).
  const toggleProbes = (enabled: boolean) =>
    run(() => patchProvider(p.id, { probes: { ...p.probes, enabled } }))
  const setProbeInterval = (minutes: number) => {
    const clamped = Math.min(1440, Math.max(1, Math.floor(minutes)))
    if (clamped === p.probes.intervalMinutes) return
    return run(() => patchProvider(p.id, { probes: { ...p.probes, intervalMinutes: clamped } }))
  }
  // §пробы preflight: предполётная проба перед взятием в работу + порог актуальности (минуты).
  const togglePreflight = (preflightEnabled: boolean) =>
    run(() => patchProvider(p.id, { probes: { ...p.probes, preflightEnabled } }))
  const setPreflightFreshness = (minutes: number) => {
    const clamped = Math.min(1440, Math.max(1, Math.floor(minutes)))
    if (clamped === p.probes.preflightFreshnessMinutes) return
    return run(() => patchProvider(p.id, { probes: { ...p.probes, preflightFreshnessMinutes: clamped } }))
  }

  /**
   * Ручной прогон проб по ВСЕМ парам (enabled-модель × enabled-ключ) провайдера
   * последовательно, с задержкой 1 с между запросами — чтобы не бить провайдера
   * всеми моделями разом. Работает независимо от вкл/выкл фоновых проб.
   */
  const runAllProbes = async () => {
    if (probeAllProgress) return
    setUnblockResult(null)
    const models = p.models.filter((m) => m.enabled)
    const keyIds = p.keys.filter((k) => k.enabled).map((k) => k.id)
    const effectiveKeyIds = keyIds.length > 0 ? keyIds : ["local"]
    const pairs: Array<{ model: string; keyId: string }> = []
    for (const m of models) for (const keyId of effectiveKeyIds) pairs.push({ model: m.id, keyId })
    if (pairs.length === 0) return
    setProbeAllProgress({ done: 0, total: pairs.length })
    try {
      for (let i = 0; i < pairs.length; i++) {
        try {
          await fetch(`/api/llm-providers/${encodeURIComponent(p.id)}/probe`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(pairs[i]),
          })
        } catch {
          // Упавшую пробу пропускаем и идём к следующей паре.
        }
        setProbeAllProgress({ done: i + 1, total: pairs.length })
        onMutate()
        // Задержка 1 с между пробами (кроме последней).
        if (i < pairs.length - 1) await new Promise((r) => setTimeout(r, 1000))
      }
    } finally {
      setProbeAllProgress(null)
    }
  }

  const deleteProvider = () =>
    run(async () => {
      await fetch(`/api/llm-providers/${encodeURIComponent(p.id)}`, { method: "DELETE" })
    })

  const probeModel = async (modelId: string) => {
    setUnblockResult(null)
    setProbingModel(modelId)
    try {
      await fetch(`/api/llm-providers/${encodeURIComponent(p.id)}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelId }),
      })
      onMutate()
    } finally {
      setProbingModel(null)
    }
  }

  const addModel = (id: string) => {
    const trimmed = id.trim()
    if (!trimmed || p.models.some((m) => m.id === trimmed)) return
    return run(() =>
      patchProvider(p.id, { models: [...serializeModels(p.models), { id: trimmed, enabled: true }] }),
    )
  }

  const removeModel = (id: string) => {
    if (p.models.length <= 1) return // хотя бы одна модель обязательна
    return run(() =>
      patchProvider(p.id, { models: serializeModels(p.models.filter((m) => m.id !== id)) }),
    )
  }

  const toggleModel = (id: string, enabled: boolean) =>
    run(() =>
      patchProvider(p.id, {
        models: serializeModels(
          p.models.map((m) =>
            m.id === id
              ? {
                  ...m,
                  enabled,
                  // Документированный способ снять вердикт «без tools» — включить
                  // модель заново (см. тултип бейджа). Раньше это работало лишь
                  // случайно: сериализация теряла supportsTools при ЛЮБОМ PATCH.
                  // Теперь поле носим всегда, поэтому сброс делаем явно и только
                  // здесь — при включении именно этой модели.
                  supportsTools: enabled && m.supportsTools === false ? undefined : m.supportsTools,
                }
              : m,
          ),
        ),
      }),
    )

  const addKey = (value: string) => {
    const trimmed = value.trim()
    if (!trimmed || p.keys.some((k) => k.apiKey === trimmed)) return
    // Обработчик события, а не рендер: нечистость здесь законна и нужна для
    // уникального id. Правило не различает тело компонента и его колбэки.
    // eslint-disable-next-line react-hooks/purity
    const id = `k${Date.now().toString(36)}`
    return run(() =>
      patchProvider(p.id, { keys: [...serializeKeys(p.keys), { id, apiKey: trimmed, apiKeyEnv: "", enabled: true }] }),
    )
  }

  const removeKey = (id: string) =>
    run(() => patchProvider(p.id, { keys: serializeKeys(p.keys.filter((k) => k.id !== id)) }))

  const toggleKey = (id: string, enabled: boolean) =>
    run(() =>
      patchProvider(p.id, { keys: serializeKeys(p.keys.map((k) => (k.id === id ? { ...k, enabled } : k))) }),
    )

  const discoverModels = async () => {
    setDiscovering(true)
    setDiscoveryByKey({})
    setDiscoveryTab(null)
    try {
      // Дискавери КАЖДЫМ включённым ключом: у разных аккаунтов разный доступ
      // к моделям. Результаты раскладываются по табам-страницам (по ключу).
      // probeLimits — только у первого запроса, чтобы не дублировать пробы.
      const keyIds = p.keys.filter((k) => k.enabled).map((k) => k.id)
      const targets = keyIds.length > 0 ? keyIds : [""] // локальный провайдер без ключей
      const results: Record<string, ModelDiscoveryResult> = {}
      for (let i = 0; i < targets.length; i++) {
        const res = await fetch(`/api/llm-providers/${encodeURIComponent(p.id)}/discover-models`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...(targets[i] ? { keyId: targets[i] } : {}), probeLimits: i === 0 }),
        })
        results[targets[i]] = (await res.json()) as ModelDiscoveryResult
      }
      setDiscoveryByKey(results)
      setDiscoveryTab(targets[0])
    } finally {
      setDiscovering(false)
    }
  }

  const addDiscovered = (m: DiscoveredItem) =>
    run(async () => {
      // Способности из «паспорта» /models (§2.6 п.1): vision и лимит вывода
      // подставляются сразу, чтобы не заполнять вручную. RPM снимется пробой ниже.
      await patchProvider(p.id, {
        models: [
          ...serializeModels(p.models),
          {
            id: m.id,
            label: m.label,
            contextTokens: m.contextTokens,
            vision: visionFromFeatures(m.features),
            maxOutputTokens: m.maxOutputTokens,
            enabled: true,
          },
        ],
      })
      // Модель добавлена в конфиг — помечаем её известной ВО ВСЕХ табах-ключах.
      setDiscoveryByKey((all) => {
        const next: Record<string, ModelDiscoveryResult> = {}
        for (const [kid, d] of Object.entries(all)) next[kid] = { ...d, known: [...d.known, m.id] }
        return next
      })
      // Замер лимитов новой модели (§2.6 п.2): одна проба снимет x-ratelimit-*,
      // хаб выучит RPM и применит его в ротации. Best-effort, не блокирует UI.
      void fetch(`/api/llm-providers/${encodeURIComponent(p.id)}/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: m.id }),
      }).catch(() => {})
    })

  return (
    <li className="rounded-lg border border-border bg-card">
      {/* Шапка провайдера */}
      <div className="flex items-start justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          className="flex items-start gap-2 min-w-0 text-left"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Свернуть" : "Развернуть"} ${p.label}`}
        >
          <ChevronDown
            className={cn(
              "size-4 mt-0.5 shrink-0 text-muted-foreground transition-transform",
              expanded ? "" : "-rotate-90",
            )}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-medium truncate">{p.label}</span>
              <Badge variant="secondary" className="font-mono text-[10px]">
                {p.protocol}
              </Badge>
              <Badge variant={health.variant} className="text-[10px] gap-1">
                {p.health === "ok" && <BadgeCheck className="size-3" />}
                {health.label}
              </Badge>
              <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", vision.className)}>
                {vision.label}
              </span>
            </div>
            <p className="text-[11px] text-muted-foreground font-mono truncate mt-0.5">{p.baseUrl}</p>
            <p className="text-[11px] text-muted-foreground mt-0.5">
              {p.models.length} модел. · {p.keys.length} ключ.
            </p>
          </div>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-[11px]" disabled={busy || probeAllProgress !== null || probingModel !== null} onClick={() => void unblock()} title="Снять локальные блокировки после ошибок: breaker, бан и временные удержания. Статистика расхода, настройки и ограничения сервера сохраняются.">
            <UnlockKeyhole className="size-3" />Разблокировать
          </Button>
          <Button
            variant={p.enabled ? "secondary" : "outline"}
            size="sm"
            className="h-7 px-2 text-[11px]"
            disabled={busy}
            onClick={() => toggleProvider(!p.enabled)}
          >
            {p.enabled ? "Enabled" : "Disabled"}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground"
            onClick={onEdit}
            aria-label={`Настройки ${p.label}`}
            title="Расширенные настройки"
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground hover:text-destructive"
            disabled={busy}
            onClick={deleteProvider}
            aria-label={`Удалить ${p.label}`}
            title="Удалить"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="border-t border-border/60 px-3 py-3 flex flex-col gap-3">
          {unblockResult && <p role="status" className="rounded bg-muted px-2 py-1 text-[11px] break-words">{unblockResult}</p>}
          {actionError && (
            <p className="rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive break-words" role="alert">
              {actionError}
            </p>
          )}
          {/* Бесплатные токены (стратегия ротации теперь задаётся на уровне пула, §5).
              §5.7: вместо селектора стратегии — ссылка «участвует в пулах: …». */}
          <div className="flex items-center gap-3 flex-wrap">
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
              <Layers className="size-3 shrink-0" aria-hidden="true" />
              Участвует в пулах:{" "}
              {poolNames.length > 0 ? (
                <button
                  type="button"
                  className="text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid truncate"
                  title="Открыть вкладку «LLM-воркеры» с пулами ротации"
                  onClick={() => window.dispatchEvent(new CustomEvent("hub:navigate-tab", { detail: "workers:pools" }))}
                >
                  {poolNames.join(", ")}
                </button>
              ) : (
                <span title="Эндпоинты провайдера не отмечены ни в одном пуле — в ротации не участвуют">ни в одном</span>
              )}
            </span>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-2">Прокси
                <select className="rounded border bg-background px-2 py-1" value={p.useProxy !== false ? "inherit" : "direct"} disabled={busy} onChange={event => void toggleProxy(event.target.value === "inherit")} aria-label={`Прокси ${p.label}`}>
                  <option value="inherit">Общая настройка</option><option value="direct">Напрямую</option>
                </select>
              </label>
              <span className="text-muted-foreground">{p.useProxy === false ? "Прямое соединение" : proxyEnabled ? "Через общий прокси" : "Общий прокси выключен"}</span>
              <HelpTip>Настройка сохраняется для этого провайдера. Общий прокси можно изменить в «Настройки → Подключения». Изменения действуют со следующего запроса.</HelpTip>
            </div>
            <label className="flex items-center gap-1.5 text-xs cursor-pointer ml-auto">
              <Switch checked={p.freeTokens} onCheckedChange={toggleFree} aria-label="Бесплатные токены" />
              <Coins className="size-3 text-muted-foreground" />
              Бесплатные токены
            </label>
          </div>

          <ProviderCapabilitiesPanel providerId={p.id} />

          {/* §пробы (per-provider): вкл/выкл фоновых проб, их интервал (минуты) и
              ручной последовательный прогон по всем моделям × ключам. Бережёт RPD. */}
          <div className="flex items-center gap-3 flex-wrap">
            <label
              className="flex items-center gap-1.5 text-xs cursor-pointer"
              title="Фоновые пробы периодически замеряют скорость эндпоинтов. Выключите или увеличьте интервал, чтобы не тратить дневной лимит (RPD)."
            >
              <Switch
                checked={p.probes.enabled}
                onCheckedChange={toggleProbes}
                aria-label="Фоновые пробы"
                disabled={busy}
              />
              <Radio className="size-3 text-muted-foreground" />
              Фоновые пробы
            </label>
            {p.probes.enabled && (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                каждые
                <Input
                  key={p.probes.intervalMinutes}
                  type="number"
                  min={1}
                  max={1440}
                  defaultValue={p.probes.intervalMinutes}
                  onBlur={(e) => setProbeInterval(Number(e.target.value))}
                  className="h-7 w-16 text-xs"
                  aria-label="Интервал проб, минут"
                  title="Как часто фоново проверять каждый эндпоинт (модель × ключ), минут. По умолчанию 60 — 1 проба в час, чтобы беречь дневной лимит."
                />
                мин
              </label>
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-[11px] font-medium ml-auto"
              disabled={probeAllProgress !== null || busy}
              onClick={runAllProbes}
              title="Проверить все модели и ключи по очереди, с задержкой 1 с между запросами"
            >
              {probeAllProgress ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  Пробы {probeAllProgress.done}/{probeAllProgress.total}
                </>
              ) : (
                <>
                  <Radio className="size-3.5" />
                  Запустить пробы
                </>
              )}
            </Button>
          </div>

          {/* Д24: фоновые пробы идут ТОЛЬКО по эндпоинтам, включённым в пул
              (§пробы 4.2) — замер нужен, чтобы выбрать эндпоинт ДО переключения,
              а вне пула его никто не прочитает. Раньше тумблер при этом выглядел
              рабочим и даже показывал интервал, хотя не делал ничего: отсюда
              замеры «8 дней назад» при включённых пробах «каждые 60 мин». */}
          {p.probes.enabled && poolNames.length === 0 && (
            <p className="flex items-start gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                Фоновые пробы не запускаются: эндпоинты не включены ни в один активный пул. Добавьте их в пул на вкладке
                «LLM-воркеры» — или проверяйте вручную кнопкой «Запустить пробы», она работает независимо от пулов.
              </span>
            </p>
          )}

          {/* Д32: пробы включены, эндпоинты В ПУЛЕ, но замер всё равно просрочен
              многократно. Раньше в этом случае интерфейс молчал: плашка выше
              срабатывала только для эндпоинтов вне пула, поэтому пользователь,
              добавивший модель в пул, терял единственную подсказку и видел
              «замер 8 дней назад» без объяснения. Показываем факт вместо совета:
              на что смотреть, мы не угадаем, а просрочку измерить можем. */}
          {p.probes.enabled && poolNames.length > 0 && staleProbeModels.length > 0 && (
            <p className="flex items-start gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-relaxed text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                Замер устарел вопреки настройке (интервал {p.probes.intervalMinutes} мин):{" "}
                {staleProbeModels.join(", ")}. Пробу мог не пропустить лимит провайдера: нажмите «Запустить пробы» и
                раскройте историю — там будет причина отказа.
              </span>
            </p>
          )}

          {/* §пробы preflight: предполётная проба перед взятием задачи в работу.
              Работает для любых провайдеров (free и paid). Бережёт RPD: пробуем
              только если замер устарел сверх порога актуальности. */}
          <div className="flex items-center gap-3 flex-wrap">
            <label
              className="flex items-center gap-1.5 text-xs cursor-pointer"
              title="Перед взятием задачи в работу сделать короткий пробный вызов выбранного провайдера, если его замер устарел. Если проба не прошла — берётся следующий кандидат. Работает и для бесплатных, и для платных."
            >
              <Switch
                checked={p.probes.preflightEnabled}
                onCheckedChange={togglePreflight}
                aria-label="Предполётные пробы"
                disabled={busy}
              />
              <Gauge className="size-3 text-muted-foreground" />
              Предполётные пробы
            </label>
            {p.probes.preflightEnabled && (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                актуальность
                <Input
                  key={p.probes.preflightFreshnessMinutes}
                  type="number"
                  min={1}
                  max={1440}
                  defaultValue={p.probes.preflightFreshnessMinutes}
                  onBlur={(e) => setPreflightFreshness(Number(e.target.value))}
                  className="h-7 w-16 text-xs"
                  aria-label="Порог актуальности замера, минут"
                  title="Если последний замер/использование свежее этого порога — предполётную пробу пропускаем. По умолчанию 60 минут."
                />
                мин
              </label>
            )}
          </div>

          {/* Список моделей */}
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Модели</h4>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2.5 text-[11px] font-medium border-primary/40 text-primary hover:bg-primary/10 hover:text-primary"
                disabled={discovering || busy}
                onClick={discoverModels}
                title="Запросить список моделей у API провайдера"
              >
                {discovering ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                Обнаружить модели
              </Button>
            </div>

            <TooltipProvider delay={150}>
            <ul className="flex flex-col gap-1.5">
              {p.models.map((m) => {
                const mh = modelHealthOf(m.id)
                const ctx = formatContext(m.contextTokens)
                // Макс. выходных токенов и vision берём из модели, иначе из способностей провайдера.
                const out = formatContext(m.maxOutputTokens ?? p.capabilities.maxOutputTokens)
                const vision = VISION_META[m.vision ?? p.capabilities.vision]
                const mHealth = mh ? HEALTH_META[mh.health] : null
                const failed = mh?.health === "error" || mh?.health === "rate-limited"
                // Есть ли ПРЯМО СЕЙЧАС активная блокировка: квотный hold, удержание
                // любой размерности (rpm/tpm/rpd/…) или открытый circuit breaker
                // (напр. свежий 429 держит брейкер 60 с). §квоты. Пустой 429 не
                // ставит quotaHeldUntil, поэтому именно breaker ловит «горячий» бан.
                const limitActive =
                  !!mh &&
                  (mh.quota.quotaHeldUntil > now ||
                    mh.breakerOpenUntil > now ||
                    mh.quota.dims.some((d) => d.heldUntil > now))
                // health = rate-limit/квота, но удержание уже снято → это ПАМЯТЬ о
                // прошлой ошибке (напр. пустой 429 → брейкер на 60 с давно истёк),
                // а не действующий бан. Показываем иначе, чтобы не пугать.
                const staleLimit = (mh?.health === "rate-limited" || mh?.health === "quota") && !limitActive
                return (
                  <li key={m.id} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5">
                    <div className="flex items-center gap-2">
                      <code className="font-mono text-xs truncate min-w-0 flex-1">{m.id}</code>
                      {ctx ? (
                        <Badge variant="outline" className="text-[10px] font-mono px-1.5">
                          {ctx}
                        </Badge>
                      ) : (
                        /* §4.1: contextTokens не задан — консервативный дефолт провайдера + warning-бейдж */
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 gap-1 border-amber-500/50 text-amber-600 dark:text-amber-400"
                          title={`Размер контекстного окна не указан — используется консервативный дефолт провайдера (${formatContext(p.capabilities.maxContextTokens) ?? "?"}). Укажите contextTokens модели или включите «неограниченный контекст» на пуле.`}
                        >
                          <AlertTriangle className="size-2.5" aria-hidden="true" />
                          контекст?
                        </Badge>
                      )}
                      {out && (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-mono px-1.5"
                          title="Максимум выходных токенов на один ответ"
                        >
                          вывод {out}
                        </Badge>
                      )}
                      <Badge
                        className={cn("text-[10px] px-1.5 font-medium border-0", vision.className)}
                        title="Поддержка распознавания изображений (vision)"
                      >
                        {vision.label}
                      </Badge>
                      {/* Бейдж бенча (§4): reference/capable/…; ховер — сила модели по 3 осям.
                          Приоритет: «без tools» (жёсткое исключение из ротации) → «ждёт дотеста»
                          (отложена по лимиту, §3а) → конкретный бейдж прошлого прогона. */}
                      {m.supportsTools === false ? (
                        <Badge
                          variant="outline"
                          className="gap-1 border-destructive/40 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive"
                          title="Провайдер ответил 400 «tool calling is not supported» на реальной задаче — модель не умеет вызывать инструменты. Воркер всегда отправляет инструменты, поэтому такая модель как воркер непригодна и автоматически исключена из ротации (у других провайдеров та же модель не затрагивается). Снять пометку можно, включив модель заново после проверки."
                        >
                          <Wrench className="size-2.5" aria-hidden="true" />
                          без tools
                        </Badge>
                      ) : mh?.benchPending ? (
                        <Badge
                          variant="outline"
                          className="gap-1 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                          title="Прогон отложен по лимиту/инфре — модель дотестируется при следующем «Пуске» или автоматически по таймеру"
                        >
                          ждёт дотеста
                        </Badge>
                      ) : (
                        mh?.benchBadge && <BenchBadgeChip badge={mh.benchBadge} axes={mh.benchAxes} />
                      )}
                      {/* Статус здоровья показываем только при проблеме — «ok» дублирует зелёный OK в сводке ниже.
                          Если лимит уже снят (staleLimit) — не пугаем красным: показываем нейтрально,
                          что это память о прошлой ошибке, а модель сейчас доступна. */}
                      {mHealth &&
                        mh?.health !== "ok" &&
                        (staleLimit ? (
                          <Badge
                            variant="secondary"
                            className="text-[10px] gap-1 text-muted-foreground"
                            title={`Последний ответ был «${mHealth.label}», но удержание уже снято — модель сейчас доступна. Это память о прошлой ошибке, а не активный бан.${mh?.quota.windowResetAt > now ? ` Ближайший сброс окна квоты: ${formatUntil(mh.quota.windowResetAt)}.` : ""}`}
                          >
                            был {mHealth.label} · доступна
                          </Badge>
                        ) : (
                          <Badge variant={mHealth.variant} className="text-[10px] gap-1">
                            {mHealth.label}
                          </Badge>
                        ))}
                      {/* Фоновые пробы провайдера выключены — свежая скорость не обновляется автоматически. */}
                      {!p.probes.enabled && (
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 gap-1 border-muted-foreground/30 text-muted-foreground"
                          title="Фоновые пробы этого провайдера выключены — скорость не обновляется автоматически. Включите пробы или запустите их вручную кнопкой «Запустить пробы»."
                        >
                          <Radio className="size-2.5" aria-hidden="true" />
                          пробы выкл
                        </Badge>
                      )}
                      <Switch
                        checked={m.enabled}
                        disabled={busy}
                        onCheckedChange={(v) => toggleModel(m.id, v)}
                        aria-label={`Модель ${m.id} активна`}
                        className="scale-90"
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 text-muted-foreground"
                        disabled={probingModel === m.id}
                        onClick={() => probeModel(m.id)}
                        aria-label={`Проверить модель ${m.id}`}
                        title="Проверить подключение"
                      >
                        {probingModel === m.id ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <Radio className="size-3" />
                        )}
                      </Button>
                      <Button type="button" variant="ghost" size="icon" className="size-6 text-muted-foreground" disabled={busy || probeAllProgress !== null || probingModel !== null} onClick={() => void unblock(m.id)} aria-label={`Разблокировать модель ${m.id}`} title="Снять локальные блокировки этой модели без проверки подключения"><UnlockKeyhole className="size-3" /></Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 text-muted-foreground hover:text-destructive disabled:opacity-40"
                        disabled={busy || p.models.length <= 1}
                        onClick={() => removeModel(m.id)}
                        aria-label={`Удалить модель ${m.id}`}
                        title={p.models.length <= 1 ? "Нужна хотя бы одна модель" : "Удалить модель"}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                    {failed && mh?.healthDetail && (
                      <p
                        className={cn(
                          "mt-1 rounded px-2 py-1 text-[11px] break-words",
                          // Лимит снят → приглушённо, как «последняя» ошибка; активный сбой → красным.
                          staleLimit ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive",
                        )}
                      >
                        {staleLimit ? "Последняя ошибка (не активна): " : "Проверка не пройдена: "}
                        {mh.healthDetail}
                      </p>
                    )}
                    {mh && (mh.tasksDone + mh.tasksFailed > 0 || mh.avgTps > 0) && (
                      <p className="mt-1 text-[10px] text-muted-foreground flex items-center gap-1.5 flex-wrap">
                        {mh.tasksDone + mh.tasksFailed > 0 && (
                          <span>
                            {mh.tasksDone} ок / {mh.tasksFailed} ошиб
                          </span>
                        )}
                        {(() => {
                          // Тренд (скользящая медиана 5 из журнала событий) —
                          // то же число, что и линия «тренд (медиана 5)» в окне
                          // графика; откат на медиану окна ротора / EWMA avgTps.
                          const displayTps = mh.trendTps > 0 ? mh.trendTps : mh.medianTps > 0 ? mh.medianTps : mh.avgTps
                          if (!(displayTps > 0)) return null
                          // «Холодная» скорость — замерена только пробами (реальных задач ещё нет).
                          const isCold = mh.tasksDone + mh.tasksFailed === 0
                          return (
                            <>
                              <button
                                type="button"
                                onClick={() => setSpeedModel(m.id)}
                                title="Тренд скорости (медиана 5 последних замеров) · открыть график"
                                className={cn(
                                  "inline-flex items-center gap-0.5 rounded px-1 py-px font-medium transition-colors cursor-pointer",
                                  isCold
                                    ? "bg-muted text-muted-foreground hover:text-foreground"
                                    : "bg-primary/10 text-primary hover:bg-primary/20",
                                )}
                              >
                                <Gauge className="size-3" />
                                {displayTps} ток/с
                                {isCold && <span className="opacity-70">· проба</span>}
                              </button>
                              {mh.lastSampleAt > 0 && (
                                <span className="text-muted-foreground" title={`Последний замер: ${fmtClock(mh.lastSampleAt, true)}`}>
                                  {fmtAgo(mh.lastSampleAt)}
                                </span>
                              )}
                            </>
                          )
                        })()}
                        {mh.avgLatencyMs > 0 && <span>~{mh.avgLatencyMs} мс</span>}
                      </p>
                    )}
                    {/* Fallback: у модели ещё не было ни одного УСПЕШНОГО замера (только
                        ошибки/429), поэтому блок скорости выше скрыт. Но обращение
                        БЫЛО (проба/задача пишут событие независимо от исхода) — покажем
                        когда именно, чтобы «последнее обращение» не пропадало для
                        моделей, которые пока только отбивают запросы. */}
                    {mh && !(mh.tasksDone + mh.tasksFailed > 0 || mh.avgTps > 0) && mh.lastSampleAt > 0 && (
                      <p className="mt-1 text-[10px] text-muted-foreground">
                        <span title={`Последнее обращение (проба или задача): ${fmtClock(mh.lastSampleAt, true)}`}>
                          последнее обращение: {fmtAgo(mh.lastSampleAt)}
                        </span>
                      </p>
                    )}
                    {mh && <QuotaSummary quota={mh.quota} />}
                  </li>
                )
              })}
            </ul>
            </TooltipProvider>

            {/* График истории скорости выбранной модели */}
            {/*
              key={speedModel}: при выборе другой модели диалог пересоздаётся, поэтому
              его локальное состояние (окно графика, произвольный период) начинается
              с нуля БЕЗ сбрасывающего useEffect. Так рекомендует React вместо
              "синхронизации" состояния с пропсом через эффект.
            */}
            <SpeedHistoryDialog
              key={speedModel ?? "closed"}
              providerId={p.id}
              model={speedModel}
              onClose={() => setSpeedModel(null)}
            />

            {/* Добавить модель */}
            <form
              className="flex items-center gap-1.5 mt-0.5"
              onSubmit={(e) => {
                e.preventDefault()
                if (e.nativeEvent instanceof KeyboardEvent && (e.nativeEvent as KeyboardEvent).isComposing) return
                void addModel(newModel)
                setNewModel("")
              }}
            >
              <Input
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
                placeholder="id модели (напр. glm-5.2)"
                className="h-7 font-mono text-xs"
              />
              <Button type="submit" variant="outline" size="sm" className="h-7 px-2 text-[11px]" disabled={busy || !newModel.trim()}>
                <Plus className="size-3" />
                Модель
              </Button>
            </form>

            {/* Результат авто-обнаружения: табы-страницы по ключам (у разных
                ключей может быть разный доступ к моделям). Номер вместо имени
                ключа — компактнее; сам ключ показывается в title таба. */}
            {Object.keys(discoveryByKey).length > 0 && (
              <div className="mt-1 rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-xs">
                {Object.keys(discoveryByKey).length > 1 && (
                  <div role="tablist" aria-label="Результаты по ключам" className="mb-1.5 flex items-center gap-1">
                    {Object.keys(discoveryByKey).map((kid, i) => {
                      const key = p.keys.find((k) => k.id === kid)
                      const active = discoveryTab === kid
                      return (
                        <button
                          key={kid}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setDiscoveryTab(kid)}
                          title={`Ключ: ${key?.apiKeyEnv || kid || "локальный"}`}
                          className={cn(
                            "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors",
                            active
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border bg-background text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {i + 1}
                        </button>
                      )
                    })}
                  </div>
                )}
                {!discovery ? null : !discovery.ok ? (
                  <p className="text-destructive break-words">Не удалось получить список: {discovery.error}</p>
                ) : discovery.models.filter((m) => !discovery.known.includes(m.id)).length === 0 ? (
                  <p className="text-muted-foreground">Новых моделей не найдено ({discovery.models.length} всего).</p>
                ) : (
                  <div className="flex flex-col gap-1">
                    <p className="text-muted-foreground text-[11px]">Найденные модели (нажмите, чтобы добавить):</p>
                    <div className="flex flex-wrap gap-1">
                      {discovery.models
                        .filter((m) => !discovery.known.includes(m.id))
                        .map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            disabled={busy}
                            onClick={() => addDiscovered(m)}
                            className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 font-mono text-[11px] hover:border-primary hover:text-primary transition-colors"
                          >
                            <Plus className="size-3" />
                            {m.id}
                            <DiscoveredHints m={m} />
                          </button>
                        ))}
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setDiscoveryByKey({})
                    setDiscoveryTab(null)
                  }}
                  className="mt-1 text-[10px] text-muted-foreground hover:text-foreground"
                >
                  скрыть
                </button>
              </div>
            )}
          </section>

          {/* Пул ключей */}
          <section className="flex flex-col gap-1.5">
            <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Ключи
            </h4>
            {p.keys.length === 0 ? (
              <p className="text-[11px] text-muted-foreground">Ключей нет (локальный провайдер без авторизации).</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {p.keys.map((k) => {
                  const kHealth = HEALTH_META[k.health]
                  const secret = k.apiKey ?? ""
                  const revealed = revealedKeys.has(k.id)
                  const toggleReveal = () =>
                    setRevealedKeys((s) => {
                      const n = new Set(s)
                      if (n.has(k.id)) n.delete(k.id)
                      else n.add(k.id)
                      return n
                    })
                  return (
                    <li
                      key={k.id}
                      className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 flex items-center gap-2"
                    >
                      <KeyRound className="size-3 shrink-0 text-muted-foreground" />
                      <code className="font-mono text-xs truncate min-w-0 flex-1">
                        {secret ? (revealed ? secret : maskSecret(secret)) : "—"}
                      </code>
                      {secret && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-6 shrink-0 text-muted-foreground"
                          onClick={toggleReveal}
                          aria-label={revealed ? "Скрыть ключ" : "Показать ключ"}
                          title={revealed ? "Скрыть ключ" : "Показать ключ"}
                        >
                          {revealed ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                        </Button>
                      )}
                      {k.keyPresent ? (
                        <span className="text-[10px] text-emerald-600 dark:text-emerald-400">задан</span>
                      ) : (
                        <span className="text-[10px] text-amber-600 dark:text-amber-400">нет ключа</span>
                      )}
                      <Badge variant={kHealth.variant} className="text-[10px]">
                        {kHealth.label}
                      </Badge>
                      <Switch
                        checked={k.enabled}
                        disabled={busy}
                        onCheckedChange={(v) => toggleKey(k.id, v)}
                        aria-label={`Ключ ${k.id} активен`}
                        className="scale-90"
                      />
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 text-muted-foreground hover:text-destructive"
                        disabled={busy}
                        onClick={() => removeKey(k.id)}
                        aria-label={`Удалить ключ ${k.id}`}
                        title="Удалить ключ"
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
            <form
              className="flex items-center gap-1.5 mt-0.5"
              onSubmit={(e) => {
                e.preventDefault()
                if (e.nativeEvent instanceof KeyboardEvent && (e.nativeEvent as KeyboardEvent).isComposing) return
                void addKey(newKeyEnv)
                setNewKeyEnv("")
              }}
            >
              <Input
                type="password"
                value={newKeyEnv}
                onChange={(e) => setNewKeyEnv(e.target.value)}
                placeholder="вставьте API-ключ"
                autoComplete="off"
                className="h-7 font-mono text-xs"
              />
              <Button type="submit" variant="outline" size="sm" className="h-7 px-2 text-[11px]" disabled={busy || !newKeyEnv.trim()}>
                <Plus className="size-3" />
                Ключ
              </Button>
            </form>
          </section>

          {/* Сессионная статистика провайдера */}
          <p className="text-[11px] text-muted-foreground border-t border-border/60 pt-2">
            сессия: <span className="text-foreground">{p.stats.tasksDone}</span> ок /{" "}
            <span className="text-foreground">{p.stats.tasksFailed}</span> ошиб ·{" "}
            {p.stats.workerTokens.toLocaleString("ru")} ток ·{" "}
            <span className="text-emerald-600 dark:text-emerald-400">
              −{p.stats.savedTokens.toLocaleString("ru")}
            </span>{" "}
            сэконом.
            {p.stats.inFlight > 0 && <span className="text-primary"> · {p.stats.inFlight} в работе</span>}
          </p>
        </div>
      )}
    </li>
  )
}

const selectClass =
  "h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm text-foreground shadow-xs focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 outline-none [&_option]:bg-popover [&_option]:text-popover-foreground"

const VISION_OPTIONS: Array<{ value: VisionCapability; label: string }> = [
  { value: "none", label: "нет" },
  { value: "weak", label: "слабое" },
  { value: "full", label: "полное" },
]

/** Строка результата «Проверить подключение» одного ключа/модели. */
function TestResult({ state }: { state?: TestState }) {
  if (!state) return null
  return (
    <p
      role="status"
      className={cn(
        "mt-1 flex items-start gap-1 text-[11px]",
        state.status === "ok"
          ? "text-emerald-600 dark:text-emerald-400"
          : state.status === "error"
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {state.status === "testing" ? (
        <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin" />
      ) : state.status === "ok" ? (
        <BadgeCheck className="mt-0.5 size-3 shrink-0" />
      ) : (
        <X className="mt-0.5 size-3 shrink-0" />
      )}
      <span className="min-w-0 break-all">
        {state.status === "testing" ? "проверка подключения…" : state.message}
      </span>
    </p>
  )
}

/**
 * Подпись поля с иконкой-подсказкой (tooltip). Иконка объясняет назначение
 * параметра и рекомендуемое значение по умолчанию, чтобы оператору не нужно было
 * держать это в голове.
 */
function FieldLabel({
  htmlFor,
  children,
  hint,
}: {
  htmlFor?: string
  children: React.ReactNode
  hint: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-1">
      <Label htmlFor={htmlFor} className="text-xs">
        {children}
      </Label>
      <HelpTip>{hint}</HelpTip>
    </div>
  )
}

/** Иконка-подсказка без подписи — для встраивания в существующие метки полей. */
function HintIcon({ hint }: { hint: React.ReactNode }) {
  return (
    <HelpTip>{hint}</HelpTip>
  )
}

/**
 * Диалог создания/редактирования провайдера.
 *
 * По умолчанию видны только базовые параметры (ID, API-формат, Base URL)
 * и список API-ключей. Блок моделей появляется лишь после ввода хотя бы одного
 * ключа. Числовые дефолты моделей и Base URL показываются как placeholder (не
 * value): пустое поле на сохранении заменяется дефолтом (см. formToPayload).
 *
 * «Проверить подключение» у ключа/модели требует сохранённого провайдера, поэтому
 * onTest сперва апсертит черновик (idempotent POST по id), затем пингует /probe —
 * тест доступен и до первого явного «Сохранить».
 */
function ProviderDialog({
  open,
  onOpenChange,
  isEdit,
  form,
  setForm,
  error,
  pending,
  itemTests,
  onTest,
  onDiscover,
  onDiscoverLimits,
  onResetLimits,
  onSubmit,
  modelHealth,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  isEdit: boolean
  form: ProviderForm
  setForm: React.Dispatch<React.SetStateAction<ProviderForm>>
  error: string | null
  pending: boolean
  itemTests: Record<string, TestState>
  onTest: (tkey: string, opts: { model?: string; keyId?: string }) => void
  onDiscover: (keyValue?: string) => Promise<ModelDiscoveryResult>
  onDiscoverLimits: (models?: string[]) => Promise<LimitDiscoveryResult>
  onResetLimits: (
    sources: Array<"429" | "headers" | "declared">,
    model?: string,
    scope?: "provider" | "all-models",
  ) => Promise<boolean>
  onSubmit: () => void
  /** Д73: рантайм-телеметрия моделей — источник бейджей «эффективный + все известные значения». */
  modelHealth: ModelHealth[]
}) {
  const set = <K extends keyof ProviderForm>(key: K, value: ProviderForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  // Какие ключи/модели сейчас в режиме редактирования (иначе — компактный показ
  // с кнопками тест/редактировать/удалить). Незаполненные элементы стартуют в
  // режиме редактирования; заполненные (при открытии существующего) — свёрнуты.
  // Считаются ОДИН РАЗ при монтаже (ленивый инициализатор useState). Раньше это
  // делал useEffect по [open] с тремя setState — каскадный рендер и предупреждение
  // react-hooks/set-state-in-effect. Свежий монтаж на каждое открытие обеспечивает
  // key на точке вызова, поэтому эффект больше не нужен.
  const [editKeys, setEditKeys] = useState<Set<string>>(
    () => new Set(form.keys.filter((k) => !k.value.trim()).map((k) => k.id)),
  )
  const [editModels, setEditModels] = useState<Set<string>>(
    () => new Set(form.models.filter((m) => !m.id.trim()).map((m) => m.uid)),
  )
  // Какие ключи показаны открытым текстом (по умолчанию — все скрыты).
  const [revealKeys, setRevealKeys] = useState<Set<string>>(new Set())

  const hasAnyKey = form.keys.some((k) => k.value.trim())

  // --- Ключи ---
  const addKey = () => {
    const nk = makeDraftKey()
    setForm((f) => ({ ...f, keys: [...f.keys, nk] }))
    setEditKeys((s) => new Set(s).add(nk.id))
  }
  const updateKey = (id: string, value: string) =>
    setForm((f) => ({ ...f, keys: f.keys.map((k) => (k.id === id ? { ...k, value } : k)) }))
  const removeKey = (id: string) =>
    setForm((f) => ({ ...f, keys: f.keys.filter((k) => k.id !== id) }))
  const toggleReveal = (id: string) =>
    setRevealKeys((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const editKey = (id: string) => setEditKeys((s) => new Set(s).add(id))
  const doneKey = (id: string) =>
    setEditKeys((s) => {
      const n = new Set(s)
      n.delete(id)
      return n
    })

  // --- Модели ---
  const addModel = () => {
    const nm = makeDraftModel()
    setForm((f) => ({ ...f, models: [...f.models, nm] }))
    setEditModels((s) => new Set(s).add(nm.uid))
  }
  const updateModel = (uid: string, patch: Partial<DraftModel>) =>
    setForm((f) => ({ ...f, models: f.models.map((m) => (m.uid === uid ? { ...m, ...patch } : m)) }))
  const removeModel = (uid: string) =>
    setForm((f) => ({ ...f, models: f.models.filter((m) => m.uid !== uid) }))
  const editModel = (uid: string) => setEditModels((s) => new Set(s).add(uid))
  const doneModel = (uid: string) =>
    setEditModels((s) => {
      const n = new Set(s)
      n.delete(uid)
      return n
    })

  // --- Обнаружение моделей (запрос списка у API провайдера) ---
  const [discovering, setDiscovering] = useState(false)
  const [refreshingLimits, setRefreshingLimits] = useState(false)
  // Результаты по КАЖДОМУ заполненному ключу формы: табы-страницы (1, 2, …).
  const [discoveryByKey, setDiscoveryByKey] = useState<Record<string, ModelDiscoveryResult>>({})
  const [discoveryTab, setDiscoveryTab] = useState<string | null>(null)
  const discovery = discoveryTab !== null ? (discoveryByKey[discoveryTab] ?? null) : null
  // Сброс результатов обнаружения при повторном открытии обеспечивает key на точке
  // вызова (свежий монтаж), а не useEffect по [open] с setState.

  const discoverModels = async () => {
    setDiscovering(true)
    setDiscoveryByKey({})
    setDiscoveryTab(null)
    try {
      // Каждым заполненным ключом формы — у разных аккаунтов разный доступ.
      const filled = form.keys.filter((k) => k.value.trim())
      const targets = filled.length > 0 ? filled : [{ id: "", value: "" }]
      const results: Record<string, ModelDiscoveryResult> = {}
      for (const k of targets) {
        results[k.id] = await onDiscover(k.value.trim() || undefined)
      }
      setDiscoveryByKey(results)
      setDiscoveryTab(targets[0].id)
    } finally {
      setDiscovering(false)
    }
  }

  // Кнопка «Обновить лимиты от провайдера»: каскад API -> заголовки. Мержит
  // пришедшие значения в declaredLimits каждой модели, НЕ затирая ручной ввод
  // (непустое поле остаётся). API точнее заголовков, поэтому имеет приоритет.
  const [resettingLimits, setResettingLimits] = useState(false)
  // Д73: удаление лимитов по выбранным источникам (дропдаун). model — если задан,
  // чистим только эту модель; иначе провайдера целиком (все модели + provider declared).
  const deleteLimits = async (
    sources: Array<"429" | "headers" | "declared">,
    model?: string,
    scope?: "provider" | "all-models",
  ) => {
    if (sources.length === 0) return
    const names: Record<string, string> = { headers: "из заголовков/API", "429": "полученные обучением (429)", declared: "введённые вручную" }
    const what = sources.map((s) => names[s]).join(", ")
    const where = model
      ? `модели «${model}»`
      : scope === "provider"
        ? "провайдера (общий лимит)"
        : scope === "all-models"
          ? "всех моделей"
          : "провайдера (все модели)"
    if (!window.confirm(`Удалить лимиты ${what} у ${where}? Действие необратимо.`)) return
    setResettingLimits(true)
    try {
      const ok = await onResetLimits(sources, model, scope)
      // Конфиг очищен на сервере, но открытая форма живёт своей жизнью:
      // без локальной синхронизации старые значения остались бы в полях и
      // «Сохранить» записал бы их обратно — удаление «не работало».
      if (ok && sources.includes("declared")) {
        const touchProvider = scope !== "all-models" && model === undefined
        const touchModels = scope !== "provider"
        setForm((f) => ({
          ...f,
          declaredLimits: touchProvider ? {} : f.declaredLimits,
          models: touchModels
            ? f.models.map((m) =>
                model !== undefined && m.id.trim() !== model ? m : { ...m, declaredLimits: {} },
              )
            : f.models,
        }))
      }
    } finally {
      setResettingLimits(false)
    }
  }
  // Д73: «Обновить лимиты» на трёх уровнях. onlyModel — обновить одну модель
  // (per-model кнопка); без него — все модели. Провайдерский declared ручной и из
  // per-discover не заполняется, поэтому кнопка провайдера тоже обновляет модели.
  const refreshLimits = async (onlyModel?: string) => {
    setRefreshingLimits(true)
    try {
      const r = await onDiscoverLimits(onlyModel ? [onlyModel] : undefined)
      if (!r.ok) return
      setForm((f) => ({
        ...f,
        models: f.models.map((m) => {
          const id = m.id.trim()
          if (onlyModel && id !== onlyModel) return m
          const next = mergeDeclaredLimits(m.declaredLimits, r.apiPerModel?.[id], r.headerPerModel?.[id])
          if (next === m.declaredLimits) return m
          return { ...m, declaredLimits: next }
        }),
      }))
    } finally {
      setRefreshingLimits(false)
    }
  }

  // Автозаполнение паспорта модели из реестра models.dev: срабатывает при уходе
  // из поля id (blur) и при добавлении обнаруженной модели. Заполняет ТОЛЬКО
  // пустые поля — ручной ввод неприкосновенен (сохранённое значение
  // приоритетнее реестра и в рантайме). vision меняется лишь у «свежего»
  // черновика, который оператор ещё не трогал; у загруженного из конфига
  // значение уже сохранено и потому выигрывает. reasoningOptions обновляем
  // всегда: это возможности модели из реестра, а не настройка оператора.
  const fillDraftFromRegistry = async (uid: string, modelId: string) => {
    const pid = form.id.trim()
    const id = modelId.trim()
    if (!pid || !id) return
    const hit = await lookupRegistry(pid, id)
    if (!hit) return
    setForm((f) => ({
      ...f,
      models: f.models.map((x) => {
        if (x.uid !== uid) return x
        return {
          ...x,
          contextTokens: !x.contextTokens.trim() && hit.context ? String(hit.context) : x.contextTokens,
          maxOutputTokens: !x.maxOutputTokens.trim() && hit.output ? String(hit.output) : x.maxOutputTokens,
          vision: x.fresh && !x.visionTouched ? (hit.vision ? "full" : "none") : x.vision,
          reasoningOptions: hit.reasoningOptions,
        }
      }),
    }))
  }

  // Добавляет обнаруженную модель в форму (без дублей по id). Способности из
  // «паспорта» /models (§2.6 п.1) — vision, контекст, лимит вывода — сразу
  // подставляются в поля, чтобы не заполнять вручную (RPM снимется пробой).
  // Черновик создаётся ДО setForm: uid нужен для дозаполнения из реестра —
  // «паспорт» /models не отдаёт reasoningOptions и может не знать контекста.
  const addDiscovered = (m: DiscoveredItem) => {
    const draft: DraftModel = {
      ...makeDraftModel(),
      id: m.id,
      vision: visionFromFeatures(m.features),
      contextTokens: m.contextTokens ? String(m.contextTokens) : "",
      maxOutputTokens: m.maxOutputTokens ? String(m.maxOutputTokens) : "",
    }
    setForm((f) => {
      if (f.models.some((x) => x.id.trim() === m.id)) return f
      return { ...f, models: [...f.models, draft] }
    })
    void fillDraftFromRegistry(draft.uid, m.id)
    // Помечаем модель известной во всех табах-ключах.
    setDiscoveryByKey((all) => {
      const next: Record<string, ModelDiscoveryResult> = {}
      for (const [kid, d] of Object.entries(all)) next[kid] = { ...d, known: [...d.known, m.id] }
      return next
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader>
          <DialogTitle>{isEdit ? "Настройки провайдера" : "Новый LLM-провайдер"}</DialogTitle>
          <DialogDescription>
            Вставьте API-ключ напрямую — по умолчанию он скрыт, откройте «глазиком» при необходимости. Блок
            моделей появится после ввода первого ключа. Дефолты полей показаны серым: пустое поле подставит
            дефолт при сохранении.
          </DialogDescription>
        </DialogHeader>

        {/* Базовые параметры */}
        <TooltipProvider>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5 col-span-2">
              <FieldLabel
                htmlFor="prov-id"
                hint="Уникальный идентификатор провайдера (slug из строчных букв, цифр и дефисов). Он же используется как отображаемое имя и в ссылках пулов ротации. При изменении id ссылки во всех пулах переносятся автоматически."
              >
                ID (slug)
              </FieldLabel>
              <Input
                id="prov-id"
                value={form.id}
                onChange={(e) => set("id", e.target.value)}
                placeholder="forge"
                className="h-8 font-mono text-xs"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <FieldLabel
                htmlFor="prov-protocol"
                hint="Формат HTTP-API эндпоинта. «OpenAI» — совместимый с /v1/chat/completions (подходит большинству: OpenAI, Groq, Together, локальные Ollama/vLLM и OpenAI-совместимые прокси). «Anthropic» — нативный API Claude (/v1/messages). По умолчанию: OpenAI."
              >
                API-формат
              </FieldLabel>
              <select
                id="prov-protocol"
                value={form.protocol}
                onChange={(e) => set("protocol", e.target.value as ProviderProtocol)}
                className={selectClass}
              >
                <option value="openai">{PROTOCOL_LABEL.openai}</option>
                <option value="anthropic">{PROTOCOL_LABEL.anthropic}</option>
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <FieldLabel
                htmlFor="prov-tc"
                hint="Как модели передаются MCP-инструменты. «native» — через поле tools API, модель отвечает структурированными tool_calls (для провайдеров с настоящим function-calling — почти все крупные API). «json-prompt» — схемы инструментов вшиваются в системный промпт, а вызов парсится из текста ответа (fallback для мелких/локальных моделей без нативной поддержки). По умолчанию: native — переключайте на json-prompt, только если модель игнорирует инструменты."
              >
                Tool calling
              </FieldLabel>
              <select
                id="prov-tc"
                value={form.toolCalling}
                onChange={(e) => set("toolCalling", e.target.value as ToolCallingMode)}
                className={selectClass}
              >
                <option value="native">native</option>
                <option value="json-prompt">json-prompt</option>
              </select>
            </div>

            <div className="flex flex-col gap-1.5 col-span-2">
              <FieldLabel
                htmlFor="prov-url"
                hint="Базовый URL API без пути метода (например https://api.groq.com/openai/v1). К нему хаб добавляет /chat/completions или /messages в зависимости от API-формата. Для локального провайдера укажите адрес вида http://localhost:11434/v1."
              >
                Base URL
              </FieldLabel>
              <Input
                id="prov-url"
                value={form.baseUrl}
                onChange={(e) => set("baseUrl", e.target.value)}
                placeholder={FIELD_DEFAULTS.baseUrl}
                className="h-8 font-mono text-xs"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <FieldLabel
                htmlFor="prov-conc"
                hint="Сколько запросов к этому провайдеру хаб держит «в полёте» одновременно. Если лимит достигнут, задачу подхватит следующий провайдер по ротации. Защищает ключ/эндпоинт от перегруза. По умолчанию: 2 — увеличивайте для мощных провайдеров, снижайте до 1 для слабых или строго лимитированных."
              >
                Параллелизм
              </FieldLabel>
              <Input
                id="prov-conc"
                type="number"
                min={1}
                value={form.maxConcurrent}
                onChange={(e) => set("maxConcurrent", e.target.value)}
                placeholder={String(FIELD_DEFAULTS.maxConcurrent)}
                className="h-8 text-xs"
              />
            </div>
          </div>
        </TooltipProvider>

        {/* Лимиты провайдера — общий потолок на все модели/ключи (Д34). */}
        <TooltipProvider>
          <section className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Лимиты провайдера
              <HintIcon hint="Общий потолок на весь провайдер: суммируется по всем моделям и ключам этого провайдера. Действует ОДНОВРЕМЕННО с лимитами моделей — запрос блокируется, если переполнено любое ведро. Пусто = не задано (лимит выучивается по 429). Эти ручные значения приоритетнее заголовков x-ratelimit-* и НЕ перетираются кнопкой «Обновить лимиты». Бейджи под полями показывают сводное знание ПО МОДЕЛЯМ (минимум) — «вручную» на бейдже при пустом поле значит, что значение введено у модели ниже. Кнопка «Удалить» здесь чистит выбранный источник и у провайдера, и у всех моделей." />
            </span>
              <div className="flex items-center gap-1.5">
                <RefreshLimitsButton
                  compact
                  busy={refreshingLimits || discovering || pending}
                  onClick={() => refreshLimits()}
                  title="Запросить лимиты у API/заголовков провайдера и заполнить пустые поля моделей"
                />
                {/* Бейджи под полями показывают и знание МОДЕЛЕЙ (агрегат),
                    поэтому удаление отсюда — полное: провайдер + все модели.
                    Иначе «Введённые вручную» не убирало бы то, что видно под
                    полями, если ручной ввод живёт на уровне моделей. */}
                <DeleteLimitsDropdown
                  compact
                  busy={resettingLimits || refreshingLimits || discovering || pending}
                  avail={{
                    headers: modelHealth.some((h) => dimsHaveSource(h.quota.dims, "headers")),
                    "429": modelHealth.some((h) => dimsHaveSource(h.quota.dims, "429")),
                    declared:
                      hasAnyDeclaredDraft(form.declaredLimits) ||
                      form.models.some((m) => hasAnyDeclaredDraft(m.declaredLimits)),
                  }}
                  onDelete={(sources) => deleteLimits(sources, undefined, undefined)}
                />
              </div>
            </div>
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
              {DECLARED_DIMS.map(({ dim, label }) => (
                <label key={dim} className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                  <span>{label}</span>
                  <Input
                    type="number"
                    min={0}
                    value={form.declaredLimits[dim] ?? ""}
                    onChange={(e) => set("declaredLimits", { ...form.declaredLimits, [dim]: e.target.value })}
                    placeholder="—"
                    className="h-7 text-xs"
                    aria-label={`Лимит провайдера ${label}`}
                  />
                  <LimitSourceBadges dim={aggregateProviderDim(modelHealth, dim)} />
                </label>
              ))}
            </div>
          </section>
        </TooltipProvider>

        {/* Ключи */}
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              API-ключи
            </h4>
            <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={addKey}>
              <Plus className="size-3" />
              Ключ
            </Button>
          </div>

          {form.keys.length === 0 ? (
            <p className="text-[11px] text-muted-foreground rounded-md bg-muted/40 px-2 py-1.5">
              Ключей нет. Для провайдеров с авторизацией вставьте API-ключ; локальному провайдеру
              (localhost) ключ не нужен.
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {form.keys.map((k) => {
                const editing = editKeys.has(k.id)
                const revealed = revealKeys.has(k.id)
                const tkey = `key:${k.id}`
                const test = itemTests[tkey]
                return (
                  <li key={k.id} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5">
                    <div className="flex items-center gap-2">
                      <KeyRound className="size-3 shrink-0 text-muted-foreground" />
                      {editing ? (
                        <>
                          <Input
                            value={k.value}
                            type={revealed ? "text" : "password"}
                            autoFocus
                            autoComplete="off"
                            onChange={(e) => updateKey(k.id, e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.key === "Enter" &&
                                !e.nativeEvent.isComposing &&
                                e.keyCode !== 229 &&
                                k.value.trim()
                              ) {
                                e.preventDefault()
                                doneKey(k.id)
                              }
                            }}
                            placeholder="вставьте API-ключ"
                            className="h-7 flex-1 font-mono text-xs"
                          />
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground"
                            onClick={() => toggleReveal(k.id)}
                            aria-label={revealed ? "Скрыть ключ" : "Показать ключ"}
                            title={revealed ? "Скрыть ключ" : "Показать ключ"}
                          >
                            {revealed ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground disabled:opacity-40"
                            disabled={!k.value.trim()}
                            onClick={() => doneKey(k.id)}
                            aria-label="Готово"
                            title="Готово"
                          >
                            <Check className="size-3" />
                          </Button>
                        </>
                      ) : (
                        <>
                          <code className="font-mono text-xs break-all min-w-0 flex-1">
                            {k.value ? (revealed ? k.value : maskSecret(k.value)) : "—"}
                          </code>
                          {k.value && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-6 text-muted-foreground"
                              onClick={() => toggleReveal(k.id)}
                              aria-label={revealed ? "Скрыть ключ" : "Показать ключ"}
                              title={revealed ? "Скрыть ключ" : "Показать ключ"}
                            >
                              {revealed ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground disabled:opacity-40"
                            disabled={pending}
                            onClick={() => onTest(tkey, { keyId: k.id })}
                            aria-label="Проверить ключ"
                            title="Проверить подключение"
                          >
                            {test?.status === "testing" ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <Radio className="size-3" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground"
                            onClick={() => editKey(k.id)}
                            aria-label="Редактировать ключ"
                            title="Редактировать"
                          >
                            <Pencil className="size-3" />
                          </Button>
                        </>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 text-muted-foreground hover:text-destructive"
                        onClick={() => removeKey(k.id)}
                        aria-label="Удалить ключ"
                        title="Удалить"
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                    <TestResult state={test} />
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        {/* Модели — появляются только после ввода хотя бы одного ключа */}
        {hasAnyKey && (
          <section className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Модели</h4>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-[11px] border-primary/40 text-primary hover:bg-primary/10 hover:text-primary"
                  disabled={discovering || pending}
                  onClick={discoverModels}
                  title="Запросить список моделей у API провайдера"
                >
                  {discovering ? <Loader2 className="size-3 animate-spin" /> : <Sparkles className="size-3" />}
                  Обнаружить модели
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-[11px]"
                  disabled={refreshingLimits || discovering || pending}
                  onClick={() => refreshLimits()}
                  title="Запросить лимиты у API/заголовков провайдера и заполнить пустые поля всех моделей"
                >
                  {refreshingLimits ? <Loader2 className="size-3 animate-spin" /> : <Gauge className="size-3" />}
                  Обновить лимиты
                </Button>
                <DeleteLimitsDropdown
                  busy={resettingLimits || refreshingLimits || discovering || pending}
                  avail={{
                    headers: modelHealth.some((h) => dimsHaveSource(h.quota.dims, "headers")),
                    "429": modelHealth.some((h) => dimsHaveSource(h.quota.dims, "429")),
                    declared: form.models.some((m) => hasAnyDeclaredDraft(m.declaredLimits)),
                  }}
                  onDelete={(sources) => deleteLimits(sources, undefined, "all-models")}
                />
                <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={addModel}>
                  <Plus className="size-3" />
                  Модель
                </Button>
              </div>
            </div>

            {/* Результат обнаружения моделей: табы-страницы по ключам формы */}
            {Object.keys(discoveryByKey).length > 0 && (
              <div className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-xs">
                {Object.keys(discoveryByKey).length > 1 && (
                  <div role="tablist" aria-label="Результаты по ключам" className="mb-1.5 flex items-center gap-1">
                    {Object.keys(discoveryByKey).map((kid, i) => {
                      const active = discoveryTab === kid
                      return (
                        <button
                          key={kid}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setDiscoveryTab(kid)}
                          title={`Ключ №${i + 1} формы`}
                          className={cn(
                            "rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors",
                            active
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-border bg-background text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {i + 1}
                        </button>
                      )
                    })}
                  </div>
                )}
                {!discovery ? null : !discovery.ok ? (
                  <p className="text-destructive break-words">Не удалось получить список: {discovery.error}</p>
                ) : discovery.models.filter((m) => !discovery.known.includes(m.id)).length === 0 ? (
                  <p className="text-muted-foreground">Новых моделей не найдено ({discovery.models.length} всего).</p>
                ) : (
                  <div className="flex flex-col gap-1">
                    <p className="text-muted-foreground text-[11px]">Найденные модели (нажмите, чтобы добавить):</p>
                    <div className="flex flex-wrap gap-1">
                      {discovery.models
                        .filter((m) => !discovery.known.includes(m.id))
                        .map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => addDiscovered(m)}
                            className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 font-mono text-[11px] hover:border-primary hover:text-primary transition-colors"
                          >
                            <Plus className="size-3" />
                            {m.id}
                            <DiscoveredHints m={m} />
                          </button>
                        ))}
                    </div>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setDiscoveryByKey({})
                    setDiscoveryTab(null)
                  }}
                  className="mt-1 text-[10px] text-muted-foreground hover:text-foreground"
                >
                  скрыть
                </button>
              </div>
            )}

            {form.models.length === 0 ? (
              <p className="text-[11px] text-muted-foreground rounded-md bg-muted/40 px-2 py-1.5">
                Добавьте хотя бы одну модель. У каждой — свои vision / контекст / макс. вывод / таймаут / RPM.
              </p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {form.models.map((m) => {
                  const editing = editModels.has(m.uid)
                  const tkey = `model:${m.id}`
                  const test = m.id.trim() ? itemTests[tkey] : undefined
                  const ctx = formatContext(numOrDefault(m.contextTokens, FIELD_DEFAULTS.contextTokens))
                  const visionLabel = VISION_OPTIONS.find((o) => o.value === m.vision)?.label ?? m.vision
                  return (
                    <li key={m.uid} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2">
                      {editing ? (
                        <div className="flex flex-col gap-2">
                          <div className="flex items-center gap-2">
                            <Input
                              value={m.id}
                              autoFocus
                              onChange={(e) => updateModel(m.uid, { id: e.target.value })}
                              onBlur={() => void fillDraftFromRegistry(m.uid, m.id)}
                              placeholder="glm-5.2"
                              className="h-7 flex-1 font-mono text-xs"
                            />
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-6 text-muted-foreground disabled:opacity-40"
                              disabled={!m.id.trim()}
                              onClick={() => doneModel(m.uid)}
                              aria-label="Готово"
                              title="Готово"
                            >
                              <Check className="size-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-6 text-muted-foreground hover:text-destructive"
                              onClick={() => removeModel(m.uid)}
                              aria-label="Удалить модель"
                              title="Удалить"
                            >
                              <Trash2 className="size-3" />
                            </Button>
                          </div>
                          <TooltipProvider>
                            <div className="grid grid-cols-2 gap-2">
                              <div className="col-span-2 flex flex-col gap-1.5 rounded-md border border-border/60 p-2">
                                <span className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                                  Паспорт модели (авто из models.dev, можно править)
                                  <HintIcon hint="При вводе id модели (и при добавлении из «Обнаружить модели») поля заполняются из реестра models.dev — снимок в репозитории, обновление — плитка «Реестр моделей» в настройках. Значения редактируемые: сохранённое значение приоритетнее реестра и не перетирается при его обновлении. Пустое числовое поле = дефолт (контекст 200K, вывод 4096)." />
                                </span>
                                <div className="grid grid-cols-3 gap-1.5">
                                  <label className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                                    <span>Vision</span>
                                    <select
                                      value={m.vision}
                                      onChange={(e) =>
                                        updateModel(m.uid, {
                                          vision: e.target.value as VisionCapability,
                                          visionTouched: true,
                                        })
                                      }
                                      className={selectClass}
                                      aria-label="Vision-способность модели"
                                    >
                                      {VISION_OPTIONS.map((o) => (
                                        <option key={o.value} value={o.value}>
                                          {o.label}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                  <label className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                                    <span>Контекст (ток.)</span>
                                    <Input
                                      type="number"
                                      min={0}
                                      value={m.contextTokens}
                                      onChange={(e) => updateModel(m.uid, { contextTokens: e.target.value })}
                                      placeholder={String(FIELD_DEFAULTS.contextTokens)}
                                      className="h-8 text-xs"
                                    />
                                  </label>
                                  <label className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                                    <span>Макс. вывод (ток.)</span>
                                    <Input
                                      type="number"
                                      min={0}
                                      value={m.maxOutputTokens}
                                      onChange={(e) => updateModel(m.uid, { maxOutputTokens: e.target.value })}
                                      placeholder={String(FIELD_DEFAULTS.maxOutputTokens)}
                                      className="h-8 text-xs"
                                    />
                                  </label>
                                </div>
                              </div>
                              <label className="flex flex-col gap-1 text-[10px] text-muted-foreground">
                                <span className="flex items-center gap-1">
                                  Таймаут (мс)
                                  <HintIcon hint="Сколько хаб ждёт ответа от провайдера, прежде чем считать запрос неудачным и переключиться на другой эндпоинт. Для «думающих»/медленных моделей увеличивайте, иначе долгие ответы будут срываться по таймауту." />
                                </span>
                                <Input
                                  type="number"
                                  min={0}
                                  value={m.requestTimeoutMs}
                                  onChange={(e) => updateModel(m.uid, { requestTimeoutMs: e.target.value })}
                                  placeholder={String(FIELD_DEFAULTS.requestTimeoutMs)}
                                  className="h-8 text-xs"
                                />
                              </label>
                              <ReasoningEffortField
                                value={m.reasoningEffort}
                                options={m.reasoningOptions}
                                onChange={(v) => updateModel(m.uid, { reasoningEffort: v })}
                              />
                              <div className="col-span-2 flex flex-col gap-1.5 rounded-md border border-border/60 p-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                                  Известные лимиты (Н8)
                                  <HintIcon hint="Лимиты модели из документации/личного кабинета провайдера (RPM/TPM в минуту, RPD запросов в сутки, токены в сутки/неделю). Задаются здесь и только здесь: RPM отсюда одновременно засевает аналитику и включает клиентский троттл перед отправкой (скользящее окно 60с). Приоритет: эти значения (ручные) > заголовки x-ratelimit-* > обучение по 429. Ручной лимит неприкосновенен — заголовки и 429 его не перетирают. Ручной 0 = ось безлимитна (обучение по ней заморожено). Пусто = не задано, лимит выучивается сам. Полезно, когда провайдер не отдаёт заголовок: Groq, например, RPM не присылает вовсе." />
                                </span>
                                  <div className="flex items-center gap-1.5">
                                    <RefreshLimitsButton
                                      compact
                                      busy={refreshingLimits || discovering || pending}
                                      onClick={() => refreshLimits(m.id.trim())}
                                      title="Запросить лимиты этой модели у API/заголовков и заполнить пустые поля"
                                    />
                                    <DeleteLimitsDropdown
                                      compact
                                      busy={resettingLimits || refreshingLimits || discovering || pending}
                                      avail={{
                                        headers: dimsHaveSource(modelHealth.find((h) => h.model === m.id)?.quota.dims, "headers"),
                                        "429": dimsHaveSource(modelHealth.find((h) => h.model === m.id)?.quota.dims, "429"),
                                        declared: hasAnyDeclaredDraft(m.declaredLimits),
                                      }}
                                      onDelete={(sources) => deleteLimits(sources, m.id.trim())}
                                    />
                                  </div>
                                </div>
                                <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                                  {DECLARED_DIMS.map(({ dim, label }) => (
                                    <label key={dim} className="flex flex-col gap-0.5 text-[9px] text-muted-foreground">
                                      <span>{label}</span>
                                      <Input
                                        type="number"
                                        min={0}
                                        value={m.declaredLimits[dim] ?? ""}
                                        onChange={(e) =>
                                          updateModel(m.uid, {
                                            declaredLimits: { ...m.declaredLimits, [dim]: e.target.value },
                                          })
                                        }
                                        placeholder="—"
                                        className="h-7 text-xs"
                                        aria-label={`Объявленный лимит ${label}`}
                                      />
                                      <LimitSourceBadges
                                        dim={modelHealth
                                          .find((h) => h.model === m.id)
                                          ?.quota.dims?.find((d) => d.dimension === dim)}
                                      />
                                    </label>
                                  ))}
                                </div>
                              </div>
                            </div>
                          </TooltipProvider>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <div className="min-w-0 flex-1">
                            <code className="font-mono text-xs truncate block">{m.id || "—"}</code>
                            <p className="mt-0.5 text-[10px] text-muted-foreground truncate">
                              {ctx} ctx · out {numOrDefault(m.maxOutputTokens, FIELD_DEFAULTS.maxOutputTokens)} ·{" "}
                              {numOrDefault(m.requestTimeoutMs, FIELD_DEFAULTS.requestTimeoutMs)}мс ·{" "}
                              {/* Д34: rpm читаем из единственного источника — объявленных лимитов.
                                  Пусто означает «лимит не объявлен, выучиваем сам», и показывать
                                  вместо этого дефолт провайдера было бы обманом. */}
                              {m.declaredLimits.rpm?.trim() ? `${m.declaredLimits.rpm} rpm · ` : ""}vision: {visionLabel}
                              {/* Выбор глубины размышления виден и в свёрнутом виде: иначе
                                  настройку, меняющую цену и скорость ответа, пришлось бы
                                  искать, раскрывая каждую модель по очереди. */}
                              {effortSummary(m.reasoningEffort, reasoningKind(m.reasoningOptions)) ? (
                                <> · {effortSummary(m.reasoningEffort, reasoningKind(m.reasoningOptions))}</>
                              ) : null}
                            </p>
                          </div>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground disabled:opacity-40"
                            disabled={pending || !m.id.trim()}
                            onClick={() => onTest(tkey, { model: m.id.trim() })}
                            aria-label={`Проверить модель ${m.id}`}
                            title="Проверить подключение"
                          >
                            {test?.status === "testing" ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <Radio className="size-3" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground"
                            onClick={() => editModel(m.uid)}
                            aria-label={`Редактировать модель ${m.id}`}
                            title="Редактировать"
                          >
                            <Pencil className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-6 text-muted-foreground hover:text-destructive"
                            onClick={() => removeModel(m.uid)}
                            aria-label={`Удалить модель ${m.id}`}
                            title="Удалить"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      )}
                      <TestResult state={test} />
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}

        {error && <p className="text-xs text-destructive">{error}</p>}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button size="sm" disabled={pending} onClick={onSubmit}>
            {pending ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {isEdit ? "Сохранить" : "Добавить"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
