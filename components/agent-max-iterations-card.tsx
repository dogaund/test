"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { Bot, RotateCcw } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { DEFAULT_AGENT_MAX_ITERATIONS } from "@/lib/mcp-hub/defaults/agent-limits"

/** Диапазон совпадает с валидацией PATCH /api/config — UI не должен предлагать то, что бэкенд отклонит. */
const LIMIT_MIN = 1
const LIMIT_MAX = 1000

/**
 * Плитка «Coding Agent: предел итераций» (вкладка «Настройки»).
 *
 * Итерация — один цикл «запрос к модели → вызовы инструментов». Достигнув
 * предела, ход завершается принудительно с заметкой «достигнут предел
 * итераций (N) — ход завершён принудительно»: работа не теряется, но
 * обрывается на полпути. Заводской предел (24) обрывает длинные ходы, и
 * поднять его можно только здесь — раньше константа была зашита в движок.
 */
export function AgentMaxIterationsCard({
  limit,
  onChange,
}: {
  limit: number
  onChange: (limit: number | null) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  // Числовое поле — строкой: пока пользователь стирает «24», значение проходит
  // через пустую строку, и хранение числом дёргало бы настройку на каждый
  // промежуточный символ. Отправляем только по blur/Enter (приём MemoryGuardCard).
  const [value, setValue] = useState(String(limit))

  // Внешние правки (перечитанный снапшот, сброс настроек) должны попадать в
  // поле, но не затирать то, что пользователь набирает прямо сейчас. Синхронизация —
  // корректировкой стейта при рендере (официальный приём React вместо эффекта
  // с setState, который к тому же ругается react-compiler линтом).
  const [syncedLimit, setSyncedLimit] = useState(limit)
  if (syncedLimit !== limit) {
    setSyncedLimit(limit)
    if (document.activeElement?.id !== "agent-max-iterations") setValue(String(limit))
  }

  /**
   * Отправляет число, если оно валидно и реально изменилось. Мусорный ввод
   * откатывается к сохранённому значению: молча подставлять «что-то похожее»
   * в настройку, меняющую поведение агента, нельзя.
   */
  async function commit(raw: string) {
    const parsed = Number(raw)
    if (!raw.trim() || !Number.isFinite(parsed)) {
      setValue(String(limit))
      return
    }
    const clamped = Math.round(Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, parsed)))
    if (clamped === limit) {
      // Приводим поле к нормализованному виду: «30.7» после клампа станет «31».
      setValue(String(clamped))
      return
    }
    setFeedback("Сохранение…")
    setBusy(true)
    try {
      await onChange(clamped)
      setFeedback("Сохранено")
      setValue(String(clamped))
    } catch {
      setFeedback("Не удалось сохранить. Возвращено прежнее значение.")
      setValue(String(limit))
    } finally {
      setBusy(false)
    }
  }

  /** Сброс к заводскому дефолту: пишет null, конфиг резолвит его в дефолт. */
  async function reset() {
    setFeedback("Сохранение…")
    setBusy(true)
    try {
      await onChange(null)
      setFeedback("Сохранено")
      setValue(String(DEFAULT_AGENT_MAX_ITERATIONS))
    } catch {
      setFeedback("Не удалось сохранить. Возвращено прежнее значение.")
      setValue(String(limit))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
          Coding Agent: предел итераций
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-4">
          <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="agent-max-iterations" className="text-sm font-normal">
            Итераций на один ход
          </Label><HelpTip label="Пояснение к настройке">
          Итерация — один цикл «запрос к модели → вызовы инструментов». Достигнув предела, ход
          завершается принудительно с заметкой «достигнут предел итераций (N)»: сделанное
          сохраняется, продолжить можно следующим сообщением. Больше — длиннее ход, но выше
          расход токенов.
        </HelpTip></div>
          <div className="flex items-center gap-2">
            <Input
              id="agent-max-iterations"
              type="number"
              inputMode="numeric"
              min={LIMIT_MIN}
              max={LIMIT_MAX}
              value={value}
              disabled={busy}
              onChange={(e) => setValue(e.target.value)}
              onBlur={(e) => void commit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur()
              }}
              className="w-24 tabular-nums"
              
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => void reset()}
              disabled={busy || limit === DEFAULT_AGENT_MAX_ITERATIONS}
              aria-label={`Сбросить предел итераций к ${DEFAULT_AGENT_MAX_ITERATIONS}`}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Сброс
            </Button>
          </div>
        </div>
        
        <p className="text-xs leading-relaxed text-muted-foreground">
          Применяется со следующего хода. Настройка конкретного проекта в Coding Agent (если
          задана) сильнее этой.
        </p>
        {feedback && <p role="status" className="text-xs text-muted-foreground">{feedback}</p>}
      </CardContent>
    </Card>
  )
}
