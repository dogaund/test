/**
 * OverlayAwareQueryLayer — единый слой чтения кодового индекса
 * (ТЗ-АРХ-1 §3.15.3, Столп 6): SQLite readonly + DirtyOverlay + tombstones.
 *
 * Все чтения инструментов (search / importedByOf / getRepoMap / getImpact)
 * идут через этот слой: файл в overlay отдаёт свежие символы и
 * рёбра, tombstone прячет удалённый файл, остальное читается из readonly БД.
 * Раньше overlay-логика была размазана по 5 методам service.ts с
 * расходящимися сравнениями (relTarget vs absPath — A-10.3, primaryLang vs
 * row.lang — A-10.4).
 *
 * Сервис остаётся координатором (LRU-пул, ensureIndexed/ensureFresh, коммиты)
 * и передаёт зависимости сюда. getRepoMap кэшируется в памяти по паре
 * (dbRevision, overlayRevision) — на повторных вызовах 0 SQL (ТЗ §8.2:
 * ≥3× быстрее), вместо 2N коррелированных подзапросов выполняется один
 * GROUP BY-проход.
 */
import path from "node:path"
import type Database from "better-sqlite3"
import { buildFtsMatchExpr } from "./schema"
import { canonicalFileEdgeKeys, normalizeLang } from "./canonical"
import type { ParsedFileGraph } from "./types"
import { estimateTextTokens } from "../agent/token-estimate"
import { personalizedPageRank } from "./repo-rank"
import type { DirtyOverlayStore, OverlayEntry } from "./overlay-store"

/** Строка таблицы symbols (join files) в форме инструмента. */
export interface SymbolRow {
  symbol_id: string
  file_id: number
  rel_path: string
  abs_path: string
  lang: string
  kind: string
  name: string
  qualified_name: string
  parent_symbol_id: string | null
  start_line: number
  end_line: number
  start_col: number
  end_col: number
  signature: string
  body_sha256: string
  exported: number
  meta_json: string | null
}

/** Строка таблицы edges (join files) в форме инструмента. */
export interface EdgeRow {
  edge_id: number
  from_file_id: number
  from_rel_path?: string
  from_symbol_id: string | null
  to_symbol_id: string | null
  target_key: string
  edge_kind: string
  confidence: string
  call_line: number
}

/** Фильтры поиска символов (инструмент code_search). */
export interface SymbolSearchFilters {
  lang?: string
  kind?: string
  hasInlineStyle?: boolean
  hasInlineHandler?: boolean
  path?: string
  paths?: string[]
  exportedOnly?: boolean
  limit?: number
}

/** Зависимости слоя чтения (внедряются сервисом-координатором). */
export interface QueryLayerDeps {
  /** Корень проекта (realpath-канонизированный сервисом). */
  readonly projectRoot: string
  /** Ленивое readonly-соединение (null — БД ещё не построена). */
  readonly db: () => Database.Database | null
  /** RAM-слой свежести (графы правок + tombstones). */
  readonly overlay: DirtyOverlayStore
  /** Монотонная ревизия БД (инкремент при reopen/полной индексации). */
  readonly dbRevision: () => number
  /** Точечная свежесть одного файла (делегируется сервису). */
  readonly ensureFresh: (absPath: string) => Promise<void>
}

/** Разбор meta_json строки символа (null при отсутствии/повреждении). */
export function parseSymbolMeta(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

/** file_id по абсолютному пути: точное совпадение, затем case-insensitive
 *  fallback (Windows-регистр / смешанный случай не рвут связи). */

export class OverlayAwareQueryLayer {
  private readonly deps: QueryLayerDeps
  /** Кэш getRepoMap: (maxTokens, focusKey) → (dbRev, overlayRev, value). */
  private repoMapCache = new Map<string, { dbRev: number; overlayRev: number; value: string | null }>()
  private static readonly REPO_MAP_CACHE_MAX = 4

  constructor(deps: QueryLayerDeps) {
    this.deps = deps
  }

  private get overlay(): DirtyOverlayStore {
    return this.deps.overlay
  }

  /* ------------------------------------------------------------------ */
  /* Базовые чтения: файл/символы/рёбра с приоритетом overlay             */
  /* ------------------------------------------------------------------ */

  /** Заголовок файла: строки, язык, композитность, minified, syntaxOk. */
  fileInfoRow(absPath: string): { rel_path: string; line_count: number; primary_lang: string; is_minified: number; syntax_ok: number } | null {
    const entry = this.overlay.get(absPath)
    if (entry?.deleted) return null
    // ТЗ V39-04: неподтверждённая DB-версия не выдаётся за актуальную.
    if (!entry && this.overlay.isStale(absPath)) return null
    if (entry && !entry.deleted) {
      return {
        rel_path: entry.graph.relPath,
        line_count: entry.graph.lineCount,
        primary_lang: entry.graph.primaryLang,
        is_minified: entry.graph.isMinified ? 1 : 0,
        syntax_ok: entry.graph.syntaxOk ? 1 : 0,
      }
    }
    const db = this.deps.db()
    if (!db) return null
    return (db.prepare("SELECT rel_path, line_count, primary_lang, is_minified, syntax_ok FROM files WHERE abs_path = ?").get(absPath) as { rel_path: string; line_count: number; primary_lang: string; is_minified: number; syntax_ok: number } | undefined) ?? null
  }

  /** Символы живого графа overlay в форме SymbolRow. */
  overlaySymbols(graph: ParsedFileGraph): SymbolRow[] {
    return graph.symbols.map(symbol => ({
      symbol_id: symbol.symbolId,
      file_id: -1,
      rel_path: graph.relPath,
      abs_path: graph.absPath,
      lang: symbol.lang,
      kind: symbol.kind,
      name: symbol.name,
      qualified_name: symbol.qualifiedName,
      parent_symbol_id: symbol.parentSymbolId ?? null,
      start_line: symbol.startLine,
      end_line: symbol.endLine,
      start_col: symbol.startCol,
      end_col: symbol.endCol,
      signature: symbol.signature,
      body_sha256: symbol.bodySha256,
      exported: symbol.exported ? 1 : 0,
      meta_json: symbol.meta ? JSON.stringify(symbol.meta) : null,
    }))
  }

  /** Рёбра живого графа overlay в форме EdgeRow. Локальные цели
   *  (global:/dom:/… на символы ЭТОГО же файла) резолвятся мгновенно. */
  overlayEdges(graph: ParsedFileGraph): EdgeRow[] {
    const localByName = new Map<string, string>()
    for (const symbol of graph.symbols) {
      if (symbol.exported) localByName.set(symbol.name, symbol.symbolId)
    }
    return graph.edges.map((edge, idx) => {
      let toSymbolId = edge.toSymbolId ?? null
      if (!toSymbolId) {
        const match = /^(?:global|dom|css_var|route|tag):(.+)$/.exec(edge.targetKey)
        const name = match?.[1]
        if (name) {
          const local = localByName.get(name) ?? localByName.get(name.split(".")[0])
          if (local) toSymbolId = local
        }
      }
      return {
        edge_id: -(idx + 1),
        from_file_id: -1,
        from_symbol_id: edge.fromSymbolId ?? null,
        to_symbol_id: toSymbolId,
        target_key: edge.targetKey,
        edge_kind: edge.edgeKind,
        confidence: edge.confidence,
        call_line: edge.callLine,
        from_rel_path: graph.relPath,
      }
    })
  }

  /** Символы файла: overlay-приоритет, tombstone — пусто, иначе SQLite. */
  symbolsOf(absPath: string): SymbolRow[] {
    const entry = this.overlay.get(absPath)
    if (entry?.deleted) return []
    if (entry && !entry.deleted) return this.overlaySymbols(entry.graph)
    if (this.overlay.isStale(absPath)) return []
    const db = this.deps.db()
    if (!db) return []
    return db.prepare<unknown[], SymbolRow>(
      "SELECT s.*, f.rel_path, f.abs_path FROM symbols s JOIN files f ON f.file_id = s.file_id WHERE f.abs_path = ? ORDER BY s.start_line, s.kind",
    ).all(absPath)
  }

  /** Рёбра файлов: из того же источника, что и символы (overlay/SQLite). */
  edgesOfFiles(absPaths: string[]): EdgeRow[] {
    const fromOverlay: EdgeRow[] = []
    const dbPaths: string[] = []
    for (const absPath of absPaths) {
      const entry = this.overlay.get(absPath)
      if (entry?.deleted) continue
      if (entry && !entry.deleted) {
        fromOverlay.push(...this.overlayEdges(entry.graph))
      } else if (!this.overlay.isStale(absPath)) {
        dbPaths.push(absPath)
      }
    }
    if (!dbPaths.length) return fromOverlay
    const db = this.deps.db()
    if (!db) return fromOverlay
    const placeholders = dbPaths.map(() => "?").join(",")
    const fromDb = db.prepare<unknown[], EdgeRow>(
      `SELECT e.edge_id, e.from_file_id, e.from_symbol_id, e.to_symbol_id, e.target_key, e.edge_kind, e.confidence, e.call_line, f.rel_path AS from_rel_path
       FROM edges e JOIN files f ON f.file_id = e.from_file_id
       WHERE e.from_file_id IN (SELECT file_id FROM files WHERE abs_path IN (${placeholders}))`,
    ).all(...dbPaths)
    return [...fromOverlay, ...fromDb]
  }

  /* ------------------------------------------------------------------ */
  /* importedByOf (фикс A-10.3)                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Кто импортирует файл: рёбра IMPORTS/REEXPORTS/HTML_LINKS_SCRIPT с
   * file:-целью этого файла. Overlay-часть сравнивает канонические ключи
   * `file:<abs-lower>` (раньше relTarget смешивался с abs-ключом и живые
   * рёбра overlay не находились вовсе); DB-строки по файлам overlay
   * вырезаются (устарели или удалены tombstone'ом).
   */
  importedByOf(absPath: string): { count: number; list: string[] } {
    const db = this.deps.db()
    if (!db) return { count: 0, list: [] }
    try {
      // A-10.3: ПОЛНЫЙ набор DB-импортёров (без LIMIT) — stale-детекция обязана
      // покрыть все файлы overlay. LIMIT 12 в transient-окне коммита большого
      // батча (например, 600 файлов apply_patch) видел только 12 из 600
      // устаревших DB-строк: count = dbCount − 12 + overlayCount дважды считал
      // живые overlay-рёбра. Список для отображения режется ниже (slice 6).
      const rows = db.prepare(
        `SELECT f.rel_path AS rel, f.abs_path AS abs, MIN(e.call_line) AS line FROM edges e JOIN files f ON f.file_id = e.from_file_id
         WHERE e.to_file_id = (SELECT file_id FROM files WHERE abs_path = ?) GROUP BY f.abs_path ORDER BY line`,
      ).all(absPath) as Array<{ rel: string; abs: string; line: number }>
      const live = new Map<string, number>()
      const staleFromFiles = new Set<string>()
      for (const row of rows) {
        if (this.overlay.has(row.abs)) {
          // файл-импортёр в overlay: его DB-рёбра устарели (правка могла
          // убрать импорт) — ниже досыпаются живые рёбра его графа.
          staleFromFiles.add(row.abs)
          continue
        }
        live.set(row.rel, row.line)
      }
      // A-10.3/аудит тестов ARCH4 (§2): канонические file:-ключи (realpath- И
      // resolve-варианты) — единая база сравнения для живых рёбер overlay-графов.
      // Рёбра overlay пишутся тем же fileEdgeKey, поэтому на Linux сравнение
      // ТОЧНОЕ (разный регистр — разные файлы), на Windows/macOS — нижний
      // регистр с обеих сторон; доп. toLowerCase() снова склеивал бы цели.
      const targetKeys = new Set(canonicalFileEdgeKeys(absPath))
      let overlayCount = 0
      for (const [, entry] of this.overlay.entriesIterable()) {
        if (entry.deleted) continue
        const hasImport = entry.graph.edges.some(edge =>
          (edge.edgeKind === "IMPORTS" || edge.edgeKind === "REEXPORTS" || edge.edgeKind === "HTML_LINKS_SCRIPT") &&
          targetKeys.has(edge.targetKey))
        if (hasImport) {
          overlayCount++
          if (!live.has(entry.graph.relPath)) live.set(entry.graph.relPath, 1)
        }
      }
      const dbCount = (db.prepare("SELECT COUNT(DISTINCT from_file_id) AS n FROM edges WHERE to_file_id = (SELECT file_id FROM files WHERE abs_path = ?)").get(absPath) as { n: number } | undefined)?.n ?? 0
      const total = Math.max(0, dbCount - staleFromFiles.size) + overlayCount
      const list = [...live.entries()].sort((a, b) => a[1] - b[1]).slice(0, 6).map(([rel]) => rel)
      return { count: total, list }
    } catch {
      return { count: 0, list: [] }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Поиск символов (фикс A-10.4)                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Структурированное ядро поиска: FTS5 → LIKE-fallback → overlay-досып.
   * lang нормализуется ОДИН раз на входе (js→javascript, py→python, …);
   * overlay-фильтрация сравнивает по lang САМОЙ СТРОКИ (row.lang), а не
   * primaryLang файла — JS-символы внутри .html/.vue не выпадают.
   */
  search(query: string, filters: SymbolSearchFilters): SymbolRow[] {
    const db = this.deps.db()
    if (!db) return []
    const limit = Math.min(filters.limit ?? 25, 50)
    // A-10.4: единая нормализация языка на входе.
    const lang = normalizeLang(filters.lang)
    const pathPrefixes: string[] = []
    for (const raw of [...(filters.path ? [filters.path] : []), ...(filters.paths ?? [])]) {
      const absFilter = path.isAbsolute(raw) ? raw : path.resolve(this.deps.projectRoot, raw)
      const relFilter = path.relative(this.deps.projectRoot, absFilter).split(path.sep).join("/")
      if (!relFilter.startsWith("..")) pathPrefixes.push(relFilter === "." ? "" : `${relFilter.replace(/\/+$/, "")}/`)
    }
    const matchPath = (relPath: string): boolean => !pathPrefixes.length || pathPrefixes.some(prefix => prefix === "" || relPath === prefix.slice(0, -1) || relPath.startsWith(prefix))
    const matchExpr = buildFtsMatchExpr(query)
    const conds: string[] = []
    const params: unknown[] = []
    if (filters.exportedOnly) conds.push("s.exported = 1")
    if (lang) {
      conds.push("s.lang = ?")
      params.push(lang)
    }
    if (filters.kind) {
      conds.push("s.kind = ?")
      params.push(filters.kind)
    }
    if (pathPrefixes.length) {
      const likeConds: string[] = []
      for (const prefix of pathPrefixes) {
        likeConds.push("(f.rel_path = ? OR f.rel_path LIKE ? ESCAPE '\\')")
        params.push(prefix.slice(0, -1), `${prefix.replace(/[\\%_]/g, m => "\\" + m)}%`)
      }
      conds.push(`(${likeConds.join(" OR ")})`)
    }
    const extraWhere = conds.length ? ` AND ${conds.join(" AND ")}` : ""
    let rows: SymbolRow[] = []
    if (matchExpr) {
      try {
        rows = db.prepare<unknown[], SymbolRow>(
          `SELECT s.*, f.rel_path, f.abs_path FROM symbols_fts fts
           JOIN symbols s ON s.symbol_id = fts.symbol_id
           JOIN files f ON f.file_id = s.file_id
           WHERE symbols_fts MATCH ?${extraWhere} ORDER BY rank LIMIT ${limit * 3}`,
        ).all(matchExpr, ...params)
      } catch {
        rows = []
      }
    }
    if (!rows.length) {
      rows = db.prepare<unknown[], SymbolRow>(
        `SELECT s.*, f.rel_path, f.abs_path FROM symbols s JOIN files f ON f.file_id = s.file_id
         WHERE (s.name LIKE ? OR s.qualified_name LIKE ?)${extraWhere} ORDER BY s.start_line LIMIT ${limit * 3}`,
      ).all(`%${query}%`, `%${query}%`, ...params)
    }
    // Overlay: DB-строки файлов из overlay устарели (или удалены tombstone'ом)
    // — вырезаем и досыпаем живые символы overlay-графов под те же фильтры.
    // ТЗ-АРХ-2 (фикс flaky c21-b6-slice): дедупликация overlay-совпадений
    // прежде шла по НЕФИЛЬТРОВАННЫМ rows — символ, уже лежавший в БД (файл
    // не изменился, reindexFilesNow перепарсировал его), подавлялся как
    // «дубликат», после чего его DB-строка вырезалась по overlayFiles: в
    // окне ~20 мс между setGraph и коммитом воркера code_search терял
    // символ целиком (ни DB, ни overlay). Дедуп — по ВЫЖИВШИМ DB-строкам.
    // ТЗ V39-04: DB-строки путей с неподтверждённой версией (сброшен pending) тоже скрываются.
    const overlayFiles = new Set([...this.overlay.keysIterable(), ...this.overlay.staleIterable()])
    const survivingRows = rows.filter(r => !overlayFiles.has(r.abs_path))
    const needle = query.toLowerCase()
    const overlayMatches: SymbolRow[] = []
    for (const [, entry] of this.overlay.entriesIterable()) {
      if (entry.deleted) continue
      if (!matchPath(entry.graph.relPath)) continue
      for (const row of this.overlaySymbols(entry.graph)) {
        // A-10.4: сравнение по row.lang (данные строки), не primaryLang файла.
        if (lang && row.lang !== lang) continue
        if (filters.exportedOnly && !row.exported) continue
        if (filters.kind && row.kind !== filters.kind) continue
        if (row.name.toLowerCase().includes(needle) || row.qualified_name.toLowerCase().includes(needle) || row.signature.toLowerCase().includes(needle)) {
          if (!survivingRows.some(r => r.symbol_id === row.symbol_id)) overlayMatches.push(row)
        }
      }
    }
    let filtered = [...survivingRows, ...overlayMatches]
    if (filters.hasInlineStyle) filtered = filtered.filter(r => r.kind === "html_inline_style" || parseSymbolMeta(r.meta_json)?.hasInlineStyle === true)
    if (filters.hasInlineHandler) filtered = filtered.filter(r => r.kind === "html_inline_handler")
    return filtered.slice(0, limit)
  }

  /* ------------------------------------------------------------------ */
  /* Repo Map (кэш по ревизиям, один GROUP BY вместо 2N подзапросов)      */
  /* ------------------------------------------------------------------ */

  /**
   * Кэшируемая компактная Repo Map: взвешенная центральность inDeg*2+outDeg
   * + ключевые экспортируемые сигнатуры топ-файлов, строго в maxTokens.
   * Кэш действует, пока не сменились (dbRevision, overlayRevision).
   */
  getRepoMap(opts: { maxTokens?: number; focusPaths?: string[] } = {}): string | null {
    const maxTokens = Math.max(200, opts.maxTokens ?? 1500)
    const focus = opts.focusPaths?.map(p => (path.isAbsolute(p) ? path.relative(this.deps.projectRoot, p).split(path.sep).join("/") : p)) ?? []
    const focusKey = focus.join("|")
    const dbRev = this.deps.dbRevision()
    const overlayRev = this.overlay.revision
    const cached = this.repoMapCache.get(`${maxTokens}::${focusKey}`)
    if (cached && cached.dbRev === dbRev && cached.overlayRev === overlayRev) return cached.value
    const value = this.buildRepoMap(maxTokens, focus)
    if (this.repoMapCache.size >= OverlayAwareQueryLayer.REPO_MAP_CACHE_MAX) {
      const oldest = this.repoMapCache.keys().next().value
      if (oldest !== undefined) this.repoMapCache.delete(oldest)
    }
    this.repoMapCache.set(`${maxTokens}::${focusKey}`, { dbRev, overlayRev, value })
    return value
  }

  private buildRepoMap(maxTokens: number, focus: string[]): string | null {
    const db = this.deps.db()
    if (!db) return null
    type ScoreRow = { fid: number; rel: string; abs: string; inDeg: number; outDeg: number }
    let rows: ScoreRow[] = []
    try {
      // ТЗ §8.2: один GROUP BY-проход вместо 2 коррелированных подзапросов
      // на каждую строку files (2N подзапросов на каждый вызов).
      rows = db.prepare(`
        SELECT f.file_id AS fid, f.rel_path AS rel, f.abs_path AS abs,
          COALESCE(inDeg.cnt, 0) AS inDeg,
          COALESCE(outDeg.cnt, 0) AS outDeg
        FROM files f
        LEFT JOIN (SELECT to_file_id AS fid, COUNT(DISTINCT from_file_id) AS cnt FROM edges WHERE to_file_id IS NOT NULL GROUP BY to_file_id) inDeg ON inDeg.fid = f.file_id
        LEFT JOIN (SELECT from_file_id AS fid, COUNT(DISTINCT to_file_id) AS cnt FROM edges WHERE to_file_id IS NOT NULL GROUP BY from_file_id) outDeg ON outDeg.fid = f.file_id
      `).all() as ScoreRow[]
    } catch {
      return null
    }
    // Overlay: tombstone убирает файл из карты, живой граф досыпает файлы,
    // существующие пока только в overlay (счетчики рёбер у них нулевые).
    rows = rows.filter(row => {
      const entry: OverlayEntry | undefined = this.overlay.get(row.abs)
      return !entry?.deleted
    })
    const seenRels = new Set(rows.map(r => r.rel))
    const overlayExtras: ScoreRow[] = []
    for (const [abs, entry] of this.overlay.entriesIterable()) {
      if (entry.deleted) continue
      if (seenRels.has(entry.graph.relPath)) continue
      seenRels.add(entry.graph.relPath)
      overlayExtras.push({ fid: -1, rel: entry.graph.relPath, abs, inDeg: 0, outDeg: 0 })
    }
    type RankedRow = ScoreRow & { score: number; focused: boolean; overlaySignatures?: string[] }
    // ARCH7 §4.3 (этап 7.6): персонализированный PageRank по графу импортов
    // со смещением к фокусным файлам (Aider); прежняя центральность inDeg*2+outDeg —
    // вторичный ключ, файлы фокуса по-прежнему первыми.
    const isFocused = (rel: string) => focus.some(f => rel === f || rel.startsWith(`${f}/`))
    let pageRank = new Map<number, number>()
    try {
      const edgeRows = db.prepare(`SELECT DISTINCT from_file_id AS a, to_file_id AS b FROM edges WHERE to_file_id IS NOT NULL`).all() as Array<{ a: number; b: number }>
      pageRank = personalizedPageRank(rows.map(row => row.fid), edgeRows.map(edge => [edge.a, edge.b] as const), new Set(rows.filter(row => isFocused(row.rel)).map(row => row.fid)))
    } catch { /* без рёбер — центральность по степеням */ }
    const ranked: RankedRow[] = [...rows, ...overlayExtras]
      .map(row => ({ ...row, score: row.inDeg * 2 + row.outDeg, focused: isFocused(row.rel) }))
      .sort((a, b) => (b.focused ? 1 : 0) - (a.focused ? 1 : 0) || (pageRank.get(b.fid) ?? 0) - (pageRank.get(a.fid) ?? 0) || b.score - a.score || (a.rel < b.rel ? -1 : 1))
      .slice(0, 80)
    if (!ranked.length) return null
    // Сигнатуры топ-файлов — одним batch-запросом (вместо N SELECT'ов).
    const signaturesByFile = new Map<number, string[]>()
    {
      const dbIds = ranked.filter(r => r.fid > 0).map(r => r.fid)
      for (let i = 0; i < dbIds.length; i += 500) {
        const chunk = dbIds.slice(i, i + 500)
        const placeholders = chunk.map(() => "?").join(",")
        const sigRows = db.prepare(`SELECT file_id, signature FROM symbols WHERE file_id IN (${placeholders}) AND exported = 1 ORDER BY file_id, start_line`).all(...chunk) as Array<{ file_id: number; signature: string }>
        for (const sig of sigRows) {
          const bucket = signaturesByFile.get(sig.file_id) ?? []
          if (bucket.length < 6) bucket.push(sig.signature)
          signaturesByFile.set(sig.file_id, bucket)
        }
      }
      // Overlay-файлы (fid < 0): экспорты живых графов вместо SQL.
      const byRel = new Map(ranked.map(r => [r.rel, r]))
      for (const [, entry] of this.overlay.entriesIterable()) {
        if (entry.deleted) continue
        const row = byRel.get(entry.graph.relPath)
        if (!row || row.fid > 0) continue
        row.overlaySignatures = entry.graph.symbols
          .filter(s => s.exported && ["function", "class", "variable", "cjs_export", "web_component"].includes(s.kind))
          .slice(0, 6)
          .map(s => s.signature)
      }
    }
    const lines: string[] = ["[Repo Map: топ модулей по центральности (in*2+out); полная навигация — code_search/code_refs]"]
    let used = estimateTextTokens(lines[0])
    for (const file of ranked) {
      const sigs = (file.overlaySignatures ?? signaturesByFile.get(file.fid) ?? []).map(s => s.slice(0, 90)).filter(Boolean).join("; ")
      const entry = `${file.rel}${file.score ? ` (${file.score})` : ""}${sigs ? `: ${sigs}` : ""}`
      const cost = estimateTextTokens(entry)
      if (used + cost > maxTokens) break
      lines.push(entry)
      used += cost
    }
    return lines.length > 1 ? lines.join("\n") : null
  }

  /* ------------------------------------------------------------------ */
  /* code_impact                                                          */
  /* ------------------------------------------------------------------ */

  /**
   * Граф зависимостей символа или DOM/CSS-цели: кто вызывает функцию
   * (включая onclick в HTML), какие правила и inline style влияют на
   * #id/.class, какой фронтенд бьёт в Node-роут.
   */
  async getImpact(absPath: string, target: string, opts: { ensureFresh?: boolean } = {}): Promise<string | null> {
    const db = this.deps.db()
    if (!db) return null
    if (opts.ensureFresh !== false) await this.deps.ensureFresh(absPath)
    const symbols = this.symbolsOf(absPath)
    const symbol = symbols.find(s => s.symbol_id === target || s.qualified_name === target || s.name === target)
    const targetKeys: string[] = []
    let symbolId: string | undefined
    if (symbol) {
      symbolId = symbol.symbol_id
      if (symbol.kind === "http_route") targetKeys.push(`route:${symbol.name}`)
      else if (symbol.kind === "css_var") targetKeys.push(`css_var:${symbol.name}`)
      else if (symbol.kind === "html_element" || symbol.kind === "html_form") targetKeys.push(`dom:${symbol.name}`)
      else if (symbol.kind === "web_component") targetKeys.push(`tag:${symbol.name}`)
      else targetKeys.push(`global:${symbol.name}`)
    } else {
      if (target.startsWith("#")) targetKeys.push(`dom:${target}`)
      else if (target.startsWith(".")) targetKeys.push(`css:${target}`)
      else if (target.startsWith("--")) targetKeys.push(`css_var:${target}`)
      else if (/^[A-Z]+ \//.test(target)) targetKeys.push(`route:${target}`)
      else targetKeys.push(`global:${target}`)
    }
    const placeholders = targetKeys.map(() => "?").join(",")
    let incoming: EdgeRow[] = []
    let outgoing: EdgeRow[] = []
    try {
      incoming = db.prepare<unknown[], EdgeRow>(
        `SELECT e.*, f.rel_path AS from_rel_path FROM edges e JOIN files f ON f.file_id = e.from_file_id
         WHERE ${symbolId ? "(e.to_symbol_id = ? OR e.target_key IN (" + placeholders + "))" : "e.target_key IN (" + placeholders + ")"}
         ORDER BY e.call_line LIMIT 40`,
      ).all(...(symbolId ? [symbolId, ...targetKeys] : targetKeys))
      if (symbolId) {
        outgoing = db.prepare<unknown[], EdgeRow>(
          `SELECT e.*, f.rel_path AS from_rel_path FROM edges e JOIN files f ON f.file_id = e.from_file_id
           WHERE e.from_symbol_id = ? ORDER BY e.call_line LIMIT 40`,
        ).all(symbolId)
      }
    } catch {
      return null
    }
    const lines: string[] = []
    const label = symbol ? symbol.qualified_name : target
    lines.push(`Влияние «${label}»:`)
    if (incoming.length) {
      lines.push(`Кто ссылается (${incoming.length}):`)
      for (const edge of incoming.slice(0, 20)) {
        lines.push(`  ${edge.from_rel_path}:${edge.call_line}  ${edge.edge_kind}${edge.confidence === "heuristic" ? " (эвристика)" : ""}`)
      }
    }
    if (outgoing.length) {
      lines.push(`Куда ссылается (${outgoing.length}):`)
      for (const edge of outgoing.slice(0, 20)) {
        lines.push(`  ${edge.target_key} (${edge.edge_kind}) L${edge.call_line}`)
      }
    }
    const heuristicCount = incoming.filter(e => e.confidence === "heuristic").length
    if (heuristicCount > 0) lines.push(`[Найдено ${heuristicCount} динамических вызовов (AST-эвристика); для строгой проверки типов LSP вызови serena__find_referencing_symbols]`)
    if (!incoming.length && !outgoing.length) lines.push("связей в графе не найдено")
    return lines.join("\n")
  }
}
