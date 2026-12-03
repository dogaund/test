/**
 * ARCH7 §2.5 (этап 7.5): снимок хаба для дашборда (HubSnapshot) — часть бывшего
 * McpHubManager.getSnapshot. Серверы, инструменты с токен-оценками, карточка
 * виртуального SYSTEM, настройки и сводные числа. Настройки берутся из одного
 * снимка порта на весь HubSnapshot; токен-оценки и сумма tools/list
 * мемоизированы (SWR-дашборд поллит снимок каждые несколько секунд).
 */
import { factoryConfigWarning, isFactoryServer } from "./config"
import { buildMetaTools, type ExposedTool } from "./meta-tools"
import { buildNativeTools } from "./native-tools"
import { SYSTEM_SERVER_NAME, SYSTEM_TOOL_NAMES } from "./system-tools"
import { RECOMMENDED_TOOLS } from "./presets"
import memoryBaseline from "./memory-baseline.json"
import { availableMemoryMb, totalMemoryMb } from "./system-memory"
import { estimateToolTokens } from "./tokens"
import { hashDescription } from "./sources/tool-overrides"
import { readServerMetrics } from "./sources/server-metrics"
import type { HubCore } from "./hub-core"
import type { HubSettingsSnapshot } from "./settings-port"
import type { HubSnapshot, ServerSnapshot, TransportKind } from "./types"

export class HubSnapshotBuilder {
  constructor(private readonly core: HubCore) {}

  /**
   * Мемоизация суммы exposedTokens по ревизии tools/list: ревизия (ETag)
   * меняется только при реальном изменении выдачи, так что сумма валидна,
   * пока ревизия та же.
   */
  private exposedTokensCache: { revision: string; tokens: number } | null = null

  /**
   * Карточка виртуального сервера SYSTEM для дашборда. Описания и схемы берём у
   * тех же билдеров, что публикуют инструменты, — чтобы текст в карточке не
   * разошёлся с тем, что реально уходит модели.
   */
  private systemServer(s: HubSettingsSnapshot): ServerSnapshot {
    const defs = new Map<string, ExposedTool>()
    for (const t of buildNativeTools()) defs.set(t.name, t)
    for (const t of buildMetaTools([])) defs.set(t.name, t)
    const tools = SYSTEM_TOOL_NAMES.map((toolName) => {
      const def = defs.get(toolName)
      const description = def?.description ?? ""
      const inputSchema = def?.inputSchema ?? { type: "object" }
      const override = this.core.directory.getToolOverrides(SYSTEM_SERVER_NAME)[toolName]
      const tokenEstimate = estimateToolTokens(toolName, this.core.directory.getEffectiveDescription(SYSTEM_SERVER_NAME, toolName, description, s), inputSchema)
      return {
        name: toolName,
        description,
        inputSchema,
        enabled: this.core.directory.isToolEnabled(SYSTEM_SERVER_NAME, toolName, s),
        effectiveDescription: this.core.directory.getEffectiveDescription(SYSTEM_SERVER_NAME, toolName, description, s),
        hasOverride: Boolean(override?.description),
        recommended: false,
        tokenEstimate,
        resultLimit: null,
        hasLimitOverride: false,
        hidden: override?.hidden === true,
        originalTokens: estimateToolTokens(toolName, description, inputSchema),
        overrideStale: Boolean(
          override?.originalHash && override.originalHash !== hashDescription(description),
        ),
        overrideOriginalSnapshot: override?.originalSnapshot,
      }
    })
    return {
      name: SYSTEM_SERVER_NAME,
      alias: SYSTEM_SERVER_NAME,
      status: "connected",
      command: "(встроено в хаб)",
      args: [],
      enabled: true,
      toolCount: tools.length,
      enabledToolCount: tools.filter((t) => t.enabled).length,
      enabledTokens: tools.reduce((sum, t) => sum + (t.enabled ? t.tokenEstimate : 0), 0),
      totalTokens: tools.reduce((sum, t) => sum + t.tokenEstimate, 0),
      tools,
      lastError: null,
      connectedAt: this.core.lifecycle.initializedAt,
      lastCheckedAt: null,
      retryCount: 0,
      autoRestarts: 0,
      consecutiveFailures: 0,
      serverMaxResultChars: null,
      callTimeoutMs: this.core.lifecycle.getEffectiveCallTimeout(SYSTEM_SERVER_NAME),
      hasCallTimeoutOverride: false,
      measuredMemMb: null,
      memMeasureKind: null,
      lazyPending: false,
      virtual: true,
      source: "factory",
      transport: "stdio",
      memory: null,
      avgRunMs: null,
      hiddenToolCount: tools.filter((t) => t.hidden).length,
      overrideCount: tools.filter((t) => t.hasOverride).length,
      staleOverrideCount: tools.filter((t) => t.overrideStale).length,
      overrideSavings: tools.reduce(
        (sum, t) => sum + (t.hidden ? t.originalTokens : t.hasOverride ? Math.max(0, t.originalTokens - t.tokenEstimate) : 0),
        0,
      ),
    }
  }

  build(): HubSnapshot {
    const s = this.core.settings()
    const directory = this.core.directory
    // Живые метрики источников (память/время cli) читаются один раз на снимок.
    const liveMetrics = readServerMetrics()
    const servers: ServerSnapshot[] = [...this.core.servers.values()].map((m) => {
      const name = m.state.name
      const prefix = directory.getEffectivePrefix(name, s)
      const recommended = RECOMMENDED_TOOLS[name] ?? []
      const serverOverrides = directory.getToolOverrides(name)
      const tools = m.state.tools.map((t) => {
        const effectiveDescription = directory.getEffectiveDescription(name, t.name, t.description, s)
        const effectiveSchema = directory.getEffectiveSchema(name, t.name, t.inputSchema, s)
        const override = serverOverrides[t.name]
        const tokenEstimate = directory.estimateToolTokensCached(name, t.name, prefix, effectiveDescription, effectiveSchema)
        return {
          ...t,
          enabled: directory.isToolEnabled(name, t.name, s),
          effectiveDescription,
          hasOverride: Boolean(override?.description) || Boolean(s.toolSettings[name]?.descriptions?.[t.name]?.trim()),
          recommended: recommended.includes(t.name),
          // What THIS tool costs the model on every tools/list — computed from
          // the effective (post-compaction/override) description, schema AND prefix.
          // Мемоизировано: SWR-поллинг снимка не пересчитывает оценку без изменений.
          tokenEstimate,
          resultLimit: this.core.shaping.getEffectiveResultLimit(name, t.name, s),
          hasLimitOverride: s.toolSettings[name]?.resultLimits?.[t.name] !== undefined,
          // Оверрайды (ТЗ п.1.2): скрытие, экономия и детекция дрейфа оригинала.
          hidden: override?.hidden === true,
          originalTokens: override?.description
            ? estimateToolTokens(`${prefix}__${t.name}`, t.description ?? "", effectiveSchema)
            : tokenEstimate,
          overrideStale: Boolean(
            override?.originalHash && override.originalHash !== hashDescription(t.description),
          ),
          overrideOriginalSnapshot: override?.originalSnapshot,
        }
      })
      const transportKind: TransportKind = m.state.config.transport ?? "stdio"
      const metricsEntry = liveMetrics[name]
      return {
        name,
        alias: prefix,
        status: m.state.status,
        command: m.state.config.command,
        playwrightPanelActive: m.state.config.playwrightPanel?.enabled === true,
        args: m.state.config.args ?? [],
        enabled: m.state.status !== "disabled",
        toolCount: tools.length,
        enabledToolCount: tools.filter((t) => t.enabled).length,
        enabledTokens: tools.reduce((sum, t) => sum + (t.enabled ? t.tokenEstimate : 0), 0),
        totalTokens: tools.reduce((sum, t) => sum + t.tokenEstimate, 0),
        tools,
        lastError: m.state.lastError,
        connectedAt: m.state.connectedAt,
        lastCheckedAt: m.state.lastCheckedAt,
        retryCount: m.state.retryCount,
        autoRestarts: m.state.autoRestarts,
        consecutiveFailures: m.state.consecutiveFailures,
        // Per-server лимиты/таймауты из mcp-servers.json (ТЗ п.1) — для UI.
        serverMaxResultChars:
          m.state.config.maxResultChars === undefined
            ? null
            : m.state.config.maxResultChars && m.state.config.maxResultChars > 0
              ? m.state.config.maxResultChars
              : null,
        callTimeoutMs: this.core.lifecycle.getEffectiveCallTimeout(name),
        hasCallTimeoutOverride: typeof m.state.config.callTimeoutMs === "number" && m.state.config.callTimeoutMs > 0,
        measuredMemMb: m.state.config.playwrightPanel?.enabled ? null :
          (memoryBaseline.servers as Record<string, number>)[m.state.name] ??
          (memoryBaseline.failedStartupPeakMb as Record<string, number> | undefined)?.[m.state.name] ??
          null,
        // Д62: различаем рабочий замер и пик неудачной попытки запуска, чтобы бейдж
        // не выдавал второе за первое.
        memMeasureKind: m.state.config.playwrightPanel?.enabled ? null :
          (memoryBaseline.servers as Record<string, number>)[m.state.name] !== undefined
            ? "running"
            : (memoryBaseline.failedStartupPeakMb as Record<string, number> | undefined)?.[m.state.name] !== undefined
              ? "startup-attempt"
              : null,
        // Ленивый старт: тулы показаны из кэша, процесс ещё не поднят (ТЗ п.7).
        lazyPending: this.core.lifecycle.cachedToolServers.has(name) && m.state.status !== "connected",
        virtual: false,
        // Источники инструментов (ТЗ этапы 1—7): происхождение, транспорт,
        // живой замер памяти и агрегаты по оверрайдам.
        source: isFactoryServer(name) ? ("factory" as const) : ("user" as const),
        transport: transportKind,
        url: m.state.config.url,
        memory: m.state.config.playwrightPanel?.enabled ? null :
          transportKind === "http" || transportKind === "sse"
            ? { label: "remote" as const, bytes: null, measuredAt: null, startupMs: null, failCount: 0, lastError: null }
            : metricsEntry && transportKind === "stdio"
              ? {
                  label: metricsEntry.memoryLabel,
                  bytes: metricsEntry.memoryBytes ?? null,
                  measuredAt: metricsEntry.measuredAt ?? null,
                  startupMs: metricsEntry.startupMs ?? null,
                  failCount: metricsEntry.failCount ?? 0,
                  lastError: metricsEntry.lastError ?? null,
                }
              : null,
        avgRunMs: transportKind === "cli" ? (metricsEntry?.avgRunMs ?? null) : null,
        hiddenToolCount: tools.filter((t) => t.hidden).length,
        overrideCount: tools.filter((t) => Boolean(serverOverrides[t.name]?.description)).length,
        staleOverrideCount: tools.filter((t) => t.overrideStale).length,
        // Экономия на каждый ход: скрытый инструмент экономит все свои токены,
        // оверрайд — разницу оригинал − текущий (ТЗ п.1.4).
        overrideSavings: tools.reduce(
          (sum, t) =>
            sum +
            (t.hidden
              ? t.originalTokens
              : serverOverrides[t.name]?.description
                ? Math.max(0, t.originalTokens - t.tokenEstimate)
                : 0),
          0,
        ),
      }
    })
    // Виртуальный SYSTEM идёт в общем списке: те же галочки, но без процесса.
    // Копия, а не псевдоним: push ниже добавляет SYSTEM в servers, и без
    // копии он попал бы и в счётчик настоящих серверов.
    const realServers = [...servers]
    servers.push(this.systemServer(s))
    // What the endpoint's tools/list ACTUALLY costs right now (meta-tools
    // included in hybrid mode) — can be far less than enabledTokens.
    // Мемоизировано по ревизии tools/list: ревизия меняется только при
    // реальном изменении выдачи (invalidateToolsRevision), поэтому на
    // SWR-поллинге сумма не пересчитывается.
    const revision = directory.getToolsRevision(s)
    let exposedTokens: number
    if (this.exposedTokensCache && this.exposedTokensCache.revision === revision) {
      exposedTokens = this.exposedTokensCache.tokens
    } else {
      exposedTokens = directory.getExposedTools(true, false, false, undefined, s).reduce(
        (sum, t) => sum + estimateToolTokens(t.name, t.description, t.inputSchema),
        0,
      )
      this.exposedTokensCache = { revision, tokens: exposedTokens }
    }
    return {
      initialized: this.core.lifecycle.initializedAt !== null,
      initializedAt: this.core.lifecycle.initializedAt,
      warnings: [factoryConfigWarning()].filter((w): w is string => w !== null),
      allowedDirectories: [...s.allowedDirectories],
      dirsEnforced: s.dirsEnforced,
      allowedOrigins: [...s.allowedOrigins],
      originsEnforced: s.originsEnforced,
      bashEnabled: s.bashEnabled,
      search: { ...s.search, hybridWeights: { ...s.search.hybridWeights }, synonyms: (s.search.synonyms ?? []).map((g) => [...g]) },
      memoryGuard: { ...s.memoryGuard },
      codeIndex: s.codeIndex,
      logging: { enabled: s.logging?.enabled !== false, level: s.logging?.level ?? "info" },
      descriptionMode: s.descriptionMode,
      schemaMode: s.schemaMode,
      toolExposureMode: s.toolExposureMode,
      maxResultChars: s.maxResultChars,
      cleanResults: s.cleanResults,
      serverAliases: s.serverAliases,
      activePreset: s.activePreset,
      lazyStart: s.lazyStart,
      idleShutdownMinutes: s.idleShutdownMs === null ? null : Math.round(s.idleShutdownMs / 60_000),
      listMaxRows: s.listMaxRows,
      agentMaxIterations: s.agentMaxIterations,
      logSinceAuto: s.logSinceAuto,
      toolListShortenUnchanged: s.toolListShortenUnchanged,
      delegateExternalEnabled: s.delegateExternalEnabled,
      // ТЗ бенча §10 шаг 5: галочка читается напрямую из настроек — у неё нет
      // рантайм-состояния в manager, единственный источник истины settings.json.
      // По умолчанию ВКЛЮЧЕНА (не задана — включена): выключенное
      // автодоиспытание оставляло отложенные квотой пары висеть навсегда —
      // прогон 13.08.2026 закончился с 15 парами, чей resumeAt давно прошёл.
      benchAutoResume: s.benchAutoResume,
      noiseFilter: s.noiseFilter,
      dedupResults: s.dedupResults,
      screenshotDiff: s.screenshotDiff,
      screenshotMaxWidth: s.screenshotMaxWidth,
      screenshotJpegQuality: s.screenshotJpegQuality,
      toolsRevision: revision,
      usage: this.core.usageStats.snapshot(),
      servers,
      totals: {
        // Считаем только настоящие серверы: SYSTEM — это встроенные инструменты
        // хаба, у него нет процесса, и «подключён 13-й сервер» ввело бы в
        // заблуждение. В счётчики инструментов и токенов он, наоборот, входит:
        // его тулы реально занимают место в tools/list.
        servers: realServers.length,
        connected: realServers.filter((s) => s.status === "connected").length,
        errored: realServers.filter((s) => s.status === "error").length,
        degraded: realServers.filter((s) => s.status === "degraded").length,
        disabled: realServers.filter((s) => s.status === "disabled").length,
        tools: servers.reduce((sum, s) => sum + (s.status === "connected" ? s.toolCount : 0), 0),
        enabledTools: servers.reduce((sum, s) => sum + (s.status === "connected" ? s.enabledToolCount : 0), 0),
        enabledTokens: servers.reduce((sum, s) => sum + (s.status === "connected" ? s.enabledTokens : 0), 0),
        exposedTokens,
        // Д62: показываем память там же, где остальные сводные числа. Без этого
        // отказ «нужно минимум 647 МБ» невозможно было соотнести с реальностью —
        // пользователь не видел, сколько памяти вообще есть.
        memoryAvailableMb: availableMemoryMb(),
        memoryTotalMb: totalMemoryMb(),
      },
    }
  }
}
