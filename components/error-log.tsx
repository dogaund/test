"use client"

import { useState } from "react"
import { Download } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { LogEntry, LogLevel } from "@/lib/mcp-hub/types"

const LEVEL_STYLES: Record<LogLevel, string> = {
  debug: "text-muted-foreground/70",
  info: "text-muted-foreground",
  warn: "text-warning",
  error: "text-destructive",
}

const FILTERS: Array<{ value: LogLevel | "all"; label: string }> = [
  { value: "all", label: "Все" },
  { value: "debug", label: "Подробно" },
  { value: "error", label: "Ошибки" },
  { value: "warn", label: "Предупреждения" },
  { value: "info", label: "Инфо" },
]

export function ErrorLog({ entries }: { entries: LogEntry[] }) {
  const [filter, setFilter] = useState<LogLevel | "all">("all")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const filtered = filter === "all" ? entries : entries.filter((e) => e.level === filter)

  /**
   * Выгрузка идёт запросом к серверу, а НЕ сборкой файла из `entries` (Д66): страница
   * держит только 200 записей из 500, и сборка на клиенте молча теряла бы самые старые —
   * ровно те, где лежит причина падения при запуске. Заодно отчёт получает сведения об
   * ОС и команды запуска, которых в состоянии страницы нет вообще.
   */
  async function handleExport() {
    setSaving(true)
    setSaveError(null)
    try {
      const res = await fetch("/api/logs/export")
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `mcp-hub-log-${new Date().toISOString().slice(0, 10)}.txt`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      // Молчаливый отказ здесь особенно вреден: человек решит, что файл сохранён.
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">Лог событий и ошибок</CardTitle>
          <div className="flex items-center gap-1">
            {FILTERS.map((f) => (
              <Button
                key={f.value}
                variant={filter === f.value ? "secondary" : "ghost"}
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => setFilter(f.value)}
              >
                {f.label}
              </Button>
            ))}
            <Button
              variant="outline"
              size="sm"
              className="h-6 gap-1 px-2 text-xs"
              onClick={handleExport}
              disabled={saving}
              // Фильтр на экране на выгрузку НЕ влияет — в файл идёт весь журнал. Иначе
              // отчёт, отправленный на разбор, оказался бы урезан незаметно для человека.
              title="Скачать весь журнал со сведениями об ОС и командами запуска"
            >
              <Download className="size-3" aria-hidden="true" />
              {saving ? "Готовлю…" : "Скачать"}
            </Button>
          </div>
        </div>
        {saveError ? (
          <p role="alert" className="text-xs text-destructive">
            Не удалось скачать журнал: {saveError}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="px-4">
        <ScrollArea className="h-72">
          {filtered.length === 0 ? (
            <p className="text-xs text-muted-foreground py-4 text-center">Нет записей</p>
          ) : (
            <ul className="flex flex-col gap-1 pr-3">
              {filtered.map((entry) => (
                <li key={entry.id} className="font-mono text-xs leading-relaxed flex gap-2">
                  <time
                    dateTime={new Date(entry.timestamp).toISOString()}
                    className="text-muted-foreground/60 shrink-0 tabular-nums"
                  >
                    {new Date(entry.timestamp).toLocaleTimeString("ru-RU")}
                  </time>
                  <span className={cn("shrink-0 w-24 truncate", LEVEL_STYLES[entry.level])}>
                    {entry.server ?? "hub"}
                  </span>
                  <span className={cn("break-words min-w-0", LEVEL_STYLES[entry.level])}>{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </CardContent>
    </Card>
  )
}
