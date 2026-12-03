/**
 * ARCH7 §2.5 (этап 7.5): здоровье серверов хаба — часть бывшего McpHubManager.
 *
 * Здесь: периодический ping подключённых серверов, idle-shutdown ленивых
 * серверов, авто-повторы с экспоненциальной задержкой, circuit breaker (окно
 * стабильности, размыкание и сброс), отсрочка запуска по памяти (Д60–Д62) и
 * живой замер памяти процесса. Подключение транспортов — server-lifecycle.ts.
 *
 * Настроек модуль в полях не держит: lazyStart и idleShutdownMinutes читаются
 * из снимка порта (`core.settings()`) на каждый обход.
 */
import { backupBusy } from "./backup-lock"
import memoryBaseline from "./memory-baseline.json"
import { MEASURED_MEM_HEADROOM } from "./system-memory"
import { scheduleMemoryProbe, type MemoryProbeHandle } from "./sources/memory-probe"
import type { HubCore, ManagedServer } from "./hub-core"

const MAX_AUTO_RETRIES = 3
const RETRY_BASE_DELAY_MS = 5_000
/**
 * Минимум доступной ОЗУ (МБ), при котором ещё допустимо спавнить НОВЫЙ серверный
 * процесс (Д60).
 *
 * ЗАЧЕМ. Хаб спавнит дочерние процессы (npx/uvx), и некоторые из них очень
 * тяжёлые: chrome-devtools поднимает Chrome, playwright — браузер,
 * codebase-memory-mcp сам сообщает `budget_mb=1070`. Песочница даёт 4,2 ГБ БЕЗ
 * swap, поэтому попытка поднять все серверы разом упиралась не в таймаут, а в
 * ядро: OOM-killer убивал сам next-server
 * («Out of memory: Killed process next-server, anon-rss:1.7GB»). Приложение
 * умирало целиком, а его дочерние процессы оставались незажатыми зомби (замер:
 * 198 штук). Для пользователя это выглядело как «нажал включить всё — зависло».
 *
 * ПОЧЕМУ ИМЕННО ОТКАЗ, А НЕ ОЖИДАНИЕ. Свободная память сама не появится, пока
 * кто-то не остановит сервер, поэтому запуск откладывается с понятной причиной в
 * состоянии сервера — это несравнимо лучше, чем потеря всего хаба.
 */
const MIN_AVAILABLE_MEM_MB = 600
/**
 * Запас ОЗУ (МБ) для ОБЫЧНОГО сервера (Д60).
 *
 * Единый порог был слишком грубым: замер показал, что git/filesystem занимают
 * десятки МБ, но получали отказ наравне с Chrome, потому что память уже была
 * съедена другими. В итоге лёгкие и полезные серверы не поднимались там, где
 * места им хватало с избытком.
 */
const LIGHT_SERVER_MEM_MB = 150
/**
 * Признаки ТЯЖЁЛОГО сервера — запасной путь для НЕзамеренных серверов (Д61).
 *
 * Сверяем по команде и аргументам, а не по имени сервера в конфиге: имя
 * произвольно (его задаёт пользователь), а имя пакета говорит о стоимости.
 * Для серверов из `memory-baseline.json` эти шаблоны не используются — там есть
 * факт вместо догадки.
 */
const HEAVY_SERVER_PATTERNS = ["chrome", "playwright", "puppeteer", "serena"]
/**
 * Сколько свободной ОЗУ требовать перед спавном именно этого сервера (Д60, Д61).
 *
 * Приоритет у ЗАМЕРА: `memory-baseline.json` получен стендом
 * `scripts/measure-mcp-memory.mjs`, который поднимает серверы по одному. Догадка
 * «тяжёлый/лёгкий» по имени пакета ошибалась в ОБЕ стороны: codebase-memory-mcp
 * был помечен тяжёлым из-за собственного сообщения `budget_mb=1070`, а берёт
 * 184 МБ; serena считалась лёгкой, а она самая тяжёлая — 431 МБ.
 */
export function requiredMemMb(name: string, config: { command: string; args?: string[] }): number {
  const measured = (memoryBaseline.servers as Record<string, number>)[name]
  if (typeof measured === "number") return Math.round(measured * MEASURED_MEM_HEADROOM)
  // Д62: сервер мог не дойти до готовности, но ПОПЫТКА запуска всё равно занимает
  // память (npx качает пакет, распаковывает бинарь) — и её тоже замерили. Это
  // важнее, чем кажется: догадка давала zenith-mcp 150 МБ, а он берёт 396 МБ перед
  // падением, то есть защита пропускала бы запуск, которому памяти не хватает.
  const startupPeak = (memoryBaseline.failedStartupPeakMb as Record<string, number> | undefined)?.[name]
  if (typeof startupPeak === "number") return Math.round(startupPeak * MEASURED_MEM_HEADROOM)
  const haystack = `${config.command} ${(config.args ?? []).join(" ")}`.toLowerCase()
  return HEAVY_SERVER_PATTERNS.some((p) => haystack.includes(p)) ? MIN_AVAILABLE_MEM_MB : LIGHT_SERVER_MEM_MB
}
/**
 * Через сколько повторить отложенный по памяти запуск (Д60). Повтор дешёвый: он
 * ничего не спавнит, пока памяти нет.
 */
const MEMORY_DEFER_DELAY_MS = 60_000
const PING_INTERVAL_MS = 30_000
const PING_TIMEOUT_MS = 10_000
/**
 * Circuit breaker (ТЗ п.2): столько падений ПОДРЯД без стабилизации размыкают
 * breaker — авто-рестарт останавливается, сервер помечается degraded, чтобы
 * health-check и ленивые вызовы не спавнили процесс (npx) бесконечно.
 */
const CIRCUIT_BREAKER_THRESHOLD = 3
/**
 * Сколько соединение должно прожить, чтобы считаться стабильным и обнулить
 * счётчик падений. Ловит «connect-crash-loop»: сервер поднимается, но тут же
 * падает — каждый успешный connect иначе сбрасывал бы счётчик, и breaker не
 * размыкался бы никогда.
 */
const STABILITY_WINDOW_MS = 60_000
/** Как часто проверять ленивые серверы на простой для idle-shutdown. */
const IDLE_SWEEP_INTERVAL_MS = 30_000

export class ServerHealth {
  constructor(private readonly core: HubCore) {}

  private pingTimer: ReturnType<typeof setInterval> | null = null
  private healthCheckBusy = false
  /** Периодический таймер, гасящий простаивающие ленивые серверы. */
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null
  /** Время последнего обращения к инструменту сервера (ключ — имя сервера) для idle-shutdown. */
  readonly serverLastActivity = new Map<string, number>()
  /** Число незавершённых вызовов по серверу: такой сервер не пингуется. */
  readonly toolsInFlight = new Map<string, number>()
  /** Активные замеры памяти по серверам — отменяются при отключении/переподключении. */
  private readonly memoryProbes = new Map<string, MemoryProbeHandle>()

  /** Periodic ping of connected servers to detect hung processes. */
  startPingLoop() {
    if (this.pingTimer) clearInterval(this.pingTimer)
    // Без catch отказ внутри тика стал бы unhandled rejection, а Node по
    // умолчанию гасит на этом весь процесс хаба — фоновый health-check не
    // имеет права уносить с собой рабочие соединения.
    this.pingTimer = setInterval(() => {
      void this.pingAll().catch((err) => {
        this.core.logger.error(null, `Health-check: тик упал (${err instanceof Error ? err.message : String(err)})`)
      })
    }, PING_INTERVAL_MS)
    // Don't keep the process alive because of the timer
    this.pingTimer.unref?.()
  }

  async pingAll() {
    if (backupBusy() || this.healthCheckBusy) return
    this.healthCheckBusy = true
    try {
    const targets = [...this.core.servers.entries()].filter(
      ([, m]) => m.state.status === "connected" && m.client !== null && !this.toolsInFlight.get(m.state.name) &&
        Date.now() - (this.serverLastActivity.get(m.state.name) ?? 0) >= PING_INTERVAL_MS,
    )
    await this.core.lifecycle.runBounded(targets.map(([name]) => name), async (name) => {
        const managed = this.core.servers.get(name)
        if (!managed) return
        const client = managed.client
        if (!client) return
        try {
          await withTimeout(client.ping(), PING_TIMEOUT_MS, `Таймаут ping (${PING_TIMEOUT_MS / 1000}с)`)
          managed.state.lastCheckedAt = Date.now()
        } catch (err) {
          // The client may have been swapped/disconnected while pinging
          if (managed.client !== client || managed.state.status !== "connected") return
          const message = err instanceof Error ? err.message : String(err)
          managed.state.status = "error"
          managed.state.lastError = `Health-check не пройден: ${message}`
          managed.state.lastCheckedAt = Date.now()
          this.core.logger.error(name, `Health-check не пройден (${message}), переподключение…`)
          await this.core.lifecycle.disconnectClient(managed)
          this.invalidateBaselines(name, "health-check не пройден")
          // Health-check выявил краш = падение подряд (ТЗ п.2). НЕ сбрасываем
          // счётчик — иначе повторяющиеся крахи после реконнекта крутили бы
          // health-check вечно, спавня npx (это и защищает circuit breaker).
          this.clearStabilityTimer(managed)
          managed.state.consecutiveFailures++
          this.scheduleRetry(name)
        }
      })
    } finally { this.healthCheckBusy = false }
  }

  markActivity(name: string) {
    this.serverLastActivity.set(name, Date.now())
  }

  /** Запускает периодический обход простаивающих ленивых серверов. */
  startIdleSweep() {
    if (this.idleSweepTimer) clearInterval(this.idleSweepTimer)
    this.idleSweepTimer = setInterval(() => {
      void this.idleSweep().catch((err) => {
        this.core.logger.error(null, `Idle-shutdown: обход упал (${err instanceof Error ? err.message : String(err)})`)
      })
    }, IDLE_SWEEP_INTERVAL_MS)
    this.idleSweepTimer.unref?.()
  }

  /**
   * Idle-shutdown (обратная сторона ленивого старта): гасит процессы ленивых
   * серверов, к инструментам которых не обращались дольше idleShutdownMs.
   * Работает только при включённом lazyStart и заданном таймауте: без ленивого
   * старта гашение сервера привело бы к его немедленному повторному подъёму
   * и пустому tools/list. Списки тулов остаются в кэше, поэтому видимость
   * инструментов в tools/list не страдает.
   */
  async idleSweep() {
    if (backupBusy()) return
    const s = this.core.settings()
    if (!s.lazyStart || s.idleShutdownMs === null) return
    const now = Date.now()
    const idle = [...this.core.servers.entries()].filter(([name, m]) => {
      if (m.state.status !== "connected" || !m.client) return false
      const last = this.serverLastActivity.get(name) ?? m.state.connectedAt ?? now
      return now - last >= s.idleShutdownMs!
    })
    for (const [name] of idle) {
      // Один залипший transport при close не должен обрывать обход остальных
      // простаивающих серверов (и тем более срывать весь тик).
      try {
        await this.idleShutdownServer(name)
      } catch (err) {
        this.core.logger.error(name, `Idle-shutdown не удался: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  /**
   * Гасит процесс простаивающего ленивого сервера, СОХРАНЯЯ его инструменты в
   * снимке (из кэша) — чтобы они остались в tools/list и следующий вызов снова
   * поднял сервер по требованию. В отличие от disconnectServer(), НЕ очищает
   * tools и помечает сервер как «ленивый из кэша».
   */
  async idleShutdownServer(name: string) {
    const s = this.core.settings()
    const managed = this.core.servers.get(name)
    if (!managed) return
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }
    await this.core.lifecycle.disconnectClient(managed)
    managed.state.status = "disconnected"
    managed.state.connectedAt = null
    // Плановое гашение — не падение: сбрасываем circuit breaker (ТЗ п.2).
    this.resetBreaker(managed)
    // Инструменты уже персистированы (persistServerTools при подключении):
    // оставляем их в снимке и помечаем сервер как показанный из кэша, чтобы
    // isServerExposed() продолжал отдавать их, а процесс поднялся лишь при вызове.
    if (managed.state.tools.length > 0) this.core.lifecycle.cachedToolServers.add(name)
    this.serverLastActivity.delete(name)
    this.invalidateBaselines(name, "idle-shutdown")
    // baseline-инвалидация помечает downSinceConnect — но это плановое гашение,
    // а не падение: следующий подъём не должен считаться авто-рестартом (ТЗ п.9).
    managed.downSinceConnect = false
    this.core.directory.refreshSearchIndex()
    const minutes = s.idleShutdownMs ? Math.round(s.idleShutdownMs / 60_000) : 0
    this.core.logger.info(name, `Idle-shutdown: процесс погашен после ${minutes} мин простоя (инструменты остаются из кэша)`)
  }

  /**
   * Инвалидация baseline'ов дедупа и скриншот-диффа для упавшего сервера (ТЗ п.9).
   * Вызывается ПО СОБЫТИЮ падения (health-check не прошёл / соединение закрылось),
   * а не только при реконнекте: если процесс сервера сменился, его старые
   * базовые снимки недостоверны, и следующее наблюдение должно стать новым
   * baseline, а не диффом против мёртвого процесса. Идемпотентно.
   */
  invalidateBaselines(name: string, reason: string) {
    this.core.dedup.invalidateServer(name)
    this.core.screenshotDiff.invalidateServer(name)
    // Помечаем падение, чтобы следующий успешный connect засчитался авто-рестартом (ТЗ п.9).
    const managed = this.core.servers.get(name)
    if (managed) managed.downSinceConnect = true
    this.core.logger.info(name, `Baseline дедупа/диффа сброшены (${reason})`)
  }

  /**
   * Отложить запуск сервера из-за нехватки памяти (Д60).
   *
   * НЕ трогает ни retryCount, ни consecutiveFailures и потому НЕ размыкает
   * circuit breaker: нехватка памяти в песочнице — свойство окружения, а не
   * поломка сервера. Если бы отказ шёл через scheduleRetry(), три отложенных
   * запуска подряд навсегда помечали бы исправный сервер как degraded, и поднять
   * его после освобождения памяти можно было бы только вручную.
   */
  deferForMemory(name: string, managed: ManagedServer, availableMb: number, needMb: number) {
    managed.state.status = "error"
    managed.state.lastError = `Запуск отложен: доступно ${availableMb} МБ ОЗУ, нужно минимум ${needMb} МБ. Остановите ненужные серверы.`
    managed.state.lastCheckedAt = Date.now()
    managed.state.tools = []
    this.core.logger.error(name, managed.state.lastError)
    if (managed.retryTimer) clearTimeout(managed.retryTimer)
    managed.retryTimer = setTimeout(() => {
      managed.retryTimer = null
      void this.core.lifecycle.connectServer(name).catch((err) => {
        this.core.logger.error(name, `Отложенный запуск сорвался: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, MEMORY_DEFER_DELAY_MS)
  }

  scheduleRetry(name: string) {
    const managed = this.core.servers.get(name)
    if (!managed) return
    // Circuit breaker (ТЗ п.2): N падений подряд без стабилизации — размыкаем,
    // прекращаем любые авто-рестарты, помечаем degraded. Так health-check и
    // ленивые вызовы перестают спавнить процесс (npx) вхолостую.
    if (managed.state.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      this.tripBreaker(name, managed)
      return
    }
    if (managed.state.retryCount >= MAX_AUTO_RETRIES) {
      // Подстраховка: даже если счётчик падений почему-то не дорос, лимит
      // экспоненциальных повторов тоже размыкает breaker.
      this.tripBreaker(name, managed)
      return
    }
    managed.state.retryCount++
    const delay = RETRY_BASE_DELAY_MS * 2 ** (managed.state.retryCount - 1)
    this.core.logger.info(name, `Повторная попытка ${managed.state.retryCount}/${MAX_AUTO_RETRIES} через ${Math.round(delay / 1000)}с`)
    managed.retryTimer = setTimeout(() => {
      managed.retryTimer = null
      // Авто-реконнект — самый горячий путь падений: он выполняется именно тогда,
      // когда сервер сломан. Голый `void` превращал бы любой отказ (в т.ч. throw
      // «сервер не найден в конфигурации», если его удалили из конфига пока тикал
      // экспоненциальный таймер) в unhandled rejection, а Node по умолчанию
      // завершает процесс — падал бы весь хаб вместе со здоровыми серверами.
      void this.core.lifecycle.connectServer(name).catch((err) => {
        this.core.logger.error(name, `Авто-реконнект сорвался: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, delay)
  }

  /** Гасит таймер окна стабильности, если он взведён. Идемпотентно. */
  clearStabilityTimer(managed: ManagedServer) {
    if (managed.stabilityTimer) {
      clearTimeout(managed.stabilityTimer)
      managed.stabilityTimer = null
    }
  }

  /**
   * Взводит окно стабильности (ТЗ п.2): если соединение доживёт до
   * срабатывания, счётчик падений обнуляется — сервер стабилен. Крах раньше
   * оставит счётчик расти и в итоге разомкнёт breaker.
   */
  startStabilityTimer(name: string, managed: ManagedServer) {
    this.clearStabilityTimer(managed)
    managed.stabilityTimer = setTimeout(() => {
      managed.stabilityTimer = null
      if (managed.state.status === "connected" && managed.state.consecutiveFailures > 0) {
        managed.state.consecutiveFailures = 0
        managed.state.retryCount = 0
        this.core.logger.info(name, `Соединение стабильно ${STABILITY_WINDOW_MS / 1000}с — счётчик падений сброшен`)
      }
    }, STABILITY_WINDOW_MS)
    managed.stabilityTimer.unref?.()
  }

  /**
   * Размыкает circuit breaker (ТЗ п.2): останавливает авто-рестарты, помечает
   * сервер degraded и убирает его инструменты из выдачи. Восстановление —
   * только ручным «Переподключить» (reconnectServer сбрасывает счётчик).
   */
  tripBreaker(name: string, managed: ManagedServer) {
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }
    this.clearStabilityTimer(managed)
    this.core.lifecycle.connectInFlight.delete(name)
    managed.state.status = "degraded"
    managed.state.tools = []
    managed.state.lastError =
      managed.state.lastError ??
      `Circuit breaker: ${managed.state.consecutiveFailures} падений подряд`
    this.core.lifecycle.cachedToolServers.delete(name)
    this.core.directory.refreshSearchIndex()
    this.core.logger.warn(
      name,
      `Circuit breaker разомкнут: ${managed.state.consecutiveFailures} падений подряд без стабилизации. ` +
        `Авто-рестарт остановлен, сервер помечен degraded — нажмите «Переподключить», чтобы попробовать снова.`,
    )
  }

  /**
   * Сбрасывает circuit breaker (ТЗ п.2): обнуляет счётчики падений/повторов и
   * гасит таймеры. Вызывается на всех ручных/конфигурационных путях, где сервер
   * намеренно (пере)поднимается — чтобы degraded-состояние не залипало.
   */
  resetBreaker(managed: ManagedServer) {
    if (managed.retryTimer) {
      clearTimeout(managed.retryTimer)
      managed.retryTimer = null
    }
    this.clearStabilityTimer(managed)
    managed.state.consecutiveFailures = 0
    managed.state.retryCount = 0
  }

  /**
   * Живой замер памяти (ТЗ этап 5): pidusage+pidtree по дереву процессов,
   * сэмплы на 10-й и 60-й секунде. Старый замер отменяем — pid уже другой.
   */
  startMemoryProbe(name: string, managed: ManagedServer, childPid: number | null | undefined, connectStartedAt: number): void {
    this.memoryProbes.get(name)?.cancel()
    if (typeof childPid === "number" && childPid > 0) {
      const probeConnectedAt = managed.state.connectedAt
      this.memoryProbes.set(
        name,
        scheduleMemoryProbe({
          server: name,
          pid: childPid,
          startupMs: Date.now() - connectStartedAt,
          toolCount: managed.state.tools.length,
          // Замер валиден, только пока живо ИМЕННО ЭТО соединение.
          isAlive: () => {
            const current = this.core.servers.get(name)
            return current?.state.status === "connected" && current.state.connectedAt === probeConnectedAt
          },
          log: (message) => this.core.logger.info(name, message),
        }),
      )
    }
  }

  /** Отмена замера памяти при отключении/переподключении/удалении сервера. */
  cancelMemoryProbe(name: string): void {
    this.memoryProbes.get(name)?.cancel()
    this.memoryProbes.delete(name)
  }

  /**
   * Отсчёт простоя idle-shutdown у уже подключённых серверов начинается с этого
   * момента (смена lazyStart / idleShutdownMinutes), а не «задним числом».
   */
  touchConnected(): void {
    const now = Date.now()
    for (const [name, m] of this.core.servers.entries()) {
      if (m.state.status === "connected") this.serverLastActivity.set(name, now)
    }
  }

  /** Останавливает таймеры health-check и idle-shutdown (dispose хаба). */
  stop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer)
      this.idleSweepTimer = null
    }
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    // Don't keep the process alive because of a pending timeout
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>
}
