"use client"

import { Button } from "@/components/ui/button"
import type { CompactedHistorySummary } from "./chat-transcript"

export function HistorySummaries({ summaries, disabled, onRestore }: {
  summaries: readonly CompactedHistorySummary[]
  disabled: boolean
  onRestore: (id: string) => void
}) {
  return summaries.map(summary => (
    <section key={summary.id} aria-label="Сводка истории" className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-3 text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Сводка истории</h3>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onRestore(summary.id)}>
          Восстановить исходные сообщения
        </Button>
      </div>
      <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-relaxed">{summary.content}</div>
    </section>
  ))
}
