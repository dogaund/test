/**
 * Фасад Контура 1 в главном потоке.
 *
 *  - Чтение: строго readonly-соединение SQLite (WAL-параллельность: чтение
 *    0.2–1.5 мс, никогда не ждёт пишущую транзакцию воркера).
 *  - Свежесть: каждый запрос делает fs.statSync (~0.05 мс); при расхождении
 *    (mtime, size) — с/headerный реиндекс одного файла ДО ответа (3–12 мс).
 *  - DirtyOverlay: RAM-слой до 32 графов — на микросекунде после apply_patch
 *    чтение уже видит новые номера строк, коммит в SQLite догорает в воркере.
 *  - Массовая индексация: node:worker_threads (worker-host.ts); при недоступности
 *    воркера — чанкованный фоллбэк с уступками event loop.
 *
 * Инвариант Zero-Rewrite: методы только ЧИТАЮТ граф и возвращают текст для
 * НОВЫХ tool-сообщений; system-prompt и прошлые сообщения не затрагиваются.
 */
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import type Database from "better-sqlite3"
import { getCacheDir } from "../cache-dir"
import { closeQuietly, openCodeGraphDbRead } from "./schema"
import { parseFileGraph } from "./indexer-core"
import { CodeIndexWorkerHost } from "./worker-host"
import { toCanonicalPath } from "./canonical"
import { DirtyOverlayStore, type OverlayReceipt } from "./overlay-store"
import { OverlayAwareQueryLayer, type SymbolRow } from "./query-view"
import { globalSymbolRefs, renderSymbolRefs, fileDependencyGraph, type RefsContext } from "./refs-renderer"
import { renderFileOutline, folderOverview, renderOutlineSync, renderSymbolicExcerpt, renderSymbolSnippet, type OutlineContext } from "./outline-renderer"
import { ServicePool } from "./service-pool"
import { chunkedIndexFallback, commitGraphsFallback, lexicalFallbackSearch, type FallbackWriterHost } from "./fallback-writer"
import { WEB_NODE_EXT_RE, type ParsedFileGraph } from "./types"
import { neighborFileIds, rankCatalogFiles, type CatalogFileRow, type RankedCatalogFile } from "./context-catalog"

/** Строки символов/рёбер — единые типы слоя чтения (обратная совместимость
 *  публичного API service.ts: менеджер и тесты импортируют их отсюда). */
export type { SymbolRow, EdgeRow } from "./query-view"
export type { OverlayEntry } from "./overlay-store"

export interface CodeIndexToolSettings { enabled: boolean; maxFileBytes: number }

const OVERLAY_MAX = 32
const OVERLAY_TTL_MS = 120_000
const COMMIT_WAIT_MS = 20
/** ТЗ V39-04: потолок суммарного объёма графов в очереди коммита (байты
 *  исходников) — не только размер Map overlay. */
const MAX_INFLIGHT_COMMIT_BYTES = 32 * 1024 * 1024
/** ТЗ V39-04: ограниченный лексический fallback при неполном покрытии. */
const LEXICAL_FALLBACK = { maxFiles: 400, maxBytes: 8 * 1024 * 1024, maxHits: 20, timeMs: 1_500 }

function dbPathFor(projectRoot: string): string {
  const key = createHash("sha1").update(projectRoot).digest("hex").slice(0, 20)
  return path.join(getCacheDir(), "code-graphs", `${key}.sqlite`)
}

export class CodeIndexService {
  readonly projectRoot: string
  readonly dbPath: string
  private readDb: Database.Database | null | undefined
  private fallbackDb: Database.Database | null = null
  /** ТЗ-АРХ-1 §3.15.3: overlay вынесен в DirtyOverlayStore (rev/committed). */
  private overlay = new DirtyOverlayStore({ max: OVERLAY_MAX, ttlMs: OVERLAY_TTL_MS })
  /** Единый слой чтения DB + overlay + tombstones (ТЗ-АРХ-1, Столп 6). */
  private query: OverlayAwareQueryLayer
  /** Монотонная ревизия БД (кэш getRepoMap инвалидируется по ней). */
  private dbRev = 0
  private workerHost = new CodeIndexWorkerHost()
  private scanPromise: Promise<void> | null = null
  private lastScanAt = 0
  /** ТЗ-АРХ-4-АУДИТ (P1-09/I2): последний скан вышел за лимит обхода —
   * покрытие частичное; чтения обязаны это видеть, а не молчать. */
  private lastScanTruncated = false
  /** ТЗ V39-04: число файлов с неизвестным исходом последнего скана. */
  private lastScanUnknown = 0
  /** P1-09: поколение dirty-эпохи — различает «0 до скана» (первый скан —
   * ответ на грязь) и «0 ВО ВРЕМЯ скана» (изменения потеряны, не затирать). */
  private dirtyEpochGeneration = 0
  private closed = false

  constructor(projectRoot: string, private settings: () => CodeIndexToolSettings) {
    this.projectRoot = projectRoot
    this.dbPath = dbPathFor(projectRoot)
    this.query = new OverlayAwareQueryLayer({
      projectRoot,
      db: () => this.db(),
      overlay: this.overlay,
      dbRevision: () => this.dbRev,
      ensureFresh: absPath => this.ensureFresh(absPath),
    })
  }

  /** Обновление провайдера настроек (галочка «кодовый индекс» в UI). */
  updateSettings(provider: () => CodeIndexToolSettings): void {
    this.settings = provider
  }

  private get enabled(): boolean { return this.settings().enabled }

  private db(): Database.Database | null {
    if (this.readDb === undefined) {
      this.readDb = openCodeGraphDbRead(this.dbPath)
      if (this.readDb) this.dbRev++
    }
    return this.readDb
  }

  private reopenDb(): void {
    closeQuietly(this.readDb ?? null); this.readDb = undefined; this.dbRev++
  }

  /** Фоновые коммиты reindexFilesNow (worker ИЛИ фоллбэк) — для waitCommits. */
  private readonly activeCommits = new Set<Promise<unknown>>()
  /** ТЗ V39-04: объём графов в незавершённых коммитах (байты). */
  private inflightCommitBytes = 0

  /** Аудит тестов ARCH4 (§4): подтверждённая готовность фоновых коммитов
   *  (fallbackDb закрыт, overlay-квитанции сняты) — вместо sleep() в тестах. */
  async waitCommits(): Promise<void> {
    while (this.activeCommits.size) await Promise.allSettled([...this.activeCommits])
  }

  /* ------------------------------------------------------------------ */
  /* Индексация                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Фоновая индексация проекта (устойчивая: повторный вызов во время скана
   * возвращает тот же промис; скан не чаще раза в 30 с без необходимости).
   */
  ensureIndexed(): Promise<void> {
    if (this.closed || !this.enabled) return Promise.resolve()
    if (this.scanPromise) return this.scanPromise
    if (Date.now() - this.lastScanAt < 30_000) return Promise.resolve()
    this.scanPromise = (async () => {
      const roots = [this.projectRoot]
      const maxFileBytes = this.settings().maxFileBytes
      const generationAtStart = this.dirtyEpochGeneration
      const staleAtStart = [...this.overlay.staleIterable()]
      const result = await this.workerHost.scan({ dbPath: this.dbPath, projectRoot: this.projectRoot, roots, maxFileBytes, snapshotGeneration: generationAtStart })
      // ТЗ V39-04: truncated/неопределённость — из самого обхода (воркер или
      // fallback по ОДНИМ правилам), а не вывод из числа файлов.
      const walked = result
        ? { truncated: result.truncated || result.incomplete, unknown: result.unknown }
        : await this.chunkedIndex(roots, maxFileBytes)
      this.lastScanTruncated = walked.truncated
      this.lastScanUnknown = walked.unknown
      // ТЗ V39-04: полный (не усечённый, без неизвестных) обход перечитал всё,
      // что изменилось на диске, — DB достоверна для путей, помеченных stale
      // ДО начала скана.
      if (!walked.truncated && walked.unknown === 0) {
        for (const p of staleAtStart) if (!this.overlay.has(p)) this.overlay.clearStale(p)
        if (this.overlay.staleCount === Number.POSITIVE_INFINITY && this.dirtyEpochGeneration === generationAtStart) this.overlay.resetStale()
      }
      // ТЗ-АРХ-4-АУДИТ (P1-09): консольная команда могла переписать файлы
      // ВО ВРЕМЯ скана — bumpDirtyEpoch() сбросил lastScanAt в 0, и прежнее
      // присвоение Date.now() ЗАТИРАЛО этот сброс: изменения терялись до
      // следующего 30-секундного окна. Поколение эпохи сравнивается со
      // стартовым: bump ВО ВРЕМЯ скана оставляет троттлинг открытым.
      if (this.dirtyEpochGeneration === generationAtStart) this.lastScanAt = Date.now()
      this.reopenDb()
    })().catch(() => {}).then(() => { this.scanPromise = null })
    return this.scanPromise
  }

  /** Чанкованный фоллбэк без воркера: уступает event loop между файлами.
   * ТЗ V39-04: тот же обход (walkRoots), та же классификация
   * (classifyIndexCandidate) и те же правила коммита, что у воркера; лимит —
   * на каждом файле, каталог читается потоково. ТЗ V39-05: запись — только
   * после барьера писателя (прежний воркер подтвердил выход). */
  private async chunkedIndex(roots: string[], maxFileBytes: number): Promise<{ truncated: boolean; unknown: number }> {
    return this.workerHost.runMainThreadWrite(() => chunkedIndexFallback(this.fallbackWriter(), roots, maxFileBytes))
  }

  private parseSafely(absPath: string, relPath: string, maxFileBytes: number): ParsedFileGraph | null {
    try {
      const stat = fs.statSync(absPath)
      if (!stat.isFile() || stat.size > maxFileBytes || stat.size === 0) return null
      const text = fs.readFileSync(absPath, "utf8")
      if (text.includes("\0")) return null
      return parseFileGraph({ absPath, relPath, projectRoot: this.projectRoot, text, mtimeMs: stat.mtimeMs, sizeBytes: stat.size })
    } catch {
      return null
    }
  }

  /**
   * Мгновенный апдейт на запись (apply_patch/write_file/rollback_edits):
   * файлы парсятся в главном потоке (3–12 мс), графы ложатся в dirtyOverlay,
   * коммит уходит в воркер с дедлайном ожидания 20 мс. Чтение уже на следующей
   * микросекунде видит новые номера строк — из overlay.
   */
  async reindexFilesNow(paths: string[]): Promise<void> {
    if (this.closed || !this.enabled || !paths.length) return
    const maxFileBytes = this.settings().maxFileBytes
    const graphs: ParsedFileGraph[] = []
    // ТЗ-c22 (B-06): удалённые файлы (apply_patch Delete File / rm) тоже
    // получают немедленную реакцию — раньше parseSafely возвращал null, графы
    // пустели и функция выходила ДО коммита: файл-призрак жил в SQLite и
    // symbols_fts до 30 секунд (до следующего полного скана).
    const deletedPaths: string[] = []
    // ТЗ-АРХ-1 §3.15.3: квитанции {rev, token} — удаление записи из overlay
    // при завершении коммита выполняется ТОЛЬКО при совпадении ревизий
    // (ABA-защита: повторная правка того же файла успела создать новую запись).
    const receipts = new Map<string, OverlayReceipt>()
    // c21 (аудит, B6/P1): тихая обрезка paths.slice(0, 5) убрана — 6-й и
    // далее файлы apply_patch нарушали Zero-Stale-Lines (следующее чтение
    // видело устаревшие номера строк). Парсинг 3–12 мс/файл, overlay и
    // evict держат память; экстеншн- и размер-фильтры остаются.
    for (const raw of paths) {
      // Аудит тестов ARCH4 (§3): симлинк корня канонизируется — реиндекс
      // через любой из путей попадает в тот же индекс.
      const rawAbs = path.isAbsolute(raw) ? raw : path.resolve(this.projectRoot, raw)
      const absPath = toCanonicalPath(rawAbs).real
      if (!WEB_NODE_EXT_RE.test(path.basename(absPath))) continue
      const relPath = path.relative(this.projectRoot, absPath).split(path.sep).join("/")
      if (relPath.startsWith("..")) continue
      const graph = this.parseSafely(absPath, relPath, maxFileBytes)
      if (graph) {
        graphs.push(graph)
        receipts.set(absPath, this.overlay.setGraph(graph))
      } else if (!fs.existsSync(absPath)) {
        deletedPaths.push(absPath)
        receipts.set(absPath, this.overlay.setTombstone(absPath))
      } else {
        // ТЗ-АРХ-4-АУДИТ (P1-10): существующий, но непарсируемый файл (слишком
        // большой/пустой/бинарный) получает TOMBSTONE, а не тихое удаление из
        // overlay: раньше DB продолжала отдавать СТАРЫЙ граф, а его digest
        // участвовать в иммунитете устаревшего чтения (file-observations).
        // Коммит чистит старые строки из SQLite (ghost-механизм), чтения
        // честно видят «символов нет».
        deletedPaths.push(absPath)
        receipts.set(absPath, this.overlay.setTombstone(absPath))
      }
    }
    this.overlay.evict()
    if (!graphs.length && !deletedPaths.length) return
    // ТЗ V39-04: бэкпрессер очереди коммитов по ОБЪЁМУ графов.
    const batchBytes = graphs.reduce((n, g) => n + g.sizeBytes, 0)
    while (this.inflightCommitBytes > 0 && this.inflightCommitBytes + batchBytes > MAX_INFLIGHT_COMMIT_BYTES && this.activeCommits.size) {
      await Promise.race([...this.activeCommits])
    }
    this.inflightCommitBytes += batchBytes
    // Аудит c22 (P1-8): commitGraphs сам спавнит воркера (цепочка spawn →
    // request). Раньше request() молча возвращал null для неспавненного
    // воркера, фоллбэк открывал ПИШУЩИЙ fallbackDb в главном потоке, а позже
    // спавнившийся воркер писал ту же БД параллельно (риск SQLITE_BUSY).
    const commitPromise = this.workerHost.commitGraphs(this.dbPath, graphs, deletedPaths)
    try {
      await Promise.race([commitPromise, new Promise(resolve => setTimeout(resolve, COMMIT_WAIT_MS))])
    } catch {
      // воркер не успел/упал — overlay продолжает служить чтениям;
      // фоллбэк-коммит выполнит rejection-обработчик ниже
    }
    // c21 (аудит, B6/P1): завершение коммита обрабатывается в фоне —
    // reindexFilesNow не блокирует ensureFresh и вызовы инструментов.
    // ТЗ-АРХ-1 §3.15.3: запись удаляется только при current.rev ===
    // committedRev (ABA-защита) — повторная правка не теряет свежий граф.
    // Аудит c22 (P1-8): воркер принял коммит → пишущий fallbackDb главного
    // потока закрывается (один писатель); воркер не поднялся (null) или
    // упал → фоллбэк-коммит в главном потоке выполняется ЗДЕСЬ ЖЕ, в фоне.
    // Аудит тестов ARCH4 (§4): settled трекается в activeCommits —
    // waitCommits() даёт подтверждённую готовность без sleep.
    const settled = commitPromise.then(() => {
      // Воркер принял коммит (любое разрешение промиса — включая стабы тестов):
      // пишущий fallbackDb главного потока больше не нужен (P1-8: один писатель).
      if (this.fallbackDb) {
        closeQuietly(this.fallbackDb)
        this.fallbackDb = null
      }
      for (const [absPath, receipt] of receipts) this.overlay.commitEntry(absPath, receipt)
      this.reopenDb()
    }, () =>
      // Воркер недоступен/упал — фоллбэк-коммит в главном потоке (P1-8).
      // ТЗ V39-05: только после подтверждённого выхода прежнего писателя.
      this.workerHost.runMainThreadWrite(() => commitGraphsFallback(this.fallbackWriter(), graphs, deletedPaths, receipts)),
    )
    this.activeCommits.add(settled)
    void settled.finally(() => { this.activeCommits.delete(settled); this.inflightCommitBytes = Math.max(0, this.inflightCommitBytes - batchBytes) })
  }

  /** ARCH5 §3.5: пишущий фоллбэк главного потока — code-index/fallback-writer.ts. */
  private fallbackWriter(): FallbackWriterHost {
    return {
      dbPath: this.dbPath,
      projectRoot: this.projectRoot,
      getFallbackDb: () => this.fallbackDb,
      setFallbackDb: db => { this.fallbackDb = db },
      reopenDb: () => this.reopenDb(),
      commitOverlay: receipts => { for (const [absPath, receipt] of receipts ?? []) this.overlay.commitEntry(absPath, receipt) },
    }
  }

  /* ------------------------------------------------------------------ */
  /* Свежесть                                                             */
  /* ------------------------------------------------------------------ */

  /** Проверка (mtime, size) одного файла; при расхождении — приоритетный реиндекс.
   * ТЗ-c22 (E-06b): снимок границ символов файла. */
  async ensureFresh(absPath: string): Promise<void> {
    const overlayEntry = this.overlay.get(absPath)
    let stat: fs.Stats
    try {
      stat = fs.statSync(absPath)
    } catch {
      // ТЗ-c22 (B-06): файл удалён с диска (ENOENT), но мог остаться в files —
      // раньше тихий return оставлял призрак в SQLite до 30 секунд.
      if (!overlayEntry?.deleted) await this.reindexFilesNow([absPath])
      return
    }
    if (overlayEntry && !overlayEntry.deleted && overlayEntry.graph.mtimeMs === stat.mtimeMs && overlayEntry.graph.sizeBytes === stat.size) return
    const db = this.db()
    if (!db) {
      if (!overlayEntry) await this.reindexFilesNow([absPath])
      return
    }
    const row = db.prepare("SELECT mtime_ms, size_bytes FROM files WHERE abs_path = ?").get(absPath) as { mtime_ms: number; size_bytes: number } | undefined
    if (!row || row.mtime_ms !== stat.mtimeMs || row.size_bytes !== stat.size || this.overlay.isStale(absPath)) {
      // ТЗ V39-04: путь с неподтверждённой DB-версией перечитывается всегда.
      await this.reindexFilesNow([absPath])
    }
  }

  /** Эпоха грязи после консольных команд (prettier/eslint --fix/git checkout). */
  bumpDirtyEpoch(): void {
    // c19 (аудит, P1 §5.1 #4): консольная команда могла переписать ЛЮБЫЕ файлы
    // проекта — принудительно сбрасываем троттлинг ensureIndexed (30 с), чтобы
    // следующий запрос к индексу сделал полный stat-diff, а не ждал lastScanAt.
    // statSync-проверка каждого чтения по-прежнему покрывает точечные правки.
    // P1-09: поколение инкрементируется — идущий скан не затрёт сброс по
    // завершении (lastScanAt остаётся 0 до следующего полного прохода).
    this.dirtyEpochGeneration++
    this.lastScanAt = 0
  }

  /* ------------------------------------------------------------------ */
  /* Инструменты                                                          */
  /* ------------------------------------------------------------------ */

  private resolveToolPath(rawPath: string): string {
    // Аудит тестов ARCH4 (§3): симлинк корня канонизируется — данные видны
    // через оба пути (единый ключ пула A-10.1).
    const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(this.projectRoot, rawPath)
    return toCanonicalPath(abs).real
  }

  /**
   * code_outline: мульти-языковой скелет файла (или обзор архитектуры папки).
   * ~150–350 токенов вместо 4 000–12 000 за чтение файла целиком.
   * ТЗ-c18 v2 §6.1 (аудит c19, P2): exportedOnly/maxDepth/maxFiles/includeImports
   * прокидываются из схемы инструмента (дефолты: файл — exportedOnly:false,
   * includeImports:true; директория — exportedOnly:true, maxDepth:3, maxFiles:40).
   */
  private outlineContext(): OutlineContext {
    return { query: this.query, projectRoot: this.projectRoot, db: () => this.db(), overlay: this.overlay }
  }

  async getOutline(rawPath: string, opts?: { exportedOnly?: boolean; maxDepth?: number; maxFiles?: number; includeImports?: boolean }): Promise<string | null> {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(absPath)
    } catch {
      return null
    }
    // ТЗ-c22 (B-08): для ДИРЕКТОРИИ сначала полный скан (folderOverview на
    // холодном репозитории вообще не вызывал ensureIndexed и отдавал null).
    if (stat.isDirectory()) {
      await this.ensureIndexed()
      return folderOverview(this.outlineContext(), absPath, opts)
    }
    if (!stat.isFile() || !WEB_NODE_EXT_RE.test(path.basename(absPath))) return null
    await this.ensureFresh(absPath)
    // ТЗ-c22 (B-08): оглавление ОДНОГО файла не блокируется на полном скане
    // проекта (тысячи файлов на холодном репозитории) — ensureFresh уже
    // гарантировал актуальность этого файла; фоновая индексация нужна только
    // для imported_by/кросс-файловых связей и греется параллельно.
    void this.ensureIndexed().catch(() => { /* фоновый скан */ })
    return renderFileOutline(this.outlineContext(), absPath, opts)
  }

  // parseMeta удалён: рендеры используют parseSymbolMeta из query-view.ts

  /**
   * code_search: FTS5-поиск (camelCase/kebab/кириллица) с фильтрами по языку,
   * виду символа, inline-атрибутам, пути и экспорту. 100–300 токенов.
   * ТЗ-c18 v2 §6.2 (аудит c19, P2): path и exportedOnly прокидываются
   * из схемы инструмента (раньше валидировались и молча отбрасывались).
   *
   * Аудит c22 (P0-6/P1-7): структурированное ядро поиска — SymbolRow[] без
   * форматирования. Потребители: searchSymbols (инструмент code_search) и
   * code_search({query}). ТЗ-АРХ-1 §3.15.3: само ядро (SQL + overlay +
   * нормализация lang — фиксы A-10.4) живёт в OverlayAwareQueryLayer.search;
   * сервис лишь гарантирует свежесть индекса перед запросом.
   */
  async searchSymbolRows(query: string, filters: { lang?: string; kind?: string; hasInlineStyle?: boolean; hasInlineHandler?: boolean; path?: string; paths?: string[]; exportedOnly?: boolean; limit?: number }): Promise<SymbolRow[]> {
    await this.ensureIndexed()
    return this.query.search(query, filters)
  }

  /** ТЗ-АРХ-4-АУДИТ (P1-09/I2): статус покрытия индекса. fresh — скан прошёл
   * полностью и недавно; building — идёт; stale — dirty-эпоха/ещё не сканиро-
   * вался; partial — последний обход вышел за лимит. Пустой результат при
   * не-fresh покрытии НЕ доказывает отсутствия (раньше «not found» был
   * внешне неотличим от полного результата). */
  coverage(): "fresh" | "building" | "stale" | "partial" {
    if (this.scanPromise) return "building"
    if (this.lastScanTruncated) return "partial"
    if (this.lastScanAt === 0) return "stale"
    // ТЗ V39-04: файлы с неизвестным состоянием (ошибка чтения) и пути со
    // сброшенным до коммита графом — не «fresh».
    if (this.lastScanUnknown > 0 || this.overlay.staleCount > 0) return "stale"
    return "fresh"
  }

  /** ТЗ V39-04: пометка покрытия для ЛЮБОГО (в т.ч. непустого) результата
   *  глобального поиска/графа. Пустая строка — покрытие полное. */
  coverageNote(): string {
    const coverage = this.coverage()
    if (coverage === "fresh") return ""
    const label = coverage === "building" ? "индекс ещё строится" : coverage === "partial" ? "индекс покрывает проект частично (лимит обхода)" : "индекс устарел для части файлов (изменения не подтверждены)"
    return `[покрытие: ${label} — результат может быть неполным или устаревшим; проверяй по файлам]`
  }

  /**
   * ТЗ V39-04: ограниченный лексический fallback по ФАЙЛАМ (источник истины)
   * при неполном покрытии: ≤ maxFiles файлов, ≤ maxBytes, ≤ maxHits
   * совпадений, ≤ timeMs. Возвращает «путь:строка  текст».
   */
  lexicalFallback(needle: string, limits: Partial<typeof LEXICAL_FALLBACK> = {}): { hits: string[]; truncated: boolean } {
    return lexicalFallbackSearch(this.projectRoot, this.settings().maxFileBytes, needle, { ...LEXICAL_FALLBACK, ...limits })
  }

  /** Честная пометка к пустому результату при не-fresh покрытии (P1-09). */
  private emptyCoverageNote(): string {
    const coverage = this.coverage()
    if (coverage === "fresh") return ""
    const label = coverage === "building" ? "индекс ещё строится" : coverage === "partial" ? "индекс покрывает проект частично (достигнут лимит обхода)" : "индекс устарел (недавние изменения ещё не просканированы)"
    return `\n[${label}: пустой результат не доказывает отсутствия — повтори позже или используй grep_files]`
  }

  async searchSymbols(query: string, filters: { lang?: string; kind?: string; hasInlineStyle?: boolean; hasInlineHandler?: boolean; path?: string; exportedOnly?: boolean; limit?: number }): Promise<string> {
    if (!this.enabled) return "индекс кода выключен в настройках хаба"
    const filtered = await this.searchSymbolRows(query, filters)
    if (!filtered.length) return `совпадений по «${query}» не найдено${this.emptyCoverageNote()}`
    // ТЗ V39-04: непустой результат при неполном покрытии тоже помечается.
    const note = this.coverageNote()
    if (note) {
      const lines = filtered.map(r => `${r.rel_path}:${r.start_line}  ${r.signature.slice(0, 110)}${r.exported ? " [export]" : ""}`)
      return `Найдено символов: ${filtered.length}\n${lines.join("\n")}\n${note}`
    }
    const lines = filtered.map(r => `${r.rel_path}:${r.start_line}  ${r.signature.slice(0, 110)}${r.exported ? " [export]" : ""}`)
    return `Найдено символов: ${filtered.length}\n${lines.join("\n")}`
  }

  /**
   * code_symbol: точное тело символа из файла + его прямые связи (1-hop).
   */
  async getSymbolSnippet(rawPath: string, symbolIdOrName: string): Promise<string | null> {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    await this.ensureFresh(absPath)
    const symbols = this.query.symbolsOf(absPath)
    const symbol = symbols.find(s => s.symbol_id === symbolIdOrName || s.qualified_name === symbolIdOrName || s.name === symbolIdOrName)
    if (!symbol) return null
    const text = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8").split("\n") : []
    return renderSymbolSnippet(symbol, text, this.query.edgesOfFiles([absPath]))
  }

  /** ТЗ-c22 (E-03b): кэшируемая компактная Repo Map (~1–2k токенов) из графа
   *  edges. ТЗ-АРХ-1 §3.15.3: построение и кэш по (dbRevision, overlayRevision)
   *  живут в OverlayAwareQueryLayer — на повторных вызовах 0 SQL (ТЗ §8.2:
   *  ≥3× быстрее), один GROUP BY-проход вместо 2N коррелированных подзапросов.
   *  Генерируется ОДИН раз на чат/чекпоинт и фиксируется в неизменяемом
   *  префиксе — перегенерация на каждом ходу запрещена (Prompt Cache). */
  async getRepoMap(opts: { maxTokens?: number; focusPaths?: string[] } = {}): Promise<string | null> {
    if (!this.enabled) return null
    await this.ensureIndexed()
    if (!this.db()) return null
    return this.query.getRepoMap(opts)
  }

  /** ARCH7 §4.3 (этап 7.6b): отпечаток индекса rel_path → file_sha256 всех файлов —
   *  мера «индекс изменился > 5 %» для карты в <state>. null — индекс выключен/не открыт. */
  fileDigestsSync(): Map<string, string> | null {
    if (!this.enabled) return null
    const db = this.db()
    if (!db) return null
    const rows = db.prepare("SELECT rel_path, file_sha256 FROM files").all() as Array<{ rel_path: string; file_sha256: string }>
    return new Map(rows.map(row => [row.rel_path, row.file_sha256]))
  }

  /** X17 (bench drex-context-controller): кандидаты каталога — PageRank по графу
   *  импортов со смещением к фокусным файлам (context-catalog.rankCatalogFiles).
   *  Только чтение SQLite; overlay не учитывается (каталог строится на свежем
   *  проекте до первого хода). null — индекс выключен/не открыт. */
  async catalogFiles(opts: { focusRels?: string[]; limit?: number } = {}): Promise<RankedCatalogFile[] | null> {
    if (!this.enabled) return null
    await this.ensureIndexed()
    const graph = this.fileGraphSync()
    if (!graph) return null
    return rankCatalogFiles(graph.files, graph.edges, new Set(opts.focusRels ?? []), opts.limit ?? 80)
  }

  /** X17: соседи файлов по рёбрам импорта/ссылок (в обе стороны), без самих файлов. */
  async catalogNeighbors(relPaths: string[], limit = 40): Promise<string[] | null> {
    if (!this.enabled) return null
    await this.ensureIndexed()
    const graph = this.fileGraphSync()
    if (!graph) return null
    const byRel = new Map(graph.files.map(f => [f.relPath, f.fileId] as const))
    const byId = new Map(graph.files.map(f => [f.fileId, f.relPath] as const))
    const selected = new Set(relPaths.map(r => byRel.get(r)).filter((id): id is number => id !== undefined))
    return neighborFileIds(graph.edges, selected).map(id => byId.get(id)).filter((r): r is string => !!r).slice(0, limit)
  }

  private fileGraphSync(): { files: CatalogFileRow[]; edges: Array<readonly [number, number]> } | null {
    const db = this.db()
    if (!db) return null
    try {
      const files = (db.prepare("SELECT file_id, rel_path, line_count FROM files").all() as Array<{ file_id: number; rel_path: string; line_count: number }>)
        .map(r => ({ fileId: r.file_id, relPath: r.rel_path, lineCount: r.line_count }))
      const edges = (db.prepare("SELECT DISTINCT from_file_id AS a, to_file_id AS b FROM edges WHERE to_file_id IS NOT NULL").all() as Array<{ a: number; b: number }>)
        .map(e => [e.a, e.b] as const)
      return { files, edges }
    } catch {
      return null
    }
  }

  /**
   * code_impact: граф зависимостей символа или DOM/CSS-цели — кто вызывает
   * функцию (включая onclick в HTML), какие правила и inline style влияют на
   * #id/.class, какой фронтенд бьёт в Node-роут.
   * ТЗ-АРХ-1 §3.15.3: чтение через OverlayAwareQueryLayer (ensureFresh цели —
   * внутри слоя); сервис только гарантирует построенность индекса.
   */
  async getImpact(rawPath: string, target: string): Promise<string | null> {
    if (!this.enabled) return null
    await this.ensureIndexed()
    if (!this.db()) return null
    return this.query.getImpact(this.resolveToolPath(rawPath), target)
  }

  /**
   * code_refs (ТЗ-c18 v2, этап B): единый инструмент вместо code_symbol +
   * code_impact. Четыре режима:
   *  a) {symbol} без path (c19, P1): глобальный поиск определений по таблицам
   *     symbols + edges — агент не откатывается на grep_files (ТЗ §6.3);
   *  b) {path, symbol} — тело символа (авто ≤ 120 строк) + imported_by файла
   *     + входящие/исходящие связи (включая onclick из HTML и эвристики)
   *     + транзитивные зависимые до depth + локальные алиасы импортёров;
   *  c) {target} — кросс-языковая цель '#id'/'.class'/'--var'/'METHOD /route'
   *     (граф влияния — бывший code_impact);
   *  d) только {path} — граф зависимостей файла: кто импортирует и что
   *     импортирует, direction/depth управляют транзитивностью.
   */
  private refsContext(): RefsContext {
    return { db: () => this.db(), query: this.query, overlay: this.overlay, projectRoot: this.projectRoot, settings: this.settings }
  }

  async getRefs(rawPath: string | undefined, opts: {
    symbol?: string
    target?: string
    direction?: "dependents" | "dependencies" | "both"
    depth?: number
    includeBody?: boolean
    includeLexical?: boolean
    maxRefs?: number
    maxNodes?: number
  }): Promise<string | null> {
    if (!this.enabled) return null
    await this.ensureIndexed()
    const db = this.db()
    if (!db) return null
    const maxRefs = Math.min(Math.max(opts.maxRefs ?? 40, 1), 100)
    // б) кросс-языковая цель: '#modal', '.active', '--brand', 'POST /api/pay'.
    if (opts.target && !opts.symbol) {
      const base = rawPath ? this.resolveToolPath(rawPath) : this.projectRoot
      return this.getImpact(base, opts.target)
    }
    // a) символ без path: глобальный поиск определений (c19, P1 — ТЗ §6.3).
    if (opts.symbol && !rawPath) {
      const single = await globalSymbolRefs(this.refsContext(), opts.symbol, { ...opts, maxRefs })
      if (single) return single
      return `[Символ "${opts.symbol}" не найден в индексе проекта. Проверь имя через code_search; возможно, файл ещё не проиндексирован (первая индексация в процессе).]`
    }
    // б) символ в файле: тело + imported_by + связи + транзитивные зависимые.
    if (opts.symbol && rawPath) {
      const absPath = this.resolveToolPath(rawPath)
      await this.ensureFresh(absPath)
      const symbols = this.query.symbolsOf(absPath)
      const symbol = symbols.find(s => s.symbol_id === opts.symbol || s.qualified_name === opts.symbol || s.name === opts.symbol)
      if (!symbol) return null
      return renderSymbolRefs(this.refsContext(), absPath, symbol, db, { ...opts, maxRefs })
    }
    // в) только путь: граф зависимостей файла.
    if (rawPath) {
      const absPath = this.resolveToolPath(rawPath)
      await this.ensureFresh(absPath)
      return fileDependencyGraph(this.refsContext(), absPath, maxRefs, opts.direction, Math.min(Math.max(opts.depth ?? 2, 1), 3), Math.min(Math.max(opts.maxNodes ?? 50, 1), 150))
    }
    return null
  }

  /**
   * Символы, целиком попавшие в диапазон строк (для file-observations:
   * иммунитет наблюдений к сдвигу строк через body_sha256).
   */
  async getSymbolsInRange(rawPath: string, start: number, end: number): Promise<Array<{ id: string; qualifiedName: string; bodySha256: string; startLine: number; endLine: number }>> {
    if (!this.enabled) return []
    const absPath = this.resolveToolPath(rawPath)
    try {
      const stat = fs.statSync(absPath)
      const overlayEntry = this.overlay.get(absPath)
      if (overlayEntry?.deleted) return []
      if (!(overlayEntry && !overlayEntry.deleted && overlayEntry.graph.mtimeMs === stat.mtimeMs)) {
        await this.ensureFresh(absPath)
      }
    } catch {
      return []
    }
    const symbols = this.query.symbolsOf(absPath)
    return symbols
      .filter(s => s.start_line >= start && s.end_line <= end && (s.end_line - s.start_line >= 0))
      .map(s => ({ id: s.symbol_id, qualifiedName: s.qualified_name, bodySha256: s.body_sha256, startLine: s.start_line, endLine: s.end_line }))
  }

  /**
   * ТЗ Точка 3 (синхронный контур staleFileReads): текущие body_sha256 символов
   * файла из readonly SQLite / dirtyOverlay — без ожиданий и свежести (свежесть
   * поддерживают reindexFilesNow после правок и ensureFresh перед чтениями).
   * null — файла нет в индексе (иммунитет не применяется, штатная логика).
   */
  currentSymbolDigestsSync(absPath: string): Map<string, { bodySha256: string; startLine: number; endLine: number; qualifiedName: string }> | null {
    if (!this.enabled) return null
    const overlayEntry = this.overlay.get(absPath)
    // ТЗ-c22 (B-06/B-07): tombstone — файл удалён, иммунитет не применяется.
    if (overlayEntry?.deleted) return null
    const overlayGraph = overlayEntry && !overlayEntry.deleted ? overlayEntry.graph : undefined
    if (overlayGraph) {
      const map = new Map<string, { bodySha256: string; startLine: number; endLine: number; qualifiedName: string }>()
      for (const symbol of overlayGraph.symbols) {
        map.set(symbol.symbolId, { bodySha256: symbol.bodySha256, startLine: symbol.startLine, endLine: symbol.endLine, qualifiedName: symbol.qualifiedName })
      }
      return map.size ? map : null
    }
    const db = this.db()
    if (!db) return null
    const row = db.prepare("SELECT file_id FROM files WHERE abs_path = ?").get(absPath) as { file_id: number } | undefined
    if (!row) return null
    const symbols = db.prepare("SELECT symbol_id, body_sha256, start_line, end_line, qualified_name FROM symbols WHERE file_id = ?").all(row.file_id) as Array<{ symbol_id: string; body_sha256: string; start_line: number; end_line: number; qualified_name: string }>
    const map = new Map<string, { bodySha256: string; startLine: number; endLine: number; qualifiedName: string }>()
    for (const symbol of symbols) {
      map.set(symbol.symbol_id, { bodySha256: symbol.body_sha256, startLine: symbol.start_line, endLine: symbol.end_line, qualifiedName: symbol.qualified_name })
    }
    return map.size ? map : null
  }

  /**
   * ТЗ Точка 4: тело символа для ingest-дедупликации code_symbol — sync-контур
   * (нужно до рождения сообщения). null — символа нет.
   */
  symbolDigestSync(rawPath: string, symbolRef: string): { symbolId: string; bodySha256: string; startLine: number; endLine: number; qualifiedName: string } | null {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    const symbols = this.query.symbolsOf(absPath)
    const symbol = symbols.find(s => s.symbol_id === symbolRef || s.qualified_name === symbolRef || s.name === symbolRef)
    if (!symbol) return null
    return { symbolId: symbol.symbol_id, bodySha256: symbol.body_sha256, startLine: symbol.start_line, endLine: symbol.end_line, qualifiedName: symbol.qualified_name }
  }

  /** Информация о файле для Skeleton Guard: индексируем ли, строки, скелет. */
  async outlineForSkeletonGuard(rawPath: string, thresholdLines: number): Promise<{ lineCount: number; outline: string } | null> {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    let stat: fs.Stats
    let text: string
    try {
      stat = fs.statSync(absPath)
      if (!stat.isFile() || !WEB_NODE_EXT_RE.test(path.basename(absPath))) return null
      if (stat.size > this.settings().maxFileBytes) return null
      text = fs.readFileSync(absPath, "utf8")
    } catch {
      return null
    }
    // Ранний выход: файл ниже порога — рендер скелета не нужен вовсе.
    const lineCount = text.split("\n").length
    if (thresholdLines > 0 && lineCount <= thresholdLines) return null
    await this.ensureFresh(absPath)
    const outline = renderFileOutline(this.outlineContext(), absPath)
    if (!outline) {
      // файл не был индексирован — индексируем сейчас и рендерим повторно
      await this.reindexFilesNow([absPath])
      const retry = renderFileOutline(this.outlineContext(), absPath)
      if (!retry) return null
      return { lineCount, outline: retry }
    }
    return { lineCount, outline }
  }

  /** ТЗ-c22 (E-06a): лёгкий синхронный снимок символов файла (для диффа
   *  «до/после правки» в пост-патч микро-статусе). null — файла нет в индексе. */
  symbolsSnapshotSync(rawPath: string): Array<{ id: string; qualifiedName: string; bodySha256: string; startLine: number; endLine: number }> | null {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    const symbols = this.query.symbolsOf(absPath)
    return symbols.length ? symbols.map(s => ({ id: s.symbol_id, qualifiedName: s.qualified_name, bodySha256: s.body_sha256, startLine: s.start_line, endLine: s.end_line })) : null
  }

  /** ТЗ-c22 (E-05): синхронный AST-скелет файла для стадии компакции
   *  `skeletons` — из SQLite/overlay, без async и без I/O-ожидания (< 1 мс).
   *  Возвращает null, когда индекс не знает файл: вызывающий код (physical-
   *  compaction) прозрачно уходит на regex-скелет fileSkeleton().
   *  touchedSymbols — имена/qualifiedName правленых в сессии символов: их
   *  строки помечаются [edited]. */
  getOutlineSync(rawPath: string, opts: { maxLines?: number; maxChars?: number; highlightSymbols?: ReadonlySet<string> } = {}): string | null {
    if (!this.enabled) return null
    const absPath = this.resolveToolPath(rawPath)
    return renderOutlineSync(this.projectRoot, absPath, this.query.symbolsOf(absPath), this.query.fileInfoRow(absPath), opts)
  }

  /**
   * ТЗ Точка 5: символьный сборщик рабочего набора (symbolicFocusedExcerpt).
   * Вместо слепых окон ±30 строк — структурно целостный пакет по приоритетам:
   *   1) шапка связей файла (импорты/<script src>/<link>/importmap) — ≤ 15%;
   *   2) ПОЛНЫЕ тела затронутых символов (≤ 120 строк каждое) — ≤ 65%;
   *   3) 1-hop межъязыковой контекст (кнопка с onclick, CSS-правило с ⚠ inline
   *      override, CSS-переменные) — ≤ 20%.
   * null — файла нет в индексе: вызывающий код уходит на focusedExcerpt.
   */
  async symbolicFocusedExcerpt(rawPath: string, ranges: Array<[number, number]>, tokens: number): Promise<string | null> {
    if (!this.enabled || tokens < 128) return null
    const absPath = this.resolveToolPath(rawPath)
    let text: string
    try {
      const stat = fs.statSync(absPath)
      await this.ensureFresh(absPath)
      if (stat.size > this.settings().maxFileBytes) return null
      text = fs.readFileSync(absPath, "utf8")
      if (text.includes("\0")) return null
    } catch {
      return null
    }
    const symbols = this.query.symbolsOf(absPath)
    if (!symbols.length) return null
    return renderSymbolicExcerpt(this.projectRoot, symbols, this.query.edgesOfFiles([absPath]), text.split("\n"), ranges, tokens)
  }

  /** Закрытие дескрипторов (Windows EBUSY-совместимость, vitest afterEach). */
  async close(): Promise<void> {
    this.closed = true
    this.overlay.clear()
    closeQuietly(this.readDb ?? null); this.readDb = null
    closeQuietly(this.fallbackDb); this.fallbackDb = null
    await this.workerHost.close()
  }
}

/* ---------------------------------------------------------------------- */
/* Реестр сервисов по корню проекта (LRU-пул, ТЗ-c18 v2 §5.2 / аудит c19)  */
/* ---------------------------------------------------------------------- */

const SERVICE_POOL_MAX = 4
const SERVICE_IDLE_TTL_MS = 10 * 60_000
/** ARCH7 R8+ (в): создаётся при первом обращении — верхний уровень модуля не читает импорты. */
let poolMemo: ServicePool<CodeIndexService, CodeIndexToolSettings> | null = null
const pool = (): ServicePool<CodeIndexService, CodeIndexToolSettings> => poolMemo ??= new ServicePool<CodeIndexService, CodeIndexToolSettings>((root, settings) => new CodeIndexService(root, settings), SERVICE_POOL_MAX, SERVICE_IDLE_TTL_MS)

/** Сервис индекса для проекта (один на корень, LRU-пул до 4 активных).
 *  ТЗ-АРХ-1 §3.15.1 (A-10.1): ЕДИНЫЙ ключ пула — toCanonicalPath(projectRoot).real. */
export function codeIndexFor(projectRoot: string, settings: () => CodeIndexToolSettings): CodeIndexService {
  return pool().get(toCanonicalPath(projectRoot).real, settings)
}

/** Закрытие всех сервисов (хуки остановки хаба). */
export async function closeCodeIndexes(): Promise<void> {
  await pool().closeAll()
}

/** Тестовый доступ к реестру. */
export function codeIndexServices(): Map<string, CodeIndexService> {
  return pool().services
}

/** Тестовый доступ к параметрам LRU-пула. */
export const CODE_INDEX_POOL = { max: SERVICE_POOL_MAX, idleTtlMs: SERVICE_IDLE_TTL_MS, sweepIntervalMs: Math.floor(SERVICE_IDLE_TTL_MS / 2) } as const
