"use client"

import { Globe, Pencil, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ToolSettings } from "@/components/tool-settings"
import { PlaywrightPanelSettingsControl } from "@/components/playwright-panel-settings"
import { isPlaywrightServer } from "@/lib/mcp-hub/defaults/playwright-panel"
import type { ServerSnapshot, ToolInfo } from "@/lib/mcp-hub/types"

interface ServerSettingsDialogProps {
  server: ServerSnapshot
  open: boolean
  onClose: () => void
  onToolSettings: (
    name: string,
    payload: {
      enabledTools?: string[] | null
      descriptions?: Record<string, string>
      resultLimits?: Record<string, number | null>
      reset?: boolean
    },
  ) => Promise<void>
  onTest: (tool: ToolInfo) => void
  /** Открывает форму редактирования подключения (только source === "user"). */
  onEdit?: (name: string) => void
  /** Удаление пользовательского источника с каскадной чисткой. */
  onDelete?: (name: string) => Promise<void>
}

/**
 * Единое окно настроек источника (запрос пользователя: явная кнопка на карточке).
 * Собирает в одном месте: параметры подключения, редактирование описаний
 * инструментов (оверрайды), скрытие от модели, лимиты ответов и галочки
 * включения — то, что раньше было разбросано по карточке.
 */
export function ServerSettingsDialog({
  server,
  open,
  onClose,
  onToolSettings,
  onTest,
  onEdit,
  onDelete,
}: ServerSettingsDialogProps) {
  const isUser = server.source === "user"

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] flex flex-col gap-0 p-0">
        <DialogHeader className="px-5 pt-5 pb-3 border-b border-border">
          <DialogTitle className="flex items-center gap-2 font-mono text-base">
            {server.name}
            {isUser && (
              <span className="rounded bg-primary/10 px-1.5 py-px text-[10px] font-sans font-medium text-primary">
                свой
              </span>
            )}
            <span className="rounded bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">
              {server.transport}
            </span>
          </DialogTitle>
          <DialogDescription>
            Настройки источника: подключение, инструменты, описания и лимиты.
          </DialogDescription>
        </DialogHeader>

        {/* Radix ScrollArea во flex-колонке не ограничивает высоту viewport —
            контент вылезал за нижний край диалога. Обычный overflow-y-auto надёжнее. */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          <div className="flex flex-col gap-4 px-5 py-4">
            {/* ── Подключение ─────────────────────────────────────────── */}
            <section aria-label="Подключение" className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Подключение</h4>
                <div className="flex items-center gap-1.5">
                  {isUser && onEdit && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs bg-transparent"
                      onClick={() => {
                        onClose()
                        onEdit(server.name)
                      }}
                    >
                      <Pencil className="size-3.5" aria-hidden="true" />
                      Редактировать подключение
                    </Button>
                  )}
                  {isUser && onDelete && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                      onClick={async () => {
                        const confirmed = window.confirm(
                          `Удалить источник «${server.name}»?\n\nБудут удалены: конфиг, оверрайды описаний, метрики и настройки инструментов. Процесс будет остановлен.`,
                        )
                        if (!confirmed) return
                        onClose()
                        await onDelete(server.name)
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      Удалить
                    </Button>
                  )}
                </div>
              </div>

              <div className="rounded-md border border-border bg-muted/30 px-3 py-2.5 flex flex-col gap-1.5">
                {server.playwrightPanelActive ? (
                  <p className="text-xs text-muted-foreground">Встроенная панель Coding Agent через CDP; отдельный браузер не запускается.</p>
                ) : server.transport === "http" || server.transport === "sse" ? (
                  <p className="font-mono text-xs break-all leading-relaxed">
                    <Globe className="mr-1 inline size-3 align-[-2px] text-muted-foreground" aria-hidden="true" />
                    {server.url ?? "—"}
                  </p>
                ) : server.transport === "cli" ? (
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Декларативные обёртки над командами: {server.toolCount} инстр. Каждый вызов — отдельный
                    короткоживущий процесс с таймаутом и валидацией аргументов.
                  </p>
                ) : server.transport === "plugin" ? (
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    JS-плагин в процессе хаба (<code className="font-mono">.mcp-hub/plugins/</code>). Правка кода +
                    «Переподключить» на карточке перезагружает модуль без рестарта хаба.
                  </p>
                ) : (
                  <p className="font-mono text-xs break-all leading-relaxed">
                    {server.command} {server.args.join(" ")}
                  </p>
                )}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
                  {server.alias && server.alias !== server.name && (
                    <span title="Модель видит инструменты с этим префиксом — короткий алиас экономит токены">
                      префикс: <code className="font-mono">{server.alias}__</code>
                    </span>
                  )}
                  {server.serverMaxResultChars !== null && (
                    <span title="Per-server лимит размера результата — переопределяет глобальный">
                      лимит ответа: <span className="tabular-nums">{server.serverMaxResultChars.toLocaleString("ru-RU")}</span> симв.
                    </span>
                  )}
                  <span title="Таймаут вызова инструмента этого сервера">
                    таймаут: <span className="tabular-nums">{Math.round(server.callTimeoutMs / 1000)}</span> с
                  </span>
                  {server.memory?.bytes != null && (
                    <span title="Живой замер ОЗУ дерева процессов (обновление раз в 5 мин)">
                      ОЗУ: <span className="tabular-nums">{Math.round(server.memory.bytes / 1048576)}</span> МБ
                    </span>
                  )}
                </div>
                {!isUser && (
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    Заводской сервер: команда и окружение заданы в <code className="font-mono">mcp-servers.json</code>{" "}
                    проекта и отсюда не редактируются. Описания инструментов, скрытие и лимиты ниже — редактируются и
                    хранятся отдельно, обновление конфига их не затирает.
                  </p>
                )}
              </div>
            </section>

            {isPlaywrightServer(server.name, server) && <PlaywrightPanelSettingsControl />}

            {/* ── Инструменты: галочки, оверрайды описаний, скрытие, лимиты ── */}
            <section aria-label="Инструменты" className="flex flex-col gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Инструменты ({server.enabledToolCount}/{server.toolCount})
              </h4>
              {server.tools.length > 0 ? (
                <ToolSettings
                  server={server}
                  onSave={(payload) => onToolSettings(server.name, payload)}
                  onTest={(tool) => {
                    // ToolTester — отдельный диалог: закрываем настройки, чтобы не вкладывать модалки.
                    onClose()
                    onTest(tool)
                  }}
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  Инструментов пока нет — сервер не подключён или не вернул tools/list.
                </p>
              )}
            </section>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
