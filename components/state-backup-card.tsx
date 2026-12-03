"use client"
import { HelpTip } from "./help-tip"

import { useRef, useState } from "react"
import { Archive, Download, Loader2, Upload } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { captureBackupBrowser, restoreBackupBrowser } from "./backup-browser-state"
import type { BackupManifest } from "@/lib/mcp-hub/backup-types"

interface Inspected { token: string; manifest: BackupManifest; projectsDirectory: string }
const bytes = (value: number) => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} ГБ` : `${(value / 1024 ** 2).toFixed(1)} МБ`

export function StateBackupCard() {
  const picker = useRef<HTMLInputElement>(null)
  const [projectFiles, setProjectFiles] = useState(true)
  const [busy, setBusy] = useState<"export" | "inspect" | "restore" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [preview, setPreview] = useState<Inspected | null>(null)

  function cancelPreview() {
    if (preview) void fetch("/api/backup/inspect", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: preview.token }) }).catch(() => {})
    setPreview(null)
  }

  async function exportState() {
    setBusy("export"); setError(null); setNotice(null)
    try {
      const browser = captureBackupBrowser()
      const response = await fetch("/api/backup/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectFiles, browser }) })
      if (!response.ok) throw new Error((await response.json()).error ?? "Не удалось создать копию")
      const blob = await response.blob()
      const url = URL.createObjectURL(blob), link = document.createElement("a")
      link.href = url
      link.download = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "mcp-hub-state.mcphub"
      document.body.appendChild(link); link.click(); link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      setNotice("Резервная копия создана и передана браузеру для сохранения.")
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось создать копию") }
    finally { setBusy(null) }
  }

  async function inspect(file: File | undefined) {
    if (!file) return
    setBusy("inspect"); setError(null); setNotice(null)
    try {
      const response = await fetch("/api/backup/inspect", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Не удалось проверить файл")
      setPreview(result)
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось проверить файл") }
    finally { setBusy(null); if (picker.current) picker.current.value = "" }
  }

  async function restore() {
    if (!preview) return
    setBusy("restore"); setError(null)
    try {
      const response = await fetch("/api/backup/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: preview.token, confirm: true }) })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? "Не удалось восстановить состояние")
      setPreview(null)
      try { restoreBackupBrowser(result.browser) }
      catch { setNotice("Данные приложения восстановлены. Браузер не разрешил восстановить параметры интерфейса. Обновите страницу."); return }
      setNotice("Состояние восстановлено. Страница обновляется…")
      window.location.reload()
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Не удалось восстановить состояние") }
    finally { setBusy(null) }
  }

  return <Card className="gap-3 py-4">
    <CardHeader className="px-4"><CardTitle className="flex items-center gap-2 text-sm"><Archive className="size-4" />Экспорт и импорт<HelpTip>
        Полная копия применённых настроек всех вкладок, MCP-серверов и пресетов, провайдеров и моделей,
        ключей и веб-авторизации, пулов, лимитов и статистики, проектов, чатов, вложений и параметров интерфейса.
      </HelpTip></CardTitle></CardHeader>
    <CardContent className="flex flex-col gap-3 px-4">
      
      <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
        <div className="inline-flex min-w-0 items-center"><Label htmlFor="backup-project-files" className="text-xs">Включить файлы проектов</Label><HelpTip>
        Файлы проектов восстанавливаются в папку restored-projects рядом с приложением; пути проектов обновляются.
        Установленные зависимости, окружения Python, кэш сборки и символические ссылки не переносятся.
        Приложения и команды нужно запускать заново. Перед копированием завершите активные задачи.
      </HelpTip></div>
        <Switch id="backup-project-files" checked={projectFiles} onCheckedChange={setProjectFiles} disabled={!!busy} />
      </div>
      
      <p className="text-xs font-medium">Копия содержит секретные ключи и токены. Храните файл в защищённом месте и импортируйте только доверенные копии.</p>
      <input ref={picker} type="file" accept=".mcphub,.gz,application/gzip" className="hidden" onChange={(event) => void inspect(event.target.files?.[0])} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void exportState()} disabled={!!busy}>
          {busy === "export" ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}Экспортировать
        </Button>
        <Button size="sm" variant="outline" onClick={() => picker.current?.click()} disabled={!!busy}>
          {busy === "inspect" ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}Импортировать
        </Button>
      </div>
      {busy && <p role="status" className="text-xs text-muted-foreground">{busy === "export" ? "Сборка резервной копии. Большие проекты могут потребовать несколько минут…" : busy === "inspect" ? "Загрузка и проверка копии…" : "Восстановление состояния…"}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    </CardContent>
    <Dialog open={!!preview} onOpenChange={(open) => { if (!open && !busy) cancelPreview() }}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader><DialogTitle>Восстановить состояние приложения?</DialogTitle>
          <DialogDescription>Текущие настройки, провайдеры, чаты и статистика будут полностью заменены содержимым выбранной копии.</DialogDescription>
        </DialogHeader>
        {preview && <div className="space-y-3 text-sm">
          <p>Копия от {new Date(preview.manifest.createdAt).toLocaleString()}</p>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
            <dt>Проекты</dt><dd>{preview.manifest.projects.length}</dd>
            <dt>Чаты</dt><dd>{preview.manifest.chats}</dd>
            <dt>Провайдеры / модели</dt><dd>{preview.manifest.providers} / {preview.manifest.models}</dd>
            <dt>Файлы / размер данных</dt><dd>{preview.manifest.files} / {bytes(preview.manifest.bytes)}</dd>
          </dl>
          {preview.manifest.projectRoots.length > 0 && <p className="break-all text-xs text-muted-foreground">Файлы проектов: {preview.projectsDirectory}</p>}
          {!preview.manifest.projectFiles && <p className="text-xs text-muted-foreground">Эта копия содержит настройки проектов и чаты, без файлов проектов.</p>}
          {preview.manifest.warnings.length > 0 && <details className="text-xs"><summary>Не включено в копию: {preview.manifest.warnings.length}</summary><ul className="mt-2 max-h-36 space-y-1 overflow-auto">{preview.manifest.warnings.map((warning, i) => <li key={i} className="break-all">{warning}</li>)}</ul></details>}
          <p className="text-xs text-muted-foreground">При ошибке замены данные возвращаются к прежнему состоянию. Предыдущие файлы также сохраняются рядом с восстановленными каталогами.</p>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>}
        <DialogFooter>
          <Button variant="outline" disabled={!!busy} onClick={cancelPreview}>Отмена</Button>
          <Button variant="destructive" disabled={!!busy} onClick={() => void restore()}>{busy === "restore" && <Loader2 className="size-4 animate-spin" />}Восстановить с заменой</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </Card>
}
