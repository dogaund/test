"use client"

import { useState } from "react"
import { ChevronDown, Globe, MemoryStick, Power, RotateCw, Settings2, Wrench } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import { StatusBadge } from "@/components/status-badge"
import { ServerSettingsDialog } from "@/components/server-settings-dialog"
import { ToolSettings } from "@/components/tool-settings"
import { ToolTester } from "@/components/tool-tester"
import type { ServerSnapshot, ToolInfo } from "@/lib/mcp-hub/types"

interface ServerCardProps {
  server: ServerSnapshot
  onAction: (name: string, action: "reconnect" | "disconnect" | "enable" | "disable") => Promise<void>
  onToolSettings: (
    name: string,
    payload: {
      enabledTools?: string[] | null
      descriptions?: Record<string, string>
      resultLimits?: Record<string, number | null>
      reset?: boolean
    },
  ) => Promise<void>
  /** Редактирование пользовательского сервера (ТЗ п.3.3) — только для source === "user". */
  onEdit?: (name: string) => void
  /** Удаление пользовательского сервера с каскадной чисткой (ТЗ п.3.4). */
  onDelete?: (name: string) => Promise<void>
}

export function ServerCard({ server, onAction, onToolSettings, onEdit, onDelete }: ServerCardProps) {
  const [pending, setPending] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [testTool, setTestTool] = useState<ToolInfo | null>(null)
  // Окно настроек: подключение + описания инструментов + лимиты в одном месте.
  const [settingsOpen, setSettingsOpen] = useState(false)

  const run = async (action: "reconnect" | "disconnect" | "enable" | "disable") => {
    setPending(true)
    try {
      await onAction(server.name, action)
    } finally {
      setPending(false)
    }
  }

  const isDisabled = server.status === "disabled"
  // SYSTEM: инструменты живут в самом хабе, отдельного процесса нет — значит
  // нечего перезапускать и незачем гасить сервер целиком.
  const isVirtual = server.virtual === true

  return (
    <Card className={cn("gap-3 py-4", isDisabled && "opacity-60")}>
      <CardHeader className="px-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-baseline gap-1.5 min-w-0">
            <h3 className="font-mono text-sm font-semibold truncate">{server.name}</h3>
            {server.source === "user" && (
              <span
                className="shrink-0 rounded bg-primary/10 px-1 py-px text-[10px] font-medium text-primary"
                title="Пользовательский источник из .mcp-hub/user-servers.json — можно редактировать и удалять из этого интерфейса"
              >
                свой
              </span>
            )}
            {server.transport !== "stdio" && !isVirtual && (
              <span
                className="shrink-0 rounded bg-muted px-1 py-px font-mono text-[10px] text-muted-foreground"
                title={
                  server.transport === "cli"
                    ? "Обёртки над командами: каждый вызов — отдельный процесс, память не висит в фоне"
                    : server.transport === "plugin"
                      ? "JS-модуль в процессе хаба — отдельного процесса нет"
                      : `Удалённый MCP (${server.transport}): память тратится не на вашей машине`
                }
              >
                {server.transport}
              </span>
            )}
            {server.alias && server.alias !== server.name && (
              <span
                className="shrink-0 rounded bg-muted px-1 py-px font-mono text-[10px] text-muted-foreground"
                title={`Модель видит инструменты этого сервера с префиксом «${server.alias}__» — короткий алиас экономит токены при каждом упоминании`}
              >
                {server.alias}__
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {isVirtual ? (
              <span
                className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground"
                title="Встроенные инструменты хаба. Отдельного процесса нет, поэтому сервер нельзя перезапустить или выключить — управляйте галочками отдельных инструментов."
              >
                встроено в хаб
              </span>
            ) : (
              <>
                <StatusBadge status={server.status} />
                <Switch
                  checked={!isDisabled}
                  disabled={pending}
                  onCheckedChange={(checked) => run(checked ? "enable" : "disable")}
                  aria-label={isDisabled ? `Включить ${server.name}` : `Выключить ${server.name}`}
                />
              </>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="px-4 flex flex-col gap-3">
        {isVirtual ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            Инструменты самого хаба. Снятая галочка убирает инструмент и из{" "}
            <code className="font-mono">tools/list</code>, и из вызова: внешний клиент получит отказ, даже если помнит
            имя. <code className="font-mono">call_tool</code> привилегий не даёт — вызванный через него инструмент
            проходит те же проверки, что и при прямом вызове.
          </p>
        ) : server.playwrightPanelActive ? (
          <p className="text-xs text-muted-foreground">Панель Coding Agent · подключение к открытому браузеру через CDP</p>
        ) : server.transport === "http" || server.transport === "sse" ? (
          <p className="font-mono text-xs text-muted-foreground break-all leading-relaxed">
            <Globe className="mr-1 inline size-3 align-[-2px]" aria-hidden="true" />
            {server.url ?? "—"}
          </p>
        ) : server.transport === "cli" ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            Обёртки над командами: {server.toolCount} инстр., каждый вызов — отдельный процесс с таймаутом.
            {server.avgRunMs !== null && (
              <span className="tabular-nums" title="Средняя длительность запуска команд этого источника">
                {" "}
                · среднее время: {server.avgRunMs < 1000 ? `${server.avgRunMs} мс` : `${(server.avgRunMs / 1000).toFixed(1)} с`}
              </span>
            )}
          </p>
        ) : server.transport === "plugin" ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            JS-плагин в процессе хаба (<code className="font-mono">.mcp-hub/plugins/</code>). Правка кода +
            «Переподключить» перезагружает модуль без рестарта хаба.
          </p>
        ) : (
          <p className="font-mono text-xs text-muted-foreground break-all leading-relaxed">
            {server.command} {server.args.join(" ")}
          </p>
        )}

        {(server.lazyPending ||
          server.autoRestarts > 0 ||
          server.serverMaxResultChars !== null ||
          server.measuredMemMb !== null ||
          server.memory?.bytes != null ||
          server.staleOverrideCount > 0 ||
          server.hiddenToolCount > 0 ||
          server.hasCallTimeoutOverride) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Живой замер памяти (ТЗ этап 5): pidusage по дереву процессов через
                10 с после старта, обновляется раз в 5 мин. Дополняет статический
                baseline (замер стенда) — это фактический расход НА ЭТОЙ машине. */}
            {server.memory?.bytes != null && (
              <span
                className={cn(
                  "rounded border px-1.5 py-px text-[11px] tabular-nums",
                  server.memory.label === "heavy"
                    ? "border-destructive/40 text-destructive"
                    : server.memory.label === "medium"
                      ? "border-warning/40 text-warning"
                      : "border-success/40 text-success",
                )}
                title={`Живой замер ОЗУ дерева процессов: ${Math.round(server.memory.bytes / 1048576)} МБ${server.memory.startupMs !== null ? ` · старт за ${(server.memory.startupMs / 1000).toFixed(1)} с` : ""}. Замер через 10 с после старта, обновление раз в 5 мин.`}
              >
                <MemoryStick className="mr-1 inline size-3 align-[-2px]" aria-hidden />
                {Math.round(server.memory.bytes / 1048576)} МБ живой
              </span>
            )}
            {/* ТЗ этап 5: >= 3 неудачных замеров подряд — честно говорим, что замер не работает. */}
            {server.memory && server.memory.failCount >= 3 && (
              <span
                className="rounded border border-warning/40 px-1.5 py-px text-[11px] text-warning"
                title={`Замер памяти не удаётся ${server.memory.failCount} раз подряд${server.memory.lastError ? `: ${server.memory.lastError}` : ""}. Используется статическая оценка.`}
              >
                замер ОЗУ не удаётся
              </span>
            )}
            {server.hiddenToolCount > 0 && (
              <span
                className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground tabular-nums"
                title="Инструменты, скрытые от модели оверрайдом (tool-overrides.json)"
              >
                скрыто: {server.hiddenToolCount}
              </span>
            )}
            {server.staleOverrideCount > 0 && (
              <span
                className="rounded border border-warning/40 px-1.5 py-px text-[11px] text-warning tabular-nums"
                title="У этих инструментов оригинальное описание изменилось после правки — раскройте список и проверьте оверрайды"
              >
                оверрайды устарели: {server.staleOverrideCount}
              </span>
            )}
            {server.measuredMemMb !== null && (
              <span
                className={cn(
                  "rounded border px-1.5 py-px text-[11px] tabular-nums",
                  server.measuredMemMb >= 400
                    ? "border-destructive/40 text-destructive"
                    : server.measuredMemMb >= 250
                      ? "border-warning/40 text-warning"
                      : "border-border text-muted-foreground",
                )}
                title={
                  server.memMeasureKind === "startup-attempt"
                    ? `Пик ОЗУ при НЕУДАЧНОЙ попытке запуска: ${server.measuredMemMb} МБ. Сервер не поднимается на этой машине, но npx успевает скачать пакет и занять память, поэтому запуск всё равно требует ~${Math.round((server.measuredMemMb ?? 0) * 1.5)} МБ свободной памяти. Это не расход рабочего сервера.`
                    : `Замеренный расход ОЗУ: ${server.measuredMemMb} МБ. Это пик при простое сразу после старта (замер по одному серверу за раз), то есть нижняя граница — под нагрузкой больше. Хаб требует ~${Math.round((server.measuredMemMb ?? 0) * 1.5)} МБ свободной памяти, прежде чем поднимать этот сервер.`
                }
              >
                <MemoryStick className="mr-1 inline size-3 align-[-2px]" aria-hidden />
                {server.measuredMemMb} МБ
                {/* Пик неудачной попытки помечаем явно: без пометки 164 МБ у codemod
                    читались бы как расход работающего сервера. (Д66: раньше примером
                    здесь был zenith-mcp — он починен и теперь замерен как рабочий.) */}
                {server.memMeasureKind === "startup-attempt" && (
                  <span className="ml-1 opacity-70">при старте</span>
                )}
              </span>
            )}
            {server.lazyPending && (
              <span
                className="rounded bg-muted px-1.5 py-px text-[11px] text-muted-foreground"
                title="Ленивый старт: инструменты показаны из кэша прошлой сессии, процесс сервера поднимется при первом вызове (ТЗ п.7)"
              >
                ленивый старт · тулы из кэша
              </span>
            )}
            {server.serverMaxResultChars !== null && (
              <span
                className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground"
                title="Per-server лимит размера результата из mcp-servers.json (ТЗ п.1). Переопределяет глобальный лимит и курируемые дефолты для всех инструментов этого сервера. Per-tool override всё равно главнее."
              >
                лимит: <span className="tabular-nums">{server.serverMaxResultChars.toLocaleString("ru-RU")}</span> симв.
              </span>
            )}
            {server.hasCallTimeoutOverride && (
              <span
                className="rounded border border-border px-1.5 py-px text-[11px] text-muted-foreground"
                title="Per-server таймаут вызова инструмента из mcp-servers.json (ТЗ п.1). Браузерным операциям нужно больше времени, файловым — меньше."
              >
                таймаут: <span className="tabular-nums">{Math.round(server.callTimeoutMs / 1000)}</span>с
              </span>
            )}
            {server.autoRestarts > 0 && (
              <span
                className="rounded border border-warning/40 px-1.5 py-px text-[11px] text-warning"
                title="Сколько раз хаб автоматически перезапускал упавший сервер и сбрасывал его baseline'ы дедупа/диффа (ТЗ п.9)"
              >
                авто-рестартов: <span className="tabular-nums">{server.autoRestarts}</span>
              </span>
            )}
          </div>
        )}

        {server.status === "degraded" && (
          <p
            className="text-xs text-warning bg-warning/10 rounded-md px-2.5 py-1.5 break-words leading-relaxed"
            role="status"
          >
            Circuit breaker разомкнут: сервер упал{" "}
            <span className="tabular-nums font-medium">{server.consecutiveFailures}</span> раз подряд. Авто-рестарт
            остановлен, чтобы health-check не спавнил процесс бесконечно (ТЗ п.2). Нажмите «Переподключить», чтобы
            попробовать снова.
          </p>
        )}

        {/* Д65: показываем причину и при degraded. Раньше стояло `status !== "degraded"`,
            то есть текст ошибки скрывался ровно в том случае, когда сервер не запускается
            СОВСЕМ: три падения подряд размыкают circuit breaker, и вместо причины
            оставалось лишь «упал 3 раза подряд». Для диагностики на чужой ОС (где мы
            видим только этот интерфейс) это худший из возможных моментов терять текст:
            «spawn EINVAL» и «команда не найдена в PATH» требуют разных действий. */}
        {server.lastError && (
          <p className="text-xs text-destructive bg-destructive/10 rounded-md px-2.5 py-1.5 break-words leading-relaxed">
            {server.lastError}
          </p>
        )}

        <div className="flex items-center justify-between gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            disabled={server.toolCount === 0}
            onClick={() => setToolsOpen((open) => !open)}
            aria-expanded={toolsOpen}
          >
            <Wrench className="size-3.5" />
            <span className="tabular-nums">
              {server.enabledToolCount}/{server.toolCount}
            </span>
            инстр.
            {server.status === "connected" && server.enabledTokens > 0 && (
              <span
                className="tabular-nums text-[11px]"
                title="Оценка токенов, которые включённые инструменты добавляют в контекст модели"
              >
                · ~{server.enabledTokens.toLocaleString("ru-RU")} ток.
              </span>
            )}
            {server.toolCount > 0 && (
              <ChevronDown className={cn("size-3.5 transition-transform", toolsOpen && "rotate-180")} />
            )}
          </Button>

          {!isVirtual && (
            <div className="flex items-center gap-1.5">
              {/* Явная кнопка настроек (запрос пользователя): окно с подключением,
                  редактированием описаний инструментов, скрытием и лимитами. */}
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground"
                disabled={pending}
                onClick={() => setSettingsOpen(true)}
                aria-label={`Настройки ${server.name}`}
                title="Настройки: подключение, описания инструментов, скрытие, лимиты"
              >
                <Settings2 className="size-3.5" />
                Настройки
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2 text-xs bg-transparent"
                disabled={pending || isDisabled}
                onClick={() => run("reconnect")}
              >
                <RotateCw className={cn("size-3.5", pending && "animate-spin")} />
                Переподключить
              </Button>
              {server.status === "connected" && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs text-muted-foreground"
                  disabled={pending}
                  onClick={() => run("disconnect")}
                  aria-label={`Отключить ${server.name}`}
                >
                  <Power className="size-3.5" />
                </Button>
              )}
            </div>
          )}
        </div>

        {toolsOpen && server.tools.length > 0 && (
          <ToolSettings
            server={server}
            onSave={(payload) => onToolSettings(server.name, payload)}
            onTest={(tool) => setTestTool(tool)}
          />
        )}
      </CardContent>

      <ToolTester serverName={server.name} tool={testTool} onClose={() => setTestTool(null)} />

      {!isVirtual && (
        <ServerSettingsDialog
          server={server}
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          onToolSettings={onToolSettings}
          onTest={(tool) => setTestTool(tool)}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      )}
    </Card>
  )
}
