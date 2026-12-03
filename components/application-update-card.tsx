"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"

type UpdateStatus = { state: string; detail: string; release?: string; at?: string }
type Preview = { token: string; release: string; files: number; codeBytes: number; archiveBytes: number }

export function ApplicationUpdateCard() {
  const input = useRef<HTMLInputElement>(null)
  const [managed, setManaged] = useState(false)
  const [currentRelease, setCurrentRelease] = useState<string | null>(null)
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const poll = async () => {
      try {
        const response = await fetch("/api/update", { cache: "no-store" })
        if (!response.ok) return
        const value = await response.json()
        if (active) { setManaged(value.managed); setStatus(value.status); setCurrentRelease(typeof value.currentRelease === "string" ? value.currentRelease : null) }
      } catch { /* Restarting the application temporarily interrupts polling. */ }
    }
    void poll()
    const timer = setInterval(() => { void poll() }, 2500)
    return () => { active = false; clearInterval(timer) }
  }, [])

  async function inspect(file: File | undefined) {
    if (!file) return
    setBusy(true); setError(null); setPreview(null)
    try {
      const response = await fetch("/api/update", { method: "POST", headers: { "Content-Type": "application/zip" }, body: file })
      const result = await response.json()
      if (!response.ok) throw Error(result.error ?? "Архив не прошёл проверку")
      setPreview(result)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось проверить архив") }
    finally { setBusy(false); if (input.current) input.current.value = "" }
  }

  async function apply() {
    if (!preview) return
    setBusy(true); setError(null)
    try {
      const response = await fetch("/api/update", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: preview.token }) })
      const result = await response.json()
      if (!response.ok) throw Error(result.error ?? "Не удалось начать обновление")
      setPreview(null)
      setStatus({ state: "preparing", detail: "Обновление поставлено в очередь. Приложение перезапустится автоматически." })
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось начать обновление") }
    finally { setBusy(false) }
  }

  const updating = status && ["preparing", "installing", "building", "checking", "rollback"].includes(status.state)
  return <Card>
    <CardHeader><CardTitle className="text-base">Обновление приложения</CardTitle></CardHeader>
    <CardContent className="space-y-3 text-sm">
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs" aria-label="Текущая версия приложения"><span className="text-muted-foreground">Текущая версия:</span><strong className="break-all font-mono font-medium">{currentRelease ?? "Определяется…"}</strong></p>
      <p className="text-xs text-muted-foreground">Загрузите полный ZIP с новой версией. Настройки, чаты и кэш сохраняются; при ошибке новая версия откатывается.</p>
      {!managed && <p role="status" className="text-amber-700">Для обновления через интерфейс запустите приложение из консоли командой <code>pnpm managed</code>. При первом запуске понадобится уже собранная версия (<code>pnpm build</code>).</p>}
      <input ref={input} type="file" accept=".zip,application/zip" className="hidden" onChange={event => void inspect(event.target.files?.[0])} />
      <Button variant="outline" disabled={!managed || busy || !!updating} onClick={() => input.current?.click()}>{busy ? "Проверка архива…" : "Выбрать полный архив ZIP"}</Button>
      {preview && <div className="rounded-md border p-3 space-y-2">
        <p>Версия в архиве: <strong>{preview.release}</strong>. Файлов приложения: {preview.files}. Архив: {(preview.archiveBytes / 1024 / 1024).toFixed(1)} МБ.</p>
        <p className="text-xs text-muted-foreground">Установка остановит приложение, пересоберёт его и проверит запуск. Это может занять несколько минут.</p>
        <Button disabled={busy} onClick={() => void apply()}>Установить обновление</Button>
      </div>}
      {status && <p role="status" className="text-xs">{status.detail}{status.release ? ` · ${status.release}` : ""}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </CardContent>
  </Card>
}
