"use client"

/**
 * ДЕ25: секция «Правки файлов» в карточке задачи пула.
 *
 * Показывает КАЖДЫЙ тронутый задачей файл: бейдж исхода, размеры до/после,
 * построчный дифф (свёрнут) и кнопку отката. Смысл секции — не дать правкам
 * пройти незамеченными: делегат правит рабочее дерево, а оператор видел только
 * «готово» и мог не догадаться сверить файлы.
 */

import { useState } from "react"
import { ChevronRight, FileDiff, Loader2, Undo2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"

export type FileEditStatus = "applied" | "rolled_back" | "rollback_unavailable"

export interface DiffHunkView {
  kind: "replace" | "delete" | "insert"
  line: number
  before?: string
  after?: string
}

export interface FileEditView {
  path: string
  status: FileEditStatus
  hunks: DiffHunkView[]
  bytesBaseline: number
  bytesFinal: number
  truncated?: boolean
}

const STATUS_META: Record<FileEditStatus, { label: string; className: string }> = {
  applied: { label: "применено", className: "border-warning/40 bg-warning/10 text-warning-foreground" },
  rolled_back: { label: "откачено", className: "border-border bg-muted text-muted-foreground" },
  rollback_unavailable: { label: "откат недоступен", className: "border-destructive/40 bg-destructive/10 text-destructive" },
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} Б`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`
}

/** Знак и цвет строки диффа: удалённая половина ханка и добавленная. */
function DiffLine({ sign, text }: { sign: "-" | "+"; text: string }) {
  return (
    <div
      className={cn(
        "flex gap-2 px-2 py-0.5 font-mono text-[11px] leading-relaxed",
        sign === "-" ? "bg-destructive/10 text-destructive" : "bg-success/10 text-success",
      )}
    >
      <span aria-hidden="true" className="select-none opacity-60">
        {sign}
      </span>
      {/* pre-wrap: сохраняем отступы кода, но не даём длинной строке распирать диалог. */}
      <span className="whitespace-pre-wrap break-all">{text || " "}</span>
    </div>
  )
}

export function DelegateFileEdits({
  taskId,
  edits,
  onRolledBack,
}: {
  taskId: string
  edits: FileEditView[]
  onRolledBack: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})

  // Кнопка нужна, только пока есть что откатывать: у полностью откаченной или
  // безнадёжной (снапшот не снят) задачи она бы лишь путала.
  const rollbackable = edits.some((e) => e.status === "applied")

  async function rollback() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/delegate/tasks/${encodeURIComponent(taskId)}/rollback`, { method: "POST" })
      const body = (await res.json()) as { error?: string; restored?: number; files?: { path: string; result: string }[] }
      if (!res.ok) {
        setError(body.error ?? "Откат не удался")
        return
      }
      // Частичный успех — тоже повод сказать вслух: safety-valve мог отказаться
      // трогать файл, изменённый уже после работы делегата.
      const skipped = (body.files ?? []).filter((f) => f.result !== "restored")
      if (skipped.length > 0) {
        setError(
          `Восстановлено ${body.restored ?? 0} из ${body.files?.length ?? 0}. Не откачено: ` +
            skipped.map((f) => `${f.path} (${f.result})`).join(", "),
        )
      }
      onRolledBack()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <FileDiff className="size-3.5" />
          Правки файлов ({edits.length})
        </span>
        {rollbackable && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" disabled={busy} onClick={rollback}>
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}
            Откатить
          </Button>
        )}
      </div>

      {error && (
        <p role="alert" className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {error}
        </p>
      )}

      <ul className="flex flex-col gap-1.5">
        {edits.map((edit) => {
          const meta = STATUS_META[edit.status]
          const isOpen = open[edit.path] ?? false
          return (
            <li key={edit.path} className="rounded-md border border-border bg-muted/40">
              <Collapsible open={isOpen} onOpenChange={(v) => setOpen((s) => ({ ...s, [edit.path]: v }))}>
                <CollapsibleTrigger className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left">
                  <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", isOpen && "rotate-90")} />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs" title={edit.path}>
                    {edit.path}
                  </span>
                  <Badge variant="outline" className={cn("shrink-0 text-[10px]", meta.className)}>
                    {meta.label}
                  </Badge>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="border-t border-border px-2.5 py-1.5">
                    <p className="pb-1.5 text-[11px] text-muted-foreground">
                      {fmtBytes(edit.bytesBaseline)} → {fmtBytes(edit.bytesFinal)}
                      {edit.hunks.length > 0 && ` · изменений: ${edit.hunks.length}`}
                    </p>
                    {edit.hunks.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        {edit.status === "rollback_unavailable"
                          ? "Построчный дифф недоступен: файл вне разрешённых каталогов либо снапшот не снят."
                          : "Расхождений с исходным состоянием нет."}
                      </p>
                    ) : (
                      <div className="overflow-hidden rounded border border-border">
                        {edit.hunks.map((h, i) => (
                          <div key={`${h.line}-${i}`} className="border-b border-border last:border-b-0">
                            <div className="bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">строка {h.line}</div>
                            {h.before !== undefined && <DiffLine sign="-" text={h.before} />}
                            {h.after !== undefined && <DiffLine sign="+" text={h.after} />}
                          </div>
                        ))}
                      </div>
                    )}
                    {edit.truncated && (
                      <p className="pt-1.5 text-[11px] text-muted-foreground">
                        Показаны не все изменения: дифф обрезан по лимиту.
                      </p>
                    )}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
