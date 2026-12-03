"use client"

/**
 * Живая панель задач хода — аналог панели «Task N of M» в v0.
 *
 * Питается от chat.tasks (история) и SSE-события "tasks" (живой ход):
 * агент ведёт список инструментами tasks__set / tasks__advance, панель
 * только отображает. Свёрнутая показывает одну строку с текущей задачей,
 * развёрнутая — все шаги со статусами.
 *
 * Тайминги: у выполненных шагов — итоговое время (durationMs с сервера),
 * у активного — живой таймер от startedAt и модель, которая сейчас думает,
 * в шапке — общий таймер (сумма выполненных + живое время активного).
 */

import { visibleInterval } from "@/hooks/visible-interval"
import { useEffect, useState } from "react"
import { AlertTriangle, Check, ChevronDown, ChevronUp, Loader2, RotateCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AgentTask } from "@/lib/mcp-hub/agent/types"
import { formatDuration } from "./format"

export function TaskPanel({
  tasks,
  model,
  onContinue,
  busy,
}: {
  tasks: AgentTask[]
  model?: string | null
  /** Добить незакрытые шаги новым ходом; не задан — кнопка не показывается. */
  onContinue?: () => void
  /** Ход уже идёт — кнопку «Продолжить» блокируем, чтобы не слать второй. */
  busy?: boolean
}) {
  const [open, setOpen] = useState(false)
  const hasActive = tasks.some((t) => t.status === "in-progress")
  // Тикер раз в секунду — только пока есть активный шаг; на завершённой
  // панели интервал не крутится, показываются замороженные итоги.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!hasActive) return
    return visibleInterval(() => setNow(Date.now()), 1000)
  }, [hasActive])

  const done = tasks.filter((t) => t.status === "done").length
  const current = tasks.find((t) => t.status === "in-progress")
  // Ход кончился, а шаги остались незакрытыми: заголовок должен честно
  // говорить «прервано», а не показывать вечную «Задачу N из M».
  const stalled = tasks.filter((t) => t.status === "stalled").length

  // Полностью выполненный список убираем: итог уже сказан в ответе агента, а
  // панель «Готово: 3 из 3» только съедает высоту над композером. Панель —
  // индикатор незавершённой работы, а не журнал.
  if (!tasks.length || done === tasks.length) return null

  // Общее время: сумма итогов выполненных + живое время активного шага.
  const totalMs =
    tasks.reduce((acc, t) => acc + (t.durationMs ?? 0), 0) +
    (current?.startedAt != null ? Math.max(0, now - current.startedAt) : 0)

  return (
    <div className="border-t border-border/60 bg-card/50">
      <div className="flex items-center">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-xs hover:bg-muted/40"
      >
        {open ? (
          <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="font-medium">
          {!current && stalled > 0
            ? `Прервано: ${done} из ${tasks.length}`
            : `Задача ${done + 1} из ${tasks.length}`}
        </span>
        {!open && current && <span className="truncate text-muted-foreground">— {current.text}</span>}
        {!open && !current && stalled > 0 && (
          <span className="truncate text-warning">— осталось шагов: {stalled}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
          {totalMs > 0 && (
            <span className="font-mono text-[10px]" title="общее время выполнения">
              {formatDuration(totalMs)}
            </span>
          )}
          <span>
            {done}/{tasks.length}
          </span>
        </span>
      </button>
        {/* «Продолжить» только у прерванного списка: пока шаг в работе, добивать
            нечего, а второй параллельный ход в том же чате не нужен. */}
        {!current && stalled > 0 && onContinue && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onContinue}
            className="mr-2 h-6 shrink-0 gap-1 px-2 text-[11px]"
          >
            <RotateCw className="h-3 w-3" />
            Продолжить
          </Button>
        )}
      </div>
      {open && (
        <ul className="flex flex-col gap-1 border-t border-border/60 px-3 py-2">
          {tasks.map((t, i) => (
            <li key={i} className="flex items-start gap-2 text-xs leading-relaxed">
              {t.status === "done" ? (
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label="выполнено" />
              ) : t.status === "in-progress" ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin" aria-label="в работе" />
              ) : t.status === "stalled" ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-label="прервано" />
              ) : (
                <span
                  className="mt-1 ml-0.5 mr-0.5 h-2.5 w-2.5 shrink-0 rounded-full border border-border"
                  aria-label="в очереди"
                />
              )}
              <span className={t.status === "done" ? "text-muted-foreground line-through" : ""}>
                {t.text}
                {t.status === "stalled" && t.stalledReason && (
                  <span className="block text-[10px] text-warning">{t.stalledReason}</span>
                )}
              </span>
              {(t.status === "done" || t.status === "stalled") && t.durationMs != null && t.durationMs > 0 && (
                <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                  {formatDuration(t.durationMs)}
                </span>
              )}
              {t.status === "in-progress" && (
                <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
                  {model && <span className="truncate">{model}</span>}
                  {t.startedAt != null && <span>{formatDuration(now - t.startedAt)}</span>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
