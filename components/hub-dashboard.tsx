"use client"

import { SectionNav } from "@/components/section-nav"
import { MemoryOverview } from "@/components/memory-overview"
import { useCallback, useEffect, useState } from "react"
import useSWR from "swr"
import { Activity, AlertTriangle, BarChart3, Bot, Coins, MemoryStick, MessageSquareCode, Plus, RefreshCw, RotateCcw, Server, Settings, Wrench, ZapOff } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { ServerCard } from "@/components/server-card"
import { ServerForm } from "@/components/server-form"
import { ErrorLog } from "@/components/error-log"
import { AllowedDirs } from "@/components/allowed-dirs"
import { AllowedOrigins } from "@/components/allowed-origins"
import { LlmProxyCard } from "@/components/llm-proxy-card"
import { StateBackupCard } from "@/components/state-backup-card"
import { ApplicationUpdateCard } from "@/components/application-update-card"
import { useUiPreference } from "@/hooks/use-ui-preference"
import { HubEndpointCard } from "@/components/hub-endpoint-card"
import { ExternalAccessCard } from "@/components/external-access-card"
import { TunnelCard } from "@/components/tunnel-card"
import { UsageStatsCard } from "@/components/usage-stats"
import { PresetsCard } from "@/components/presets-card"
import { TokenSavingsPanel } from "@/components/token-savings-panel"
import { LLMProvidersCard } from "@/components/llm-providers-card"
import { RotationPoolsCard } from "@/components/rotation-pools-card"
import { DelegateTasksCard } from "@/components/delegate-tasks-card"
import { BenchPanel } from "@/components/bench-panel"
import { DelegateStatsCard } from "@/components/delegate-stats-card"
import { DelegateHistoryCard } from "@/components/delegate-history-card"
import { DelegateDbCard } from "@/components/delegate-db-card"
import { ModelsRegistryCard } from "@/components/models-registry-card"
import { SemanticSearchCard } from "@/components/semantic-search-card"
import { CodeIndexCard } from "@/components/code-index-card"
import { BashAccessCard } from "@/components/bash-access-card"
import { MemoryGuardCard, type MemoryGuardSettingsView } from "@/components/memory-guard-card"
import { AgentSystemPromptCard } from "@/components/agent-system-prompt-card"
import { AgentMaxIterationsCard } from "@/components/agent-max-iterations-card"
import { AgentWorkspace } from "@/components/agent/agent-workspace"
import { DangerIndicator } from "@/components/danger-indicator"
import { auditDangers, type DangerItem } from "@/lib/mcp-hub/danger-audit"
import { DEFAULT_AGENT_MAX_ITERATIONS } from "@/lib/mcp-hub/defaults/agent-limits"
import { DEFAULT_MEMORY_GUARD_SETTINGS, DEFAULT_CODE_INDEX_SETTINGS } from "@/lib/mcp-hub/types"
import type {
  CodeIndexSettings,
  DescriptionMode,
  HubSnapshot,
  LogEntry,
  SchemaMode,
  ServerConfig,
  ToolExposureMode,
} from "@/lib/mcp-hub/types"

const fetcher = async (url: string) => {
  let res: Response
  try { res = await fetch(url) }
  catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    void fetch("/api/logs/client", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: url, error: `${message}; online=${navigator.onLine}; visibility=${document.visibilityState}` }) }).catch(() => {})
    throw new Error(`Не удалось запросить ${url}: ${message}`)
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    if (res.status >= 500) void fetch("/api/logs/client", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: url, error: `HTTP ${res.status}; requestId=${res.headers.get("X-Request-ID") ?? body?.requestId ?? "unknown"}; online=${navigator.onLine}` }) }).catch(() => {})
    throw new Error(body?.error ?? `Ошибка API: ${res.status}`)
  }
  return res.json()
}

type DashboardTab = "overview" | "servers" | "workers" | "stats" | "savings" | "settings"

const TABS: Array<{ id: DashboardTab; label: string; icon: React.ReactNode }> = [
  { id: "overview", label: "Обзор", icon: <Activity className="size-3.5" /> },
  { id: "servers", label: "MCP-серверы", icon: <Server className="size-3.5" aria-hidden="true" /> },
  { id: "workers", label: "LLM-воркеры", icon: <Bot className="size-3.5" aria-hidden="true" /> },
  { id: "stats", label: "Диагностика", icon: <BarChart3 className="size-3.5" aria-hidden="true" /> },
  { id: "settings", label: "Настройки", icon: <Settings className="size-3.5" aria-hidden="true" /> },
]

export function HubDashboard() {
  const [mode, setMode] = useUiPreference<"hub" | "agent">("mcp-hub:mode", "hub", ["hub", "agent"])
  const {
    data: snapshot,
    mutate: mutateServers,
    isLoading,
    error: snapshotError,
  } = useSWR<HubSnapshot>(mode === "hub" ? "/api/servers" : null, fetcher, { refreshInterval: 5000 })

  const { data: logs, mutate: mutateLogs } = useSWR<{ entries: LogEntry[] }>(mode === "hub" ? "/api/logs?limit=200" : null, fetcher, {
    refreshInterval: 5000,
  })

  const [tab, setTab] = useUiPreference<DashboardTab>("mcp-hub:tab", "overview", ["overview", "servers", "workers", "stats", "savings", "settings"])
  const [settingsSection, setSettingsSection] = useUiPreference("mcp-hub:settings-section", "connections", ["connections", "behavior", "savings", "access", "maintenance"])
  const [workerSection, setWorkerSection] = useUiPreference("mcp-hub:worker-section", "providers", ["providers", "pools", "models", "bench"])
  const [diagnosticSection, setDiagnosticSection] = useUiPreference("mcp-hub:diagnostic-section", "logs", ["logs", "memory", "tasks", "usage"])
  const [saveFeedback, setSaveFeedback] = useState<{message: string; error: boolean} | null>(null)
  const navigate = useCallback((target: string) => {
    setMode("hub")
    if (target === "savings") { setTab("settings"); setSettingsSection("savings") }
    else if (target === "workers:pools") { setTab("workers"); setWorkerSection("pools") }
    else if (TABS.some(item => item.id === target)) setTab(target as DashboardTab)
  }, [setMode, setSettingsSection, setTab, setWorkerSection])
  useEffect(() => {
    if (tab === "savings") { setTab("settings"); setSettingsSection("savings") }
    const open = (event: Event) => navigate(String((event as CustomEvent).detail))
    window.addEventListener("hub-open-tab", open)
    window.addEventListener("hub:navigate-tab", open)
    return () => { window.removeEventListener("hub-open-tab", open); window.removeEventListener("hub:navigate-tab", open) }
  }, [tab, setTab, setSettingsSection, navigate])
  /**
   * Верхнеуровневый режим приложения: хаб или Coding Agent. Это не вкладка
   * дашборда, а переключатель у заголовка — агент занимает всю страницу и
   * прячет сводку/вкладки хаба, они относятся только к режиму «MCP Hub».
   */
  // Счётчик-триггер: каждый клик по неактивному туннелю инкрементит его, чтобы
  // заново запустить подсветку чекбокса Bearer-токена даже при повторных кликах.
  const [authHighlightTick, setAuthHighlightTick] = useState(0)

  const handleServerAction = async (
    name: string,
    action: "reconnect" | "disconnect" | "enable" | "disable",
  ) => {
    const res = await fetch(`/api/servers/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    })
    if (res.ok) {
      const next = (await res.json()) as HubSnapshot
      await mutateServers(next, { revalidate: false })
    }
    await mutateLogs()
  }

  const [reloading, setReloading] = useState(false)

  const handleReloadConfig = async () => {
    setReloading(true)
    try {
      const res = await fetch("/api/config", { method: "POST" })
      if (res.ok) {
        const next = (await res.json()) as HubSnapshot
        await mutateServers(next, { revalidate: false })
      }
      await mutateLogs()
    } finally {
      setReloading(false)
    }
  }

  const [resetting, setResetting] = useState(false)

  const handleResetDefaults = async () => {
    const confirmed = window.confirm(
      "Сбросить все настройки к значениям по умолчанию?\n\n" +
        "Будут сброшены: разрешённые директории, галочки инструментов, свои описания, пресет, режимы и лимит ответа. " +
        "Файл настроек ~/.mcp-hub/settings.json будет удалён.",
    )
    if (!confirmed) return
    setResetting(true)
    try {
      const res = await fetch("/api/config/reset", { method: "POST" })
      if (res.ok) {
        const next = (await res.json()) as HubSnapshot
        await mutateServers(next, { revalidate: false })
      }
      await mutateLogs()
    } finally {
      setResetting(false)
    }
  }

  const handleToolSettings = async (
    name: string,
    payload: {
      enabledTools?: string[] | null
      descriptions?: Record<string, string>
      resultLimits?: Record<string, number | null>
      reset?: boolean
    },
  ) => {
    const res = await fetch(`/api/servers/${encodeURIComponent(name)}/tools`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    if (res.ok) {
      const next = (await res.json()) as HubSnapshot
      await mutateServers(next, { revalidate: false })
    }
  }

  /**
   * Форма источников (ТЗ этапы 2–4): null — скрыта, { name: null } — создание,
   * { name, config } — редактирование существующего (конфиг с маскированными секретами).
   */
  const [serverForm, setServerForm] = useState<{ name: string | null; config: ServerConfig | null } | null>(null)

  const handleEditServer = async (name: string) => {
    // Полный конфиг (секреты замаскированы «•••») берём из GET /api/user-servers.
    const res = await fetch("/api/user-servers")
    if (!res.ok) return
    const body = (await res.json()) as { servers: Record<string, ServerConfig> }
    const config = body.servers[name]
    if (config) setServerForm({ name, config })
  }

  const handleDeleteServer = async (name: string) => {
    const res = await fetch(`/api/user-servers/${encodeURIComponent(name)}`, { method: "DELETE" })
    if (res.ok) {
      const next = (await res.json()) as HubSnapshot
      await mutateServers(next, { revalidate: false })
    }
    await mutateLogs()
  }

  const handleApplyPreset = async (id: string) => {
    const res = await fetch("/api/presets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preset: id }),
    })
    if (res.ok) {
      const next = (await res.json()) as HubSnapshot
      await mutateServers(next, { revalidate: false })
    }
    await mutateLogs()
  }

  const patchConfig = async (body: Record<string, unknown>) => {
    setSaveFeedback({ message: "Сохранение…", error: false })
    try {
      const res = await fetch("/api/config", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const result = await res.json()
      if (!res.ok) throw Error(result.error ?? `Ошибка сохранения: HTTP ${res.status}`)
      setSaveFeedback({ message: "Сохранено", error: false })
      void mutateServers().catch(() => setSaveFeedback({ message: "Сохранено. Не удалось обновить отображение — повторите загрузку страницы.", error: true }))
    } catch (error) {
      setSaveFeedback({ message: error instanceof Error ? error.message : String(error), error: true })
      throw error
    }
  }

  const handleDescriptionMode = (mode: DescriptionMode) => patchConfig({ descriptionMode: mode })
  const handleSchemaMode = (mode: SchemaMode) => patchConfig({ schemaMode: mode })
  const handleToolExposureMode = (mode: ToolExposureMode) => patchConfig({ toolExposureMode: mode })
  const handleMaxResultChars = (limit: number | null) => patchConfig({ maxResultChars: limit })
  const handleCleanResults = (enabled: boolean) => patchConfig({ cleanResults: enabled })
  const handleServerAliases = (enabled: boolean) => patchConfig({ serverAliases: enabled })
  const handleLazyStart = (enabled: boolean) => patchConfig({ lazyStart: enabled })
  const handleIdleShutdown = (minutes: number | null) => patchConfig({ idleShutdownMinutes: minutes ?? 0 })
  const handleListMaxRows = (limit: number | null) => patchConfig({ listMaxRows: limit })
  const handleLogSinceAuto = (enabled: boolean) => patchConfig({ logSinceAuto: enabled })
  const handleToolListShortenUnchanged = (enabled: boolean) => patchConfig({ toolListShortenUnchanged: enabled })
  const handleDelegateExternalEnabled = (enabled: boolean) => patchConfig({ delegateExternalEnabled: enabled })
  const handleNoiseFilter = (enabled: boolean) => patchConfig({ noiseFilter: enabled })
  const handleDedupResults = (enabled: boolean) => patchConfig({ dedupResults: enabled })
  const handleScreenshotDiff = (enabled: boolean) => patchConfig({ screenshotDiff: enabled })
  const handleScreenshotMaxWidth = (width: number | null) => patchConfig({ screenshotMaxWidth: width })
  const handleScreenshotJpegQuality = (quality: number) => patchConfig({ screenshotJpegQuality: quality })
  /** Предел итераций Coding Agent: null = сброс к заводскому дефолту. */
  const handleAgentMaxIterations = (limit: number | null) => patchConfig({ agentMaxIterations: limit })

  // Галочка уровня 2 поиска: выключение выгружает модель Model2Vec из памяти
  // (~490 МБ), включение грузит её заново с диска. Идёт тем же PATCH /api/config,
  // что и остальные настройки, поэтому снапшот обновляется сразу после ответа.
  const handleSemanticChange = (enabled: boolean) => patchConfig({ search: { semanticEnabled: enabled } })
  // Отдельная галочка про ДИСК: снятая (дефолт) удаляет веса из .cache/transformers,
  // когда уровень 2 выключен, чтобы model.onnx не занимал ~507 МБ впустую.
  const handleSemanticKeepDisk = (keep: boolean) =>
    patchConfig({ search: { semanticKeepModelOnDisk: keep } })

  /** Частичное обновление настроек гейта по ОЗУ (галочка/резерв/оценка). */
  const handleMemoryGuardChange = (partial: Partial<MemoryGuardSettingsView>) =>
    patchConfig({ memoryGuard: partial })

  /** Частичное обновление настроек гибридного кодового индекса (ТЗ «Hub Web/Node Code Index»). */
  const handleCodeIndexChange = (partial: Partial<CodeIndexSettings>) => patchConfig({ codeIndex: partial })

  /** ТЗ бенча §10 шаг 5: галочка автодоиспытания (§3а). */
  const handleBenchSettingChange = async (key: "benchAutoResume", value: boolean) => {
    await patchConfig({ bench: { [key]: value } })
  }

  const handleDirsChange = async (dirs: string[]) => {
    await fetch("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedDirectories: dirs }),
    })
    await Promise.all([mutateServers(), mutateLogs()])
  }

  const handleDirsEnforcedChange = async (enforced: boolean) => {
    await fetch("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dirsEnforced: enforced }),
    })
    await Promise.all([mutateServers(), mutateLogs()])
  }

  const handleBashEnabledChange = async (enabled: boolean) => {
    await fetch("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bashEnabled: enabled }),
    })
    await Promise.all([mutateServers(), mutateLogs()])
  }

  const handleOriginsChange = async (origins: string[]) => {
    await fetch("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedOrigins: origins }),
    })
    await Promise.all([mutateServers(), mutateLogs()])
  }

  const handleOriginsEnforcedChange = async (enforced: boolean) => {
    await fetch("/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ originsEnforced: enforced }),
    })
    await Promise.all([mutateServers(), mutateLogs()])
  }

  /* Аудит опасных галочек (danger-audit.ts) — от свежего снапшота, чтобы
     индикатор в шапке падал до нуля сразу после «выключить все». */
  const dangerItems = snapshot ? auditDangers(snapshot) : []

  const handleDisableAllDangers = async (items: DangerItem[]) => {
    /* Инструменты гасим по-серверно ОДНИМ PATCH на сервер: enabledTools
       принимает полный список включённых, поэтому шлём текущее множество
       минус опасные. Слать по запросу на инструмент нельзя — каждый PATCH
       перезаписывает список целиком, выжил бы только последний. */
    const dangerousByServer = new Map<string, Set<string>>()
    for (const item of items) {
      if (item.kind === "tool" && item.server) {
        if (!dangerousByServer.has(item.server)) dangerousByServer.set(item.server, new Set())
        dangerousByServer.get(item.server)!.add(item.name)
      }
    }
    for (const [serverName, dangerous] of dangerousByServer) {
      const server = snapshot?.servers.find((s) => s.name === serverName)
      if (!server) continue
      const keep = server.tools.filter((t) => t.enabled && !dangerous.has(t.name)).map((t) => t.name)
      await handleToolSettings(serverName, { enabledTools: keep })
    }
    /* Глобальные тумблеры — одним PATCH /api/config. Семантика «безопасно» =
       bash выключен, списки директорий и сайтов ПРИМЕНЯЮТСЯ. */
    const config: Record<string, unknown> = {}
    for (const item of items) {
      if (item.key === "setting:bashEnabled") config.bashEnabled = false
      if (item.key === "setting:dirsEnforced") config.dirsEnforced = true
      if (item.key === "setting:originsEnforced") config.originsEnforced = true
    }
    if (Object.keys(config).length > 0) await patchConfig(config)
    await mutateLogs()
  }

  const totals = snapshot?.totals
  /** Сколько задач гейт отклонил по ОЗУ за сессию хаба (0 — плашку не рисуем). */
  const lowMemoryRefusals = snapshot?.usage?.delegate?.lowMemoryRefusals ?? 0

  return (
    // The agent fills the viewport; flex gives it the actual space below the
    // navigation, including when navigation buttons wrap onto several rows.
    <main className={cn("w-full min-w-0 px-4 pt-2 flex flex-col gap-4", mode === "agent" ? "h-dvh min-h-0 overflow-hidden pb-3" : "pb-8")}>
      {/* Верхнеуровневый переключатель режимов: хаб и Coding Agent — два разных
          приложения на одной странице, а не вкладки одного дашборда. */}
      <nav aria-label="Разделы MCP Hub" className="flex shrink-0 flex-wrap items-center gap-1 border-b pb-2">
        <span className="mr-3 text-base font-semibold">MCP Hub</span>
        {[TABS[0], { id: "agent", label: "Coding Agent", icon: <MessageSquareCode className="size-3.5" /> }, ...TABS.slice(1)].map(item => {
          const selected = item.id === "agent" ? mode === "agent" : mode === "hub" && tab === item.id
          return <button key={item.id} id={item.id === "agent" ? "mode-agent" : `tab-${item.id}`} type="button" aria-current={selected ? "page" : undefined}
            className={cn("flex items-center gap-2 rounded-lg px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-ring", selected ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}
            onClick={() => item.id === "agent" ? setMode("agent") : navigate(item.id)}>{item.icon}{item.label}</button>
        })}
      </nav>

      {saveFeedback && mode === "hub" && <p role={saveFeedback.error ? "alert" : "status"} className={cn("text-xs", saveFeedback.error ? "text-destructive" : "text-muted-foreground")}>{saveFeedback.message}</p>}
      {mode === "agent" ? (
        <div role="region" aria-labelledby="mode-agent" className="relative min-h-0 flex-1 overflow-hidden">
          <AgentWorkspace />
        </div>
      ) : (
        <>
      {tab === "overview" && <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-0.5">
          <p className="text-sm text-muted-foreground">
            Агрегатор MCP-серверов: единый эндпоинт, мониторинг доступности, лог ошибок
          </p>
        </div>
        {/* flex-wrap обязателен: ряд без переноса разрастался до ~1170 px и на узком
            окне (557 px в превью) уезжал за правый край. Токены контекста не были
            видны ещё до Д62, а с добавленной памятью пропадали два показателя сразу.
            gap-y даёт зазор между строками после переноса. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm" role="status" aria-live="polite">
          <span className="flex items-center gap-1.5">
            <Server className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="tabular-nums">{totals ? `${totals.servers}` : "—"}</span>
            <span className="text-muted-foreground">серверов</span>
          </span>
          <span className="flex items-center gap-1.5">
            <Activity className="size-4 text-success" aria-hidden="true" />
            <span className="tabular-nums">{totals ? totals.connected : "—"}</span>
            <span className="text-muted-foreground">подключено</span>
          </span>
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="size-4 text-destructive" aria-hidden="true" />
            <span className="tabular-nums">{totals ? totals.errored : "—"}</span>
            <span className="text-muted-foreground">с ошибками</span>
          </span>
          {!!totals?.degraded && (
            <span
              className="flex items-center gap-1.5"
              title="Серверы с разомкнутым circuit breaker: авто-рестарт остановлен после серии падений (ТЗ п.2). Нужно ручное переподключение."
            >
              <ZapOff className="size-4 text-warning" aria-hidden="true" />
              <span className="tabular-nums">{totals.degraded}</span>
              <span className="text-muted-foreground">degraded</span>
            </span>
          )}
          <span className="flex items-center gap-1.5">
            <Wrench className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="tabular-nums">
              {totals ? `${totals.enabledTools}/${totals.tools}` : "—"}
            </span>
            <span className="text-muted-foreground">инструментов</span>
          </span>
          <span
            className="flex items-center gap-1.5"
            title="Оценка токенов, которые весь tools/list хаба занимает в контексте модели в каждом ходе"
          >
            <Coins className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="tabular-nums">
              {totals ? `~${(totals.exposedTokens ?? totals.enabledTokens).toLocaleString("ru-RU")}` : "—"}
            </span>
            <span className="text-muted-foreground">ток. контекста</span>
          </span>
          {/* Д62: память рядом с остальной сводкой. Без неё отказ «нужно минимум
              647 МБ» было не с чем сопоставить — сколько памяти есть, не показывалось
              нигде. Цвет — по ОСТАТКУ, а не по проценту: OOM-killer срабатывает от
              абсолютной нехватки, и 10% от 64 ГБ безопасны, а 10% от 4 ГБ — нет. */}
          {totals && (
            <span
              className="flex items-center gap-1.5"
              title={`Доступно ${totals.memoryAvailableMb} МБ из ${totals.memoryTotalMb} МБ. Это та величина, при исчерпании которой ядро убивает процессы (в контейнере считается по лимиту cgroup, а не по памяти хоста). Хаб не поднимает сервер, если доступной памяти меньше его замеренного расхода с запасом 1.5x.`}
            >
              <MemoryStick
                className={cn(
                  "size-4",
                  totals.memoryAvailableMb < 300
                    ? "text-destructive"
                    : totals.memoryAvailableMb < 700
                      ? "text-warning"
                      : "text-muted-foreground",
                )}
                aria-hidden="true"
              />
              <span className="tabular-nums">
                {totals.memoryAvailableMb.toLocaleString("ru-RU")}/{totals.memoryTotalMb.toLocaleString("ru-RU")}
              </span>
              <span className="text-muted-foreground">МБ ОЗУ свободно / всего</span>
              {/* Отказы гейта — здесь же, а не отдельной плашкой: цифра осмысленна
                  только рядом с доступной памятью, из-за которой отказ и случился.
                  При нуле не рисуем совсем, чтобы не плодить шум в норме. */}
              {lowMemoryRefusals > 0 && (
                <span
                  className="ml-0.5 rounded bg-warning/15 px-1.5 py-0.5 text-xs tabular-nums text-warning"
                  title={`Задач отклонено из-за нехватки ОЗУ: ${lowMemoryRefusals}. Гейт не принимает задачу, если после неё не осталось бы резерва для уже запущенных. Порог настраивается в разделе «Настройки».`}
                >
                  −{lowMemoryRefusals.toLocaleString("ru-RU")}
                </span>
              )}
            </span>
          )}
          {/* Аудит безопасности: сколько опасных галочек включено и где,
              клик — список с причинами и кнопкой «выключить все». */}
          {snapshot && <DangerIndicator items={dangerItems} onDisableAll={handleDisableAllDangers} />}
          <Button variant="outline" size="sm" onClick={handleReloadConfig} disabled={reloading}>
            <RefreshCw className={cn("size-3.5", reloading && "animate-spin")} aria-hidden="true" />
            Перечитать конфиг
          </Button>

        </div>
      </header>}

      {snapshot?.warnings?.map((warning) => (
        <div key={warning} role="alert" className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p className="text-pretty">{warning}</p>
        </div>
      ))}

      {snapshotError && !snapshot ? (
        <div className="flex flex-col items-center gap-2 py-12 text-center" role="alert">
          <AlertTriangle className="size-6 text-destructive" aria-hidden="true" />
          <p className="text-sm font-medium">Не удалось загрузить состояние хаба</p>
          <p className="text-sm text-muted-foreground text-pretty max-w-md">
            {snapshotError instanceof Error ? snapshotError.message : "Неизвестная ошибка"}
          </p>
        </div>
      ) : isLoading && !snapshot ? (
        <p className="text-sm text-muted-foreground py-12 text-center">
          Инициализация хаба и health-check всех MCP-серверов…
        </p>
      ) : tab === "overview" ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border p-4 space-y-3"><h2 className="font-medium">Быстрые действия</h2>
            <div className="flex flex-wrap gap-2"><Button onClick={() => setMode("agent")}>Открыть Coding Agent</Button><Button variant="outline" onClick={() => navigate("servers")}>MCP-серверы</Button><Button variant="outline" onClick={() => navigate("workers")}>Настроить LLM</Button></div>
          </div>
          <div className="rounded-xl border p-4 space-y-3"><h2 className="font-medium">Последние проблемы</h2>
            {(logs?.entries ?? []).filter(entry => entry.level === "error" || entry.level === "warn").slice(0, 3).map(entry => <p key={entry.id} className="line-clamp-2 break-words text-xs">{entry.message}</p>)}
            {!(logs?.entries ?? []).some(entry => entry.level === "error" || entry.level === "warn") && <p className="text-sm text-muted-foreground">В текущем журнале нет предупреждений и ошибок.</p>}
            <Button variant="outline" size="sm" onClick={() => navigate("stats")}>Открыть диагностику</Button>
          </div>
          <div className="lg:col-span-2"><DelegateTasksCard /></div>
        </div>
      ) : tab === "servers" ? (
        <div id="panel-servers" role="region" aria-labelledby="tab-servers" className="flex flex-col gap-6">
          <PresetsCard activePreset={snapshot?.activePreset ?? null} onApplyPreset={handleApplyPreset} />
          {/* Свои источники (ТЗ этапы 2–4, 6–7): кнопка добавления + форма stdio/http/sse/cli/plugin. */}
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              Серверов: {snapshot?.servers?.length ?? 0}
              {(snapshot?.servers?.filter((s) => s.source === "user").length ?? 0) > 0 &&
                ` · своих: ${snapshot?.servers?.filter((s) => s.source === "user").length}`}
            </p>
            <Button
              size="sm"
              onClick={() => setServerForm({ name: null, config: null })}
              title="Добавить свой источник инструментов: MCP-сервер (stdio/http/sse), обёртку над командой (cli) или JS-плагин"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Добавить источник
            </Button>
          </div>
          {serverForm && (
            <ServerForm
              initialName={serverForm.name}
              initialConfig={serverForm.config}
              onClose={() => setServerForm(null)}
              onSaved={async (next) => {
                setServerForm(null)
                await mutateServers(next, { revalidate: false })
                await mutateLogs()
              }}
            />
          )}
          <section aria-label="MCP-серверы" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {snapshot?.servers?.map((server) => (
              <ServerCard
                key={server.name}
                server={server}
                onAction={handleServerAction}
                onToolSettings={handleToolSettings}
                onEdit={handleEditServer}
                onDelete={handleDeleteServer}
              />
            ))}
          </section>
        </div>
      ) : tab === "workers" ? (
        <section id="panel-workers" aria-labelledby="tab-workers" className="space-y-4">
          <SectionNav label="Настройки LLM" value={workerSection} onChange={setWorkerSection} items={[{id:"providers",label:"Провайдеры"},{id:"pools",label:"Пулы"},{id:"models",label:"Модели"},{id:"bench",label:"Проверки"}]} />
          {workerSection === "providers" && <LLMProvidersCard delegateExternalEnabled={snapshot?.delegateExternalEnabled ?? true} onDelegateExternalEnabledChange={handleDelegateExternalEnabled} />}
          {workerSection === "pools" && <RotationPoolsCard />}
          {workerSection === "models" && <ModelsRegistryCard />}
          {workerSection === "bench" && <BenchPanel benchAutoResume={snapshot?.benchAutoResume ?? false} onToggleSetting={handleBenchSettingChange} />}
        </section>
      ) : tab === "stats" ? (
        <section id="panel-stats" aria-labelledby="tab-stats" className="space-y-4">
          <SectionNav label="Диагностика" value={diagnosticSection} onChange={setDiagnosticSection} items={[{id:"logs",label:"События"},{id:"memory",label:"Память"},{id:"tasks",label:"Задачи"},{id:"usage",label:"Статистика"}]} />
          {diagnosticSection === "logs" && <ErrorLog entries={logs?.entries ?? []} />}
          {diagnosticSection === "memory" && <MemoryOverview servers={snapshot?.servers ?? []} />}
          {diagnosticSection === "tasks" && <><DelegateTasksCard /><DelegateHistoryCard /></>}
          {diagnosticSection === "usage" && <><DelegateStatsCard /><UsageStatsCard usage={snapshot?.usage} /></>}
        </section>
      ) : (
        <section id="panel-settings" aria-labelledby="tab-settings" className="space-y-4">
          <SectionNav label="Настройки" value={settingsSection} onChange={setSettingsSection} items={[{id:"connections",label:"Подключения"},{id:"behavior",label:"Поведение агента"},{id:"savings",label:"Экономия токенов"},{id:"access",label:"Доступ и ресурсы"},{id:"maintenance",label:"Обслуживание"}]} />
          {settingsSection === "connections" && <div className="grid items-start gap-4 lg:grid-cols-2"><div className="min-w-0 space-y-4"><LlmProxyCard /><TunnelCard onRequireAuth={() => setAuthHighlightTick(n => n + 1)} /></div><div className="min-w-0 space-y-4"><HubEndpointCard authHighlightTick={authHighlightTick} /><ExternalAccessCard /></div></div>}
          {settingsSection === "behavior" && <div className="grid items-start gap-4 lg:grid-cols-2"><AgentSystemPromptCard /><div className="space-y-4"><AgentMaxIterationsCard limit={snapshot?.agentMaxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS} onChange={handleAgentMaxIterations} /><SemanticSearchCard state={snapshot?.usage?.search?.semanticState ?? "idle"} keepModelOnDisk={snapshot?.search?.semanticKeepModelOnDisk ?? false} diskBytes={snapshot?.usage?.search?.semanticDiskBytes ?? 0} onChange={handleSemanticChange} onKeepModelOnDiskChange={handleSemanticKeepDisk} /><CodeIndexCard settings={snapshot?.codeIndex ?? DEFAULT_CODE_INDEX_SETTINGS} onChange={handleCodeIndexChange} /></div></div>}
          {settingsSection === "savings" && <div>
          <TokenSavingsPanel
            descriptionMode={snapshot?.descriptionMode ?? "compact"}
            schemaMode={snapshot?.schemaMode ?? "compact"}
            toolExposureMode={snapshot?.toolExposureMode ?? "all"}
            maxResultChars={snapshot?.maxResultChars ?? null}
            cleanResults={snapshot?.cleanResults ?? true}
            serverAliases={snapshot?.serverAliases ?? true}
            lazyStart={snapshot?.lazyStart ?? false}
            idleShutdownMinutes={snapshot?.idleShutdownMinutes ?? null}
            listMaxRows={snapshot?.listMaxRows ?? null}
            logSinceAuto={snapshot?.logSinceAuto ?? true}
            toolListShortenUnchanged={snapshot?.toolListShortenUnchanged ?? true}
            noiseFilter={snapshot?.noiseFilter ?? true}
            dedupResults={snapshot?.dedupResults ?? true}
            screenshotDiff={snapshot?.screenshotDiff ?? true}
            screenshotMaxWidth={snapshot?.screenshotMaxWidth ?? null}
            screenshotJpegQuality={snapshot?.screenshotJpegQuality ?? 70}
            onDescriptionModeChange={handleDescriptionMode}
            onSchemaModeChange={handleSchemaMode}
            onToolExposureModeChange={handleToolExposureMode}
            onMaxResultCharsChange={handleMaxResultChars}
            onCleanResultsChange={handleCleanResults}
            onServerAliasesChange={handleServerAliases}
            onLazyStartChange={handleLazyStart}
            onIdleShutdownChange={handleIdleShutdown}
            onListMaxRowsChange={handleListMaxRows}
            onLogSinceAutoChange={handleLogSinceAuto}
            onToolListShortenUnchangedChange={handleToolListShortenUnchanged}
            onNoiseFilterChange={handleNoiseFilter}
            onDedupResultsChange={handleDedupResults}
            onScreenshotDiffChange={handleScreenshotDiff}
            onScreenshotMaxWidthChange={handleScreenshotMaxWidth}
            onScreenshotJpegQualityChange={handleScreenshotJpegQuality}
          />
          </div>}
          {settingsSection === "access" && <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="min-w-0 space-y-4">            <AllowedDirs directories={snapshot?.allowedDirectories ?? []} enforced={snapshot?.dirsEnforced ?? true} onChange={handleDirsChange} onEnforcedChange={handleDirsEnforcedChange} />            <BashAccessCard enabled={snapshot?.bashEnabled ?? false} onChange={handleBashEnabledChange} /></div>
            <div className="min-w-0 space-y-4">            <AllowedOrigins origins={snapshot?.allowedOrigins ?? []} enforced={snapshot?.originsEnforced ?? true} onChange={handleOriginsChange} onEnforcedChange={handleOriginsEnforcedChange} />            <MemoryGuardCard settings={snapshot?.memoryGuard ?? DEFAULT_MEMORY_GUARD_SETTINGS} refusals={lowMemoryRefusals} onChange={handleMemoryGuardChange} /></div>
          </div>}
          {settingsSection === "maintenance" && <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="min-w-0 space-y-4"><ApplicationUpdateCard />
            <div className="rounded-lg border p-4 space-y-3">
              <h3 className="font-medium">Диагностический журнал</h3>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={snapshot?.logging?.enabled ?? true}
                  onChange={(event) => void patchConfig({ logging: { enabled: event.target.checked, level: snapshot?.logging?.level ?? "info" } }).catch(() => {})} />
                Записывать события и ошибки
              </label>
              <label className="flex items-center gap-2 text-sm">
                Уровень
                <select className="rounded border bg-background px-2 py-1" value={snapshot?.logging?.level ?? "info"}
                  disabled={snapshot?.logging?.enabled === false}
                  onChange={(event) => void patchConfig({ logging: { enabled: true, level: event.target.value } }).catch(() => {})}>
                  <option value="debug">Подробно (максимум)</option>
                  <option value="info">Все события</option>
                  <option value="warn">Предупреждения и ошибки</option>
                  <option value="error">Только ошибки</option>
                </select>
              </label>
              <p className="text-xs text-muted-foreground">Журнал сохраняется между перезапусками. Выключение прекращает запись новых событий.</p>
            </div>
            </div><div className="min-w-0 space-y-4"><StateBackupCard /><details className="rounded-xl border p-4"><summary className="cursor-pointer font-medium">Дополнительное обслуживание</summary><div className="mt-4 space-y-4"><DelegateDbCard /><div className="rounded-lg border border-destructive/30 p-4 space-y-2"><p className="text-sm">Вернуть общие настройки к исходным значениям</p>
          <Button
            variant="outline"
            size="sm"
            onClick={handleResetDefaults}
            disabled={resetting}
            title="Удалить сохранённые настройки (~/.mcp-hub/settings.json) и вернуться к значениям по умолчанию из mcp-servers.json"
          >
            <RotateCcw className={cn("size-3.5", resetting && "animate-spin")} aria-hidden="true" />
            Сброс настроек
          </Button>            </div></div></details></div>
          </div>}
        </section>
      )}
        </>
      )}
    </main>
  )
}
