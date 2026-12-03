"use client"

import { useState } from "react"
import { useSWRConfig } from "swr"
import { AlertTriangle, Check, Eye, EyeOff, FlaskConical, Pencil, RotateCcw, Ruler, ShieldAlert, Star, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import { tokenWeight } from "@/lib/mcp-hub/tokens"
import { classifyToolDanger } from "@/lib/mcp-hub/danger-audit"
import type { ServerSnapshot, ToolSnapshot } from "@/lib/mcp-hub/types"

/** Colored per-tool token cost so heavy checkboxes stand out. */
function TokenBadge({ tokens, enabled }: { tokens: number; enabled: boolean }) {
  const weight = tokenWeight(tokens)
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1 py-px text-[9px] font-sans font-medium tabular-nums leading-tight",
        !enabled && "opacity-50",
        weight === "heavy" && "bg-destructive/15 text-destructive",
        weight === "medium" && "bg-warning/15 text-warning",
        weight === "light" && "bg-muted text-muted-foreground",
      )}
      title={
        weight === "heavy"
          ? "Тяжёлый инструмент: заметно увеличивает контекст в каждом ходе"
          : "Оценка токенов, которые инструмент добавляет в tools/list"
      }
    >
      ~{tokens} ток.
    </span>
  )
}

interface ToolSettingsProps {
  server: ServerSnapshot
  onSave: (payload: {
    enabledTools?: string[] | null
    descriptions?: Record<string, string>
    resultLimits?: Record<string, number | null>
    reset?: boolean
  }) => Promise<void>
  onTest: (tool: ToolSnapshot) => void
}

/** "5000" → "5 тыс.", null → "∞" — compact display of a char limit. */
function formatLimit(limit: number | null): string {
  if (limit === null) return "∞"
  if (limit >= 1000 && limit % 100 === 0) return `${(limit / 1000).toLocaleString("ru-RU")} тыс.`
  return limit.toLocaleString("ru-RU")
}

/**
 * Per-tool checkboxes + description overrides for one server.
 * Checkbox changes are applied immediately (persisted via API);
 * description edits are saved per tool.
 */
export function ToolSettings({ server, onSave, onTest }: ToolSettingsProps) {
  const { mutate } = useSWRConfig()
  const [pending, setPending] = useState(false)
  const [editingTool, setEditingTool] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [editingLimit, setEditingLimit] = useState<string | null>(null)
  const [limitDraft, setLimitDraft] = useState("")

  /**
   * Кеш оригинальных описаний от сервера — снимается ОДИН раз при открытии
   * настроек (маунт компонента) и не меняется при SWR-обновлениях снимка.
   * Всё «изменено/оригинал» в списке сравнивается с этой базой, поэтому
   * подсветка стабильна, пока окно открыто. Ничего не хардкодится:
   * описания приходят из tools/list самого сервера.
   */
  const [originalsCache] = useState<ReadonlyMap<string, string>>(
    () => new Map(server.tools.map((t) => [t.name, t.description ?? ""])),
  )
  const originalOf = (tool: ToolSnapshot) => originalsCache.get(tool.name) ?? tool.description ?? ""

  /**
   * Оверрайды описаний/скрытия (ТЗ этап 1): пишутся в .mcp-hub/tool-overrides.json
   * через PATCH и применяются к выдаче модели немедленно — снимок из ответа
   * сразу кладём в SWR-кэш без ревалидации.
   */
  const overrideAction = async (body: {
    tool: string
    description?: string | null
    hidden?: boolean
    reset?: boolean
  }) => {
    setPending(true)
    try {
      const res = await fetch(`/api/servers/${encodeURIComponent(server.name)}/overrides`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      if (res.ok) {
        const next = await res.json()
        await mutate("/api/servers", next, { revalidate: false })
      }
    } finally {
      setPending(false)
    }
  }

  const enabledNames = server.tools.filter((t) => t.enabled).map((t) => t.name)
  const allEnabled = enabledNames.length === server.tools.length
  const recommendedNames = server.tools.filter((t) => t.recommended).map((t) => t.name)

  const apply = async (payload: Parameters<ToolSettingsProps["onSave"]>[0]) => {
    setPending(true)
    try {
      await onSave(payload)
    } finally {
      setPending(false)
    }
  }

  const toggleTool = (name: string, checked: boolean) => {
    const next = checked ? [...enabledNames, name] : enabledNames.filter((n) => n !== name)
    // If everything is checked, store null (= "all") so new upstream tools aren't silently hidden
    void apply({ enabledTools: next.length === server.tools.length ? null : next })
  }

  const startEdit = (tool: ToolSnapshot) => {
    setEditingTool(tool.name)
    // Поле всегда стартует с ТЕКУЩЕГО описания — того, что модель видит
    // сейчас (effectiveDescription учитывает и пользовательский оверрайд,
    // и встроенные правки хаба). Оригинал сервера показан отдельным блоком.
    setDraft(tool.effectiveDescription ?? "")
  }

  /** Rebuilds the FULL resultLimits map (the API replaces it) with one tool changed/removed. */
  const buildLimits = (
    toolName: string,
    value: number | null | undefined, // undefined = remove override
  ): Record<string, number | null> => {
    const limits: Record<string, number | null> = {}
    for (const t of server.tools) {
      if (t.name === toolName) {
        if (value !== undefined) limits[t.name] = value
      } else if (t.hasLimitOverride) {
        limits[t.name] = t.resultLimit
      }
    }
    return limits
  }

  const startLimitEdit = (tool: ToolSnapshot) => {
    setEditingLimit(tool.name)
    setLimitDraft(tool.resultLimit !== null ? String(tool.resultLimit) : "")
  }

  const saveLimitEdit = (toolName: string, value: number | null | undefined) => {
    setEditingLimit(null)
    void apply({ resultLimits: buildLimits(toolName, value) })
  }

  /**
   * Сохранение описания идёт в файл оверрайдов (ТЗ этап 1): переживает
   * обновление сервера, хранит hash оригинала для детекции дрейфа.
   * Пустой черновик или текст, совпадающий с оригиналом сервера, —
   * это не оверрайд, а возврат к оригиналу (снимаем запись из файла).
   */
  const saveEdit = (tool: ToolSnapshot) => {
    setEditingTool(null)
    const text = draft.trim()
    const isOriginal = text === "" || text === originalOf(tool).trim()
    void overrideAction({ tool: tool.name, description: isOriginal ? null : text })
  }

  return (
    <div className="flex flex-col gap-2 pt-2 border-t border-border">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-muted-foreground mr-auto tabular-nums">
          Включено {enabledNames.length}/{server.tools.length}
          {" · "}
          <span title="Оценка токенов, которые включённые инструменты этого сервера добавляют в контекст модели в каждом ходе">
            ≈{server.enabledTokens.toLocaleString("ru-RU")} ток. в контексте
          </span>
          {server.overrideSavings > 0 && (
            <>
              {" · "}
              <span
                className="text-success"
                title="Экономия от оверрайдов описаний и скрытых инструментов на каждый ход (ТЗ: панель экономии)"
              >
                −{server.overrideSavings.toLocaleString("ru-RU")} ток./ход
              </span>
            </>
          )}
        </span>
        {recommendedNames.length > 0 && (
          <Button
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[11px] bg-transparent"
            disabled={pending}
            onClick={() => void apply({ enabledTools: recommendedNames })}
          >
            <Star className="size-3" />
            Только полезные
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          className="h-6 px-2 text-[11px] bg-transparent"
          disabled={pending || allEnabled}
          onClick={() => void apply({ enabledTools: null })}
        >
          Включить все
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-[11px] text-muted-foreground"
          disabled={pending}
          onClick={() => void apply({ reset: true })}
          title="Сбросить галочки и описания к значениям по умолчанию"
        >
          <RotateCcw className="size-3" />
          Сброс
        </Button>
      </div>

      <ul className="flex flex-col divide-y divide-border/60">
        {server.tools.map((tool) => {
          /* Аудит безопасности: опасные инструменты помечаются красным —
             галочка, имя и бейдж с причиной. Классификация по имени/описанию
             (danger-audit.ts), т.к. список имён неполон по своей природе. */
          const danger = classifyToolDanger(tool.name, tool.effectiveDescription)
          /* «Изменено» = показываемое описание отличается от кеша оригиналов,
             снятого при открытии настроек. */
          const isModified = tool.effectiveDescription.trim() !== originalOf(tool).trim()
          return (
          <li key={tool.name} className="py-1.5 flex flex-col gap-1.5">
            <div className="flex items-start gap-2">
              <input
                type="checkbox"
                id={`tool-${server.name}-${tool.name}`}
                checked={tool.enabled}
                disabled={pending}
                onChange={(e) => toggleTool(tool.name, e.target.checked)}
                className={cn(
                  "mt-0.5 size-3.5 shrink-0 cursor-pointer",
                  danger ? "accent-destructive" : "accent-primary",
                )}
                aria-label={`Инструмент ${tool.name}${danger ? ` (опасный: ${danger.label})` : ""}`}
              />
              <div className="flex flex-col gap-0.5 min-w-0 flex-1">
                <label
                  htmlFor={`tool-${server.name}-${tool.name}`}
                  className={cn(
                    "font-mono text-[11px] leading-tight cursor-pointer flex items-center gap-1.5 flex-wrap",
                    !tool.enabled && "text-muted-foreground line-through decoration-border",
                    danger && tool.enabled && "text-destructive",
                  )}
                >
                  {tool.name}
                  {danger && (
                    <span
                      className={cn(
                        "shrink-0 flex items-center gap-0.5 rounded px-1 py-px text-[9px] font-sans font-medium leading-tight",
                        tool.enabled ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground",
                      )}
                      title={danger.reason}
                    >
                      <ShieldAlert className="size-2.5" aria-hidden="true" />
                      {danger.label}
                    </span>
                  )}
                  {tool.recommended && (
                    <Star className="size-3 text-warning fill-warning shrink-0" aria-label="Рекомендуемый инструмент" />
                  )}
                  <TokenBadge tokens={tool.tokenEstimate} enabled={tool.enabled} />
                  {tool.hasLimitOverride && (
                    <span
                      className="shrink-0 flex items-center gap-0.5 rounded bg-primary/10 px-1 py-px text-[9px] font-sans font-medium tabular-nums text-primary leading-tight"
                      title="Свой лимит размера ответа для этого инструмента (переопределяет глобальный)"
                    >
                      <Ruler className="size-2.5" aria-hidden="true" />
                      {formatLimit(tool.resultLimit)}
                    </span>
                  )}
                  {tool.hasOverride && (
                    <span
                      className="text-[9px] uppercase tracking-wide text-primary font-sans"
                      title={
                        tool.originalTokens > tool.tokenEstimate
                          ? `Оверрайд описания: экономит ~${(tool.originalTokens - tool.tokenEstimate).toLocaleString("ru-RU")} ток./ход`
                          : "Оверрайд описания"
                      }
                    >
                      override
                    </span>
                  )}
                  {tool.hidden && (
                    <span
                      className="shrink-0 flex items-center gap-0.5 rounded bg-muted px-1 py-px text-[9px] font-sans font-medium text-muted-foreground leading-tight"
                      title={`Инструмент скрыт от модели (экономит ~${tool.originalTokens.toLocaleString("ru-RU")} ток./ход)`}
                    >
                      <EyeOff className="size-2.5" aria-hidden="true" />
                      скрыт
                    </span>
                  )}
                  {tool.overrideStale && (
                    <span
                      className="shrink-0 flex items-center gap-0.5 rounded bg-warning/15 px-1 py-px text-[9px] font-sans font-medium text-warning leading-tight"
                      title={`Оригинальное описание изменилось с момента правки. Было: «${(tool.overrideOriginalSnapshot ?? "").slice(0, 200)}»`}
                    >
                      <AlertTriangle className="size-2.5" aria-hidden="true" />
                      оригинал изменился
                    </span>
                  )}
                </label>
                {editingTool !== tool.name &&
                  (isModified ? (
                    /* Изменённое описание: текущий текст подсвечен, ниже —
                       зачёркнутый оригинал сервера из кеша, чтобы разница
                       была видна прямо в списке без открытия редактора. */
                    <div className="flex flex-col gap-0.5 border-l-2 border-primary/50 pl-1.5">
                      <p className="text-[11px] text-primary/90 leading-snug break-words">
                        {tool.effectiveDescription || "—"}
                      </p>
                      <p className="text-[10px] text-muted-foreground/70 leading-snug break-words line-through decoration-muted-foreground/40">
                        {originalOf(tool) || "(сервер не прислал описание)"}
                      </p>
                    </div>
                  ) : (
                    <p className="text-[11px] text-muted-foreground leading-snug break-words">
                      {tool.effectiveDescription || "—"}
                    </p>
                  ))}
                {/* Причина видна сразу (не только в тултипе), но лишь для
                    ВКЛЮЧЁННЫХ: у выключенных достаточно серого бейджа,
                    иначе список превращается в стену красного текста. */}
                {danger && tool.enabled && (
                  <p className="text-[10px] text-destructive/90 leading-snug break-words">
                    {danger.reason}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn("h-6 w-6 p-0 text-muted-foreground", tool.hidden && "text-warning")}
                  disabled={pending}
                  onClick={() => void overrideAction({ tool: tool.name, hidden: !tool.hidden })}
                  aria-label={tool.hidden ? `Показать ${tool.name} модели` : `Скрыть ${tool.name} от модели`}
                  title={
                    tool.hidden
                      ? "Инструмент скрыт от модели — нажмите, чтобы вернуть"
                      : `Скрыть от модели (сэкономит ~${tool.originalTokens.toLocaleString("ru-RU")} ток./ход)`
                  }
                >
                  {tool.hidden ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
                </Button>
                {(tool.hasOverride || tool.hidden) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 w-6 p-0 text-muted-foreground"
                    disabled={pending}
                    onClick={() => void overrideAction({ tool: tool.name, reset: true })}
                    aria-label={`Сбросить оверрайд ${tool.name} к оригиналу`}
                    title="Сбросить оверрайд к оригинальному описанию"
                  >
                    <RotateCcw className="size-3" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn("h-6 w-6 p-0 text-muted-foreground", tool.hasLimitOverride && "text-primary")}
                  onClick={() => (editingLimit === tool.name ? setEditingLimit(null) : startLimitEdit(tool))}
                  aria-label={`Лимит ответа для ${tool.name}`}
                  title={`Лимит размера ответа: ${formatLimit(tool.resultLimit)} симв.${tool.hasLimitOverride ? " (свой)" : ""} — длинные результаты обрезаются, чтобы не раздувать контекст`}
                >
                  {editingLimit === tool.name ? <X className="size-3" /> : <Ruler className="size-3" />}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 w-6 p-0 text-muted-foreground"
                  onClick={() => (editingTool === tool.name ? setEditingTool(null) : startEdit(tool))}
                  aria-label={`Редактировать описание ${tool.name}`}
                >
                  {editingTool === tool.name ? <X className="size-3" /> : <Pencil className="size-3" />}
                </Button>
                {/* Тест-прогон идёт через /api/tools/call, а тот принимает только
                    префиксные имена server__tool. У встроенных инструментов хаба
                    префикса нет, поэтому кнопку не показываем вовсе. */}
                {!server.virtual && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 w-6 p-0 text-muted-foreground"
                    disabled={server.status !== "connected" || !tool.enabled}
                    onClick={() => onTest(tool)}
                    aria-label={`Протестировать ${tool.name}`}
                  >
                    <FlaskConical className="size-3" />
                  </Button>
                )}
              </div>
            </div>

            {editingLimit === tool.name && (
              <div className="flex flex-wrap items-center gap-1.5 pl-5">
                <input
                  type="number"
                  min={100}
                  step={1000}
                  value={limitDraft}
                  onChange={(e) => setLimitDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingLimit(null)
                  }}
                  placeholder="симв."
                  className="h-6 w-24 rounded border border-input bg-transparent px-1.5 font-mono text-[11px] tabular-nums"
                  aria-label={`Лимит символов ответа для ${tool.name}`}
                />
                <Button
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  disabled={pending || limitDraft.trim() === "" || Number(limitDraft) < 100}
                  onClick={() => saveLimitEdit(tool.name, Math.floor(Number(limitDraft)))}
                >
                  <Check className="size-3" />
                  Сохранить
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-6 px-2 text-[11px] bg-transparent"
                  disabled={pending}
                  onClick={() => saveLimitEdit(tool.name, null)}
                  title="Явно без лимита для этого инструмента"
                >
                  Без лимита
                </Button>
                {tool.hasLimitOverride && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px] text-muted-foreground"
                    disabled={pending}
                    onClick={() => saveLimitEdit(tool.name, undefined)}
                    title="Убрать свой лимит — вернуться к глобальному/рекомендованному"
                  >
                    <RotateCcw className="size-3" />
                    Сброс
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px] text-muted-foreground"
                  disabled={pending}
                  onClick={() => setEditingLimit(null)}
                  title="Закрыть без сохранения (Esc)"
                >
                  <X className="size-3" />
                  Отмена
                </Button>
                <span className="text-[10px] text-muted-foreground">
                  сейчас: {formatLimit(tool.resultLimit)} симв.
                </span>
              </div>
            )}

            {editingTool === tool.name && (
              <div className="flex flex-col gap-1.5 pl-5">
                {/* Оригинал от самого сервера (tools/list), из кеша при открытии
                    настроек — виден при редактировании, чтобы было от чего
                    отталкиваться и куда откатиться. */}
                <div className="rounded border border-border/60 bg-muted/30 px-2 py-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[9px] uppercase tracking-wide text-muted-foreground font-sans">
                      Оригинал от сервера · ~{tool.originalTokens.toLocaleString("ru-RU")} ток.
                    </span>
                    {draft !== originalOf(tool) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-[10px] text-muted-foreground"
                        onClick={() => setDraft(originalOf(tool))}
                        title="Подставить оригинальный текст сервера в поле редактирования"
                      >
                        <RotateCcw className="size-2.5" />
                        Подставить
                      </Button>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-snug break-words whitespace-pre-wrap">
                    {originalOf(tool) || "(сервер не прислал описание)"}
                  </p>
                </div>
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    // Escape — выход без сохранения, черновик отбрасывается.
                    if (e.key === "Escape") setEditingTool(null)
                  }}
                  placeholder="Одна ёмкая строка с ключевыми словами (пусто = вернуть оригинал сервера)"
                  className="font-mono text-[11px] min-h-14"
                  spellCheck={false}
                />
                <div className="flex items-center gap-1.5">
                  <Button size="sm" className="h-6 px-2 text-[11px]" disabled={pending} onClick={() => saveEdit(tool)}>
                    <Check className="size-3" />
                    Сохранить
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-[11px] bg-transparent"
                    disabled={pending}
                    onClick={() => setEditingTool(null)}
                    title="Закрыть без сохранения (Esc)"
                  >
                    <X className="size-3" />
                    Отмена
                  </Button>
                  <span className="text-[10px] text-muted-foreground">
                    {draft.length} симв. {draft.length > 120 && "— длинновато, лучше короче"}
                  </span>
                </div>
              </div>
            )}
          </li>
          )
        })}
      </ul>
    </div>
  )
}
