/**
 * ARCH7 §2.5 (этап 7.5): жизненный цикл серверов хаба — часть бывшего McpHubManager.
 *
 * Регистрация, подключение транспортов (stdio; http/sse, панель Playwright, cli,
 * plugin — адаптеры hub-sources.ts), переподключение, горячая перезагрузка
 * конфигурации, пользовательские серверы, ленивый старт с кэшем инструментов.
 * Настроек в полях нет: они читаются из снимка порта.
 */
import { watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { configFilePath, factoryConfigWarning, resolveServerConfig, writeServerEnabled } from "./config"
import { describeStdioFailure, type SpawnTarget } from "./spawn-diagnostics"
import { loadCacheFile, saveCacheDebounced } from "./cache-store"
import { availableMemoryMb } from "./system-memory"
import { substituteEnvRecord } from "./sources/user-servers"
import { listAllTools } from "./list-all-tools"
import { ResourceGate } from "./resource-gate"
import { requiredMemMb, withTimeout } from "./server-health"
import type { CachedServerTools, HubCore, ManagedServer } from "./hub-core"
import type { HubSettingsSnapshot } from "./settings-port"
import type { ServerConfig, ToolInfo, TransportKind } from "./types"

export const CONNECT_TIMEOUT_MS = 30_000
/**
 * Потолок закрытия клиента/транспорта. Дочерний процесс может не отреагировать на
 * закрытие stdin — без потолка обработчик ошибки подключения вис бы навсегда и
 * сервер терял бы авто-рестарт (scheduleRetry вызывается после закрытия).
 */
export const CLOSE_TIMEOUT_MS = 5_000
/**
 * Сколько символов stderr дочернего процесса держать для диагностики (Д59).
 * Ограничение обязательно: stderr сервера ничем не ограничен, а без потолка
 * болтливый или циклящийся сервер раздувал бы буфер неограниченно. 4 КБ хватает
 * на любой python-traceback, а нужная строка всегда в самом конце.
 */
const STDERR_TAIL_CHARS = 4_000
/**
 * Сколько серверов поднимать ОДНОВРЕМЕННО (Д60).
 *
 * Без этого предела проверка памяти была бы бесполезна: при `Promise.allSettled`
 * по всем серверам все 9 проверок проходили ОДНОВРЕМЕННО, до того как первый
 * процесс успевал занять память, — и спавн-штурм всё равно приводил к OOM.
 * Предел делает проверку осмысленной: следующий сервер стартует, когда расход
 * предыдущего уже виден в MemAvailable.
 */
const MAX_CONCURRENT_SPAWNS = 2
const CALL_TIMEOUT_MS = 120_000
/** Debounce вотчера конфига: fs.watch шлёт несколько событий на одно сохранение. */
const CONFIG_WATCH_DEBOUNCE_MS = 300
/** Файл персистентного кэша списков инструментов серверов (для ленивого старта, ТЗ п.7). */
const SERVER_TOOLS_CACHE_FILE = "server-tools.json"
/** Кэш списков инструментов протухает через неделю — сервер мог сменить набор тулов. */
const SERVER_TOOLS_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Сигнатура транспорта сервера: инвалидирует кэш тулов при смене command/args/env. */
function serverSignature(config: ServerConfig): string {
  const env = config.env ?? {}
  const envKeys = Object.keys(env).sort()
  return JSON.stringify([config.command, config.args ?? [], envKeys.map((k) => [k, env[k]]), config.playwrightPanel])
}

/**
 * true, если у сервера изменилось что-то, требующее пересоздания дочернего
 * процесса (транспорт). Изменения, не влияющие на процесс (например, только
 * per-tool настройки в другом разделе конфига), сюда не входят — соединение
 * такого сервера при hot-reload не трогаем.
 */
function serverTransportChanged(a: ServerConfig, b: ServerConfig): boolean {
  if (JSON.stringify(a.playwrightPanel) !== JSON.stringify(b.playwrightPanel)) return true
  if (a.command !== b.command) return true
  const argsA = a.args ?? []
  const argsB = b.args ?? []
  if (argsA.length !== argsB.length || argsA.some((v, i) => v !== argsB[i])) return true
  const envA = a.env ?? {}
  const envB = b.env ?? {}
  const keysA = Object.keys(envA)
  const keysB = Object.keys(envB)
  if (keysA.length !== keysB.length) return true
  return keysA.some((k) => envA[k] !== envB[k])
}

/** Новая запись реестра серверов: статус по флагу enabled, процесса ещё нет. */
function managedServer(name: string, serverConfig: ServerConfig): ManagedServer {
  return {
    state: {
      name,
      // Keep "disconnected" (not "connecting") so connectServer() does not
      // bail out on its own early-return guard during background startup.
      status: serverConfig.enabled === false ? "disabled" : "disconnected",
      config: serverConfig,
      tools: [],
      lastError: null,
      connectedAt: null,
      lastCheckedAt: null,
      retryCount: 0,
      autoRestarts: 0,
      consecutiveFailures: 0,
      lazyPending: false,
    },
    client: null,
    retryTimer: null,
    stabilityTimer: null,
    downSinceConnect: false,
  }
}

export class ServerLifecycle {
  constructor(private readonly core: HubCore) {}

  private initPromise: Promise<void> | null = null
  private registered = false
  initializedAt: number | null = null
  /** Вотчер mcp-servers.json: горячая перезагрузка конфигурации без ручного действия. */
  private configWatcher: FSWatcher | null = null
  /** Debounce вотчера: fs.watch стреляет пачкой событий на одно сохранение файла. */
  private configReloadTimer: ReturnType<typeof setTimeout> | null = null
  /** In-flight подключения для ленивого старта: не даём дважды спавнить один сервер. */
  readonly connectInFlight = new Map<string, Promise<void>>()
  /** Кэш списков инструментов по имени сервера — чтобы показывать тулы ленивых серверов до их спавна. */
  private serverToolCache: Record<string, CachedServerTools> = {}
  /** Серверы, чьи инструменты сейчас показаны ИЗ КЭША (процесс ещё не поднят). */
  readonly cachedToolServers = new Set<string>()
  /** Тяжёлые операции по серверу (одна за раз), см. стадию execute. */
  readonly heavyServerOperations = new Map<string, ResourceGate>()

  /**
   * Synchronously loads config and registers every server into the map so a
   * snapshot is immediately meaningful. Does NOT open any connections.
   * Idempotent.
   */
  registerServers() {
    if (this.registered) return
    const s = this.core.settings()
    const config = s.config
    this.applyDerivedState(s)
    // Оверрайды инструментов живут в отдельном файле (ТЗ п.1.2) — грузим при старте.
    this.core.directory.reloadToolOverrides()
    // Первая загрузка модели эмбеддингов — лениво, в фоне (ТЗ п.6).
    this.core.directory.search.warmUp(s.search)
    this.core.logger.info(null, `Запуск MCP-хаба: ${Object.keys(config.mcpServers).length} серверов в конфигурации`)

    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      this.core.servers.set(name, managedServer(name, serverConfig))
    }

    // Ленивый старт (ТЗ п.7): показываем инструменты серверов ИЗ КЭША прошлого
    // сеанса, пока процессы не подняты, — иначе модель не увидит тулы в
    // tools/list и не сможет их вызвать. Первый реальный вызов поднимет процесс.
    if (s.lazyStart) this.hydrateLazyToolCache()

    this.registered = true
    // Mark the hub as started immediately so the dashboard renders right away,
    // even while individual servers are still connecting in the background.
    this.initializedAt = Date.now()
    this.core.health.startPingLoop()
    this.core.health.startIdleSweep()
    this.startConfigWatcher()
  }

  /** ARCH7 7.5: производное состояние из снимка (алиасы серверов, журнал, поиск, скриншоты) — без копий настроек. */
  applyDerivedState(s: HubSettingsSnapshot): void {
    this.core.directory.rebuildAliases(Object.keys(s.config.mcpServers))
    this.core.logger.configure(s.logging)
    this.core.directory.search.sync(s.search)
    this.core.shaping.syncScreenshotOptions(s)
  }

  /**
   * Non-blocking startup for the dashboard/UI: registers servers synchronously
   * (so getSnapshot() returns all servers instantly) and kicks off the
   * connection health-check in the background. Callers get a fresh snapshot
   * without waiting ~30s for slow or hung servers to time out — which is what
   * previously left the UI stuck on the loading shell behind tunnels/proxies.
   */
  ensureStarted(): void {
    this.registerServers()
    void this.ensureInitialized().catch(() => {})
  }

  /** Idempotent init: loads config and health-checks all servers in parallel. */
  ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initialize()
    }
    return this.initPromise
  }

  async initialize() {
    const factoryWarning = factoryConfigWarning()
    if (factoryWarning) this.core.logger.warn(null, factoryWarning)
    this.registerServers()
    // Поднимаем подсистему делегирования сразу: она грузит реестр провайдеров и
    // ставит вотчер llm-providers.json, чтобы hub__delegate появлялся/исчезал в
    // tools/list по мере включения провайдеров (без первого вызова инструмента).
    this.core.delegation.getDelegateService()
    // Бенч-раннер поднимаем сразу же: его getBenchRunner() восстанавливает
    // незавершённый прогон из bench_runs (running → paused, при галочке
    // benchAutoResume — продолжает сам). Лениво ждать первого запроса UI
    // нельзя: авто-возобновление должно сработать без открытого дашборда.
    this.core.delegation.getDelegateService().getBenchRunner()

    // Ленивый старт (ТЗ п.7): не спавним ничего заранее — каждый сервер
    // поднимется при первом вызове его инструмента. Быстрый старт хаба и
    // отсутствие висящих процессов у серверов, которыми не пользуются.
    if (this.core.settings().lazyStart) {
      const idle = [...this.core.servers.values()].filter((m) => m.state.status !== "disabled").length
      this.core.logger.info(null, `Ленивый старт включён: ${idle} серверов будут подключены при первом вызове инструмента`)
      return
    }

    await this.runBounded(
      [...this.core.servers.keys()].filter((name) => this.core.servers.get(name)!.state.status !== "disabled"),
      (name) => this.connectServer(name),
    )
    const snapshot = this.core.getSnapshot()
    this.core.logger.info(
      null,
      `Health-check завершён: подключено ${snapshot.totals.connected}/${snapshot.totals.servers}, инструментов: ${snapshot.totals.tools}`,
    )
  }

  /**
   * Гарантирует, что сервер подключён (для ленивого старта — ТЗ п.7).
   * Дедуплицирует параллельные вызовы: одновременные обращения к инструментам
   * одного ещё не поднятого сервера ждут ОДНО подключение, а не спавнят N процессов.
   * Уже подключённый сервер возвращается мгновенно; отключённый вручную (disabled)
   * не поднимается.
   */
  async ensureConnected(name: string): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) return
    if (managed.state.status === "connected" && managed.client) return
    if (managed.state.status === "disabled") return
    // Circuit breaker разомкнут (ТЗ п.2): НЕ поднимаем процесс по ленивому
    // вызову — иначе каждый tool-call снова спавнил бы падающий npx. Ждём
    // ручного «Переподключить».
    if (managed.state.status === "degraded") return
    const inFlight = this.connectInFlight.get(name)
    if (inFlight) return inFlight
    this.core.logger.info(name, "Ленивый старт: подключение по первому обращению к инструменту")
    const promise = this.connectServer(name).finally(() => {
      this.connectInFlight.delete(name)
    })
    this.connectInFlight.set(name, promise)
    return promise
  }

  /**
   * Заполняет tools ленивых (ещё не поднятых) серверов из персистентного кэша
   * прошлого сеанса, чтобы они попали в tools/list до фактического спавна.
   * Игнорирует протухшие записи и записи с несовпадающей сигнатурой транспорта
   * (сервер сменил command/args/env — старый список тулов недостоверен).
   */
  hydrateLazyToolCache() {
    const cache = loadCacheFile<Record<string, CachedServerTools>>(SERVER_TOOLS_CACHE_FILE)
    if (cache && typeof cache === "object") this.serverToolCache = cache
    const now = Date.now()
    let hydrated = 0
    for (const [name, managed] of this.core.servers.entries()) {
      if (managed.state.status === "disabled") continue
      const entry = this.serverToolCache[name]
      if (
        entry &&
        Array.isArray(entry.tools) &&
        entry.tools.length > 0 &&
        now - entry.at <= SERVER_TOOLS_TTL_MS &&
        entry.sig === serverSignature(managed.state.config)
      ) {
        managed.state.tools = entry.tools
        this.cachedToolServers.add(name)
        hydrated++
      }
    }
    if (hydrated > 0) {
      this.core.directory.refreshSearchIndex()
      this.core.logger.info(null, `Ленивый старт: инструменты ${hydrated} серверов взяты из кэша (до спавна процессов)`)
    }
  }

  /** Сохраняет актуальный список инструментов сервера в персистентный кэш (для ленивого старта). */
  persistServerTools(name: string, tools: ToolInfo[], config: ServerConfig) {
    this.serverToolCache[name] = { sig: serverSignature(config), tools, at: Date.now() }
    saveCacheDebounced(SERVER_TOOLS_CACHE_FILE, () => this.serverToolCache)
  }

  /**
   * Показывается ли сервер в аггрегированном списке инструментов:
   * подключён — да; при ленивом старте — также ещё не поднятый сервер с
   * инструментами из кэша (статус disconnected, tools не пусты).
   */
  isServerExposed(managed: ManagedServer, s: HubSettingsSnapshot = this.core.settings()): boolean {
    if (managed.state.status === "connected") return true
    return (
      s.lazyStart &&
      managed.state.status === "disconnected" &&
      managed.state.tools.length > 0
    )
  }

  /**
   * Следит за mcp-servers.json и при внешнем изменении файла делает горячую
   * перезагрузку (reloadConfig): переподключаются только новые/изменённые
   * серверы, остальные соединения остаются живыми. Ручное действие не нужно.
   */
  startConfigWatcher() {
    if (this.configWatcher) return
    const file = configFilePath()
    try {
      this.configWatcher = watch(file, { persistent: false }, (event) => {
        // rename на многих ОС = atomic-save (запись во временный файл + переименование):
        // старый inode-watch отваливается, поэтому переустанавливаем вотчер.
        if (event === "rename") this.rearmConfigWatcher()
        this.scheduleConfigReload()
      })
      this.configWatcher.on("error", () => this.rearmConfigWatcher())
      this.core.logger.info(null, `Отслеживание конфигурации включено: ${file}`)
    } catch {
      // Файла ещё нет (первый запуск) — молча пропускаем; вотчер поднимется позже.
    }
  }

  /** Пересоздаёт вотчер после atomic-save (rename ломает исходный inode-watch). */
  rearmConfigWatcher() {
    if (this.configWatcher) {
      try {
        this.configWatcher.close()
      } catch {
        // ignore
      }
      this.configWatcher = null
    }
    setTimeout(() => this.startConfigWatcher(), CONFIG_WATCH_DEBOUNCE_MS)
  }

  /** Debounce: копит пачку событий fs.watch в одну перезагрузку конфигурации. */
  scheduleConfigReload() {
    if (this.configReloadTimer) clearTimeout(this.configReloadTimer)
    this.configReloadTimer = setTimeout(() => {
      this.configReloadTimer = null
      void this.reloadConfig().catch((err) => {
        const message = err instanceof Error ? err.message : String(err)
        this.core.logger.error(null, `Горячая перезагрузка конфигурации не удалась: ${message}`)
      })
    }, CONFIG_WATCH_DEBOUNCE_MS)
    this.configReloadTimer.unref?.()
  }

    /**
   * MCP-клиент с capability `roots`: сервер может запросить roots/list и
   * получить разрешённые каталоги хаба. Без этого серверы, проверяющие пути
   * против roots (chrome-devtools-mcp validatePath), не знают воркспейса и
   * пускают запись только в свой temp — живой случай: take_screenshot с
   * filePath в корне проекта падал с «is not within any of the configured
   * workspace roots». Список отдаётся лениво на каждый запрос — правки
   * allowedDirectories подхватываются без переподключения.
   */
  createMcpClient(): Client {
    const client = new Client({ name: "mcp-hub", version: "1.0.0" }, { capabilities: { roots: { listChanged: true } } })
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: this.core.settings().allowedDirectories.map((dir) => ({
        uri: pathToFileURL(dir).href,
        name: path.basename(dir) || dir,
      })),
    }))
    return client
  }

  async connectServer(name: string): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) throw new Error(`Сервер "${name}" не найден в конфигурации`)
    if (managed.state.status === "connecting") return
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }

    if (managed.state.config.playwrightPanel?.enabled) {
      await this.core.sources.connectPlaywrightPanel(name, managed)
      return
    }

    // Тип источника (ТЗ «Источники инструментов»): stdio — процесс ниже; cli и
    // plugin — виртуальные источники без постоянного процесса; http/sse — удалённый MCP.
    const transportKind: TransportKind = managed.state.config.transport ?? "stdio"
    if (transportKind === "cli") {
      this.core.sources.connectCliSource(name, managed)
      return
    }
    if (transportKind === "plugin") {
      await this.core.sources.connectPluginSource(name, managed)
      return
    }
    if (transportKind === "http" || transportKind === "sse") {
      await this.core.sources.connectRemoteServer(name, managed)
      return
    }

    // Д60: проверяем память ДО disconnectClient — иначе отказ из-за нехватки ОЗУ
    // сначала обрывал бы уже работающее соединение (connectServer вызывается и на
    // переподключении), то есть попытка старта делала бы хуже, чем ничего.
    // Д62: не freemem() напрямую — внутри контейнера он показывает свободную память
    // ХОСТА и может рапортовать гигабайты запаса в момент, когда контейнер уже
    // упёрся в свой лимит cgroup и вот-вот получит OOM.
    const availableMb = availableMemoryMb()
    const needMb = requiredMemMb(name, managed.state.config)
    if (availableMb < needMb) {
      this.core.health.deferForMemory(name, managed, availableMb, needMb)
      return
    }

    // Для startupMs живого замера (ТЗ этап 5): от старта процесса до ответа tools/list.
    const connectStartedAt = Date.now()
    await this.disconnectClient(managed)
    managed.state.status = "connecting"
    managed.state.lastError = null
    this.core.logger.info(name, `Подключение: ${managed.state.config.command} ${(managed.state.config.args ?? []).join(" ")}`)

    let transport: StdioClientTransport | null = null
    let client: Client | null = null
    // Д59: хвост stderr дочернего процесса. Держим ТОЛЬКО хвост: у болтливого
    // сервера stderr не ограничен, а нам нужна лишь причина падения — она всегда
    // в конце (последняя строка traceback).
    let stderrTail = ""
    // Д65: что именно запускали — нужно в обработчике ошибок. Node при EINVAL бросает
    // текст ровно «spawn EINVAL», без имени команды, поэтому подставить её в журнал
    // можем только мы. Объявлено ДО try: внутри try `resolved` в catch не видно.
    let spawnTarget: SpawnTarget | null = null
    try {
      const s = this.core.settings()
      const resolved = resolveServerConfig(
        managed.state.config,
        s.allowedDirectories,
        s.allowedOrigins,
        s.originsEnforced,
        s.dirsEnforced,
      )
      spawnTarget = { command: resolved.command, args: resolved.args ?? [] }
      // Пользовательские серверы (ТЗ п.4.5): значения env вида ${env:ИМЯ}
      // резолвятся из окружения хаба В МОМЕНТ запуска; отсутствие переменной —
      // понятная ошибка старта (ловится catch ниже), а не пустой токен.
      const resolvedEnv = substituteEnvRecord(resolved.env)
      // Windows-совместимость здесь НЕ нужна: StdioClientTransport запускает процесс
      // через cross-spawn, который сам находит npx.cmd по PATHEXT и заворачивает его в
      // `cmd.exe /d /s /c` (cross-spawn/lib/parse.js). Своя обёртка поверх этого
      // сломала бы его экранирование, включая двойной escape для cmd-shim'ов из
      // node_modules/.bin и windowsVerbatimArguments (Д63).
      transport = new StdioClientTransport({
        command: resolved.command,
        args: resolved.args ?? [],
        env: { ...(process.env as Record<string, string>), ...(resolvedEnv ?? {}) },
        // Рабочая директория пользовательского stdio-сервера (ТЗ п.3.2).
        cwd: managed.state.config.cwd ?? undefined,
        // Д59: было "ignore" — и это скрывало ЛЮБУЮ причину падения сервера.
        // Живой случай: mcp-server-git падал с `AttributeError: 'Server' object has
        // no attribute 'list_tools'` (несовместимость с mcp 2.0), но в лог шло лишь
        // «MCP error -32000: Connection closed». По такому сообщению нельзя отличить
        // сломанный пакет от нехватки прав или отсутствия бинаря, и причину
        // приходилось искать, запуская команду руками.
        stderr: "pipe",
      })
      transport.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_CHARS)
      })
      client = this.createMcpClient()

      client.onclose = () => {
        if (managed.state.status === "connected") {
          managed.state.status = "error"
          managed.state.lastError = "Соединение с MCP-сервером неожиданно закрылось"
          this.core.logger.error(name, "Соединение с MCP-сервером неожиданно закрылось")
          this.core.health.invalidateBaselines(name, "соединение закрылось")
          // Крах подключённого сервера = падение подряд (ТЗ п.2).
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
      // Свежее подключение = активность: отсчёт idle-shutdown стартует отсюда.
      this.core.health.markActivity(name)
      // Circuit breaker (ТЗ п.2): НЕ обнуляем consecutiveFailures прямо сейчас —
      // иначе connect-crash-loop (поднялся → сразу упал) сбрасывал бы счётчик на
      // каждом успешном connect и breaker не размыкался бы. Обнуление отложено в
      // таймер окна стабильности: только соединение, прожившее STABILITY_WINDOW_MS,
      // считается стабильным.
      this.core.health.startStabilityTimer(name, managed)
      // Успешное восстановление после падения = авто-рестарт (ТЗ п.9).
      if (managed.downSinceConnect) {
        managed.state.autoRestarts++
        managed.downSinceConnect = false
        this.core.logger.info(name, `Сервер восстановлен авто-рестартом (всего: ${managed.state.autoRestarts})`)
      }
      managed.state.tools = toolsResult.tools.map(
        (t): ToolInfo => ({
          name: t.name,
          description: t.description,
          inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
        }),
      )
      // Живой список тулов заменил кэшированный — сервер больше не «ленивый из кэша».
      this.cachedToolServers.delete(name)
      // Персистим список для ленивого старта следующего сеанса.
      this.persistServerTools(name, managed.state.tools, managed.state.config)
      this.core.directory.invalidateSchemaCache(name)
      // Новый процесс сервера — старые базовые снимки для дедупа/диффа неактуальны
      this.core.dedup.invalidateServer(name)
      this.core.screenshotDiff.invalidateServer(name)
      // (Ре)коннект = смена набора тулов: перестраиваем индекс каскада и
      // прогреваем семантический кэш (по хэшу текста — неизменившиеся
      // описания НЕ пересчитываются, ТЗ п.3/п.8).
      this.core.directory.refreshSearchIndex()
      this.core.logger.info(name, `Подключено, инструментов: ${managed.state.tools.length}`)
      // Живой замер памяти (ТЗ этап 5) — server-health.ts.
      this.core.health.startMemoryProbe(name, managed, transport.pid, connectStartedAt)
    } catch (err) {
      const message = describeStdioFailure(err, stderrTail, spawnTarget)
      managed.state.status = "error"
      managed.state.lastError = message
      managed.state.lastCheckedAt = Date.now()
      managed.state.tools = []
      // Circuit breaker (ТЗ п.2): неудачный connect = падение подряд. Стабильного
      // соединения не случилось, поэтому окно стабильности гасим.
      this.core.health.clearStabilityTimer(managed)
      managed.state.consecutiveFailures++
      // Сервер выпал — его тулы не должны находиться поиском
      this.core.directory.refreshSearchIndex()
      // Close the LOCAL client/transport: managed.client is still null here,
      // so disconnectClient(managed) would not kill the spawned child process.
      // Закрытие ОБЯЗАНО быть ограничено по времени: дочерний процесс, не
      // реагирующий на закрытие stdin, вешал бы этот catch навсегда — и тогда
      // scheduleRetry() ниже не вызывался бы вообще, то есть сервер терял бы
      // авто-рестарт насовсем из-за зависшего close, а не из-за самой поломки.
      if (client) {
        client.onclose = undefined
        try {
          await withTimeout(client.close(), CLOSE_TIMEOUT_MS, "Таймаут закрытия клиента")
        } catch {
          // ignore close errors
        }
      }
      if (transport) {
        try {
          await withTimeout(transport.close(), CLOSE_TIMEOUT_MS, "Таймаут закрытия транспорта")
        } catch {
          // ignore close errors
        }
      }
      this.core.logger.error(name, `Не удалось подключиться к MCP: ${message}`)
      this.core.health.scheduleRetry(name)
    }
  }

  /**
   * Выполнить операцию над списком серверов с ограничением параллельности (Д60).
   *
   * Заменяет `Promise.allSettled(names.map(...))` на всех путях, которые поднимают
   * несколько серверов сразу: именно неограниченный спавн приводил к OOM-смерти
   * всего приложения. Ошибки глотаются намеренно — каждая уже записана в
   * state.lastError соответствующего сервера, и падение одного сервера не должно
   * мешать остальным подняться.
   */
  async runBounded(names: string[], run: (name: string) => Promise<void>): Promise<void> {
    const queue = [...names]
    const workerCount = Math.min(MAX_CONCURRENT_SPAWNS, queue.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          try {
            await run(next)
          } catch {
            // причина уже в state.lastError этого сервера
          }
        }
      }),
    )
  }

  async disconnectServer(name: string): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) throw new Error(`Сервер "${name}" не найден`)
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }
    await this.disconnectClient(managed)
    managed.state.status = "disconnected"
    managed.state.tools = []
    managed.state.connectedAt = null
    this.core.directory.refreshSearchIndex()
    this.core.logger.info(name, "Отключено вручную")
  }

  async reconnectServer(name: string): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) throw new Error(`Сервер "${name}" не найден`)
    // Ручное переподключение замыкает circuit breaker обратно (ТЗ п.2).
    this.core.health.resetBreaker(managed)
    if (managed.state.status === "disabled" || managed.state.status === "degraded") {
      managed.state.status = "disconnected"
    }
    await this.connectServer(name)
  }

  async setServerEnabled(name: string, enabled: boolean): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) throw new Error(`Сервер "${name}" не найден`)
    // Persist so the choice survives hub restarts. Маркер пресета «custom» пишет
    // writeServerEnabled — снимок настроек увидит его на следующем чтении.
    writeServerEnabled(name, enabled)
    managed.state.config = { ...managed.state.config, enabled }
    if (enabled) {
      managed.state.status = "disconnected"
      this.core.health.resetBreaker(managed)
      await this.connectServer(name)
    } else {
      this.core.health.resetBreaker(managed)
      await this.disconnectClient(managed)
      managed.state.status = "disabled"
      managed.state.tools = []
      this.core.directory.refreshSearchIndex()
      this.core.logger.info(name, "Сервер отключён (disabled)")
    }
  }

  async disconnectClient(managed: ManagedServer) {
    // Гасим окно стабильности (ТЗ п.2): отключаемый клиент не должен потом
    // обнулить счётчик падений отложенным таймером.
    this.core.health.clearStabilityTimer(managed)
    if (managed.client) {
      const client = managed.client
      managed.client = null
      client.onclose = undefined
      try {
        // Тот же потолок, что и в обработчике ошибки подключения: зависший close
        // иначе навсегда блокировал бы вызывающего — а это цепочка reloadConfig
        // (все последующие hot-reload'ы конфигурации) и graceful shutdown.
        await withTimeout(client.close(), CLOSE_TIMEOUT_MS, "Таймаут закрытия клиента")
      } catch {
        // ignore close errors
      }
    }
  }

  /** Цепочка сериализации reloadConfig: вотчер и API могут дёрнуть его одновременно. */
  private reloadChain: Promise<void> = Promise.resolve()

  /**
   * Re-reads mcp-servers.json: adds new servers, removes deleted ones, connects added ones.
   * Вызовы сериализуются: параллельный запуск (watcher + API) мог бы дважды
   * подключить один сервер — поэтому каждый reload ждёт завершения предыдущего.
   */
  reloadConfig(): Promise<void> {
    const next = this.reloadChain.then(() => this.reloadConfigInner())
    // Цепочка не должна «залипать» на ошибке предыдущего вызова.
    this.reloadChain = next.catch(() => {})
    return next
  }

async reloadConfigInner(): Promise<void> {
    // ARCH7 §2.5 (7.5): зеркал настроек нет — значения читаются из снимка на
    // каждый вызов; здесь применяется только производное состояние (алиасы
    // серверов, уровень журнала, опции скриншотов, кэши схем, оверрайды).
    const s = this.core.settings()
    const config = s.config
    this.applyDerivedState(s)
    this.core.directory.resetSchemaCaches()
    // Оверрайды могли измениться вместе с конфигом (ТЗ п.1.2).
    this.core.directory.reloadToolOverrides()
    // Настройки, влияющие на состав внешнего tools/list (delegateExternalEnabled,
    // toolExposureMode, schemaMode), могли измениться — сбрасываем кэш ревизии.
    this.core.directory.invalidateToolsRevision()
    const configuredNames = new Set(Object.keys(config.mcpServers))
    const added: string[] = []
    // Существующие серверы, у которых изменился транспорт (command/args/env/cwd/enabled):
    // только их и переподключаем — остальные соединения не трогаем.
    const changed: string[] = []

    // Remove servers no longer in config
    for (const name of [...this.core.servers.keys()]) {
      if (!configuredNames.has(name)) {
        const managed = this.core.servers.get(name)!
        if (managed.retryTimer) {
          clearTimeout(managed.retryTimer)
          managed.retryTimer = null
        }
        await this.disconnectClient(managed)
        this.heavyServerOperations.get(name)?.close()
        this.heavyServerOperations.delete(name)
        this.core.health.toolsInFlight.delete(name)
        this.core.servers.delete(name)
        this.core.directory.invalidateSchemaCache(name)
        this.core.logger.info(name, "Сервер удалён из конфигурации")
      }
    }

    // Add new servers, update config for existing ones
    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      const existing = this.core.servers.get(name)
      if (existing) {
        const wasEnabled = existing.state.config.enabled !== false
        const nowEnabled = serverConfig.enabled !== false
        const transportChanged = serverTransportChanged(existing.state.config, serverConfig)
        existing.state.config = serverConfig

        if (wasEnabled && !nowEnabled) {
          // Стал disabled — гасим соединение, не трогая остальные серверы.
          if (existing.retryTimer) {
            clearTimeout(existing.retryTimer)
            existing.retryTimer = null
          }
          await this.disconnectClient(existing)
          existing.state.status = "disabled"
          existing.state.tools = []
          this.core.logger.info(name, "Сервер отключён (disabled) при перечитывании конфигурации")
        } else if (!wasEnabled && nowEnabled) {
          existing.state.status = "disconnected"
          this.core.health.resetBreaker(existing)
          added.push(name)
        } else if (nowEnabled && transportChanged) {
          // Транспорт изменился — переподключаем ТОЛЬКО этот сервер.
          await this.disconnectClient(existing)
          existing.state.status = "disconnected"
          this.core.health.resetBreaker(existing)
          changed.push(name)
          this.core.logger.info(name, "Изменился транспорт — переподключение сервера")
        }
        continue
      }
      this.core.servers.set(name, managedServer(name, serverConfig))
      if (serverConfig.enabled !== false) added.push(name)
    }

    const toConnect = [...added, ...changed]
    this.core.logger.info(
      null,
      `Конфигурация перечитана: серверов ${configuredNames.size}, новых ${added.length}, переподключено ${changed.length}`,
    )
    await this.runBounded(toConnect, (name) => this.connectServer(name))
    // Серверы могли быть удалены/переподключены — обновляем индекс поиска
    this.core.directory.refreshSearchIndex()
  }

  /**
   * Горячее применение созданного/изменённого сервера (ТЗ п.2.3): stop → start
   * ТОЛЬКО этого сервера, остальные соединения не трогаются.
   */
  async upsertServer(name: string): Promise<void> {
    const config = this.core.settings().config
    const serverConfig = config.mcpServers[name]
    if (!serverConfig) throw new Error(`Сервер "${name}" не найден в конфигурации`)
    let managed = this.core.servers.get(name)
    if (managed) {
      if (managed.retryTimer) {
        clearTimeout(managed.retryTimer)
        managed.retryTimer = null
      }
      this.core.health.cancelMemoryProbe(name)
      await this.disconnectClient(managed)
      managed.state.config = serverConfig
      managed.state.status = serverConfig.enabled === false ? "disabled" : "disconnected"
      managed.state.tools = []
      managed.state.lastError = null
      this.core.health.resetBreaker(managed)
    } else {
      managed = managedServer(name, serverConfig)
      this.core.servers.set(name, managed)
    }
    this.core.directory.rebuildAliases([...this.core.servers.keys()])
    this.core.directory.invalidateSchemaCache(name)
    this.core.directory.refreshSearchIndex()
    if (serverConfig.enabled !== false) await this.connectServer(name)
  }

  /** Удаление пользовательского сервера из рантайма (ТЗ п.3.4): гасит процесс и чистит кэши. */
  async removeServer(name: string): Promise<void> {
    const managed = this.core.servers.get(name)
    if (!managed) return
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }
    this.core.health.clearStabilityTimer(managed)
    this.core.health.cancelMemoryProbe(name)
    await this.core.sources.unloadPlugin(name)
    await this.disconnectClient(managed)
    this.heavyServerOperations.get(name)?.close()
    this.heavyServerOperations.delete(name)
    this.core.health.toolsInFlight.delete(name)
    this.core.servers.delete(name)
    delete this.serverToolCache[name]
    this.cachedToolServers.delete(name)
    this.core.directory.rebuildAliases([...this.core.servers.keys()])
    this.core.directory.invalidateSchemaCache(name)
    this.core.directory.refreshSearchIndex()
    this.core.logger.info(name, "Сервер удалён")
  }

  /**
   * Сообщает подключённым серверам, что список roots изменился (ТЗ 1.2).
   * Серверы с поддержкой roots (server-filesystem) запросят roots/list заново и
   * начнут пускать запись в новую папку без перезапуска. Серверы без roots
   * перезапускаются отдельно через restartServersUsingPlaceholders.
   */
  notifyRootsChanged(): void {
    for (const managed of this.core.servers.values()) {
      if (!managed.client || managed.state.status !== "connected") continue
      managed.client.sendRootsListChanged().catch((error) => {
        this.core.logger.warn(managed.state.name, `roots/list_changed не доставлен: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  /**
   * Перезапускает серверы, чьи args/env содержат любой из указанных плейсхолдеров.
   *
   * Нужен, чтобы при изменении и директорий, и сайтов в одном запросе браузерные
   * серверы перезапустились ОДИН раз: они зависят от обоих списков сразу, и два
   * последовательных applyAllowed* подняли бы браузер дважды.
   */
  async restartServersUsingPlaceholders(placeholders: string[], reason: string): Promise<string[]> {
    const names = this.serversUsingPlaceholders(placeholders)
    if (names.length > 0) {
      this.core.logger.info(null, `Перезапуск серверов (${reason}): ${names.join(", ")}`)
      await this.runBounded(names, (name) => this.reconnectServer(name))
    }
    return names
  }

  /** Имена включённых серверов, в args/env которых есть хотя бы один из плейсхолдеров. */
  serversUsingPlaceholders(placeholders: string[]): string[] {
    return [...this.core.servers.values()]
      .filter((m) => {
        if (m.state.status === "disabled") return false
        const strings = [...(m.state.config.args ?? []), ...Object.values(m.state.config.env ?? {})]
        return strings.some((s) => placeholders.some((p) => s.includes(p)))
      })
      .map((m) => m.state.name)
  }

  /**
   * Действующий per-server таймаут вызова инструмента (мс), ТЗ п.1:
   * config.callTimeoutMs (если задан положительным) либо глобальный дефолт.
   */
  getEffectiveCallTimeout(server: string): number {
    const configured = this.core.servers.get(server)?.state.config.callTimeoutMs
    return typeof configured === "number" && configured > 0 ? configured : CALL_TIMEOUT_MS
  }

  /** Закрывает очереди тяжёлых операций серверов (dispose хаба). */
  closeGates(): void {
    for (const gate of this.heavyServerOperations.values()) gate.close()
    this.heavyServerOperations.clear()
  }

  /** Останавливает вотчер конфигурации и отложенную перезагрузку (dispose хаба). */
  stopConfigWatcher(): void {
    if (this.configReloadTimer) {
      clearTimeout(this.configReloadTimer)
      this.configReloadTimer = null
    }
    if (this.configWatcher) {
      try {
        this.configWatcher.close()
      } catch {
        // ignore
      }
      this.configWatcher = null
    }
  }

  /** Закрывает клиентов всех серверов и очищает реестр (dispose хаба). */
  async disconnectAll(): Promise<void> {
    for (const managed of this.core.servers.values()) {
      if (managed.retryTimer) {
        clearTimeout(managed.retryTimer)
        managed.retryTimer = null
      }
      await this.disconnectClient(managed)
    }
    this.core.servers.clear()
  }
}
