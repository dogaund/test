"use client"

import { useMemo, useState } from "react"
import { Loader2, Play, SplitSquareHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import type { ToolInfo } from "@/lib/mcp-hub/types"

interface ToolTesterProps {
  serverName: string
  tool: ToolInfo | null
  onClose: () => void
}

interface CallDiagnostics {
  raw: unknown
  cleaned: unknown
  rawChars: number
  cleanedChars: number
  dedupHit: boolean
  diffHit: boolean
  truncated: boolean
  cleanEnabled: boolean
}

interface CallResult {
  ok: boolean
  durationMs: number
  result?: unknown
  error?: string
  diagnostics?: CallDiagnostics
}

/** Serializes a tool result (or any block) to a readable string for the diff view. */
function toText(value: unknown): string {
  if (typeof value === "string") return value
  return JSON.stringify(value, null, 2)
}

function formatChars(n: number): string {
  return n.toLocaleString("ru-RU")
}

/** Builds an argument skeleton from the tool's JSON schema for a convenient starting point. */
function buildArgsTemplate(schema: Record<string, unknown>): string {
  const properties = schema.properties as Record<string, { type?: string; default?: unknown }> | undefined
  if (!properties || Object.keys(properties).length === 0) return "{}"
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  const template: Record<string, unknown> = {}
  for (const [key, prop] of Object.entries(properties)) {
    if (!required.has(key) && required.size > 0) continue
    if (prop.default !== undefined) template[key] = prop.default
    else if (prop.type === "number" || prop.type === "integer") template[key] = 0
    else if (prop.type === "boolean") template[key] = false
    else if (prop.type === "array") template[key] = []
    else if (prop.type === "object") template[key] = {}
    else template[key] = ""
  }
  return JSON.stringify(template, null, 2)
}

export function ToolTester({ serverName, tool, onClose }: ToolTesterProps) {
  const [argsText, setArgsText] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [callResult, setCallResult] = useState<CallResult | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  // Тест-прогон правил (ТЗ п.3): переключатель «показать до/после» на результате.
  const [compare, setCompare] = useState(false)

  const template = useMemo(() => (tool ? buildArgsTemplate(tool.inputSchema) : "{}"), [tool])
  const value = argsText ?? template

  const handleRun = async () => {
    if (!tool) return
    let args: Record<string, unknown>
    try {
      args = JSON.parse(value || "{}") as Record<string, unknown>
      setParseError(null)
    } catch {
      setParseError("Некорректный JSON в аргументах")
      return
    }
    setRunning(true)
    setCallResult(null)
    setCompare(false)
    try {
      const res = await fetch("/api/tools/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // diagnostics=true → хаб вернёт и «до», и «после» чистки (ТЗ п.3).
        body: JSON.stringify({ name: `${serverName}__${tool.name}`, arguments: args, diagnostics: true }),
      })
      const data = (await res.json()) as CallResult & { error?: string }
      if (!res.ok) {
        setCallResult({ ok: false, durationMs: 0, error: data.error ?? `HTTP ${res.status}` })
      } else {
        setCallResult(data)
      }
    } catch (err) {
      setCallResult({ ok: false, durationMs: 0, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setRunning(false)
    }
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setArgsText(null)
      setCallResult(null)
      setParseError(null)
      setCompare(false)
      onClose()
    }
  }

  return (
    <Dialog open={tool !== null} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm">
            {serverName}__{tool?.name}
          </DialogTitle>
          <DialogDescription className="text-pretty">
            {tool?.description || "Тестовый вызов инструмента через хаб"}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4 overflow-y-auto">
          <div className="flex flex-col gap-2">
            <Label htmlFor="tool-args" className="text-xs">
              Аргументы (JSON)
            </Label>
            <Textarea
              id="tool-args"
              value={value}
              onChange={(e) => setArgsText(e.target.value)}
              className="font-mono text-xs min-h-28"
              spellCheck={false}
            />
            {parseError && <p className="text-xs text-destructive">{parseError}</p>}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" onClick={handleRun} disabled={running || !tool}>
              {running ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
              Вызвать
            </Button>
            {callResult?.ok && callResult.diagnostics && (
              <Button
                size="sm"
                variant={compare ? "default" : "outline"}
                className={cn("h-8 text-xs", !compare && "bg-transparent")}
                onClick={() => setCompare((v) => !v)}
                aria-pressed={compare}
                title="Прогнать правила чистки на этом живом результате и сравнить сырой ответ сервера с тем, что уйдёт модели (ТЗ п.3)"
              >
                <SplitSquareHorizontal className="size-3.5" />
                {compare ? "Скрыть до/после" : "Показать до/после"}
              </Button>
            )}
            {callResult && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {callResult.ok ? "Успешно" : "Ошибка"} · {callResult.durationMs} мс
              </span>
            )}
          </div>

          {callResult?.ok && compare && callResult.diagnostics ? (
            <BeforeAfter diagnostics={callResult.diagnostics} />
          ) : (
            callResult && (
              <div className="flex flex-col gap-2">
                <Label className="text-xs">Результат</Label>
                <pre
                  className={cn(
                    "rounded-md border border-border bg-muted/40 p-3 text-xs font-mono whitespace-pre-wrap break-all max-h-72 overflow-y-auto leading-relaxed",
                    !callResult.ok && "border-destructive/40 text-destructive",
                  )}
                >
                  {callResult.ok ? JSON.stringify(callResult.result, null, 2) : callResult.error}
                </pre>
              </div>
            )
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Тест-прогон правил на живом результате (ТЗ п.3): показывает сырой ответ
 * сервера «до» рядом с тем, что реально уйдёт модели «после» чистки. Так видно,
 * что правила не выкидывают нужное, ещё до включения их на боевом трафике.
 */
function BeforeAfter({ diagnostics }: { diagnostics: CallDiagnostics }) {
  const { rawChars, cleanedChars, dedupHit, diffHit, truncated, cleanEnabled } = diagnostics
  const saved = rawChars - cleanedChars
  const pct = rawChars > 0 ? Math.round((saved / rawChars) * 100) : 0

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
          до: <span className="tabular-nums">{formatChars(rawChars)}</span> симв.
        </span>
        <span className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
          после: <span className="tabular-nums">{formatChars(cleanedChars)}</span> симв.
        </span>
        <span
          className={cn(
            "rounded border px-1.5 py-px text-[11px]",
            saved > 0 ? "border-success/40 text-success" : "border-border text-muted-foreground",
          )}
        >
          {saved > 0 ? `−${formatChars(saved)} симв. (−${pct}%)` : "без изменений"}
        </span>
        {!cleanEnabled && (
          <span className="rounded border border-warning/40 px-1.5 py-px text-[11px] text-warning">
            базовая чистка выключена
          </span>
        )}
        {dedupHit && (
          <span className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
            дедуп
          </span>
        )}
        {diffHit && (
          <span className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground">
            diff
          </span>
        )}
        {truncated && (
          <span className="rounded border border-warning/40 px-1.5 py-px text-[11px] text-warning">
            обрезано по лимиту
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label className="text-xs text-muted-foreground">До (сырой ответ сервера)</Label>
          <pre className="rounded-md border border-border bg-muted/40 p-3 text-xs font-mono whitespace-pre-wrap break-all max-h-72 overflow-y-auto leading-relaxed">
            {toText(diagnostics.raw)}
          </pre>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label className="text-xs text-muted-foreground">После (уйдёт модели)</Label>
          <pre className="rounded-md border border-success/40 bg-success/5 p-3 text-xs font-mono whitespace-pre-wrap break-all max-h-72 overflow-y-auto leading-relaxed">
            {toText(diagnostics.cleaned)}
          </pre>
        </div>
      </div>
    </div>
  )
}
