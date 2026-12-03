"use client"
import { HelpTip } from "./help-tip"

import { useState } from "react"
import { ShieldAlert } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"

/**
 * Настройки гейта по ОЗУ для пула задач делегирования.
 *
 * Зачем гейт вообще: задачи делегирования живут в ОДНОМ процессе с хабом, поэтому
 * OOM-killer, сработав, убивает не задачу, а весь хаб — со всеми уже запущенными
 * задачами и MCP-серверами. Дешевле отказать в приёме новой задачи, чем потерять
 * процесс целиком.
 *
 * Почему поля числовые, а не «умный автотюнинг»: сколько памяти оставить в резерве —
 * решение про КОМПРОМИСС (пропускная способность против риска падения), и цену
 * ошибки платит пользователь. Поэтому цифры видимые и правятся руками.
 */
export interface MemoryGuardSettingsView {
  enabled: boolean
  reserveMb: number
  taskEstimateMb: number
}

/** Диапазоны совпадают с resolveMemoryGuardSettings — UI не должен предлагать то, что бэкенд обрежет. */
const RESERVE_MIN = 128
const RESERVE_MAX = 8192
const ESTIMATE_MIN = 32
const ESTIMATE_MAX = 4096

export function MemoryGuardCard({
  settings,
  refusals,
  onChange,
}: {
  settings: MemoryGuardSettingsView
  /** Сколько задач гейт уже отклонил за сессию — обратная связь «порог не слишком ли строг». */
  refusals: number
  onChange: (partial: Partial<MemoryGuardSettingsView>) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  // Оптимистичное состояние галочки: снапшот приходит опросом раз в 5 с, без него
  // переключатель на секунду отскакивал бы назад (тот же приём, что в SemanticSearchCard).
  const [optimistic, setOptimistic] = useState<boolean | null>(null)
  const enabled = optimistic ?? settings.enabled

  // Числовые поля — строками: пока пользователь стирает «512», значение проходит
  // через пустую строку, и хранение числом (0 или NaN) дёргало бы гейт на каждый
  // промежуточный символ. Отправляем только по blur/Enter, когда ввод закончен.
  const [reserveDraft, setReserve] = useState<string | null>(null)
  const [estimateDraft, setEstimate] = useState<string | null>(null)
  const reserve = reserveDraft ?? String(settings.reserveMb)
  const estimate = estimateDraft ?? String(settings.taskEstimateMb)

  async function toggle(next: boolean) {
    setFeedback("Сохранение…")
    setBusy(true)
    setOptimistic(next)
    try {
      await onChange({ enabled: next })
      setFeedback("Сохранено")
    } catch {
      setFeedback("Не удалось сохранить. Возвращено прежнее значение.")
      setOptimistic(null) // не сохранилось — показываем фактическое состояние
    } finally {
      setBusy(false)
    }
  }

  /**
   * Отправляет число, если оно валидно и реально изменилось. Мусорный ввод
   * откатывается к сохранённому значению: молча подставлять «что-то похожее»
   * в настройку, от которой зависит выживание процесса, нельзя.
   */
  async function commit(field: "reserveMb" | "taskEstimateMb", raw: string, min: number, max: number) {
    const saved = field === "reserveMb" ? settings.reserveMb : settings.taskEstimateMb
    const reset = () => {
      if (field === "reserveMb") setReserve(null)
      else setEstimate(null)
    }
    const parsed = Number(raw)
    if (!raw.trim() || !Number.isFinite(parsed)) {
      setFeedback("Введите допустимое число")
      reset()
      return
    }
    const clamped = Math.round(Math.min(max, Math.max(min, parsed)))
    if (clamped === saved) {
      // Приводим поле к нормализованному виду: «600.7» после клампа станет «601».
      reset()
      return
    }
    setFeedback("Сохранение…")
    setBusy(true)
    try {
      await onChange({ [field]: clamped })
      setFeedback("Сохранено")
      reset()
    } catch {
      setFeedback("Не удалось сохранить. Возвращено прежнее значение.")
      reset()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <ShieldAlert className="size-4 text-muted-foreground" aria-hidden="true" />
          Защита от OOM при делегировании
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="mem-guard-enabled" className="cursor-pointer text-sm font-normal">
              Не принимать задачу без запаса ОЗУ
            </Label><HelpTip label="Пояснение к настройке">
            Задачи выполняются в процессе хаба, поэтому нехватка памяти убивает не задачу, а весь
            хаб — вместе с уже запущенными задачами и серверами MCP. Гейт отказывает в приёме
            заранее: отказ обратим, падение процесса — нет.
          </HelpTip></div>
            <Switch
              id="mem-guard-enabled"
              checked={enabled}
              disabled={busy}
              onCheckedChange={toggle}
              
            />
          </div>
          
        </div>

        <div className="flex flex-col gap-4 border-t border-border pt-4">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-4">
              <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="mem-reserve" className="text-sm font-normal">
                Неприкосновенный резерв, МБ
              </Label><HelpTip label="Пояснение к настройке">
              Память, которую хаб не отдаёт задачам ни при каких условиях — на сборку мусора, рост
              уже запущенных задач и сам процесс. Меньше — больше задач параллельно и выше риск
              падения; больше — надёжнее, но чаще отказы.
            </HelpTip></div>
              <Input
                id="mem-reserve"
                type="number"
                inputMode="numeric"
                min={RESERVE_MIN}
                max={RESERVE_MAX}
                value={reserve}
                disabled={busy || !enabled}
                onChange={(e) => setReserve(e.target.value)}
                onBlur={(e) => void commit("reserveMb", e.target.value, RESERVE_MIN, RESERVE_MAX)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
                  if (e.key === "Enter") e.currentTarget.blur()
                }}
                className="w-24 tabular-nums"
                
              />
            </div>
            
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-4">
              <div className="inline-flex min-w-0 items-center gap-1"><Label htmlFor="mem-estimate" className="text-sm font-normal">
                Оценка незамеренной задачи, МБ
              </Label><HelpTip label="Пояснение к настройке">
              Сколько считать за расход задачи, пока по её набору инструментов не набралось замеров.
              Дальше хаб опирается на собственные измерения (p95) и это значение остаётся нижней
              границей.
            </HelpTip></div>
              <Input
                id="mem-estimate"
                type="number"
                inputMode="numeric"
                min={ESTIMATE_MIN}
                max={ESTIMATE_MAX}
                value={estimate}
                disabled={busy || !enabled}
                onChange={(e) => setEstimate(e.target.value)}
                onBlur={(e) => void commit("taskEstimateMb", e.target.value, ESTIMATE_MIN, ESTIMATE_MAX)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return
                  if (e.key === "Enter") e.currentTarget.blur()
                }}
                className="w-24 tabular-nums"
                
              />
            </div>
            
          </div>
        </div>

        {/* Счётчик отказов — единственная обратная связь «а не строг ли порог».
            Без него пользователь крутил бы резерв наугад. */}
        <p className="border-t border-border pt-4 text-xs text-muted-foreground">
          Отклонено задач за сессию:{" "}
          <span className="tabular-nums text-foreground">{refusals.toLocaleString("ru-RU")}</span>
          {refusals > 0 && " — если отказы мешают, уменьшите резерв или закройте лишние серверы MCP."}
        </p>
        {feedback && <p role="status" className="text-xs text-muted-foreground">{feedback}</p>}
      </CardContent>
    </Card>
  )
}
