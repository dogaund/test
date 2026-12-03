/**
 * ARCH7 §2.5 (этап 7.5): источники инструментов без stdio-процесса — часть
 * бывшего McpHubManager, подключаемая из server-lifecycle.ts.
 *
 * Здесь: cli-источник (ТЗ п.1.1a: декларативные команды, вызов без shell),
 * plugin-источник (ТЗ п.1.1b: модуль в процессе хаба), удалённый MCP по
 * HTTP/SSE (ТЗ этап 6) и панель Playwright через CDP (без отдельного браузера).
 * Общие для всех транспортов шаги (реестр, повторы, предохранитель) остаются в
 * server-lifecycle.ts и server-health.ts.
 */
import path from "node:path"
import fsPromises from "node:fs/promises"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { filterConsoleNoise } from "./result-cleanup"
import { findDisallowedOrigin, findDisallowedPath } from "./path-guard"
import { unwrapBrowseUrlsForGuard } from "./browse-proxy"
import { recordCliRun } from "./sources/server-metrics"
import { buildCliTools, CliValidationError, runCliTool, validateCliArgs } from "./sources/cli-source"
import { buildPluginTools, loadPlugin, type LoadedPlugin, type PluginContext } from "./sources/plugin-source"
import { buildRemoteTransport } from "./http-transport"
import { getHubHome } from "./cache-dir"
import { listAllTools } from "./list-all-tools"
import { PreExecutionError } from "./pre-execution-error"
import { withTimeout } from "./server-health"
import { CLOSE_TIMEOUT_MS, CONNECT_TIMEOUT_MS } from "./server-lifecycle"
import type { HubCore, ManagedServer } from "./hub-core"
import type { ToolInfo } from "./types"

export class HubSources {
  constructor(private readonly core: HubCore) {}

  /** Загруженные plugin-источники (ТЗ п.1.1b): ключ — имя сервера. */
  readonly loadedPlugins = new Map<string, LoadedPlugin>()

  /**
   * «Подключение» cli-источника (ТЗ п.1.1a): постоянного процесса нет, статус
   * connected присваивается сразу после валидации конфига. Инструменты строятся
   * из декларативных params и идут в общий пайплайн (оверрайды, токены, пресеты).
   */
  connectCliSource(name: string, managed: ManagedServer) {
    const tools = managed.state.config.tools ?? []
    if (tools.length === 0) {
      managed.state.status = "error"
      managed.state.lastError = "У cli-источника нет ни одного инструмента"
      managed.state.lastCheckedAt = Date.now()
      return
    }
    managed.state.status = "connected"
    managed.state.connectedAt = Date.now()
    managed.state.lastCheckedAt = Date.now()
    managed.state.lastError = null
    managed.state.retryCount = 0
    managed.state.tools = buildCliTools(tools)
    this.core.lifecycle.cachedToolServers.delete(name)
    this.core.directory.invalidateSchemaCache(name)
    this.core.directory.refreshSearchIndex()
    this.core.logger.info(name, `Источник cli готов: инструментов ${managed.state.tools.length} (процесс не поднимается)`)
  }

  /**
   * Загрузка plugin-источника (ТЗ п.1.1b): динамический import() с
   * cache-busting — правка кода + reconnect подхватывает изменения без
   * рестарта хаба. Ошибка загрузки изолируется в статус error ЭТОГО источника.
   */
  async connectPluginSource(name: string, managed: ManagedServer) {
    managed.state.status = "connecting"
    managed.state.lastError = null
    try {
      const old = this.loadedPlugins.get(name)
      if (old?.definition.dispose) {
        try {
          await old.definition.dispose()
        } catch {
          // dispose старой версии не должен мешать загрузке новой
        }
      }
      const plugin = await loadPlugin(managed.state.config.pluginPath ?? "")
      if (plugin.definition.init) await plugin.definition.init(this.buildPluginContext(name))
      this.loadedPlugins.set(name, plugin)
      managed.state.status = "connected"
      managed.state.connectedAt = Date.now()
      managed.state.lastCheckedAt = Date.now()
      managed.state.retryCount = 0
      managed.state.tools = buildPluginTools(plugin)
      this.core.lifecycle.cachedToolServers.delete(name)
      this.core.directory.invalidateSchemaCache(name)
      this.core.directory.refreshSearchIndex()
      this.core.logger.info(name, `Плагин загружен: инструментов ${managed.state.tools.length}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      managed.state.status = "error"
      managed.state.lastError = message
      managed.state.lastCheckedAt = Date.now()
      managed.state.tools = []
      this.core.directory.refreshSearchIndex()
      this.core.logger.error(name, `Плагин не загрузился: ${message}`)
    }
  }

  /** Стабильный контекст плагина (ТЗ п.1.1b): без доступа к manager. */
  buildPluginContext(name: string): PluginContext {
    return {
      projectDir: process.cwd(),
      hubDir: getHubHome(),
      log: (message: string) => this.core.logger.info(name, `[plugin] ${message}`),
      fetch: globalThis.fetch.bind(globalThis),
      readFile: async (filePath: string) => {
        const abs = path.resolve(filePath)
        const s = this.core.settings()
        const disallowed = findDisallowedPath({ path: abs }, s.allowedDirectories, s.dirsEnforced)
        if (disallowed) throw new Error(`Путь "${abs}" вне разрешённых директорий`)
        return fsPromises.readFile(abs, "utf-8")
      },
    }
  }

  async connectPlaywrightPanel(name: string, managed: ManagedServer) {
    await this.core.lifecycle.disconnectClient(managed)
    this.core.health.cancelMemoryProbe(name)
    managed.state.status = "connecting"
    managed.state.lastError = null
    const client = this.core.lifecycle.createMcpClient()
    try {
      const { createPanelTransport } = await import("./agent/playwright-panel")
      const transport = await createPanelTransport(managed.state.config.playwrightPanel!, (target) => {
        const args = unwrapBrowseUrlsForGuard({ url: target, path: /^https?:/i.test(target) ? undefined : target })
        const s = this.core.settings()
        const blockedPath = findDisallowedPath(args, s.allowedDirectories, s.dirsEnforced)
        const blockedOrigin = findDisallowedOrigin(args, s.allowedOrigins, s.originsEnforced)
        if (blockedPath || blockedOrigin) throw new Error(`Страница панели вне разрешённых директорий или сайтов: ${blockedPath ?? blockedOrigin}`)
      })
      await client.connect(transport)
      const result = await listAllTools(client, message => this.core.logger.warn(name, message))
      managed.client = client
      managed.state.tools = result.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
      managed.state.status = "connected"
      managed.state.connectedAt = Date.now()
      managed.state.lastCheckedAt = Date.now()
      managed.state.retryCount = 0
      managed.state.consecutiveFailures = 0
      this.core.lifecycle.cachedToolServers.delete(name)
      this.core.lifecycle.persistServerTools(name, managed.state.tools, managed.state.config)
      this.core.directory.invalidateSchemaCache(name)
      this.core.dedup.invalidateServer(name)
      this.core.screenshotDiff.invalidateServer(name)
      managed.downSinceConnect = false
      this.core.directory.refreshSearchIndex()
      this.core.health.markActivity(name)
      this.core.logger.info(name, "Playwright использует панель Coding Agent через CDP. Отдельный браузер и процесс MCP не запускаются.")
    } catch (error) {
      await client.close().catch(() => {})
      managed.state.status = "error"
      managed.state.lastError = error instanceof Error ? error.message : String(error)
      managed.state.tools = []
      this.core.directory.refreshSearchIndex()
      this.core.logger.error(name, managed.state.lastError)
    }
  }

  /**
   * Подключение удалённого MCP по HTTP/SSE (ТЗ этап 6): без spawn и замера
   * памяти (лейбл remote); circuit breaker и авто-реконнект — общие.
   */
  async connectRemoteServer(name: string, managed: ManagedServer) {
    await this.core.lifecycle.disconnectClient(managed)
    managed.state.status = "connecting"
    managed.state.lastError = null
    this.core.logger.info(name, `Подключение к удалённому MCP: ${managed.state.config.url ?? "(URL не задан)"}`)
    let client: Client | null = null
    try {
      const transport = buildRemoteTransport(managed.state.config)
      client = this.core.lifecycle.createMcpClient()
      client.onclose = () => {
        if (managed.state.status === "connected") {
          managed.state.status = "error"
          managed.state.lastError = "Соединение с удалённым MCP неожиданно закрылось"
          this.core.logger.error(name, "Соединение с удалённым MCP неожиданно закрылось")
          this.core.health.invalidateBaselines(name, "соединение закрылось")
          this.core.health.clearStabilityTimer(managed)
          managed.state.consecutiveFailures++
          this.core.health.scheduleRetry(name)
        }
      }
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, "Таймаут подключения (30с)")
      const toolsResult = await withTimeout(listAllTools(client, message => this.core.logger.warn(name, message)), CONNECT_TIMEOUT_MS, "Таймаут tools/list (30с)")
      managed.client = client
      managed.state.status = "connected"
      managed.state.connectedAt = Date.now()
      managed.state.lastCheckedAt = Date.now()
      managed.state.retryCount = 0
      this.core.health.markActivity(name)
      this.core.health.startStabilityTimer(name, managed)
      if (managed.downSinceConnect) {
        managed.state.autoRestarts++
        managed.downSinceConnect = false
      }
      managed.state.tools = toolsResult.tools.map(
        (t): ToolInfo => ({
          name: t.name,
          description: t.description,
          inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
        }),
      )
      this.core.lifecycle.cachedToolServers.delete(name)
      this.core.lifecycle.persistServerTools(name, managed.state.tools, managed.state.config)
      this.core.directory.invalidateSchemaCache(name)
      this.core.dedup.invalidateServer(name)
      this.core.screenshotDiff.invalidateServer(name)
      this.core.directory.refreshSearchIndex()
      this.core.logger.info(name, `Удалённый MCP подключён, инструментов: ${managed.state.tools.length}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      managed.state.status = "error"
      managed.state.lastError = message
      managed.state.lastCheckedAt = Date.now()
      managed.state.tools = []
      this.core.health.clearStabilityTimer(managed)
      managed.state.consecutiveFailures++
      this.core.directory.refreshSearchIndex()
      if (client) {
        client.onclose = undefined
        try {
          await withTimeout(client.close(), CLOSE_TIMEOUT_MS, "Таймаут закрытия клиента")
        } catch {
          // ignore close errors
        }
      }
      this.core.logger.error(name, `Не удалось подключиться к удалённому MCP: ${message}`)
      this.core.health.scheduleRetry(name)
    }
  }

  /**
   * Вызов cli-инструмента (ТЗ п.1.1a): валидация аргументов по схеме ДО
   * запуска; spawn без shell; таймаут с kill-tree; метрика времени выполнения.
   */
  async callCliTool(
    serverName: string,
    managed: ManagedServer,
    toolName: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ) {
    const toolConfig = (managed.state.config.tools ?? []).find((t) => t.name === toolName)
    // Д1: поиск инструмента — проверка ДО старта процесса; ничего не выполнялось,
    // действие не должно становиться «неопределённым» и блокировать запись.
    if (!toolConfig) throw new PreExecutionError(`Инструмент "${toolName}" не найден у cli-источника "${serverName}"`)
    let values: Record<string, string>
    try {
      values = validateCliArgs(toolConfig, args)
    } catch (err) {
      // Ошибка валидации — текст модели, процесс НЕ стартует (ТЗ п.1.1a).
      if (err instanceof CliValidationError) {
        this.core.logger.warn(serverName, `${toolName}: аргументы отклонены валидацией — ${err.message}`)
        return { content: [{ type: "text", text: `Ошибка валидации: ${err.message}` }], isError: true }
      }
      throw err
    }
    this.core.logger.info(serverName, `Вызов cli-инструмента: ${toolName}`)
    const result = await runCliTool(toolConfig, values, signal)
    recordCliRun(serverName, result.durationMs, result.ok)
    // Аудит c22 (P2-3): вывод cli-инструмента — тот же «сырой вывод команды»,
    // что и у консоли хаба: прогоняем через единый bash-filter (прогресс-бары
    // и шумные логи больше не попадают в контекст без фильтрации).
    let outputText = result.output
    if (this.core.settings().noiseFilter && outputText.trim()) {
      const filtered = filterConsoleNoise(outputText)
      if (filtered !== outputText) this.core.usageStats.recordRule("noiseFilter", outputText.length, filtered.length)
      outputText = filtered
    }
    const text =
      outputText.trim() === ""
        ? result.ok
          ? "(команда завершилась без вывода)"
          : `Команда завершилась с ошибкой (код ${result.exitCode ?? "—"})${result.timedOut ? " по таймауту" : ""}`
        : outputText + (result.truncated ? "\n[вывод обрезан по лимиту]" : "")
    const chars = text.length
    this.core.usageStats.record(serverName, toolName, { rawChars: chars, sentChars: chars })
    return { content: [{ type: "text", text }], isError: !result.ok }
  }

  /**
   * Вызов инструмента плагина (ТЗ п.1.1b): execute(args, ctx) в процессе хаба;
   * любое исключение изолируется в isError-результат, хаб не падает.
   */
  async callPluginTool(serverName: string, toolName: string, args: Record<string, unknown> | undefined, signal?: AbortSignal) {
    const plugin = this.loadedPlugins.get(serverName)
    // Д1: lookup плагина/инструмента — до execute, ошибка предисполнительная.
    if (!plugin) throw new PreExecutionError(`Плагин "${serverName}" не загружен`)
    const tool = plugin.definition.tools.find((t) => t.name === toolName)
    if (!tool) throw new PreExecutionError(`Инструмент "${toolName}" не найден у плагина "${serverName}"`)
    this.core.logger.info(serverName, `Вызов инструмента плагина: ${toolName}`)
    try {
      const result = await withTimeout(
        Promise.resolve(tool.execute(args ?? {}, { ...this.buildPluginContext(serverName), signal })),
        this.core.lifecycle.getEffectiveCallTimeout(serverName),
        "Таймаут выполнения инструмента плагина",
      )
      // Плагин может вернуть готовый MCP-результат или произвольное значение.
      if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
        return result
      }
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2)
      return { content: [{ type: "text", text: text ?? "(пусто)" }] }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.core.logger.warn(serverName, `${toolName}: ошибка выполнения плагина — ${message}`)
      return { content: [{ type: "text", text: `Ошибка плагина: ${message}` }], isError: true }
    }
  }

  /** Выгрузка плагина при удалении сервера: dispose не должен мешать удалению. */
  async unloadPlugin(name: string): Promise<void> {
    const plugin = this.loadedPlugins.get(name)
    if (plugin?.definition.dispose) {
      try {
        await plugin.definition.dispose()
      } catch {
        // dispose не должен мешать удалению
      }
    }
    this.loadedPlugins.delete(name)
  }
}
