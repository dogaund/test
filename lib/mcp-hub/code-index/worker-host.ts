/**
 * Хост воркера индекса: компиляция исходников code-index в CJS-бандл на лету
 * (ts.transpileModule по графу относительных импортов) и спавн
 * node:worker_threads с протоколом запрос/ответ.
 *
 * Зачем компиляция на лету: код хаба исполняется из вебпак-чанка Next.js, где
 * пути исходников не разрешаются, а worker_threads требует файл на диске.
 * Исходники lib/mcp-hub/code-index/*.ts всегда лежат в корне проекта (релиз
 * поставляет их вместе с кодом), кэш компиляции — в .mcp-hub-cache. Нативные
 * require (better-sqlite3, postcss, typescript) из кэш-каталога внутри проекта
 * разрешаются обычным обходом node_modules вверх.
 *
 * Fallback: любая ошибка спавна → чанкованная индексация в главном потоке
 * (уступает event loop каждые несколько файлов), корректность не страдает.
 */
import fs from "node:fs"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { loadTypescript } from "./js-node-extractor"
import type { ParsedFileGraph } from "./types"

/** Файлы, из которых состоит воркер (замкнутое множество относительных импортов).
 *  ARCH5: список обязан совпадать с замыканием импортов worker-entry.ts —
 *  его сверяет гард R15-worker-sources (иначе воркер падает с «Cannot find
 *  module», а индексация молча уходит на fallback главного потока). */
export const WORKER_SOURCES = [
  "types.ts",
  "canonical.ts",
  "blank-mask.ts",
  "html-scanner.ts",
  "css-extractor.ts",
  "js-extract-state.ts",
  "js-node-extractor.ts",
  "module-resolver.ts",
  "gitignore.ts",
  "python-extractor.ts",
  "markdown-extractor.ts",
  "indexer-core.ts",
  "edge-rebind.ts",
  "schema.ts",
  "worker-entry.ts",
]

export interface WorkerReply {
  type: "done" | "progress" | "error"
  requestId: number
  message?: string
  total?: number
  done?: number
  indexed?: number
  committed?: number
  /** ТЗ-c22 (B-06): сколько удалённых файлов вычищено из files/symbols/FTS. */
  deleted?: number
  totalFiles?: number
  /** ТЗ V39-04: настоящий truncated/incomplete обхода и причины пропусков —
   *  из воркера, а не выводом из количества файлов. */
  truncated?: boolean
  incomplete?: boolean
  unknown?: number
  excluded?: number
  skipped?: { oversized: number; empty: number; unreadableDirs: number; truncatedBy?: "files" | "bytes" | "time" }
  snapshotGeneration?: number
}

/** ТЗ-АРХ-1 §3.15.5 (фикс B-09): политика авто-перезапуска упавшего воркера —
 *  экспоненциальный backoff, не более RESTART_MAX_ATTEMPTS неудач за окно
 *  RESTART_WINDOW_MS; после исчерпания — постоянный fallback (chunked-режим
 *  вызывающих) с авто-сбросом через cooldown-таймер. */
const RESTART_MAX_ATTEMPTS = 3
const RESTART_WINDOW_MS = 5 * 60_000
const RESTART_BASE_DELAY_MS = 500
const RESTART_COOLDOWN_MS = 5 * 60_000

export class CodeIndexWorkerHost {
  private worker: Worker | null = null
  /** Cooldown-режим: попытки спавна в окне исчерпаны, ждём авто-сброса. */
  private workerBroken = false
  private closed = false
  private spawning: Promise<Worker | null> | null = null
  private nextRequestId = 1
  /** ТЗ V39-05: поколение воркера — запросы/ACK и события exit/error
   *  относятся к СВОЕМУ поколению; старый exit не сбрасывает новый хост. */
  private generation = 0
  private pending = new Map<number, { gen: number; resolve: (reply: WorkerReply) => void; reject: (error: Error) => void }>()
  /** ТЗ V39-05: барьер записи. Пока прежний писатель не подтвердил выход
   *  (terminate()/exit), право записи не получает НИ новый воркер, НИ fallback. */
  private draining: Promise<void> | null = null
  /** ТЗ V39-05: идёт запись главного потока (fallback) — новый воркер не
   *  спавнится и не получает право записи до её окончания. */
  private mainWriting: Promise<void> | null = null
  /** Метки времени неудачных спавнов/крашей внутри окна RESTART_WINDOW_MS. */
  private crashTimes: number[] = []
  /** Таймер отложенного перезапуска (экспоненциальный backoff). */
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  /** Таймер cooldown-сброса workerBroken (авто-возврат воркера через 5 мин). */
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null

  // c21 (аудит, B10/P2): компиляция — ОБЩИЙ in-process singleton-промис.
  // У каждого CodeIndexService свой CodeIndexWorkerHost, но все писали .js
  // и .stamp в один node_modules/.cache/code-index-worker: параллельное
  // открытие 2+ проектов гоняло две компиляции по одним файлам — порча
  // бандла, EBUSY/ENOENT на Windows. Один промис на процесс + атомарная
  // запись (temp-файл → rename) делают гонку невозможной; по завершении
  // промис очищается, чтобы правка исходников позже перекомпилировала.
  private static sharedCompile: Promise<string | null> | null = null

  /** Свежий ли кэш компиляции (без записи). null — устарел/отсутствует. */
  private static freshOutDir(): string | null {
    const outDir = path.join(process.cwd(), "node_modules", ".cache", "code-index-worker")
    const stamp = path.join(outDir, ".stamp")
    try {
      const stampTime = fs.statSync(stamp).mtimeMs
      const srcDir = path.join(process.cwd(), "lib", "mcp-hub", "code-index")
      const stale = WORKER_SOURCES.some(name => {
        try {
          return fs.statSync(path.join(srcDir, name)).mtimeMs > stampTime
        } catch {
          return true
        }
      })
      // Кэш свеж, только если на месте КАЖДЫЙ скомпилированный модуль: кэш
      // прежней версии без нового файла иначе считался бы свежим.
      if (!stale && WORKER_SOURCES.every(name => fs.existsSync(path.join(outDir, name.replace(/\.ts$/, ".js"))))) return outDir
    } catch { /* штампа нет — компилируем */ }
    return null
  }

  /** Атомарная запись (temp-файл → rename): читатель никогда не видит
   * полусобранный файл; rename поверх существующего атомарен и на POSIX,
   * и на Windows (MOVEFILE_REPLACE_EXISTING). */
  private static atomicWrite(file: string, text: string): void {
    const tmp = `${file}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`
    fs.writeFileSync(tmp, text)
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
      throw error
    }
  }

  /** Каталог скомпилированного воркера (или null, если сборка невозможна). */
  private async compileWorker(): Promise<string | null> {
    const fresh = CodeIndexWorkerHost.freshOutDir()
    if (fresh) return fresh
    if (!CodeIndexWorkerHost.sharedCompile) {
      const build = (async () => {
        const ts = loadTypescript()
        if (!ts) return null
        const srcDir = path.join(process.cwd(), "lib", "mcp-hub", "code-index")
        if (!fs.existsSync(srcDir)) return null
        // node_modules/.cache — единственный каталог, из которого require()
        // нативных пакетов (better-sqlite3, typescript, postcss) разрешается
        // одинаково в dev, prod-сборке Next и тестах с изолированным
        // MCP_HUB_CACHE_DIR: обход node_modules вверх находит корень проекта.
        const outDir = path.join(process.cwd(), "node_modules", ".cache", "code-index-worker")
        fs.mkdirSync(outDir, { recursive: true })
        for (const name of WORKER_SOURCES) {
          const source = fs.readFileSync(path.join(srcDir, name), "utf8")
          const compiled = ts.transpileModule(source, {
            fileName: name,
            compilerOptions: {
              module: ts.ModuleKind.CommonJS,
              target: ts.ScriptTarget.ES2020,
              esModuleInterop: true,
              skipLibCheck: true,
            },
          })
          CodeIndexWorkerHost.atomicWrite(path.join(outDir, name.replace(/\.ts$/, ".js")), compiled.outputText)
        }
        // Штамп — ПОСЛЕДНИМ и тоже атомарно: до его появления любой конкурент
        // считает кэш несвежим (безопасно — просто лишняя компиляция), после —
        // свежим (все .js уже на месте целиком).
        CodeIndexWorkerHost.atomicWrite(path.join(outDir, ".stamp"), String(Date.now()))
        return outDir
      })()
      // Ошибка → null (фоллбэк чанкованной индексации); промис освобождается
      // по завершении — следующий вызов перепроверит свежесть и при правке
      // исходников перекомпилирует.
      CodeIndexWorkerHost.sharedCompile = build.catch(() => null)
      void build.finally(() => {
        CodeIndexWorkerHost.sharedCompile = null
      }).catch(() => { /* погашено выше */ })
    }
    return CodeIndexWorkerHost.sharedCompile
  }

  /**
   * ТЗ-АРХ-1 §3.15.5 (фикс B-09): планирование перезапуска вместо вечного
   * workerBroken = true. До 3 неудач за 5-минутное окно — повторный спавн
   * через экспоненциальный backoff (0.5с → 1с → 2с); после исчерпания —
   * fallback-режим (spawn() возвращает null, вызывающие уходят в чанкованный
   * режим) с авто-сбросом через cooldown, дающий воркеру ещё один шанс.
   */
  private scheduleRestart(reason: string): void {
    if (this.closed) return
    const now = Date.now()
    this.crashTimes = this.crashTimes.filter(at => now - at < RESTART_WINDOW_MS)
    this.crashTimes.push(now)
    if (this.crashTimes.length >= RESTART_MAX_ATTEMPTS) {
      this.workerBroken = true
      if (this.restartTimer) {
        clearTimeout(this.restartTimer)
        this.restartTimer = null
      }
      if (this.cooldownTimer) clearTimeout(this.cooldownTimer)
      this.cooldownTimer = setTimeout(() => {
        this.cooldownTimer = null
        this.workerBroken = false
        this.crashTimes = []
      }, RESTART_COOLDOWN_MS)
      this.cooldownTimer.unref?.()
      return
    }
    const delay = RESTART_BASE_DELAY_MS * 2 ** (this.crashTimes.length - 1)
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.closed && !this.worker && !this.workerBroken) void this.spawn().catch(() => { /* фоллбэк вызывающих */ })
    }, delay)
    this.restartTimer.unref?.()
    void reason
  }

  /** ТЗ V39-05: дождаться, пока прежний писатель действительно завершится.
   *  Вызывающий fallback обязан ждать этот барьер перед записью в БД. */
  async writerBarrier(): Promise<void> {
    while (this.draining) await this.draining
  }

  /**
   * ТЗ V39-05: единственный вход для записи ГЛАВНОГО потока (fallback-скан,
   * fallback-коммит). Если воркер жив — он сначала фенсится до подтверждённого
   * выхода (два писателя одной БД невозможны); на время записи спавн нового
   * воркера ждёт. Возвращает результат fn.
   */
  async runMainThreadWrite<T>(fn: () => T | Promise<T>): Promise<T> {
    while (this.mainWriting) await this.mainWriting
    if (this.worker) await this.terminateForFence("право записи передаётся главному потоку (fallback)")
    await this.writerBarrier()
    let release!: () => void
    const lock = new Promise<void>(resolve => { release = resolve })
    this.mainWriting = lock
    try {
      return await fn()
    } finally {
      if (this.mainWriting === lock) this.mainWriting = null
      release()
    }
  }

  private async spawn(): Promise<Worker | null> {
    if (this.closed) return null
    if (this.worker && !this.workerBroken) return this.worker
    if (this.workerBroken) return null
    if (this.spawning) return this.spawning
    this.spawning = (async () => {
      // Новый воркер не получает право записи, пока старый не вышел и пока
      // главный поток не закончил fallback-запись (один писатель на проект).
      await this.writerBarrier()
      while (this.mainWriting) await this.mainWriting
      if (this.closed) return null
      const outDir = await this.compileWorker()
      if (!outDir) {
        // Компиляция недоступна — тоже путь перезапуска: backoff → cooldown,
        // а не вечный workerBroken (раньше один сбой компиляции отключал
        // воркер до перезапуска процесса хаба).
        this.scheduleRestart("компиляция бандла воркера недоступна")
        return null
      }
      try {
        const worker = new Worker(path.join(outDir, "worker-entry.js"), { stdout: true, stderr: true })
        worker.unref()
        const gen = ++this.generation
        worker.on("message", (reply: WorkerReply) => {
          const entry = this.pending.get(reply.requestId)
          // Поздний ACK чужого поколения не закрывает запрос нового.
          if (!entry || entry.gen !== gen) return
          if (reply.type === "progress") return // прогресс не завершает запрос
          this.pending.delete(reply.requestId)
          if (reply.type === "error") entry.reject(new Error(reply.message ?? "ошибка воркера индекса"))
          else entry.resolve(reply)
        })
        worker.on("error", error => {
          this.failAll(error, gen)
          if (this.worker === worker) {
            this.worker = null
            this.scheduleRestart("воркер индекса упал")
          }
        })
        worker.on("exit", code => {
          // ТЗ-АРХ-1 §3.15.5 (фикс B-09): exit(0) тоже немедленно отклоняет
          // pending СВОЕГО поколения. ТЗ V39-05: exit старого поколения
          // (после fencing/рестарта) НЕ сбрасывает новый хост.
          this.failAll(new Error(`воркер индекса завершился с кодом ${code}`), gen)
          if (this.worker === worker) {
            this.worker = null
            if (code !== 0) this.scheduleRestart(`воркер индекса завершился с кодом ${code}`)
          }
        })
        this.worker = worker
        return worker
      } catch (error) {
        this.scheduleRestart(error instanceof Error ? error.message : String(error))
        return null
      }
    })()
    const spawned = await this.spawning
    this.spawning = null
    return spawned
  }

  private failAll(error: Error, gen?: number): void {
    for (const [id, entry] of this.pending) {
      if (gen !== undefined && entry.gen !== gen) continue
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  /** ТЗ-АРХ-4-АУДИТ (P1-10): аннулирование права писателя. Таймаут WRITE-запроса
   * не оставляет старого воркера живым: иначе он продолжал писать SQLite,
   * пока главный поток уже выполнял fallback-коммит — два писателя одной БД.
   * Воркер терминируется, все pending отклоняются (вызывающие уходят в
   * фоллбэк/чтение), рестарт — по обычному backoff. */
  private terminateForFence(reason: string): Promise<void> {
    const worker = this.worker
    this.worker = null
    // ТЗ V39-05: draining — до подтверждённого выхода потока право записи
    // не получает ни fallback, ни новый воркер; pending отклоняются ПОСЛЕ
    // выхода (исход записи старого писателя — неопределённый, не «коммит»).
    const gen = this.generation
    const drained = (async () => {
      if (!worker) return
      const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()))
      try { await worker.terminate() } catch { /* уже мёртв */ }
      await exited.catch(() => {})
    })()
    const barrier = drained.finally(() => {
      this.failAll(new Error(`воркер индекса остановлен (fencing): ${reason}; исход незавершённой записи неизвестен`), gen)
      if (this.draining === barrier) this.draining = null
      try { worker?.stdout?.destroy() } catch { /* ignore */ }
      try { worker?.stderr?.destroy() } catch { /* ignore */ }
      this.scheduleRestart(`fencing: ${reason}`)
    })
    this.draining = barrier
    return barrier
  }

  private request(message: Record<string, unknown>, timeoutMs = 120_000): Promise<WorkerReply> | null {
    const worker = this.worker
    if (!worker || this.workerBroken) return null
    const requestId = this.nextRequestId++
    const gen = this.generation
    return new Promise<WorkerReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        // P1-10: все запросы воркера — записи (scan/index/commit): таймаут
        // фенсит писателя. ТЗ V39-05: отказ — только ПОСЛЕ подтверждённого
        // выхода потока, чтобы fallback вызывающего не стал вторым писателем.
        void this.terminateForFence("таймаут запроса к воркеру индекса").then(() => reject(new Error("таймаут запроса к воркеру индекса (писатель остановлен, исход записи неизвестен)")))
      }, timeoutMs)
      this.pending.set(requestId, {
        gen,
        resolve: reply => { clearTimeout(timer); resolve(reply) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      worker.postMessage({ ...message, requestId })
    })
  }

  /** Жив ли воркер прямо сейчас. */
  get alive(): boolean {
    return !!this.worker && !this.workerBroken
  }

  /**
   * Запуск массовой индексации корней. Возвращает итог или null, если воркер
   * недоступен (вызывающая сторона переходит на чанкованный фоллбэк).
   */
  async scan(request: {
    dbPath: string
    projectRoot: string
    roots: string[]
    maxFileBytes: number
    onProgress?: (done: number, total: number) => void
    snapshotGeneration?: number
  }): Promise<{ totalFiles: number; indexed: number; truncated: boolean; incomplete: boolean; unknown: number; snapshotGeneration?: number } | null> {
    const worker = await this.spawn()
    if (!worker) return null
    const port = worker
    const requestId = this.nextRequestId++
    const progressHandler = (reply: WorkerReply) => {
      if (reply.type === "progress") request.onProgress?.(reply.done ?? 0, reply.total ?? 0)
    }
    port.on("message", progressHandler)
    try {
      // Аудит c22 (P1-8): колбэк onProgress НЕ сериализуется postMessage'ом —
      // раньше structuredClone падал тихим DataCloneError, и скан с прогрессом
      // всегда возвращался в чанкованный фоллбэк главного потока.
      const payload: Record<string, unknown> = { ...request }
      delete payload.onProgress
      const reply = await new Promise<WorkerReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId)
          // P1-10 / V39-05: скан — тоже писатель; отказ после выхода потока.
          void this.terminateForFence("таймаут сканирования индекса").then(() => reject(new Error("таймаут сканирования индекса (писатель остановлен)")))
        }, 300_000)
        this.pending.set(requestId, {
          gen: this.generation,
          resolve: value => { clearTimeout(timer); resolve(value) },
          reject: error => { clearTimeout(timer); reject(error) },
        })
        port.postMessage({ type: "scan", requestId, ...payload })
      })
      return { totalFiles: reply.totalFiles ?? 0, indexed: reply.indexed ?? 0, truncated: reply.truncated === true, incomplete: reply.incomplete === true, unknown: reply.unknown ?? 0, snapshotGeneration: reply.snapshotGeneration }
    } catch {
      return null
    } finally {
      port.off("message", progressHandler)
    }
  }

  /**
   * Приоритетный одиночный реиндекс: графы уже разобраны главным потоком
   * (dirtyOverlay), воркер только коммитит их в SQLite (мс).
   * Аудит c22 (P1-8): спавн воркера встроен в ЦЕПОЧКУ — раньше неспавненный
   * воркер молча возвращал null, и коммит уходил в ПИШУЩИЙ fallbackDb
   * главного потока; позже спавнившийся воркер писал ту же БД параллельно
   * (риск SQLITE_BUSY). Возвращает промис коммита либо null, если воркер
   * так и не поднялся (вызывающая сторона переходит на фоллбэк).
   */
  commitGraphs(dbPath: string, graphs: ParsedFileGraph[], deletedPaths?: string[]): Promise<WorkerReply> {
    // ТЗ-c22 (B-06): удалённые файлы чистятся из files/symbols/symbols_fts
    // в той же транзакции коммита — файлы-призраки больше не живут до 30 с.
    // Аудит c22 (P1-8): спавн воркера встроен в ЦЕПОЧКУ — раньше неспавненный
    // воркер молча возвращал null, и коммит уходил в ПИШУЩИЙ fallbackDb
    // главного потока (параллельный писатель той же БД). Недоступность
    // воркера = REJECT: вызывающая сторона честно уходит в фоллбэк, а любое
    // РАЗРЕШЕНИЕ промиса означает «коммит принят» (включая стабы тестов).
    return this.spawn().then(worker => {
      if (!worker) throw new Error("воркер индекса недоступен (спавн не удался)")
      const request = this.request({ type: "commit", dbPath, graphs, deletedPaths })
      if (!request) throw new Error("воркер индекса недоступен (после спавна)")
      return request
    })
  }

  /** Закрытие воркера и дескрипторов (Windows EBUSY-совместимость).
   * ТЗ-АРХ-1 §3.15.5 (фикс B-09): ВСЕ таймеры (restart/cooldown/exit/kill)
   * очищаются в finally — close() не оставляет «зомби»-таймеров, держащих
   * цикл событий или перезапускающих воркер после закрытия. */
  async close(): Promise<void> {
    this.closed = true
    const worker = this.worker
    this.worker = null
    // ТЗ V39-05: незавершённая запись — неопределённость, а не успешный коммит.
    this.failAll(new Error("воркер индекса закрыт; исход незавершённой записи неизвестен"))
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const sleep = (ms: number) => new Promise<void>(resolve => { const t = setTimeout(() => { timers.delete(t); resolve() }, ms); timers.add(t) })
    try {
      // Прежний писатель после fencing — дождаться его выхода.
      await this.writerBarrier()
      if (!worker) return
      // ТЗ V39-05: close() возвращает управление только ПОСЛЕ события exit:
      // таймер ожидания мягкого закрытия и terminate — РАЗНЫЕ шаги, выход из
      // ожидания больше не отменяет убийство потока.
      const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()))
      try { worker.postMessage({ type: "close", requestId: this.nextRequestId++ }) } catch { /* поток уже недоступен */ }
      const graceful = await Promise.race([exited.then(() => true), sleep(1500).then(() => false)])
      if (!graceful) {
        try { await worker.terminate() } catch { /* уже мёртв */ }
        await Promise.race([exited, sleep(5000)])
      }
    } finally {
      for (const t of timers) clearTimeout(t)
      timers.clear()
      if (this.restartTimer) {
        clearTimeout(this.restartTimer)
        this.restartTimer = null
      }
      if (this.cooldownTimer) {
        clearTimeout(this.cooldownTimer)
        this.cooldownTimer = null
      }
      // Хэндлы stdio-пайпов воркера не закрываются ни exit-ом, ни terminate()
      // (проявлялось: bench:economy завершал работу, но процесс не выходил —
      // держали 3 MessagePort). Закрываем детерминированно.
      try { worker?.stdout?.destroy() } catch { /* ignore */ }
      try { worker?.stderr?.destroy() } catch { /* ignore */ }
    }
  }
}
