/**
 * ARCH7 §2.5 (этап 7.5): корень композиции хаба и его фасад для маршрутов app/.
 *
 * manager.ts упразднён: McpHubManager (≈5 000 строк) разделён на части —
 *   server-lifecycle.ts — регистрация, подключение транспортов, перезагрузка конфигурации;
 *   server-health.ts    — ping, idle-остановка, повторы, предохранитель, отсрочка по памяти;
 *   tool-directory.ts   — агрегирование, поиск, ревизия списка инструментов;
 *   hub-snapshot.ts     — снимок для дашборда;
 *   external-endpoint.ts — адаптер /api/mcp (этап 7.4);
 * и вспомогательные hub-*.ts (встроенные инструменты, обработка результатов,
 * источники cli/plugin/http/панель, делегирование, пресеты, реакции на
 * настройки, порт конвейера). Этот модуль только связывает части и отдаёт
 * прежний внешний контракт — `getHubManager()` и методы, которые вызывают
 * маршруты, водитель /api/mcp и Coding Agent. Логики здесь нет (бюджет гарда
 * R33-hub-split).
 *
 * Сеттеры-зеркала удалены: хаб читает HubSettingsSnapshot через SettingsPort
 * на каждый вызов; маршрут настроек пишет значение функциями config.ts и
 * вызывает applySettingsChange (побочные действия прежнего сеттера).
 */
import fs from "node:fs"
import path from "node:path"
import { flushCacheWrites } from "./cache-store"
import { ObservationDedup, TtlCache } from "./result-cache"
import { ResultStore } from "./result-store"
import { ScreenshotDiff } from "./image-diff"
import { UsageStats } from "./usage-stats"
import { RingLogger } from "./logger"
import { findDisallowedOrigin, findDisallowedPath } from "./path-guard"
import { fileSettingsPort, type HubSettingsSnapshot, type SettingsPort } from "./settings-port"
import { getHubHome } from "./cache-dir"
import { backupBusy } from "./backup-lock"
import { ToolCallPipeline } from "./pipeline/pipeline"
import type { CallDiagnostics } from "./pipeline/types"
import { loadImportedEnvironment } from "./imported-environment"
import { readArchivedResult } from "./external-endpoint"
import { ServerLifecycle } from "./server-lifecycle"
import { ServerHealth } from "./server-health"
import { ToolDirectory } from "./tool-directory"
import { HubSnapshotBuilder } from "./hub-snapshot"
import { ResultShaping } from "./hub-result-shaping"
import { BuiltinTools } from "./hub-builtin-tools"
import { HubSources } from "./hub-sources"
import { DelegateBridge } from "./hub-delegation"
import { applyPreset, buildCurrentPresetRules, resetToDefaults } from "./hub-presets"
import { applySettingsChange, type HubSettingKey } from "./hub-settings-reactions"
import { hubPipelinePort } from "./hub-pipeline-port"
import type { EndpointCallOptions, HubCore, ManagedServer } from "./hub-core"
import type { DelegateService } from "./delegate/service"
import type { DelegateHost } from "./delegate/host"
import type { ExposedTool } from "./meta-tools"
import type { HubSnapshot, ToolSettings } from "./types"

export type { CallDiagnostics } from "./pipeline/types"

/** Bump when the snapshot/API shape changes so the HMR singleton probe recreates stale instances. */
// 19–21: галочки, источники инструментов, user-servers; 28: ARCH7 7.5 — части хаба,
// снимок настроек вместо сеттеров-зеркал (settings / applySettingsChange).
const CURRENT_SNAPSHOT_VERSION = 28

export class McpHubManager {
  /** Bump CURRENT_SNAPSHOT_VERSION so the HMR singleton probe recreates stale instances. */
  readonly snapshotVersion = CURRENT_SNAPSHOT_VERSION
  readonly logger = new RingLogger()
  /** ARCH7 §2.5: единственный источник настроек хаба — порт (чтение по mtime, без зеркал). */
  private readonly settingsPort: SettingsPort
  private readonly servers = new Map<string, ManagedServer>()
  private readonly usageStats = new UsageStats()
  private readonly core: HubCore
  private readonly lifecycle: ServerLifecycle
  private readonly health: ServerHealth
  private readonly directory: ToolDirectory
  private readonly shaping: ResultShaping
  private readonly builtins: BuiltinTools
  private readonly sources: HubSources
  private readonly delegation: DelegateBridge
  private readonly snapshots: HubSnapshotBuilder
  private pipelineInstance: ToolCallPipeline | null = null

  constructor(settingsPort: SettingsPort = fileSettingsPort) {
    this.settingsPort = settingsPort
    // S13 (lint R24/5.2): геттеры ниже — методы литерала core, их `this` указывает
    // на сам core, а не на McpHubManager, поэтому им нужен захваченный внешний this.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const hub = this
    this.core = {
      logger: this.logger,
      servers: this.servers,
      usageStats: this.usageStats,
      resultStore: new ResultStore(),
      dedup: new ObservationDedup(),
      screenshotDiff: new ScreenshotDiff(),
      ttlCache: new TtlCache(),
      lastToolCallAt: new Map<string, number>(),
      settings: () => settingsPort.snapshot(),
      experiment: name => settingsPort.experimentEnabled(name),
      callFromEndpoint: (name, args, opts) => hub.callFromEndpoint(name, args, opts),
      getSnapshot: () => hub.getSnapshot(),
      get lifecycle() { return hub.lifecycle },
      get health() { return hub.health },
      get directory() { return hub.directory },
      get shaping() { return hub.shaping },
      get builtins() { return hub.builtins },
      get sources() { return hub.sources },
      get delegation() { return hub.delegation },
    }
    this.lifecycle = new ServerLifecycle(this.core)
    this.health = new ServerHealth(this.core)
    this.directory = new ToolDirectory(this.core)
    this.shaping = new ResultShaping(this.core)
    this.builtins = new BuiltinTools(this.core)
    this.sources = new HubSources(this.core)
    this.delegation = new DelegateBridge(this.core)
    this.snapshots = new HubSnapshotBuilder(this.core)
  }

  /* --- настройки: снимок порта и реакции на запись ---------------------- */
  /** Свежий снимок настроек хаба (на каждый вызов; перечитывание по mtime). */
  settings(): HubSettingsSnapshot { return this.settingsPort.snapshot() }
  /** Побочные действия после записи настроек (журнал, кэши, roots, ленивый старт). */
  applySettingsChange(keys: readonly HubSettingKey[], before: HubSettingsSnapshot): Promise<void> { return applySettingsChange(this.core, keys, before) }

  /* --- жизненный цикл серверов (server-lifecycle.ts) -------------------- */
  ensureStarted(): void { this.lifecycle.ensureStarted() }
  ensureInitialized(): Promise<void> { return this.lifecycle.ensureInitialized() }
  connectServer(name: string): Promise<void> { return this.lifecycle.connectServer(name) }
  disconnectServer(name: string): Promise<void> { return this.lifecycle.disconnectServer(name) }
  reconnectServer(name: string): Promise<void> { return this.lifecycle.reconnectServer(name) }
  setServerEnabled(name: string, enabled: boolean): Promise<void> { return this.lifecycle.setServerEnabled(name, enabled) }
  reloadConfig(): Promise<void> { return this.lifecycle.reloadConfig() }
  upsertServer(name: string): Promise<void> { return this.lifecycle.upsertServer(name) }
  removeServer(name: string): Promise<void> { return this.lifecycle.removeServer(name) }
  notifyRootsChanged(): void { this.lifecycle.notifyRootsChanged() }
  restartServersUsingPlaceholders(placeholders: string[], reason: string): Promise<string[]> { return this.lifecycle.restartServersUsingPlaceholders(placeholders, reason) }

  /* --- пресеты (hub-presets.ts) ------------------------------------------ */
  buildCurrentPresetRules(): ReturnType<typeof buildCurrentPresetRules> { return buildCurrentPresetRules(this.core) }
  applyPreset(presetId: string): Promise<void> { return applyPreset(this.core, presetId) }
  resetToDefaults(): Promise<void> { return resetToDefaults(this.core) }

  /* --- каталог инструментов (tool-directory.ts) ------------------------- */
  isToolEnabled(server: string, tool: string): boolean { return this.directory.isToolEnabled(server, tool) }
  setToolSettings(server: string, settings: ToolSettings | null): void { this.directory.setToolSettings(server, settings) }
  setToolOverride(server: string, tool: string, patch: { description?: string | null; hidden?: boolean; originalDescription?: string }): void { this.directory.setToolOverride(server, tool, patch) }
  resetToolOverride(server: string, tool: string): void { this.directory.resetToolOverride(server, tool) }
  getDetailSchema(original: Record<string, unknown>): Record<string, unknown> { return this.directory.getDetailSchema(original) }
  getAggregatedTools(economy = true, forAgent = false): ReturnType<ToolDirectory["getAggregatedTools"]> { return this.directory.getAggregatedTools(economy, forAgent) }
  getExposedTools(economy = true, forAgent = false, lazy = false, servers?: string[]): ExposedTool[] { return this.directory.getExposedTools(economy, forAgent, lazy, servers) }
  /** ARCH7 §4.2 (этап 7.6): ядро инструментов агента (чат, воркер). */
  getAgentTools(servers?: string[]): ExposedTool[] { return this.directory.getAgentTools(servers) }
  getAgentToolCatalog(servers?: string[]): string | null { return this.directory.getAgentToolCatalog(servers) }
  agentToolDeferrals(servers?: string[]) { return this.directory.agentToolDeferrals(servers) }
  listToolsForClient(knownRevision?: string | null, servers?: string[]): ReturnType<ToolDirectory["listToolsForClient"]> { return this.directory.listToolsForClient(knownRevision, servers) }

  /**
   * Укладываются ли аргументы вызова в границы настроек: все пути — в
   * разрешённых директориях, все http(s)-адреса — в разрешённых сайтах.
   * Используется агентом, чтобы НЕ спрашивать подтверждение на вызовы, которые
   * хаб и так пропустит через guard'ы. Снятая галочка enforcement — границы не
   * определены, ответ false: авто-допуск без правил был бы допуском всего.
   */
  callWithinBoundaries(args: unknown): boolean {
    const s = this.settings()
    if (!s.dirsEnforced || !s.originsEnforced) return false
    return findDisallowedPath(args, s.allowedDirectories, s.dirsEnforced) === null && findDisallowedOrigin(args, s.allowedOrigins, s.originsEnforced) === null
  }

  /* --- вызов инструмента: один конвейер (ARCH7 §2.2) -------------------- */
  /**
   * Единый диспетчер вызова: встроенные инструменты хаба и server__tool идут
   * через ОДИН конвейер ToolCallPipeline — для чата, воркера и внешнего клиента
   * /api/mcp. Профиль потребителя берётся из контекста вызова (browserPanelContext).
   */
  async callFromEndpoint(name: string, args: Record<string, unknown> | undefined, opts?: EndpointCallOptions) {
    return this.toolPipeline().run({
      name, args, external: opts?.external === true, entry: "endpoint",
      ...(opts?.signal ? { signal: opts.signal } : {}),
      // ARCH7 §2.3, §7.1 (этап 7.4): подтверждение guarded и прогресс — от водителя ExternalMcpDriver.
      ...(opts?.confirm ? { confirm: opts.confirm } : {}),
      ...(opts?.onProgress ? { onProgress: opts.onProgress } : {}),
    })
  }

  /** server__tool (консоль инструментов UI с диагностикой «до/после») — тот же конвейер. */
  async callTool(prefixedName: string, args: Record<string, unknown> | undefined, diag?: CallDiagnostics, signal?: AbortSignal) {
    return this.toolPipeline().run({ name: prefixedName, args, external: false, ...(signal ? { signal } : {}), ...(diag ? { diag } : {}), entry: "server" })
  }

  /** ARCH7 §2.2: конвейер вызова над возможностями хаба (HubPipelinePort). */
  private toolPipeline(): ToolCallPipeline {
    return (this.pipelineInstance ??= new ToolCallPipeline(hubPipelinePort(this.core)))
  }

  /** resources/read по ссылке mcp-hub://archive/<id> (адаптер — external-endpoint.ts). */
  readArchivedResult(id: string): { tool: string; text: string; total: number } | null { return readArchivedResult(this.core.resultStore, id) }

  /* --- делегирование (hub-delegation.ts) -------------------------------- */
  getDelegateService(): DelegateService { return this.delegation.getDelegateService() }
  getDelegateHost(): DelegateHost { return this.delegation.getDelegateHost() }
  callDelegateTool(name: string, args: Record<string, unknown>): ReturnType<DelegateBridge["callDelegateTool"]> { return this.delegation.callDelegateTool(name, args) }

  /* --- снимок, статистика, резервное копирование ------------------------ */
  getSnapshot(): HubSnapshot { return this.snapshots.build() }
  /** Аналитика потребления без снимков серверов (для /api/stats/export, ТЗ п.1). */
  getUsage(): ReturnType<UsageStats["snapshot"]> { return this.usageStats.snapshot() }

  assertBackupIdle(): void {
    if (this.lifecycle.connectInFlight.size || this.directory.search.state() === "loading") {
      throw new Error("Идёт подключение MCP-сервера или загрузка семантической модели. Повторите после завершения.")
    }
  }

  exportBackupRuntime() {
    return { logger: this.logger.exportState(), usage: this.usageStats.exportState() }
  }

  restoreBackupRuntime(value: ReturnType<McpHubManager["exportBackupRuntime"]>): void {
    if (!value || typeof value !== "object") return
    if (value.logger) this.logger.restoreState(value.logger)
    if (value.usage) this.usageStats.restoreState(value.usage)
  }

  /** Stops timers and closes all clients. Used when the HMR singleton is replaced. */
  async dispose(): Promise<void> {
    this.builtins.heavyOperations.close()
    this.lifecycle.closeGates()
    this.health.stop()
    this.lifecycle.stopConfigWatcher()
    this.delegation.stopWatcher()
    await this.directory.search.unload()
    // Не теряем последние отложенные записи кэша при рестарте хаба.
    flushCacheWrites()
    await this.lifecycle.disconnectAll()
  }
}

/** globalThis singleton so the manager survives HMR and is shared across route handlers. */
const globalStore = globalThis as typeof globalThis & { __mcpHubManager?: McpHubManager }

export async function disposeHubForRestore(): Promise<void> {
  const existing = globalStore.__mcpHubManager
  if (!existing) return
  existing.getDelegateService().dispose()
  await existing.dispose()
  globalStore.__mcpHubManager = undefined
}

export function getHubManager(allowBackupRebuild = false): McpHubManager {
  if (backupBusy() && !globalStore.__mcpHubManager && !allowBackupRebuild) {
    throw new Error("Приложение восстанавливает состояние. Повторите запрос позже.")
  }
  loadImportedEnvironment()
  const existing = globalStore.__mcpHubManager
  // After HMR the stored instance may belong to an old version of the class
  // and miss newly added methods — recreate it in that case. Always probe for
  // the NEWEST method added to the class.
  if (
    !existing ||
    typeof existing.applySettingsChange !== "function" ||
    // Cast: a stale HMR instance may carry an older literal version than the current class.
    (existing.snapshotVersion as number) !== CURRENT_SNAPSHOT_VERSION
  ) {
    // Tear down the stale instance so its ping interval and child processes don't leak
    if (existing && typeof (existing as Partial<McpHubManager>).dispose === "function") {
      void existing.dispose().catch(() => {})
    }
    globalStore.__mcpHubManager = new McpHubManager()
    const runtimeFile = path.join(getHubHome(), "backup-runtime.json")
    if (fs.existsSync(runtimeFile)) {
      globalStore.__mcpHubManager.restoreBackupRuntime(JSON.parse(fs.readFileSync(runtimeFile, "utf8")))
      fs.rmSync(runtimeFile, { force: true })
    }
  }
  return globalStore.__mcpHubManager!
}
