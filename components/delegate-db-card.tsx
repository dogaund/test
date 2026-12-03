"use client"

import { useRef, useState } from "react"
import { Database, Download, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

/**
 * Экспорт/импорт базы состояния делегирования (SQLite): стата проб, скорости,
 * квоты, история. Позволяет перенести накопленную статистику при
 * переразвёртывании проекта, когда каталог .mcp-hub-cache теряется.
 */
export function DelegateDbCard() {
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null)

  const exportDb = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const res = await fetch("/api/delegate/state")
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(body?.error ?? `HTTP ${res.status}`)
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `delegate-state-${new Date().toISOString().slice(0, 10)}.db`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      setMessage({ kind: "ok", text: `Снапшот скачан (${formatBytes(blob.size)})` })
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const importDb = async (file: File) => {
    const confirmed = window.confirm(
      "Импортировать базу состояния? Текущая БД будет заменена (её копия останется рядом с файлом как .pre-import-…).",
    )
    if (!confirmed) return
    setBusy(true)
    setMessage(null)
    try {
      const form = new FormData()
      form.append("file", file)
      const res = await fetch("/api/delegate/state", { method: "POST", body: form })
      const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null
      if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
      setMessage({ kind: "ok", text: "База импортирована, состояние перечитано — стата проб восстановлена" })
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm flex items-center gap-2">
          <Database className="size-4 text-muted-foreground" aria-hidden="true" />
          База состояния делегирования
        </CardTitle>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        <p className="text-xs text-muted-foreground leading-relaxed">
          SQLite-файл со статистикой проб, скоростями, квотами и историей задач. Лежит в{" "}
          <span className="font-mono">.mcp-hub-cache/</span> и теряется при переразвёртывании проекта — скачайте
          снапшот перед переездом и загрузите его на новом месте.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs bg-transparent" disabled={busy} onClick={exportDb}>
            <Download className="size-3.5" aria-hidden="true" />
            Экспорт .db
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 text-xs bg-transparent"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            <Upload className="size-3.5" aria-hidden="true" />
            Импорт .db
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".db,application/octet-stream"
            className="sr-only"
            aria-label="Файл базы состояния для импорта"
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void importDb(file)
            }}
          />
        </div>

        {message && (
          <p
            role="status"
            className={`text-xs leading-relaxed ${message.kind === "ok" ? "text-muted-foreground" : "text-destructive"}`}
          >
            {message.text}
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} Б`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`
}
