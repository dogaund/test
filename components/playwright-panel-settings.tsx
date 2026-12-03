"use client"
import { useState } from "react"
import useSWR, { useSWRConfig } from "swr"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { resolvePlaywrightPanel, type PlaywrightPanelSettings } from "@/lib/mcp-hub/defaults/playwright-panel"

export function PlaywrightPanelSettingsControl() {
  const { mutate: refresh } = useSWRConfig()
  const { data, error: loadError, mutate } = useSWR("/api/config", async (url: string) => {
    const response = await fetch(url)
    if (!response.ok) throw new Error("Не удалось загрузить настройки Playwright")
    return response.json()
  })
  const [draft, setDraft] = useState<PlaywrightPanelSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedNotice, setSavedNotice] = useState(false)
  const saved = resolvePlaywrightPanel(data?.playwrightPanel), value = draft ?? saved
  const changed = value.enabled !== saved.enabled || value.cdpEndpoint !== saved.cdpEndpoint
  async function save() {
    setBusy(true); setError(null); setSavedNotice(false)
    try {
      const settings = { ...value, hubOrigin: window.location.origin }
      const response = await fetch("/api/config", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ playwrightPanel: settings }) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Не удалось переключить Playwright")
      await mutate({ ...data, playwrightPanel: settings }, { revalidate: false })
      await refresh("/api/servers")
      setDraft(null); setSavedNotice(true)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось сохранить настройки") }
    finally { setBusy(false) }
  }
  return <section className="space-y-3 rounded-md border p-3" aria-label="Режим Playwright">
    <Label className="flex items-start gap-2 text-xs leading-relaxed">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={value.enabled} disabled={busy || !data}
        onChange={(event) => { setDraft({ ...value, enabled: event.target.checked }); setSavedNotice(false) }} />
      Использовать встроенную панель Coding Agent
    </Label>
    <p className="text-xs leading-relaxed text-muted-foreground">
      Включено — Playwright управляет панелью текущего чата через уже открытый Chrome/Edge.
      Выключено — обычный запуск сервера Playwright с его настройками.
    </p>
    {value.enabled && <div className="space-y-2">
      <Label htmlFor="playwright-panel-cdp" className="text-xs">Адрес CDP браузера</Label>
      <Input id="playwright-panel-cdp" value={value.cdpEndpoint} onChange={(event) => setDraft({ ...value, cdpEndpoint: event.target.value })}
        disabled={busy} placeholder="http://127.0.0.1:9222" className="font-mono text-xs" />
      <p className="text-xs leading-relaxed text-muted-foreground">
        Откройте MCP Hub в Chrome/Edge, запущенном с <code>--remote-debugging-port=9222</code> и отдельным <code>--user-data-dir</code>.
        Адрес должен быть доступен с машины MCP Hub. Галочка не включает удалённую отладку в браузере автоматически.
        Панель чата откроется при первом вызове. Если подключение недоступно, будет показана ошибка.
      </p>
      <p className="text-xs text-muted-foreground">Доступны навигация, снимки, клики, ввод, формы, загрузка файлов и JavaScript внутри панели. Дополнительные вкладки и fullPage требуют обычного режима.</p>
    </div>}
    <Button size="sm" variant="outline" disabled={busy || !data || (!changed && !value.enabled)} onClick={() => void save()}>{busy ? "Применение…" : "Применить режим"}</Button>
    {(error || loadError) && <p role="alert" className="text-xs text-destructive">{error ?? String(loadError)}</p>}
    {savedNotice && <p role="status" className="text-xs text-muted-foreground">Режим сохранён. Если сервер Playwright выключен, включите его на карточке.</p>}
  </section>
}
