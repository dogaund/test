"use client"

import type { Ref } from 'react'
import { Gauge } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { RequestMetrics } from '@/lib/mcp-hub/agent/request-metrics'

/** The editor trigger and its tooltip share one selection-aware measurement. */
export function ContextUsage({metrics, busy, error, stale, expanded, buttonRef, onClick}: {
  metrics: RequestMetrics | null; busy: boolean; error?: string; stale: boolean
  expanded: boolean; buttonRef: Ref<HTMLButtonElement>; onClick: () => void
}) {
  const tokens = metrics ? Math.round(metrics.inputTokens).toLocaleString('ru-RU') : null
  return <TooltipProvider delay={200}><Tooltip>
    <TooltipTrigger render={<button ref={buttonRef} type="button" aria-label={`Состав запроса${tokens ? `: примерно ${tokens} токенов` : ''}`} aria-expanded={expanded} aria-haspopup="dialog" onClick={onClick} className="inline-flex items-center gap-1.5 rounded border border-border/60 px-2.5 py-1 font-mono text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"/>}>
      <Gauge className="size-3.5 shrink-0" aria-hidden="true"/>
      <span className="tabular-nums">{tokens ? `≈${tokens} ток.` : error ? 'Недоступно' : 'Расчёт…'}</span>
    </TooltipTrigger>
    <TooltipContent align="start" className="block w-72 max-w-[90vw] border border-border/60 bg-popover p-3 text-popover-foreground shadow-md">
      <p className="mb-2 font-medium">Состав запроса</p>
      <p className="mb-2 text-[11px] text-muted-foreground">{metrics?.source === 'live' ? 'Последний запрос текущего хода' : 'Следующий запрос · только включённые данные'}</p>
      {metrics?.breakdown && <dl className="space-y-1.5">
        {metrics.breakdown.map(group=><div key={group.label} className="flex items-baseline justify-between gap-3">
          <dt className={group.enabled ? '' : 'text-muted-foreground'}>{group.label}{group.enabled < group.total && group.enabled > 0 && <span className="ml-1 text-[10px] text-muted-foreground">{group.enabled}/{group.total}</span>}</dt>
          <dd className="shrink-0 font-mono tabular-nums">{group.enabled ? `≈${Math.round(group.tokens).toLocaleString('ru-RU')}` : <span className="font-sans text-[10px] text-muted-foreground">Не отправляется</span>}</dd>
        </div>)}
      </dl>}
      <div className="mt-2 flex justify-between gap-3 border-t border-border/60 pt-2 font-medium"><span>Итог</span><span className="font-mono tabular-nums">{tokens ? `≈${tokens}` : '—'}</span></div>
      {error && <p className="mt-2 text-[11px] text-destructive">Последний пересчёт не удался: {error}</p>}
      <p className="mt-2 text-[10px] text-muted-foreground">{stale ? 'Показан последний расчёт; данные обновятся.' : busy ? 'Выполняется пересчёт.' : 'Нажмите, чтобы изменить состав.'}</p>
    </TooltipContent>
  </Tooltip></TooltipProvider>
}
