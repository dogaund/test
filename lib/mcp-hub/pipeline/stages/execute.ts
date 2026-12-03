/**
 * ARCH7 §2.2, стадия 7 `execute`: транспорт вызова — stdio/remote (клиент
 * MCP), cli, plugin и встроенные инструменты хаба. ЕДИНСТВЕННАЯ точка
 * `client.callTool(` во всём lib/** (гард R26-single-pipeline).
 *
 * Для MCP-сервера здесь же: ленивый подъём сервера, дефолтные аргументы,
 * since-фильтр лог-инструментов (вычисление окна), TTL-кэш идемпотентных
 * инструментов, ограничение параллелизма «тяжёлых» серверов.
 */
import { createHash } from "node:crypto"
import { PreExecutionError } from "../../pre-execution-error"
import { browserPanelContext } from "../../agent/browser-panel-context"
import { DEFAULT_TOOL_ARGS } from "../../presets"
import { parseSince } from "../../result-cleanup"
import { AGENT_TTL_SAFE_TOOLS, getToolTtl, stableArgsKey } from "../../result-cache"
import { countResultChars } from "../result-text"
import { NEXT, type CallProgress, type HubPipelinePort, type PipelineServerView, type PipelineStage, type PipelineState, type StageResult } from "../types"

const HEAVY_SERVER_PATTERNS = ["chrome", "playwright", "puppeteer", "serena"]

async function executeServer(state: PipelineState, port: HubPipelinePort): Promise<StageResult> {
  const target = state.target
  if (target?.kind !== "server") return NEXT
  const { server: serverName, tool: toolName } = target
  const signal = state.request.signal
  const managed = port.server(serverName)!
  // Ленивый старт (ТЗ п.7): «connecting» не исключаем — параллельный вызов ждёт in-flight подключение.
  if (port.lazyStart() && managed.status !== "connected" && managed.status !== "disabled") await port.ensureConnected(serverName)
  signal?.throwIfAborted()

  // Источники cli/plugin (ТЗ п.1.1a/b): работают в процессе хаба, без клиента MCP.
  if (target.transport === "cli" || target.transport === "plugin") {
    if (managed.status !== "connected") await port.connectServer(serverName)
    signal?.throwIfAborted()
    if (managed.status !== "connected") throw new PreExecutionError(`Источник "${serverName}" недоступен (статус: ${managed.status})`)
    port.markActivity(serverName)
    const result = target.transport === "cli"
      ? await port.callCliTool(serverName, toolName, state.args, signal)
      : await port.callPluginTool(serverName, toolName, state.args, signal)
    return { result }
  }

  if (managed.status !== "connected" || !managed.client) throw new PreExecutionError(`Сервер "${serverName}" недоступен (статус: ${managed.status})`)
  port.markActivity(serverName)

  const profile = state.profile
  const settings = port.settings()
  const defaults = profile.panelDefaults === "skip" && managed.playwrightPanel ? undefined : DEFAULT_TOOL_ARGS[serverName]?.[toolName]
  const effectiveArgs = defaults ? { ...defaults, ...(state.args ?? {}) } : state.args

  // Semantic-фильтр логов по времени (ТЗ доп. п.2): явный since вырезается из
  // аргументов (даунстрим его не понимает); неявный — время прошлого вызова.
  const isLogTool = port.classifier.isConsole(serverName, toolName) || port.classifier.isNetwork(serverName, toolName)
  let sinceMs = 0
  let callArgs = effectiveArgs
  if (isLogTool) {
    const raw = effectiveArgs && typeof effectiveArgs === "object" ? effectiveArgs : undefined
    if (raw && "since" in raw) {
      const parsed = parseSince(raw.since)
      if (parsed !== null) sinceMs = parsed
      const rest = { ...raw }
      delete rest.since
      callArgs = rest
    } else if (profile.autoSince && settings.logSinceAuto && !managed.playwrightPanel) {
      sinceMs = port.lastToolCallAt.get(`${serverName}__${toolName}${profile.dedupScope}`) ?? 0
    }
  }

  const panelChatId = browserPanelContext.getStore()?.chatId
  const argsKey = stableArgsKey(callArgs) + (managed.playwrightPanel
    ? `#panel=${panelChatId ?? createHash("sha1").update(String(process.hrtime.bigint())).digest("hex")}` : "") + profile.dedupScope
  const ttl = getToolTtl(serverName, toolName)
  // Чату кэш разрешён только для внешних идемпотентных чтений (AGENT_TTL_SAFE_TOOLS):
  // git-историю агент меняет командами. Лог-инструменты со since и диагностика — мимо кэша.
  const ttlUsable = !!ttl && (profile.ttlCache === "idempotent" || AGENT_TTL_SAFE_TOOLS.has(`${serverName}__${toolName}`)) && !managed.playwrightPanel && !(isLogTool && (settings.logSinceAuto || sinceMs > 0)) && !state.request.diag
  const cacheKey = `${serverName}__${toolName}::${argsKey}`
  Object.assign(state, { callArgs, argsKey, cacheKey, ttl: ttl ?? undefined, ttlUsable, isLogTool, sinceMs })
  if (ttlUsable) {
    const cached = port.ttlCache.get(cacheKey)
    if (cached !== undefined) {
      const chars = countResultChars(cached)
      port.usageStats.record(serverName, toolName, { rawChars: chars, sentChars: chars, cacheHit: true })
      port.logger.info(serverName, `Вызов ${toolName}: ответ из TTL-кэша хаба`)
      return { result: cached }
    }
  }

  state.callStartedAt = Date.now()
  port.logger.info(serverName, `Вызов инструмента: ${toolName}`)
  state.invoke = mcpInvoker(port, managed, serverName, toolName, callArgs, signal, state.request.onProgress)
  const heavy = managed.playwrightPanel || HEAVY_SERVER_PATTERNS.some(pattern => managed.launchLine.toLowerCase().includes(pattern))
  const invoke = state.invoke
  state.result = await (heavy ? port.heavyServerGate(serverName).run(() => port.heavyGate().run(() => invoke(), signal), signal) : invoke())
  return NEXT
}

/** Вызов клиента MCP (повтор с другими аргументами — для стадии post). */
function mcpInvoker(port: HubPipelinePort, managed: PipelineServerView, serverName: string, toolName: string, callArgs: Record<string, unknown> | undefined, signal?: AbortSignal, onProgress?: (progress: CallProgress) => void) {
  const client = managed.client!
  const callTimeout = port.callTimeout(serverName)
  return async (overrideArgs?: Record<string, unknown>): Promise<unknown> => {
    signal?.throwIfAborted()
    if (managed.client !== client || managed.status !== "connected") throw new Error("Сервер переподключён; повторите вызов инструмента")
    port.inFlight(serverName, 1)
    try {
      // SDK отменяет запрос к серверу по таймауту; внешний Promise.race оставил бы работу идти.
      const chatId = browserPanelContext.getStore()?.chatId
      return await client.callTool({
        name: toolName,
        arguments: overrideArgs ?? callArgs ?? {},
        ...(managed.playwrightPanel && chatId ? { _meta: { "mcp-hub/chatId": chatId } } : {}),
      // ARCH7 §7.1 (этап 7.4): прогресс запрашивается (progressToken), только если
      // водитель его принимает (внешний клиент); отмена сигнала — SDK шлёт
      // downstream notifications/cancelled с причиной и игнорирует поздний ответ.
      }, undefined, { signal, timeout: callTimeout, maxTotalTimeout: callTimeout, ...(onProgress ? { onprogress: onProgress } : {}) })
    } finally {
      port.inFlight(serverName, -1)
    }
  }
}

export const executeStage: PipelineStage = {
  id: "execute",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = state.target!
    const args = state.args ?? {}
    const signal = state.request.signal
    switch (target.kind) {
      case "bash": return { result: await port.callBashTool(args, signal) }
      case "native": return { result: await port.callNativeTool(target.name, args) }
      case "batch": return { result: await port.callBatch(args, { external: state.request.external, ...(signal ? { signal } : {}) }) }
      case "delegate": return { result: await port.callDelegateTool(target.name, args) }
      case "search": return { result: await port.callSearchTools(state.args) }
      case "server": return executeServer(state, port)
      default: return NEXT
    }
  },
}
