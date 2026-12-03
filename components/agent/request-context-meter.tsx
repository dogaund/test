"use client"

import type {ReactNode} from "react"
import { HelpTip } from "../help-tip"
import { Layers3 } from "lucide-react"
import { contextBudget, type RequestMetrics } from "@/lib/mcp-hub/agent/request-metrics"

export function RequestContextMeter({ metrics, busy, stale, error, action }: { metrics: RequestMetrics | null; busy: boolean; stale: boolean; error?: string; action?:ReactNode }) {
  const budget = metrics && contextBudget(metrics)
  return <div aria-label="Остаток контекстного окна" className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md border border-border/60 px-2 py-1 text-[11px]">
    <HelpTip label="О контекстном окне" className="ml-0" icon={<Layers3 className="size-3.5" aria-hidden="true"/>}>
      Остаток окна модели: окно минус вход и резерв ответа. Резерв — место для возможного будущего ответа, а не уже занятый вход или потраченные токены. Оценка входа включает только включённые инструкции, историю, вложения и инструменты. {metrics?.source === "live" ? "Показан последний рабочий LLM-запрос текущего хода; данные обновляются между шагами агента." : "Показан состав следующего запроса."}
      {budget ? ` Окно: ${budget.capacity.toLocaleString("ru-RU")}; вход: ≈${Math.round(budget.input).toLocaleString("ru-RU")}; резерв ответа: ${budget.output.toLocaleString("ru-RU")} токенов.` : " Лимит окна пока неизвестен: выберите модель или проверьте её настройки."}
      {stale ? " Во время работы агента показана последняя оценка; после завершения она обновится." : busy ? " Выполняется пересчёт." : ""}
      {budget?.overLimit ? " Запрос с резервом ответа превышает окно модели." : ""}{error ? ` Последний пересчёт не удался: ${error}` : ""}
    </HelpTip>
    {budget ? <span className={`inline-flex items-center gap-1.5 ${error || stale ? "text-muted-foreground" : budget.overLimit ? "text-destructive" : ""}`}>
      <strong className="tabular-nums">Свободно ≈{Math.floor(budget.percent)}%</strong>
      <span className="tabular-nums text-muted-foreground">≈{Math.floor(budget.remaining).toLocaleString("ru-RU")} ток.</span>
    </span> : <span role="status" className="text-muted-foreground">{busy && !metrics ? "Расчёт…" : "Лимит неизвестен"}</span>}
    {action}
  </div>
}
