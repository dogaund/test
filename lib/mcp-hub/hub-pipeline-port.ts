/**
 * ARCH7 §2.2, §2.5 (этап 7.5): возможности хаба для стадий конвейера
 * ToolCallPipeline (HubPipelinePort) поверх частей хаба. Порт — интерфейс, а не
 * поля менеджера: стадии тестируются на фейковом порте; значения настроек
 * (каталоги, сайты, консоль, ленивый старт, чистка) берутся из снимка порта
 * настроек на каждое обращение стадии.
 */
import { backupBusy } from "./backup-lock"
import { ResourceGate } from "./resource-gate"
import type { HubCore, ManagedServer } from "./hub-core"
import type { HubPipelinePort, PipelineServerView } from "./pipeline/types"

/** Порт конвейера над частями хаба (server-lifecycle / server-health / tool-directory / hub-*). */
export function hubPipelinePort(core: HubCore): HubPipelinePort {
  const viewOf = (name: string, managed: ManagedServer): PipelineServerView => ({
    name,
    get transport() { return managed.state.config.transport ?? "stdio" },
    get status() { return managed.state.status },
    get client() { return managed.client },
    get playwrightPanel() { return !!managed.state.config.playwrightPanel?.enabled },
    get launchLine() { return `${managed.state.config.command} ${(managed.state.config.args ?? []).join(" ")}` },
  })
  return {
    logger: core.logger,
    usageStats: core.usageStats,
    // Классификатор пересоздаётся при смене паттернов — читаем на каждое обращение.
    get classifier() { return core.directory.classifier() },
    dedup: core.dedup,
    ttlCache: core.ttlCache,
    lastToolCallAt: core.lastToolCallAt,
    backupBusy: () => backupBusy(),
    resolvePrefix: prefix => core.directory.resolvePrefix(prefix),
    server: name => {
      const managed = core.servers.get(name)
      return managed ? viewOf(name, managed) : undefined
    },
    bareNameCandidates: bare => core.directory.getAggregatedTools(false, false).filter(t => t.name === bare && core.directory.isToolAllowedInContext(t.prefixedName)).map(t => t.prefixedName),
    isToolAllowedInContext: prefixedName => core.directory.isToolAllowedInContext(prefixedName),
    // Метрика «промах»: после search_tools модель вызвала тул вне топ-3 выдачи.
    noteCallToolTarget: innerName => core.directory.noteCallToolTarget(innerName),
    inputSchemaOf: (server, tool) => core.directory.getAggregatedTools(false, false).find(t => t.server === server && t.name === tool)?.inputSchema as Record<string, unknown> | undefined,
    isToolEnabled: (server, tool) => core.directory.isToolEnabled(server, tool),
    bashEnabled: () => core.settings().bashEnabled,
    delegateExternalEnabled: () => core.settings().delegateExternalEnabled,
    guardSettings: () => {
      const s = core.settings()
      return { allowedDirectories: s.allowedDirectories, dirsEnforced: s.dirsEnforced, allowedOrigins: s.allowedOrigins, originsEnforced: s.originsEnforced }
    },
    lazyStart: () => core.settings().lazyStart,
    ensureConnected: server => core.lifecycle.ensureConnected(server),
    connectServer: server => core.lifecycle.connectServer(server),
    markActivity: server => core.health.markActivity(server),
    callTimeout: server => core.lifecycle.getEffectiveCallTimeout(server),
    settings: () => {
      const s = core.settings()
      return {
        logSinceAuto: s.logSinceAuto,
        dedupResults: s.dedupResults,
        noiseFilter: s.noiseFilter,
        cleanResults: s.cleanResults,
        listMaxRows: s.listMaxRows,
        screenshots: s.screenshotDiff,
        screenshotMaxWidth: s.screenshotMaxWidth,
        screenshotJpegQuality: s.screenshotJpegQuality,
      }
    },
    inFlight: (server, delta) => {
      const next = (core.health.toolsInFlight.get(server) ?? (delta < 0 ? 1 : 0)) + delta
      if (next > 0) core.health.toolsInFlight.set(server, next)
      else core.health.toolsInFlight.delete(server)
    },
    heavyServerGate: server => {
      let gate = core.lifecycle.heavyServerOperations.get(server)
      if (!gate) { gate = new ResourceGate(1); core.lifecycle.heavyServerOperations.set(server, gate) }
      return gate
    },
    heavyGate: () => core.builtins.heavyOperations,
    callCliTool: (server, tool, args, signal) => core.sources.callCliTool(server, core.servers.get(server)!, tool, args, signal),
    callPluginTool: (server, tool, args, signal) => core.sources.callPluginTool(server, tool, args, signal),
    callBashTool: (args, signal) => core.builtins.callBashTool(args, signal),
    callNativeTool: (name, args) => core.builtins.callNativeTool(name, args),
    callBatch: (args, opts) => core.builtins.callBatch(args, opts),
    callDelegateTool: (name, args) => core.delegation.callDelegateTool(name, args),
    callSearchTools: args => core.directory.callSearchTools(args),
    retryEditWithWhitespaceTolerance: (server, callArgs, invoke, signal) => core.builtins.retryEditWithWhitespaceTolerance(server, callArgs, invoke, signal),
    markCodeIndexFilesDirty: paths => core.builtins.markCodeIndexFilesDirty(paths),
    cleanResult: result => core.shaping.cleanResult(result),
    mapTextBlocks: (result, fn) => core.shaping.mapTextBlocks(result, fn),
    processScreenshots: (server, tool, key, result, opts) => core.shaping.processScreenshots(server, tool, key, result, opts),
    applyListCap: (server, tool, result) => core.shaping.applyListCap(server, tool, result),
    truncateResult: (server, tool, result) => core.shaping.truncateResult(server, tool, result),
    archiveText: (server, tool, text) => core.shaping.archiveText(server, tool, text),
  }
}
