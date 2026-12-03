"use client"
import { HelpTip } from "./help-tip"

import { TokenEconomySettingsCard } from "./token-economy-settings-card"
import { ExperimentsSettingsCard } from "./experiments-settings-card"
import { useState } from "react"
import { Coins, Image as ImageIcon, ListFilter, ScrollText, Wrench } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import type { DescriptionMode, SchemaMode, ToolExposureMode } from "@/lib/mcp-hub/types"

export interface TokenSavingsPanelProps {
  descriptionMode: DescriptionMode
  schemaMode: SchemaMode
  toolExposureMode: ToolExposureMode
  maxResultChars: number | null
  cleanResults: boolean
  serverAliases: boolean
  lazyStart: boolean
  idleShutdownMinutes: number | null
  listMaxRows: number | null
  logSinceAuto: boolean
  toolListShortenUnchanged: boolean
  noiseFilter: boolean
  dedupResults: boolean
  screenshotDiff: boolean
  screenshotMaxWidth: number | null
  screenshotJpegQuality: number
  onDescriptionModeChange: (mode: DescriptionMode) => Promise<void>
  onSchemaModeChange: (mode: SchemaMode) => Promise<void>
  onToolExposureModeChange: (mode: ToolExposureMode) => Promise<void>
  onMaxResultCharsChange: (limit: number | null) => Promise<void>
  onCleanResultsChange: (enabled: boolean) => Promise<void>
  onServerAliasesChange: (enabled: boolean) => Promise<void>
  onLazyStartChange: (enabled: boolean) => Promise<void>
  onIdleShutdownChange: (minutes: number | null) => Promise<void>
  onListMaxRowsChange: (limit: number | null) => Promise<void>
  onLogSinceAutoChange: (enabled: boolean) => Promise<void>
  onToolListShortenUnchangedChange: (enabled: boolean) => Promise<void>
  onNoiseFilterChange: (enabled: boolean) => Promise<void>
  onDedupResultsChange: (enabled: boolean) => Promise<void>
  onScreenshotDiffChange: (enabled: boolean) => Promise<void>
  onScreenshotMaxWidthChange: (width: number | null) => Promise<void>
  onScreenshotJpegQualityChange: (quality: number) => Promise<void>
}

/** Result-size cap choices (characters). 0 = unlimited. */
const RESULT_LIMITS = [
  { value: 10_000, label: "10 тыс." },
  { value: 20_000, label: "20 тыс." },
  { value: 50_000, label: "50 тыс." },
  { value: 0, label: "Без лимита" },
]

/** Idle-shutdown timeout choices (minutes). 0 = off. Только при включённом ленивом старте. */
const IDLE_SHUTDOWN_LIMITS = [
  { value: 0, label: "Выкл" },
  { value: 5, label: "5 мин" },
  { value: 15, label: "15 мин" },
  { value: 30, label: "30 мин" },
  { value: 60, label: "60 мин" },
]

/** List-collapse row cap choices: schema + first N rows + read_more. 0 = off. */
const LIST_ROW_LIMITS = [
  { value: 0, label: "Выкл" },
  { value: 10, label: "10" },
  { value: 20, label: "20" },
  { value: 50, label: "50" },
]

/** Input-schema verbosity modes (token economy grows left→right). */
const SCHEMA_MODES: Array<{ value: SchemaMode; label: string }> = [
  { value: "full", label: "Полные" },
  { value: "compact", label: "Компакт" },
  { value: "minimal", label: "Минимум" },
]

/**
 * Full-screenshot downscale widths (px). 0 = no downscale.
 * 1568 — предел Anthropic по длинной стороне: провайдер дальше не даунскейлит,
 * т.е. это максимум, который модель реально увидит. Для крайних случаев
 * (мелкий текст на плотных скриншотах/фото), дефолт остаётся 1024.
 */
const SCREENSHOT_WIDTHS = [
  { value: 0, label: "Выкл" },
  { value: 800, label: "800px" },
  { value: 1024, label: "1024px" },
  { value: 1280, label: "1280px" },
  { value: 1568, label: "1568px" },
]

/** Full-screenshot jpeg re-encode quality. */
const JPEG_QUALITIES = [
  { value: 50, label: "q50" },
  { value: 60, label: "q60" },
  { value: 70, label: "q70" },
  { value: 85, label: "q85" },
]

/** Switch row: label + description + toggle, used across all setting groups. */
function ToggleRow({
  id,
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  id: string
  label: string
  description: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="flex items-center gap-1 min-w-0">
        <label htmlFor={id} className="text-sm font-medium cursor-pointer leading-none">
          {label}
        </label>
        <HelpTip label={`О настройке: ${label}`}>{description}</HelpTip>
      </div>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
    </div>
  )
}

/** Radio-group row rendered as small segmented buttons. */
function ChoiceRow<T extends number | string>({
  label,
  description,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string
  description: string
  options: Array<{ value: T; label: string }>
  value: T
  disabled: boolean
  onChange: (value: T) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="flex items-center gap-1 min-w-0">
        <span className="text-sm font-medium leading-none">{label}</span>
        <HelpTip label={`О настройке: ${label}`}>{description}</HelpTip>
      </div>
      <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <Button
            key={String(option.value)}
            variant={value === option.value ? "secondary" : "ghost"}
            size="sm"
            role="radio"
            aria-checked={value === option.value}
            className="h-6 px-2 text-[11px]"
            disabled={disabled}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </div>
  )
}

/** Section card grouping related optimizations. */
function SettingsGroup({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode
  title: string
  children: React.ReactNode
}) {
  return (
    <Card className="py-4 gap-2">
      <CardHeader className="px-4">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          {icon}
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 divide-y divide-border">{children}</CardContent>
    </Card>
  )
}

/**
 * Вкладка «Экономия токенов»: все оптимизации хаба в одном месте — пресеты,
 * контекст tools/list, обработка ответов, логи/наблюдения и скриншоты.
 */
export function TokenSavingsPanel({
  descriptionMode,
  schemaMode,
  toolExposureMode,
  maxResultChars,
  cleanResults,
  serverAliases,
  lazyStart,
  idleShutdownMinutes,
  listMaxRows,
  logSinceAuto,
  toolListShortenUnchanged,
  noiseFilter,
  dedupResults,
  screenshotDiff,
  screenshotMaxWidth,
  screenshotJpegQuality,
  onDescriptionModeChange,
  onSchemaModeChange,
  onToolExposureModeChange,
  onMaxResultCharsChange,
  onCleanResultsChange,
  onServerAliasesChange,
  onLazyStartChange,
  onIdleShutdownChange,
  onListMaxRowsChange,
  onLogSinceAutoChange,
  onToolListShortenUnchangedChange,
  onNoiseFilterChange,
  onDedupResultsChange,
  onScreenshotDiffChange,
  onScreenshotMaxWidthChange,
  onScreenshotJpegQualityChange,
}: TokenSavingsPanelProps) {
  const [pending, setPending] = useState<string | null>(null)

  const run = async (key: string, fn: () => Promise<void>) => {
    setPending(key)
    try {
      await fn()
    } finally {
      setPending(null)
    }
  }

  const busy = pending !== null
  const currentLimit = maxResultChars ?? 0
  const currentListRows = listMaxRows ?? 0
  const currentWidth = screenshotMaxWidth ?? 0
  const currentIdle = idleShutdownMinutes ?? 0

  return (
    <div className="flex flex-col gap-4">
      <TokenEconomySettingsCard />
      <ExperimentsSettingsCard />
      <div className="grid items-start gap-4 lg:grid-cols-2"><div className="min-w-0 space-y-4">        <SettingsGroup
          icon={<Coins className="size-4 text-muted-foreground" aria-hidden="true" />}
          title="Контекст инструментов (tools/list)"
        >
          <ToggleRow
            id="ts-compact-desc"
            label="Компактные описания"
            description="Однострочные keyword-описания инструментов вместо оригинальных многословных — постоянная экономия в каждом ходе."
            checked={descriptionMode === "compact"}
            disabled={busy}
            onChange={(checked) => void run("desc", () => onDescriptionModeChange(checked ? "compact" : "full"))}
          />
          <ChoiceRow
            label="Схемы параметров"
            description="Компакт — без примеров и многословных описаний; Минимум — только обязательные параметры (опциональные — через search_tools detail:true)."
            options={SCHEMA_MODES}
            value={schemaMode}
            disabled={busy}
            onChange={(mode) => void run("schema", () => onSchemaModeChange(mode))}
          />
          <ToggleRow
            id="ts-hybrid"
            label="Ленивая загрузка (meta-tools)"
            description="Напрямую выдаётся только ядро самых нужных инструментов + search_tools/call_tool для ленивого поиска остальных."
            checked={toolExposureMode === "hybrid"}
            disabled={busy}
            onChange={(checked) => void run("exposure", () => onToolExposureModeChange(checked ? "hybrid" : "all"))}
          />
          <ToggleRow
            id="ts-aliases"
            label="Короткие алиасы"
            description="filesystem__read_file → fs__read_file. Имя повторяется при каждом упоминании и вызове — на длинных сессиях экономия заметная."
            checked={serverAliases}
            disabled={busy}
            onChange={(checked) => void run("aliases", () => onServerAliasesChange(checked))}
          />
          <ToggleRow
            id="ts-shorten"
            label="Не переслать описания tools/list"
            description="Если клиент уже получал список этой же ревизии, длинные описания не переотправляются (ревизия — в _meta.toolsRevision)."
            checked={toolListShortenUnchanged}
            disabled={busy}
            onChange={(checked) => void run("shorten", () => onToolListShortenUnchangedChange(checked))}
          />
        </SettingsGroup>        <SettingsGroup
          icon={<ScrollText className="size-4 text-muted-foreground" aria-hidden="true" />}
          title="Логи и запуск серверов"
        >
          <ToggleRow
            id="ts-since"
            label="Только новые логи (since)"
            description="Хаб помнит время предыдущего вызова console/network-инструмента и возвращает только новые записи. Полный лог — вызвать с since:0."
            checked={logSinceAuto}
            disabled={busy}
            onChange={(checked) => void run("since", () => onLogSinceAutoChange(checked))}
          />
          <ToggleRow
            id="ts-noise"
            label="Фильтр шума логов"
            description="Скрывает известный шум в console/network-логах: webpack HMR, favicon 404, DevTools-сообщения и т.д."
            checked={noiseFilter}
            disabled={busy}
            onChange={(checked) => void run("noise", () => onNoiseFilterChange(checked))}
          />
          <ToggleRow
            id="ts-lazy"
            label="Ленивый старт"
            description="MCP-сервер поднимается при первом вызове его инструмента, а не все сразу при старте хаба. Инструменты показываются из кэша прошлой сессии."
            checked={lazyStart}
            disabled={busy}
            onChange={(checked) => void run("lazy", () => onLazyStartChange(checked))}
          />
          <ChoiceRow
            label="Гашение по простою"
            description="Обратная сторона ленивого старта: процесс сервера гасится после N минут без вызовов его инструментов. Списки тулов остаются из кэша — видимость не страдает, следующий вызов поднимает сервер заново. Требует ленивого старта."
            options={IDLE_SHUTDOWN_LIMITS}
            value={currentIdle}
            disabled={busy || !lazyStart}
            onChange={(value) => void run("idle", () => onIdleShutdownChange(value === 0 ? null : value))}
          />
        </SettingsGroup></div><div className="min-w-0 space-y-4">        <SettingsGroup
          icon={<ListFilter className="size-4 text-muted-foreground" aria-hidden="true" />}
          title="Ответы инструментов"
        >
          <ToggleRow
            id="ts-clean"
            label="Чистка ответов"
            description="Минификация pretty-printed JSON (−30–50%), стрип ANSI-кодов, схлопывание повторяющихся строк, обрезка trailing whitespace. Без потери данных."
            checked={cleanResults}
            disabled={busy}
            onChange={(checked) => void run("clean", () => onCleanResultsChange(checked))}
          />
          <ToggleRow
            id="ts-dedup"
            label="Dedup/diff наблюдений"
            description="Повторный snapshot/console/network без изменений → короткий маркер, изменение → diff вместо полного результата."
            checked={dedupResults}
            disabled={busy}
            onChange={(checked) => void run("dedup", () => onDedupResultsChange(checked))}
          />
          <ChoiceRow
            label="Схлопывание списков"
            description="list_*-инструменты отдают схему + первые N строк + «…ещё M», полный список — через recall. Данные не теряются."
            options={LIST_ROW_LIMITS}
            value={currentListRows}
            disabled={busy}
            onChange={(value) => void run("listrows", () => onListMaxRowsChange(value === 0 ? null : value))}
          />
          <ChoiceRow
            label="Лимит ответа"
            description="Кап на размер результата одного вызова (символы); хвост доступен через пагинацию recall."
            options={RESULT_LIMITS}
            value={currentLimit}
            disabled={busy}
            onChange={(value) => void run("limit", () => onMaxResultCharsChange(value === 0 ? null : value))}
          />
        </SettingsGroup>        <SettingsGroup
          icon={<ImageIcon className="size-4 text-muted-foreground" aria-hidden="true" />}
          title="Скриншоты (vision-токены)"
        >
          <ToggleRow
            id="ts-screenshot-diff"
            label="Diff скриншотов"
            description="Повторный кадр без изменений → текстовый маркер, частичное изменение → crop изменившейся области, скролл → только открывшаяся полоса."
            checked={screenshotDiff}
            disabled={busy}
            onChange={(checked) => void run("shotdiff", () => onScreenshotDiffChange(checked))}
          />
          <ChoiceRow
            label="Макс. ширина кадра"
            description="Полный кадр уменьшается до этой ширины перед отправкой агенту. Vision-токены растут с площадью: 1024px режет стоимость в 2–4×."
            options={SCREENSHOT_WIDTHS}
            value={currentWidth}
            disabled={busy}
            onChange={(value) => void run("shotwidth", () => onScreenshotMaxWidthChange(value === 0 ? null : value))}
          />
          <ChoiceRow
            label="Качество jpeg"
            description="Качество перекодирования полного кадра и crop-фрагментов. q70 — баланс читаемости UI и размера."
            options={JPEG_QUALITIES}
            value={screenshotJpegQuality}
            disabled={busy}
            onChange={(value) => void run("shotq", () => onScreenshotJpegQualityChange(value))}
          />
        </SettingsGroup></div></div>

      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
        Все настройки применяются сразу и сохраняются в ~/.mcp-hub/settings.json — переживают перезапуск хаба и обновление кода.
      </p>
    </div>
  )
}
