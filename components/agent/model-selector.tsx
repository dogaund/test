"use client"

/**
 * Селектор модели чата (как в composer v0): auto — пул выбирает сам, либо пин
 * конкретной модели пула.
 *
 * У auto намеренно нет имени модели в скобках: заранее его знать нельзя —
 * adaptive-стратегия бросает Math.random(), round-robin двигает курсор, а
 * доступность по лимитам и размеру контекста считается в момент отправки (и
 * может смениться посреди хода при ошибке). Прогноз расходился с фактом и
 * только путал. Фактическая модель видна в подписи каждого ответа.
 *
 * Список моделей зависит от пула проекта (Воркер/Роутер) — его определяет
 * сервер по settings.poolMode, клиент передаёт только projectId.
 */

import { useEffect, useRef, useState } from "react"
import useSWR from "swr"
import { Check, ChevronDown, Eye, EyeOff, Loader2 } from "lucide-react"
import type { AgentModelOption, VisionCapability } from "@/lib/mcp-hub/delegate/types"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"
import { EffortSelector } from "./effort-selector"

const fetcher = async (url: string) => {
  const response = await fetch(url, { cache: "no-store" })
  const body = await response.json()
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `ошибка ${response.status}`)
  return body
}

/** Короткое имя для кнопки: последний сегмент «providerId/modelId». */
function shortModel(id: string): string {
  const parts = id.split("/")
  return parts[parts.length - 1] || id
}

export function ModelSelector({
  projectId,
  value,
  disabled,
  onChange,
  requireVision,
  onVisionChange,
  reasoningEffort = null,
  onEffortChange,
}: {
  projectId: string
  /** Текущий пин чата («providerId/modelId») или null = auto. */
  value: string | null
  disabled?: boolean
  onChange: (model: string | null) => void
  /** К сообщению приложена картинка: модели без vision помечаются недоступными. */
  requireVision?: boolean
  /** Сообщает композеру vision выбранной модели, чтобы тот заблокировал отправку. */
  onVisionChange?: (vision: VisionCapability | null) => void
  reasoningEffort?: string | number | null
  onEffortChange?: (value: string | number | null) => void
}) {
  const [open, setOpen] = useState(false)
  const { data, error, mutate } = useSWR<{
    models: AgentModelOption[]
    role: "worker" | "router"
    poolError: string | null
  }>(
    `/api/agent/models?projectId=${encodeURIComponent(projectId)}`,
    fetcher,
    { refreshInterval: open ? 3000 : 0 },
  )

  const models = data?.models ?? []
  const isAuto = !value
  const currentVision = value ? (models.find((m) => m.id === value)?.vision ?? null) : null
  const selected = value ? models.find((m) => m.id === value) : undefined

  // Через ref: инлайновый onVisionChange из родителя меняется каждый рендер и в
  // зависимостях эффекта дал бы лишние вызовы на каждый ререндер композера.
  const onVisionChangeRef = useRef(onVisionChange)
  useEffect(() => { onVisionChangeRef.current = onVisionChange }, [onVisionChange])
  // Композер решает по vision, можно ли отправлять картинку. Сообщаем при смене
  // пина и после загрузки списка (до неё способность модели неизвестна).
  useEffect(() => {
    onVisionChangeRef.current?.(currentVision)
  }, [currentVision])

  return (
    <><DropdownMenu open={open} onOpenChange={(nextOpen) => {
      setOpen(nextOpen)
      if (nextOpen) void mutate()
    }}>
      <DropdownMenuTrigger
        disabled={disabled}
        className={cn(
          "flex min-w-0 max-w-56 items-center gap-1 rounded-md px-2 py-1 font-mono text-[11px] text-muted-foreground",
          "transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-50",
        )}
        aria-label="выбрать модель"
      >
        <span className="truncate">{isAuto ? "auto" : shortModel(value)}</span>
        <ChevronDown className="h-3 w-3 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-72 w-72 overflow-y-auto">
        {/* Не DropdownMenuLabel: в Base UI он требует Menu.Group, здесь достаточно div */}
        <div className="px-2 py-1.5 font-mono text-[10px] text-muted-foreground">
          {data?.role === "router" ? "Модели пула ROUTER" : "Модели пула воркеров"}
          {data ? ` · ${models.length}` : ""}
        </div>
        {/* onClick, не onSelect: dropdown-menu проекта построен на Base UI Menu */}
        <DropdownMenuItem onClick={() => onChange(null)} className="gap-2">
          <Check className={cn("h-3.5 w-3.5 shrink-0", isAuto ? "opacity-100" : "opacity-0")} />
          <span className="flex-1 text-sm">auto — пул выбирает сам</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {!data && !error && (
          <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" /> загрузка…
          </div>
        )}
        {error && <p role="alert" className="px-2 py-1.5 text-xs text-destructive">Не удалось обновить список: {error.message}</p>}
        {data && models.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">{data.poolError ?? "В пуле нет моделей"}</p>
        )}
        {models.map((m) => {
          // Пин без vision при вложенной картинке не отключаем: пользователь
          // должен видеть причину. Выбор остаётся, отправку блокирует композер.
          const blocked = requireVision && m.vision === "none"
          return (
            <DropdownMenuItem
              key={m.id}
              onClick={() => onChange(m.id)}
              disabled={!m.available}
              className="gap-2"
            >
              <Check className={cn("h-3.5 w-3.5 shrink-0", value === m.id ? "opacity-100" : "opacity-0")} />
              <div className="min-w-0 flex-1">
                <span className={cn("block break-all font-mono text-xs", blocked && "text-muted-foreground line-through")}>
                  {m.id}
                </span>
                {m.reason && <span className="block text-[10px] leading-relaxed text-muted-foreground">
                  {m.reason}
                  {m.readyAt ? ` · следующая проверка доступности после ${new Date(m.readyAt).toLocaleString()}` : ""}
                </span>}
                {blocked && <span className="block text-[10px] text-muted-foreground">Не поддерживает приложенные изображения</span>}
              </div>
              {m.vision === "full" && (
                <Eye className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="понимает картинки" />
              )}
              {m.vision === "weak" && (
                <Eye
                  className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/50"
                  aria-label="картинки распознаёт ненадёжно"
                />
              )}
              {m.vision === "none" && (
                <EyeOff className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/50" aria-label="не понимает картинки" />
              )}
            </DropdownMenuItem>
          )
        })}
        <p className="px-2 py-1.5 text-[10px] text-muted-foreground">
          Лимиты и размер контекста проверяются повторно при отправке.
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
      {selected && onEffortChange && <EffortSelector
        key={selected.id}
        model={selected}
        value={reasoningEffort}
        disabled={disabled}
        onChange={onEffortChange}
        onOpen={() => void mutate()}
      />}
    </>
  )
}
