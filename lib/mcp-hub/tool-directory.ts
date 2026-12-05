/**
 * ARCH7 §2.5 (этап 7.5): каталог инструментов хаба — часть бывшего McpHubManager.
 *
 * Здесь: агрегирование инструментов серверов (галочки, оверрайды описаний,
 * компактные схемы, алиасы префиксов), выдача tools/list (все / гибрид / ленивая
 * выдача агента), ревизия списка, каскадный поиск search_tools (L0 → L1 → L2) и
 * каталог отложенных групп для промпта агента. Этап 7.6 (§4.2): выдача агенту —
 * ядро инструментов (tool-core-set.ts: TOOL_OVERLAPS, условная часть, пороговый
 * lazy-tools); внешний tools/list прежний (§2.3).
 *
 * Настроек модуль не копирует: режимы, галочки и алиасы читаются из снимка
 * порта; производные кэши (компактные схемы, классификатор, ревизия, настройки
 * каскада) ключуются значениями снимка.
 */
import { matchCodeIndexTools } from "./code-index-match"
import { createHash } from "node:crypto"
import { buildAliasMaps, type AliasMaps } from "./aliases"
import { writeToolSettings } from "./config"
import { ToolClassifier } from "./tool-classes"
import { type AggregatedTool, buildMetaTools, formatSearchResults, isHybridCoreTool, type ExposedTool } from "./meta-tools"
import { CODE_INDEX_GROUP, buildAgentCoreSet, codeIndexDeferredTool, formatDeferredGroups, type CoreSet } from "./tool-core-set"
import { ToolSearchEngine } from "./search/tool-search"
import { buildBatchCallTool } from "./batch-call"
import { AGENT_ONLY_NATIVE_TOOLS, buildNativeTools, CODE_INDEX_TOOL_NAMES } from "./native-tools"
import { resolveSystemToolEnabled, SYSTEM_SERVER_NAME } from "./system-tools"
import { buildBashTool } from "./bash-tool"
import { buildDelegateTools } from "./delegate/meta"
import { compactDescription, compactSchema, curatedDescription, minimalSchema } from "./presets"
import { estimateToolTokens } from "./tokens"
import { deleteToolOverride, readToolOverrides, writeToolOverride } from "./sources/tool-overrides"
import { consumerProfileOf } from "./pipeline/profile"
import { browserPanelContext } from "./agent/browser-panel-context"
import type { HubCore } from "./hub-core"
import type { HubSettingsSnapshot } from "./settings-port"
import type { ToolOverride, ToolSettings } from "./types"
import { experimentAgentTools } from "./experiment-tools"

/** Ревизия выдачи tools/list: стабильный хэш имён, описаний и схем (ТЗ доп. п.3). */
function toolsRevisionOf(tools: ExposedTool[]): string {
  const material = tools
    .map((t) => `${t.name}\u0000${t.description ?? ""}\u0000${JSON.stringify(t.inputSchema)}`)
    .join("\u0001")
  return createHash("sha1").update(material).digest("hex").slice(0, 12)
}

export class ToolDirectory {
  /** Каскадный поиск и семантическая модель (search/tool-search.ts). */
  readonly search: ToolSearchEngine

  constructor(private readonly core: HubCore) {
    this.search = new ToolSearchEngine({
      logger: core.logger,
      usageStats: core.usageStats,
      aliasResolver: (tool) => this.toolNameAliases(tool),
      // Модель могла загрузиться ПОСЛЕ подключения серверов — догреваем кэш.
      onModelReady: () => this.refreshSearchIndex(),
    })
  }

  /** Оверрайды описаний/скрытия инструментов (ТЗ п.1.2, .mcp-hub/tool-overrides.json). */
  private toolOverrides: Record<string, Record<string, ToolOverride>> = {}
  /** Collision-free short prefixes for tool names (rebuilt when the server set changes). */
  private aliasMaps: AliasMaps = { toAlias: new Map(), toServer: new Map() }
  /** Cache of compacted input schemas, keyed by "<server>__<tool>" (invalidated on reconnect). */
  private compactSchemaCache = new Map<string, Record<string, unknown>>()
  /** Режим схем, для которого заполнен compactSchemaCache (ключ кэша по снимку). */
  private schemaCacheMode: string | null = null
  /**
   * Мемоизация токен-оценок тулов для снимка дашборда: пересчёт только при смене
   * prefix, эффективного описания или ССЫЛКИ на эффективную схему.
   */
  private tokenEstimateCache = new Map<string, { prefix: string; description: string; schema: Record<string, unknown>; tokens: number }>()
  /** Ревизия tools/list и ключ настроек выдачи, по которым она посчитана. */
  private toolsRevisionCache: { key: string; revision: string } | null = null
  /** Классификатор инструментов и ключ паттернов observationTools, из которых он собран. */
  private classifierMemo: { key: string; classifier: ToolClassifier } = { key: "null", classifier: new ToolClassifier() }
  /**
   * Топ-3 канонических имён последней выдачи search_tools — для метрики
   * «промах» (модель вызвала через call_tool тул, которого не было в топ-3).
   */
  private lastSearchTop3: Set<string> | null = null

  /**
   * Классификатор инструментов (dedup/console/screenshot — ТЗ п.8) по паттернам
   * из снимка; пересобирается только при смене паттернов.
   */
  classifier(s: HubSettingsSnapshot = this.core.settings()): ToolClassifier {
    const key = JSON.stringify(s.observationTools ?? null)
    if (this.classifierMemo.key !== key) this.classifierMemo = { key, classifier: new ToolClassifier(s.observationTools) }
    return this.classifierMemo.classifier
  }

  /** Алиасы имён серверов пересобираются при смене состава серверов. */
  rebuildAliases(names: string[]): void {
    this.aliasMaps = buildAliasMaps(names)
  }

  /** Оверрайды живут в отдельном файле (ТЗ п.1.2): старт, перезагрузка, сброс. */
  reloadToolOverrides(): void {
    this.toolOverrides = readToolOverrides()
  }

  /** Сброс компактных схем и токен-оценок (смена режима, перезагрузка, сброс настроек). */
  resetSchemaCaches(): void {
    this.compactSchemaCache.clear()
    this.tokenEstimateCache.clear()
  }

  /** Оверрайд инструмента (снимок дашборда). */
  toolOverride(server: string, tool: string): ToolOverride | undefined {
    return this.toolOverrides[server]?.[tool]
  }

  /** Метрика «промах поиска»: после search_tools модель вызвала тул вне топ-3 выдачи. */
  noteCallToolTarget(innerName: string): void {
    if (!this.lastSearchTop3) return
    if (innerName.includes("__") && !this.lastSearchTop3.has(this.canonicalToolName(innerName))) {
      this.core.usageStats.recordSearchMiss()
      this.core.logger.warn(null, `Промах поиска: вызван ${innerName}, которого не было в топ-3 последней выдачи search_tools`)
    }
    this.lastSearchTop3 = null
  }

  /** Is the tool exposed on the hub endpoint given current per-server settings? */
  isToolEnabled(server: string, tool: string, s: HubSettingsSnapshot = this.core.settings()): boolean {
    // Скрытие оверрайдом (ТЗ п.1.2) сильнее галочек enabledTools/disabledTools
    // и действует на все типы источников, включая SYSTEM.
    if (this.toolOverrides[server]?.[tool]?.hidden === true) return false
    const settings = s.toolSettings[server]
    // SYSTEM — виртуальный сервер встроенных инструментов. У него свои дефолты
    // (call_tool выключен), поэтому «настроек нет» здесь не значит «включено».
    if (server === SYSTEM_SERVER_NAME) return resolveSystemToolEnabled(tool, settings)
    if (!settings) return true
    if (Array.isArray(settings.enabledTools)) return settings.enabledTools.includes(tool)
    if (settings.disabledTools?.includes(tool)) return false
    return true
  }

  /**
   * The description the AI model will actually see for a tool:
   * override-файл (ТЗ п.1.2) > manual override (settings) > compact one-liner
   * (in compact mode) > original. Оверрайд применяется ДО compact-режима:
   * пользовательский текст побеждает и не сжимается.
   */
  getEffectiveDescription(server: string, tool: string, original?: string, s: HubSettingsSnapshot = this.core.settings()): string {
    const fileOverride = this.toolOverrides[server]?.[tool]?.description
    if (fileOverride !== undefined && fileOverride.trim() !== "") return fileOverride
    const override = s.toolSettings[server]?.descriptions?.[tool]
    if (override !== undefined && override.trim() !== "") return override
    if (s.descriptionMode === "compact") return compactDescription(server, tool, original)
    return original ?? ""
  }

  /**
   * Описание для агента (ТЗ(12) 1.1): оверрайд-файл > ручной оверрайд >
   * кураторское > заводское без изменений. Не зависит от режима экономии.
   *
   * ТЗ-5 (запрос владельца + эксперимент agent-compact-tools): в гибриде
   * lazy-tools агент получает те же СОКРАЩЁННЫЕ описания, что и внешний
   * /api/mcp — кураторские однострочники/первое предложение вместо многострочных
   * заводских текстов. Полные описания по-прежнему доступны через search_tools
   * (detail-выдача не сжимается), оверрайды владельца не сжимаются никогда.
   */
  getAgentDescription(server: string, tool: string, original?: string, s: HubSettingsSnapshot = this.core.settings(), compactAgent = this.core.experiment("agent-compact-tools")): string {
    const fileOverride = this.toolOverrides[server]?.[tool]?.description
    if (fileOverride !== undefined && fileOverride.trim() !== "") return fileOverride
    const override = s.toolSettings[server]?.descriptions?.[tool]
    if (override !== undefined && override.trim() !== "") return override
    if (compactAgent) return compactDescription(server, tool, original)
    return curatedDescription(server, tool) ?? original ?? ""
  }

  /** Оверрайды инструментов сервера (для API панели 3.3). */
  getToolOverrides(server: string): Record<string, ToolOverride> {
    return this.toolOverrides[server] ?? {}
  }

  /**
   * Сохраняет оверрайд описания/скрытия инструмента (ТЗ п.1.2) и немедленно
   * применяет его к выдаче модели (инвалидация ревизии tools/list + индекс поиска).
   */
  setToolOverride(
    server: string,
    tool: string,
    patch: { description?: string | null; hidden?: boolean; originalDescription?: string },
  ): void {
    this.toolOverrides = writeToolOverride(server, tool, patch)
    this.invalidateSchemaCache(server)
    this.refreshSearchIndex()
    this.core.logger.info(server, `Оверрайд инструмента ${tool} обновлён (${patch.hidden ? "скрыт" : "описание"})`)
  }

  /** Сбрасывает оверрайд инструмента к оригиналу (ТЗ п.1.2). */
  resetToolOverride(server: string, tool: string): void {
    this.toolOverrides = deleteToolOverride(server, tool)
    this.invalidateSchemaCache(server)
    this.refreshSearchIndex()
    this.core.logger.info(server, `Оверрайд инструмента ${tool} сброшен к оригиналу`)
  }

  /**
   * The input schema the AI model will actually see: compacted (noise keys
   * dropped, param descriptions shrunk) in compact mode, original otherwise.
   * Compaction is memoized per tool because tools/list is requested often.
   */
  getEffectiveSchema(server: string, tool: string, original: Record<string, unknown>, s: HubSettingsSnapshot = this.core.settings()): Record<string, unknown> {
    if (s.schemaMode === "full") return original
    // Кэш хранит результат для конкретного режима — при смене режима он сбрасывается
    // (ARCH7 7.5: ключ кэша — режим из снимка, а не зеркало setSchemaMode).
    if (this.schemaCacheMode !== s.schemaMode) {
      this.resetSchemaCaches()
      this.schemaCacheMode = s.schemaMode
    }
    const key = `${server}__${tool}`
    const cached = this.compactSchemaCache.get(key)
    if (cached) return cached
    // minimal = required-only поверх compact (ТЗ п.5); compact = только компактизация.
    const built = s.schemaMode === "minimal" ? minimalSchema(original) : compactSchema(original)
    this.compactSchemaCache.set(key, built)
    return built
  }

  /**
   * Полная (компактная, но со ВСЕМИ параметрами) схема инструмента — для
   * detail-выдачи search_tools (ТЗ п.5). Не зависит от текущего schemaMode:
   * даже в minimal-режиме поиск отдаёт полный набор параметров по запросу.
   */
  getDetailSchema(original: Record<string, unknown>): Record<string, unknown> {
    // ТЗ-3 (A.1): агентский контур получает ПОЛНУЮ неискажённую схему — модель
    // должна видеть точные вложенные поля (edits: [{ oldText, newText }] и
    // т.п.). compactSchema остаётся только для внешнего /api/mcp.
    // c14 (аудит c13, дефект 1): воркеры — тоже «внешний» потребитель: их
    // whitelist узок, и полные схемы только расходуют окно задачи.
    if (consumerProfileOf(browserPanelContext.getStore()).schemas === "full") return original
    return compactSchema(original)
  }

  invalidateSchemaCache(server: string) {
    const prefix = `${server}__`
    for (const key of this.compactSchemaCache.keys()) {
      if (key.startsWith(prefix)) this.compactSchemaCache.delete(key)
    }
    // Токен-оценки ссылаются на схемы этого сервера — чистим вместе,
    // иначе записи удалённых/переподключённых серверов копятся в Map.
    for (const key of this.tokenEstimateCache.keys()) {
      if (key.startsWith(prefix)) this.tokenEstimateCache.delete(key)
    }
  }

  /**
   * Токен-оценка одного тула с мемоизацией (ТЗ). Пересчитывает
   * estimateToolTokens только когда изменились prefix, эффективное описание
   * или ссылка на эффективную схему; иначе отдаёт закэшированное значение.
   */
  estimateToolTokensCached(
    server: string,
    tool: string,
    prefix: string,
    description: string,
    schema: Record<string, unknown>,
  ): number {
    const key = `${server}__${tool}`
    const cached = this.tokenEstimateCache.get(key)
    if (cached && cached.prefix === prefix && cached.description === description && cached.schema === schema) {
      return cached.tokens
    }
    const tokens = estimateToolTokens(`${prefix}__${tool}`, description, schema)
    this.tokenEstimateCache.set(key, { prefix, description, schema, tokens })
    return tokens
  }

  /** The prefix the model sees in tool names: short alias when enabled, full server name otherwise. */
  getEffectivePrefix(server: string, s: HubSettingsSnapshot = this.core.settings()): string {
    if (!s.serverAliases) return server
    return this.aliasMaps.toAlias.get(server) ?? server
  }

  /** Resolves a tool-name prefix (alias OR full name — both always accepted) to the server name. */
  resolvePrefix(prefix: string): string {
    if (this.core.servers.has(prefix)) return prefix
    return this.aliasMaps.toServer.get(prefix) ?? prefix
  }

  /**
   * Aggregated tool list with `<prefix>__<tool>` names, where the prefix is
   * the short server alias (fs, cdt, …) when aliases are enabled.
   * Applies per-server tool allowlists, description overrides AND schema
   * compaction — this is exactly what the /api/mcp endpoint exposes to the model.
   */
  getAggregatedTools(economy = true, forAgent = false, s: HubSettingsSnapshot = this.core.settings()): AggregatedTool[] {
    const result: AggregatedTool[] = []
    const compactAgent = forAgent && this.core.experiment("agent-compact-tools")
    for (const managed of this.core.servers.values()) {
      if (!this.core.lifecycle.isServerExposed(managed, s)) continue
      const name = managed.state.name
      const prefix = this.getEffectivePrefix(name, s)
      for (const tool of managed.state.tools) {
        if (!this.isToolEnabled(name, tool.name, s)) continue
        result.push({
          ...tool,
          description: forAgent
            ? this.getAgentDescription(name, tool.name, tool.description, s, compactAgent)
            : economy ? this.getEffectiveDescription(name, tool.name, tool.description, s) : tool.description,
          // ТЗ-5 (agent-compact-tools): схемы агентского контура сжимаются тем же
          // compactSchema, что и внешние (шум-ключи прочь, описания параметров —
          // одна строка). Точный набор параметров остаётся в search_tools detail.
          inputSchema: forAgent
            ? compactAgent ? this.getEffectiveSchema(name, tool.name, tool.inputSchema, s) : tool.inputSchema
            : economy ? this.getEffectiveSchema(name, tool.name, tool.inputSchema, s) : tool.inputSchema,
          server: name,
          prefixedName: `${prefix}__${tool.name}`,
        })
      }
    }
    // Правка 6 ревью tz13-c3: стабильный порядок схем. Map серверов хранит
    // порядок вставки, и переподключившийся сервер оказывался в конце — весь
    // массив схем сдвигался и сбрасывал кэш префикса у провайдера (ровно такую
    // ошибку Codex чинил отдельным PR). Сортировка по имени делает выдачу
    // независимой от момента (пере)подключения.
    result.sort((a, b) => (a.prefixedName < b.prefixedName ? -1 : a.prefixedName > b.prefixedName ? 1 : 0))
    return result
  }

  /**
   * Альтернативные имена тула для L0 каскада: имя с коротким алиасом сервера
   * (fs__read_file) И с полным именем сервера (filesystem__read_file) — оба
   * всегда принимается вызовами, значит оба должны находиться точным поиском.
   */
  toolNameAliases(tool: AggregatedTool): string[] {
    const sep = tool.prefixedName.indexOf("__")
    const bare = sep === -1 ? tool.prefixedName : tool.prefixedName.slice(sep + 2)
    const names = [tool.prefixedName, `${tool.server}__${bare}`]
    return [...new Set(names)]
  }

  /** Канонизирует префикс имени тула (алиас → полное имя сервера) для сравнения. */
  canonicalToolName(prefixedName: string): string {
    const sep = prefixedName.indexOf("__")
    if (sep === -1) return prefixedName
    return `${this.resolvePrefix(prefixedName.slice(0, sep))}__${prefixedName.slice(sep + 2)}`
  }

  /**
   * Перестраивает индекс каскада по актуальному набору тулов и прогревает
   * семантический кэш В ФОНЕ. Вызывается на каждое изменение корпуса:
   * (ре)коннект/отключение сервера, смена аллоулистов, режима описаний,
   * алиасов, пресета. Любое обновление корпуса = потенциальное изменение tools/list.
   */
  refreshSearchIndex(): void {
    const s = this.core.settings()
    this.invalidateToolsRevision()
    this.search.reindex(this.getAggregatedTools(true, false, s), s.search)
  }

  /**
   * Реакция на новые настройки каскадного поиска (ТЗ п.5; запись — writeSearchSettings
   * в маршруте настроек). `wasSemanticEnabled` — значение до записи.
   */
  searchSettingsChanged(wasSemanticEnabled: boolean, s: HubSettingsSnapshot): void {
    this.search.settingsChanged(wasSemanticEnabled, s.search, () => this.core.settings().search)
    // Обратный переход (галочку поставили) отрабатывает refreshSearchIndex():
    // он вызывает preload() и прогревает кэш описаний.
    this.refreshSearchIndex()
    this.core.logger.info(
      null,
      `Настройки поиска обновлены: семантика ${s.search.semanticEnabled ? "вкл" : "выкл"}, хранение модели на диске ${s.search.semanticKeepModelOnDisk ? "вкл" : "выкл"}, порог L1 ${s.search.lexicalConfidenceThreshold}, веса ${s.search.hybridWeights.lexical}/${s.search.hybridWeights.vector}`,
    )
  }

  /** Updates per-server tool settings (allowlist + description overrides) and persists them. */
  setToolSettings(server: string, settings: ToolSettings | null): void {
    // SYSTEM — виртуальный сервер: процесса за ним нет, а галочки настоящие.
    if (server !== SYSTEM_SERVER_NAME && !this.core.servers.has(server)) {
      throw new Error(`Сервер "${server}" не найден`)
    }
    // Маркер пресета «custom» пишет writeToolSettings: снимок увидит его сразу.
    writeToolSettings(server, settings)
    const s = this.core.settings()
    // Аллоулисты и оверрайды описаний меняют индексируемый корпус поиска
    this.refreshSearchIndex()
    // Гибридный режим держится на паре search_tools → call_tool: найденный
    // инструмент вызывается только через call_tool. Со снятой галочкой модель
    // увидит поиск, но вызвать найденное будет нечем — говорим об этом сразу.
    if (
      server === SYSTEM_SERVER_NAME &&
      s.toolExposureMode === "hybrid" &&
      !this.isToolEnabled(SYSTEM_SERVER_NAME, "call_tool", s)
    ) {
      this.core.logger.warn(
        null,
        "call_tool выключен при гибридном режиме выдачи: search_tools найдёт инструмент, но вызвать его будет нечем",
      )
    }
    const count = settings?.enabledTools ? settings.enabledTools.length : "все"
    this.core.logger.info(server, `Обновлены настройки инструментов (включено: ${count})`)
  }

  /**
   * Каталог отложенных групп для системного промпта Coding Agent (ARCH7 §3.2,
   * этап 7.6): имена групп с числом инструментов и примерами — не имена всех
   * отложенных. `servers` — фильтр проекта (toolServers). null — отложенных нет.
   */
  getAgentToolCatalog(servers?: string[]): string | null {
    const s = this.core.settings()
    if (!this.core.experiment("lazy-tools") && !this.core.experiment("lazy-code-index")) return null
    return formatDeferredGroups(this.agentCoreSet(servers, s).deferred)
  }

  /** Проверка срабатывания X2/X18: сторонние схемы отложены порогом, схемы индекса отложены. */
  agentToolDeferrals(servers?: string[]): { thresholdDeferred: boolean; thirdPartyTokens: number; codeIndexDeferred: number } {
    const set = this.agentCoreSet(servers, this.core.settings())
    return { thresholdDeferred: set.thresholdDeferred, thirdPartyTokens: set.thirdPartyTokens, codeIndexDeferred: set.deferred.get(CODE_INDEX_GROUP)?.length ?? 0 }
  }

  /** Набор инструментов агента (чат, воркер) — ядро §4.2 (tool-core-set.ts). */
  getAgentTools(servers?: string[], s: HubSettingsSnapshot = this.core.settings()): ExposedTool[] {
    return this.agentCoreSet(servers, s).tools
  }

  private agentCoreSet(servers: string[] | undefined, s: HubSettingsSnapshot): CoreSet {
    return buildAgentCoreSet({
      aggregated: this.filterServers(this.getAggregatedTools(false, true, s), servers),
      native: this.nativeTools(s, true),
      prefixOf: server => this.getEffectivePrefix(server, s),
      lazy: this.core.experiment("lazy-tools"),
      threshold: this.core.experiment("lazy-threshold"),
      lazyCodeIndex: this.core.experiment("lazy-code-index"),
      playwrightPanel: Object.values(s.config.mcpServers).some(server => !!server.playwrightPanel),
      estimate: tool => this.estimateToolTokensCached(tool.server, tool.name, this.getEffectivePrefix(tool.server, s), tool.description ?? "", tool.inputSchema),
      metaEnabled: name => this.isToolEnabled(SYSTEM_SERVER_NAME, name, s),
    })
  }

  /** Фильтр серверов проекта по эффективному префиксу (ТЗ-3 B10). */
  private filterServers(aggregated: AggregatedTool[], servers?: string[]): AggregatedTool[] {
    if (!servers || !servers.length) return aggregated
    return aggregated.filter((t) => {
      const i = t.prefixedName.lastIndexOf("__")
      return i <= 0 || servers.includes(t.prefixedName.slice(0, i))
    })
  }

  getExposedTools(economy = true, forAgent = false, lazy = false, servers?: string[], s: HubSettingsSnapshot = this.core.settings()): ExposedTool[] {
    if (forAgent) economy = false
    // ARCH7 7.6 (§4.2): агенту с lazy-tools — ядро инструментов (как getAgentTools).
    if (forAgent && lazy) return this.getAgentTools(servers, s)
    // ТЗ-3 (B10, дефект D-09): фильтр серверов проекта (project.settings.
    // toolServers) — тем же правилом эффективного префикса, что и у агента.
    const aggregated = this.filterServers(this.getAggregatedTools(economy, forAgent, s), servers)
    const native = this.nativeTools(s, forAgent)
    if (!economy || s.toolExposureMode !== "hybrid") {
      return [
        ...native,
        ...aggregated.map((t) => ({
          name: t.prefixedName,
          serverId: t.server,
          description: t.description ?? "",
          inputSchema: t.inputSchema,
        })),
      ]
    }

    return this.hybridSet(aggregated, native, s)
  }

  /** Встроенные инструменты хаба хода (галочки SYSTEM, консоль, делегирование); code_symbol — только агенту. */
  private nativeTools(s: HubSettingsSnapshot, forAgent: boolean): ExposedTool[] {
    // Hub-native tools (content grep + line-range read + batch pipelining)
    // are always exposed: they replace the most expensive interaction
    // patterns (whole-file reads, evaluate_script dumps, one-turn-per-step
    // dependent chains) in BOTH exposure modes.
    // hub__delegate/hub__task_status публикуются только когда есть хотя бы один
    // включённый провайдер-воркер с ключом — иначе оркестратору незачем видеть
    // инструмент, который вернёт no_provider. Дополнительно: если LLM-воркеры
    // отключены для внешних подключений, инструменты делегирования не выводятся
    // во внешний tools/list вовсе (getExposedTools — это внешняя выдача /api/mcp).
    // Выключенные пулы — тоже причина не публиковать: исполнять задачу некому,
    // а инструмент в списке заставлял бы модель тратить ход на вызов, который
    // вернёт отказ. Через MCP/API это выглядит как обычный набор инструментов
    // без делегирования; Coding Agent вместо этого просит включить пул.
    const delegateProviders = this.core.delegation.service?.listProvidersPublic() ?? []
    const availableDelegate = delegateProviders.filter((p) => p.enabled && p.keyPresent)
    const poolsEnabled = this.core.delegation.service?.hasEnabledPool() ?? false
    const delegateTools =
      s.delegateExternalEnabled && availableDelegate.length > 0 && poolsEnabled
        ? buildDelegateTools(availableDelegate.map((p) => p.id))
        : []
    // run_command публикуется ТОЛЬКО при включённой галочке консоли. Пока она снята,
    // модель не видит инструмента вовсе — то есть про доступ к оболочке даже не узнаёт.
    const bashTools = s.bashEnabled ? [buildBashTool()] : []
    // Встроенные инструменты хаба публикуются по галочкам SYSTEM: снятая галочка
    // убирает инструмент из выдачи целиком, как у обычного сервера. Инструменты
    // кодового индекса дополнительно гасятся главной галочкой codeIndex.enabled.
    const codeIndexEnabled = s.codeIndex.enabled
    // phase_checkpoint заморожен до живого A/B X9 (ARCH7 7.1): только под методикой.
    const phaseCheckpoint = this.core.experiment("phase-checkpoint")
    const systemNative = buildNativeTools().filter((t) => this.isToolEnabled(SYSTEM_SERVER_NAME, t.name, s) && (codeIndexEnabled || !CODE_INDEX_TOOL_NAMES.has(t.name))
      && (phaseCheckpoint || t.name !== "phase_checkpoint"))
    const tools = [...systemNative.filter(t => forAgent || !AGENT_ONLY_NATIVE_TOOLS.has(t.name)), buildBatchCallTool(), ...bashTools, ...delegateTools]
    // ARCH7 7.6b: X4 (run_script) и X10 (grep_files mode "ast") — только агенту и только под методиками.
    return forAgent ? experimentAgentTools(tools, { scriptTools: this.core.experiment("script-tools"), structuralGrep: this.core.experiment("structural-grep") }) : tools
  }

  /** Гибридная выдача: meta-tools (search_tools/call_tool со счётчиками скрытых) + нативные + ядро. */
  private hybridSet(aggregated: AggregatedTool[], native: ExposedTool[], s: HubSettingsSnapshot): ExposedTool[] {
    const direct = aggregated.filter((t) => isHybridCoreTool(t.server, this.getEffectivePrefix(t.server, s), t.name))
    const directNames = new Set(direct.map((t) => t.prefixedName))
    const hiddenBy = new Map<string, number>()
    for (const t of aggregated) {
      if (!directNames.has(t.prefixedName)) {
        hiddenBy.set(t.server, (hiddenBy.get(t.server) ?? 0) + 1)
      }
    }
    const meta = buildMetaTools(
      [...hiddenBy.entries()].map(([server, hiddenCount]) => ({
        server: this.getEffectivePrefix(server, s),
        hiddenCount,
      })),
    ).filter((t) => this.isToolEnabled(SYSTEM_SERVER_NAME, t.name, s))
    return [
      ...meta,
      ...native,
      ...direct.map((t) => ({
        name: t.prefixedName,
        description: t.description ?? "",
        inputSchema: t.inputSchema,
      })),
    ]
  }

  /**
   * ТЗ-3 (B10): разрешён ли инструмент в текущем контексте вызова. Список
   * allowedServers (project.settings.toolServers) из browserPanelContext:
   * undefined/[] — все серверы разрешены; иначе префикс до "__" обязан входить
   * в список. Встроенные инструменты без "__" (run_command, grep_files, meta)
   * и префикс hub__ сервером MCP не режутся.
   */
  isToolAllowedInContext(prefixedName: string): boolean {
    const allowed = browserPanelContext.getStore()?.allowedServers
    if (!allowed || !allowed.length) return true
    const i = prefixedName.lastIndexOf("__")
    if (i <= 0) return true
    const prefix = prefixedName.slice(0, i)
    if (prefix === "hub") return true
    return allowed.includes(prefix) || allowed.includes(this.resolvePrefix(prefix))
  }

  /**
   * Ревизия набора экспонируемых инструментов (ТЗ доп. п.3). Стабильный хэш
   * от имён + описаний + схем tools/list. Меняется только при реальном
   * изменении выдачи, поэтому клиент может использовать её как ETag: если у него
   * уже есть список этой ревизии — не перезапрашивать (listChanged capability),
   * а хаб — отдать сокращённую версию без длинных описаний.
   */
  getToolsRevision(s: HubSettingsSnapshot = this.core.settings()): string {
    // ARCH7 7.5: кэш ключуется настройками выдачи из снимка — смена любой из них
    // (в т.ч. галочки консоли или правка файла настроек вне UI) пересчитывает ревизию.
    const key = this.exposureKey(s)
    if (this.toolsRevisionCache?.key === key) return this.toolsRevisionCache.revision
    const revision = toolsRevisionOf(this.getExposedTools(true, false, false, undefined, s))
    this.toolsRevisionCache = { key, revision }
    return revision
  }

  /** Настройки, от которых зависит состав и текст внешнего tools/list. */
  private exposureKey(s: HubSettingsSnapshot): string {
    return JSON.stringify([s.bashEnabled, s.delegateExternalEnabled, s.toolExposureMode, s.schemaMode, s.descriptionMode,
      s.serverAliases, s.lazyStart, s.codeIndex.enabled, this.core.experiment("phase-checkpoint"), s.toolSettings])
  }

  /** Сбрасывает кэш ревизии tools/list — вызывать при любом изменении выдачи инструментов. */
  invalidateToolsRevision(): void {
    this.toolsRevisionCache = null
  }

  /**
   * tools/list с учётом ревизии, известной клиенту (ТЗ доп. п.3). Возвращает
   * текущую ревизию и, если клиент уже видел ЭТУ ЖЕ ревизию (knownRevision
   * совпал) и включена экономия — «сокращённый» список: имена + схемы без
   * длинных описаний (клиент их уже закэшировал). Иначе — полный список.
   * `unchanged` сообщает роуту, что состав не менялся (можно не пушить listChanged).
   */
  listToolsForClient(knownRevision?: string | null, servers?: string[]): {
    tools: ExposedTool[]
    revision: string
    unchanged: boolean
    shortened: boolean
  } {
    // ARCH7 §2.3 (этап 7.4): токен и проект ограничивают серверы — ревизия
    // считается по той выдаче, которую видит этот клиент.
    const s = this.core.settings()
    const tools = servers?.length ? this.getExposedTools(true, false, false, servers, s) : this.getExposedTools(true, false, false, undefined, s)
    const revision = servers?.length ? toolsRevisionOf(tools) : this.getToolsRevision(s)
    const unchanged = !!knownRevision && knownRevision === revision
    if (unchanged && s.toolListShortenUnchanged) {
      const shortenedTools = tools.map((t) => ({
        name: t.name,
        // Описание клиент уже получал в этой ревизии — не тратим на него токены.
        description: "",
        inputSchema: t.inputSchema,
      }))
      this.core.logger.info(
        null,
        `tools/list: ревизия ${revision} не изменилась — отдан сокращённый список (${tools.length} тулов без описаний)`,
      )
      return { tools: shortenedTools, revision, unchanged: true, shortened: true }
    }
    return { tools, revision, unchanged, shortened: false }
  }

  /** X18: инструменты индекса, отложенные методикой lazy-code-index в этом ходе (пусто — методика выкл). */
  private deferredCodeIndexTools(s: HubSettingsSnapshot): AggregatedTool[] {
    if (!this.core.experiment("lazy-code-index")) return []
    return this.nativeTools(s, true).filter(t => CODE_INDEX_TOOL_NAMES.has(t.name)).map(codeIndexDeferredTool)
  }

  /** search_tools: каскадный поиск по разрешённым в проекте инструментам (исполнитель стадии execute). */
  async callSearchTools(args: Record<string, unknown> | undefined) {
    const query = typeof args?.query === "string" ? args.query : ""
    const limit = typeof args?.limit === "number" ? args.limit : 5
    // detail (ТЗ п.5): true (по умолчанию) — полная схema со всеми параметрами;
    // false — минимальная (только required), для дешёвого поиска по именам.
    const detail = args?.detail === undefined ? true : args.detail !== false
    // Ревью c4 (P1, «ленивые инструменты»): режим «показать все инструменты
    // сервера» — отдельным параметром server (группировка как у Cursor:
    // модель перечисляет группу целиком, не угадывая ключевые слова).
    const server = typeof args?.server === "string" ? args.server.trim() : ""
    const s = this.core.settings()
    // X18 lazy-code-index: отложенные встроенные инструменты индекса ищутся рядом с серверными.
    const codeIndex = this.deferredCodeIndexTools(s)
    if (server && codeIndex.length && (server === CODE_INDEX_GROUP || server === "hub__code-index")) {
      const results: ExposedTool[] = codeIndex.map(tool => ({ name: tool.prefixedName, description: tool.description ?? "", inputSchema: detail ? this.getDetailSchema(tool.inputSchema) : minimalSchema(tool.inputSchema) }))
      this.core.logger.info(null, `search_tools(server="${server}"): выданы инструменты кодового индекса, ${results.length} шт.`)
      return { content: [{ type: "text" as const, text: formatSearchResults(results, `server:${server}`) }] }
    }
    if (server) {
      const aggregated = this.getAggregatedTools(false, false, s)
      // ТЗ-3 (B10): группа сервера обязана быть разрешена в текущем проекте —
      // иначе выдача схем отключённого сервера обходила изоляцию проекта.
      const aggregatedAllowed = aggregated.filter((t) => this.isToolAllowedInContext(t.prefixedName))
      const prefixAt = (toolName: string) => {
        const at = toolName.lastIndexOf("__")
        return at <= 0 ? "" : toolName.slice(0, at)
      }
      const byServer = new Map<string, AggregatedTool[]>()
      for (const tool of aggregatedAllowed) {
        const prefix = this.getEffectivePrefix(tool.server, s)
        const list = byServer.get(prefix) ?? []
        if (!list.some(t => t.prefixedName === tool.prefixedName)) list.push(tool)
        byServer.set(prefix, list)
      }
      const wanted = [...byServer.entries()].find(([prefix]) => prefix === server || prefixAt(prefix) === server || prefix === `hub__${server}`)
      if (!wanted) {
        const known = [...byServer.keys()].sort().join(", ")
        return { content: [{ type: "text" as const, text: `Сервер "${server}" не найден или отключён в проекте. Доступные группы: ${known || "нет"}.` }] }
      }
      const results: ExposedTool[] = wanted[1]
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((tool) => ({
          name: tool.prefixedName,
          description: tool.description ?? "",
          inputSchema: detail ? this.getDetailSchema(tool.inputSchema) : minimalSchema(tool.inputSchema),
        }))
      this.core.logger.info(null, `search_tools(server="${server}"): выданы все инструменты группы, ${results.length} шт.`)
      return { content: [{ type: "text" as const, text: formatSearchResults(results, `server:${server}`) }] }
    }
    // ТЗ-3 (B10): каскад ищет с запасом (до min(limit*3, 30)), затем выдача
    // фильтруется по разрешённым серверам проекта и срезается до limit —
    // иначе фильтр мог обнулить топ выдачи разрешённых серверов.
    const cascadeLimit = Math.max(1, Math.min(Math.ceil(limit) * 3, 30))
    const outcome = await this.search.search(query, cascadeLimit, s.search)
    // Метрики каскада (ТЗ п.7): уровень-ответчик, топ-скор, латентность уровня
    const levelLatency =
      outcome.level === 0 ? outcome.latencyMs.l0 : outcome.level === 1 ? outcome.latencyMs.l1 : outcome.latencyMs.l2
    this.core.usageStats.recordSearch(outcome.level, outcome.topScore, levelLatency)
    this.core.usageStats.setSemanticState(this.search.state(s.search))
    // Запоминаем топ-3 для метрики «промах» (следующий call_tool сверяется с ней)
    this.lastSearchTop3 = new Set(
      outcome.results.slice(0, 3).map((r) => this.canonicalToolName(r.tool.prefixedName)),
    )
    const results: ExposedTool[] = [...matchCodeIndexTools(codeIndex, query), ...outcome.results.map(({ tool }) => tool)]
      .filter((tool) => CODE_INDEX_TOOL_NAMES.has(tool.prefixedName) || this.isToolAllowedInContext(tool.prefixedName))
      .slice(0, Math.max(1, Math.min(Math.floor(limit) || 5, 10)))
      .map((tool) => ({
        name: tool.prefixedName,
        description: tool.description ?? "",
        // detail=true → полная схема со всеми параметрами (компактная); иначе — минимальная.
        inputSchema: detail
          ? this.getDetailSchema(tool.inputSchema)
          : minimalSchema(tool.inputSchema),
      }))
    this.core.logger.info(
      null,
      `search_tools("${query}"): уровень L${outcome.level}, найдено ${results.length}, топ-скор ${outcome.topScore.toFixed(2)}, ${levelLatency.toFixed(1)} мс`,
    )
    return { content: [{ type: "text" as const, text: formatSearchResults(results, query) }] }
  }
}
