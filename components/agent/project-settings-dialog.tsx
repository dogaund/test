"use client"
import { HelpTip } from "../help-tip"

/**
 * Настройки проекта агента: пул (worker/router), режим подтверждений,
 * whitelist MCP-серверов, системный промпт проекта, хуки проекта (ARCH7 §2.6, 7.6b).
 */

import { useState } from "react"
import useSWR, { useSWRConfig } from "swr"
import { Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { AgentProject, ConfirmMode, PoolMode } from "@/lib/mcp-hub/agent/types"
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "@/lib/mcp-hub/agent/system-prompt"
import type { ProjectHooks } from "@/lib/mcp-hub/pipeline/hooks-format"
import { ProjectHooksEditor, type HookFailureView } from "./project-hooks-editor"

const fetcher = async (url: string) => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status}`)
  return res.json()
}

interface ServerRow {
  name: string
  enabled: boolean
  status: string
}

export function ProjectSettingsDialog({
  project,
  onClose,
  onSaved,
}: {
  project: AgentProject | null
  onClose: () => void
  onSaved: () => void
}) {
  const { data: serversData } = useSWR<{ servers: ServerRow[] }>(project ? "/api/servers" : null, fetcher)
  const { data: globalPrompt, error: promptLoadError } = useSWR<{ prompt: string }>(project ? "/api/agent/system-prompt" : null, fetcher)
  const { data: hooksData } = useSWR<{ hooks: ProjectHooks; failures: HookFailureView[] }>(project ? `/api/agent/projects/${project.id}/hooks` : null, fetcher)
  const { mutate } = useSWRConfig()
  const [poolMode, setPoolMode] = useState<PoolMode>("worker")
  const [confirmMode, setConfirmMode] = useState<ConfirmMode>("dangerous")
  const [toolServers, setToolServers] = useState<string[]>([])
  const [exploreScout, setExploreScout] = useState(true)
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null)
  const [promptTouched, setPromptTouched] = useState(false)
  const [browserUrl, setBrowserUrl] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [formProjectId, setFormProjectId] = useState<string | null>(null)
  const [hooks, setHooks] = useState<ProjectHooks | undefined>(undefined)
  const [hooksTouched, setHooksTouched] = useState(false)
  const [hooksError, setHooksError] = useState<string | undefined>(undefined)

  // При смене проекта форма сбрасывается до того, как отрисуется новый проект.
  if (formProjectId !== (project?.id ?? null)) {
    setFormProjectId(project?.id ?? null)
    if (project) {
      setPoolMode(project.settings.poolMode)
      setConfirmMode(project.settings.confirmMode)
      setToolServers(project.settings.toolServers)
      setExploreScout(project.settings.exploreSubagentInWorker !== false)
      setSystemPrompt(project.settings.systemPromptOverride ?? null)
      setPromptTouched(false)
      setBrowserUrl(project.settings.browserUrl ?? "")
      setHooks(project.settings.hooks)
      setHooksTouched(false)
      setHooksError(undefined)
      setError(null)
    }
  }

  const save = async () => {
    if (!project) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/agent/projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: {
            poolMode,
            confirmMode,
            toolServers,
            exploreSubagentInWorker: exploreScout,
            ...(promptTouched ? { systemPromptOverride: systemPrompt, systemPrompt: null } : {}),
            browserUrl: browserUrl.trim() || undefined,
            // 7.6b: хуки — только если правились; null — сброс (проверка validateProjectHooks на сервере).
            ...(hooksTouched ? { hooks: hooks ?? null } : {}),
          },
        }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        setError(typeof json.error === "string" ? json.error : `ошибка ${res.status}`)
        return
      }
      // Список проектов в сайдбаре и селектор моделей composer живут в
      // SWR-кэше без refreshInterval: без явной ревалидации лейбл режима и
      // список моделей (сервер отдаёт их по settings.poolMode) обновлялись бы
      // только при случайной ревалидации (фокус окна). onSaved() перечитывает
      // лишь открытый чат — этого мало. Ключ моделей матчится по префиксу:
      // точный содержит projectId, а смена режима могла коснуться любого.
      await Promise.all([
        mutate("/api/agent/projects"),
        mutate((key) => typeof key === "string" && key.startsWith("/api/agent/models")),
      ])
      onSaved()
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const enabledServers = (serversData?.servers ?? []).filter((s) => s.enabled)
  const inheritedPrompt = globalPrompt?.prompt ?? DEFAULT_AGENT_SYSTEM_PROMPT
  const legacyAddition = !promptTouched && project?.settings.systemPrompt ? `\n${project.settings.systemPrompt}` : ""
  const visiblePrompt = systemPrompt ?? (inheritedPrompt + legacyAddition)
  const hasProjectPrompt = systemPrompt !== null || legacyAddition.length > 0

  return (
    <Dialog open={project !== null} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Настройки: {project?.name}</DialogTitle>
          <DialogDescription className="font-mono text-xs">{project?.dir}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div>
            <Label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Пул LLM
            </Label>
            <RadioGroup value={poolMode} onValueChange={(v) => setPoolMode(v as PoolMode)} className="gap-2">
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="worker" className="mt-0.5" />
                <span>
                  Воркер — прямой эндпоинт из пула воркеров
                  <span className="block text-xs text-muted-foreground">Быстрее; одна модель на весь ход.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="router" className="mt-0.5" />
                <span>
                  Роутер — модель из пула ROUTER
                  <span className="block text-xs text-muted-foreground">
                    Сильная модель-оркестратор ведёт диалог. Режим жёстко привязан к пулу: выключенный пул ROUTER — ошибка, без отката на воркеров.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="supervisor" className="mt-0.5" />
                <span>
                  Надзиратель — воркер работает, ROUTER проверяет
                  <span className="block text-xs text-muted-foreground">
                    Работу ведёт воркер; на контрольных точках (закрытие задачи, финал) модель из пула ROUTER судит по артефактам. Вето возвращает работу с претензией, два вето подряд — надзиратель доделывает сам.
                  </span>
                </span>
              </label>
            </RadioGroup>
            {poolMode !== "router" && (
              <label className="mt-3 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-primary"
                  checked={exploreScout}
                  onChange={(e) => setExploreScout(e.target.checked)}
                />
                <span>
                  Разведчик delegate_explore в этом режиме
                  <span className="block text-xs text-muted-foreground">
                    Read-only субагент изолирует тупиковую разведку от основного контекста. Требует модель с инструментами в пуле воркеров и методику explore-scout (заморожена до живого A/B, по умолчанию выключена). Пишущее делегирование в этих режимах недоступно всегда.
                  </span>
                </span>
              </label>
            )}
          </div>

          <div>
            <Label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Подтверждение действий
            </Label>
            <RadioGroup value={confirmMode} onValueChange={(v) => setConfirmMode(v as ConfirmMode)} className="gap-2">
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="all" className="mt-0.5" />
                <span>
                  Спрашивать всё
                  <span className="block text-xs text-muted-foreground">Каждый вызов инструмента ждёт кнопки.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="dangerous" className="mt-0.5" />
                <span>
                  Только опасное
                  <span className="block text-xs text-muted-foreground">Запись файлов, bash, удаления — с кнопкой; чтение — сразу.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <RadioGroupItem value="auto" className="mt-0.5" />
                <span>
                  Авто-применение
                  <span className="block text-xs text-muted-foreground">Без подтверждений; правки откатываются через дифф в чате.</span>
                </span>
              </label>
            </RadioGroup>
          </div>

          <div>
            <Label className="mb-2 block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Инструменты (MCP-серверы)
            </Label>
            <p className="mb-2 text-xs text-muted-foreground">
              Ничего не отмечено — агент видит все включённые серверы хаба.
            </p>
            <div className="space-y-1.5">
              {enabledServers.map((s) => (
                <label key={s.name} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-primary"
                    checked={toolServers.includes(s.name)}
                    onChange={(e) =>
                      setToolServers((prev) =>
                        e.target.checked ? [...prev, s.name] : prev.filter((x) => x !== s.name),
                      )
                    }
                  />
                  <span className="font-mono text-xs">{s.name}</span>
                  <span className="text-[10px] text-muted-foreground">{s.status}</span>
                </label>
              ))}
              {enabledServers.length === 0 && (
                <p className="text-xs text-muted-foreground">Нет включённых серверов — агент останется без инструментов.</p>
              )}
            </div>
          </div>

          <div>
            <Label htmlFor="browser-url" className="mb-2 block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Стартовый URL встроенного браузера
            </Label>
            <input
              id="browser-url"
              type="text"
              value={browserUrl}
              onChange={(e) => setBrowserUrl(e.target.value)}
              placeholder="например: localhost:3000"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Откроется в сплите справа от чата (кнопка с глобусом в шапке). Обычно — dev-сервер проекта.
            </p>
          </div>

          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="sys-prompt" className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Системный промпт проекта</Label>
              <Button type="button" variant="outline" size="sm" disabled={busy || (!hasProjectPrompt && !promptTouched)} onClick={() => { setSystemPrompt(null); setPromptTouched(true) }}>Сбросить к общему</Button>
            </div>
            <div className="mb-2 flex items-center gap-2 text-xs"><span className="rounded bg-muted px-2 py-1">{hasProjectPrompt ? "Задан для проекта" : "Используется общий промпт"}</span><HelpTip>Изменение текста создаёт промпт проекта. «Сбросить к общему» возвращает наследование. Маркер {"{{PROJECT_DIR}}"} заменяется путём проекта; правило папки и режим плана сохраняются.</HelpTip></div>
            <Textarea
              id="sys-prompt"
              value={visiblePrompt}
              onChange={(e) => { setSystemPrompt(e.target.value); setPromptTouched(true) }}
              rows={10}
              maxLength={60_000}
              disabled={busy || !globalPrompt}
              className="font-mono text-xs"
            />
            {promptLoadError && <p role="alert" className="text-xs text-destructive">Не удалось загрузить общий промпт</p>}
          </div>

          <div>
            <div className="mb-2 flex items-center gap-2">
              <Label className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Хуки проекта</Label>
              <HelpTip>PreToolUse — до вызова (запретить или изменить аргументы), PostToolUse — после вызова (форматтер, линтер), PostToolBatch — один прогон после пачки вызовов, SessionStart:compact — ключевой контекст после компакции. Действуют для чата, воркеров и внешних клиентов проекта; запреты проекта хуки не снимают.</HelpTip>
            </div>
            <ProjectHooksEditor
              key={project?.id ?? "none"}
              initial={project?.settings.hooks}
              failures={hooksData?.failures ?? []}
              disabled={busy}
              onChange={next => { setHooksTouched(true); setHooks(next.hooks); setHooksError(next.error) }}
            />
          </div>

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Отмена
          </Button>
          <Button disabled={busy || !globalPrompt || !!hooksError || (promptTouched && systemPrompt !== null && !systemPrompt.trim())} onClick={() => void save()}>
            {busy && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            Сохранить
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
