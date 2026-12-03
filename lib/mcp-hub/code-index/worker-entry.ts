/**
 * Entry-точка воркера node:worker_threads (компилируется в CJS на лету —
 * см. worker-host.ts). Массовый обход дерева и запись в SQLite живут ЗДЕСЬ,
 * главный поток держит только readonly-соединение и RAM-слой dirtyOverlay.
 *
 * Протокол (parentPort):
 *  → {type:'scan',    requestId, dbPath, projectRoot, roots, maxFileBytes}
 *  → {type:'index',   requestId, dbPath, projectRoot, files, maxFileBytes}
 *  → {type:'commit',  requestId, dbPath, graphs}
 *  → {type:'close',   requestId}
 *  ← {type:'progress', requestId, done, total}
 *  ← {type:'done',     requestId, ...итоги}
 *  ← {type:'error',    requestId, message}
 */
import { parentPort } from "node:worker_threads"
import fs from "node:fs"
import path from "node:path"
import type Database from "better-sqlite3"
import { closeQuietly, commitFileGraph, openCodeGraphDbWrite, rebindEdges } from "./schema"
import { parseFileGraph } from "./indexer-core"
import { CODE_INDEX_WALK_LIMIT, CODE_INDEX_WALK_BYTES_LIMIT, CODE_INDEX_WALK_TIME_LIMIT_MS, WEB_NODE_EXT_RE } from "./types"
import { GitignoreStack } from "./gitignore"

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", "out", ".turbo", ".cache",
  "coverage", ".venv", "venv", "__pycache__", ".mcp-hub", ".mcp-hub-cache",
])

let db: Database.Database | null = null
let dbPath: string | null = null

function ensureDb(nextDbPath: string): Database.Database {
  if (db && dbPath === nextDbPath) return db
  closeQuietly(db)
  db = openCodeGraphDbWrite(nextDbPath)
  dbPath = nextDbPath
  return db
}

interface ScanRequest {
  type: "scan"
  requestId: number
  /** ТЗ V39-04: поколение снимка (dirty-эпоха сервиса) — эхом в ответе. */
  snapshotGeneration?: number
  dbPath: string
  projectRoot: string
  roots: string[]
  maxFileBytes: number
}

interface IndexRequest {
  type: "index"
  requestId: number
  dbPath: string
  projectRoot: string
  files: Array<{ absPath: string; relPath: string }>
  maxFileBytes: number
}

interface CommitRequest {
  type: "commit"
  requestId: number
  dbPath: string
  graphs: Array<Parameters<typeof commitFileGraph>[1]>
  /** ТЗ-c22 (B-06): abs-пути удалённых с диска файлов — чистятся из
   * files/symbols/symbols_fts в той же транзакции коммита. */
  deletedPaths?: string[]
}

interface CloseRequest {
  type: "close"
  requestId: number
}

type WorkerRequest = ScanRequest | IndexRequest | CommitRequest | CloseRequest

/** Результат обхода корней (ТЗ-АРХ-1 §3.15.4, фикс B-09): truncated = true —
 * потолок CODE_INDEX_WALK_LIMIT превышен, обход НЕ покрыл весь проект. */
export interface WalkRootsResult {
  files: Array<{ absPath: string; relPath: string; mtimeMs: number; size: number }>
  truncated: boolean
  /** ТЗ V39-04: обход неполон из-за ошибок I/O (каталог не читается) — как
   *  и truncated, запрещает массовое удаление «отсутствующих». */
  incomplete: boolean
  /** Причины пропусков и усечения (передаются в сервис, не выводятся из числа файлов). */
  skipped: { oversized: number; empty: number; unreadableDirs: number; truncatedBy?: "files" | "bytes" | "time" }
  /** Абс. пути кандидатов, исключённых как oversized/empty — их старые строки инвалидируются. */
  excludedPaths: string[]
}

/** ТЗ V39-04: классификация кандидата индекса — ОДНА для воркера и fallback. */
export type IndexCandidate =
  | { kind: "indexed"; graph: NonNullable<ReturnType<typeof parseFileGraph>> }
  | { kind: "excluded"; reason: "binary" | "empty" | "oversized" | "not-file" | "unsupported" }
  | { kind: "missing" }
  | { kind: "unknown"; reason: string }

export function classifyIndexCandidate(absPath: string, relPath: string, projectRoot: string, maxFileBytes: number): IndexCandidate {
  let stat: fs.Stats
  try {
    stat = fs.statSync(absPath)
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "unknown", reason: String((error as Error)?.message ?? error) }
  }
  if (!stat.isFile()) return { kind: "excluded", reason: "not-file" }
  if (stat.size === 0) return { kind: "excluded", reason: "empty" }
  if (stat.size > maxFileBytes) return { kind: "excluded", reason: "oversized" }
  let text: string
  try {
    text = fs.readFileSync(absPath, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "unknown", reason: String((error as Error)?.message ?? error) }
  }
  if (text.includes("\0")) return { kind: "excluded", reason: "binary" }
  try {
    const graph = parseFileGraph({ absPath, relPath, projectRoot, text, mtimeMs: stat.mtimeMs, sizeBytes: stat.size })
    return graph ? { kind: "indexed", graph } : { kind: "excluded", reason: "unsupported" }
  } catch (error) {
    return { kind: "unknown", reason: String((error as Error)?.message ?? error) }
  }
}

/** ТЗ V39-04: известный непригодный/удалённый снимок — старые строки и рёбра инвалидируются. */
export function invalidateFileRows(handle: Database.Database, absPaths: readonly string[]): void {
  if (!absPaths.length) return
  const tx = handle.transaction((paths: readonly string[]) => {
    const nullSym = handle.prepare("UPDATE edges SET to_symbol_id = NULL WHERE to_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
    const nullFile = handle.prepare("UPDATE edges SET to_file_id = NULL WHERE to_file_id = (SELECT file_id FROM files WHERE abs_path = ?)")
    const delFts = handle.prepare("DELETE FROM symbols_fts WHERE symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
    const delFile = handle.prepare("DELETE FROM files WHERE abs_path = ?")
    for (const absPath of paths) { nullSym.run(absPath); nullFile.run(absPath); delFts.run(absPath); delFile.run(absPath) }
  })
  tx(absPaths)
}

/** ТЗ V39-04: неопределённость (ошибка I/O) — строки НЕ удаляются, но и не
 *  выдаются за актуальные: метка mtime=-1 заставит следующий скан перечитать,
 *  а сервис помечает покрытие stale. */
export function markFileRowsUnknown(handle: Database.Database, absPaths: readonly string[]): void {
  if (!absPaths.length) return
  const stmt = handle.prepare("UPDATE files SET mtime_ms = -1 WHERE abs_path = ?")
  for (const absPath of absPaths) stmt.run(absPath)
}

/**
 * Обход корней индексации. При достижении лимита (CODE_INDEX_WALK_LIMIT,
 * по умолчанию 20 000 файлов) останавливается и помечает truncated=true —
 * вызывающий код ЗАПРЕЩАЕТ массовое удаление ghost-файлов (existing −
 * present): «отсутствующие» файлы могли просто не дойти до обхода (B-09).
 *
 * Аудит тестов ARCH4 (§4): walkLimit — явный управляемый лимит для
 * обязательного прогона тестов (маленькие фикстуры вместо 20 500 файлов;
 * полномасштабная фиксация — в stress-профиле).
 */
export function walkRoots(roots: string[], projectRoot: string, maxFileBytes: number, walkLimit: number = CODE_INDEX_WALK_LIMIT, limits: { bytes?: number; timeMs?: number; now?: () => number } = {}): WalkRootsResult {
  const out: Array<{ absPath: string; relPath: string; mtimeMs: number; size: number }> = []
  const seen = new Set<string>()
  let truncated = false
  let incomplete = false
  const skipped: WalkRootsResult["skipped"] = { oversized: 0, empty: 0, unreadableDirs: 0 }
  const excludedPaths: string[] = []
  // ТЗ-c18 v2 (этап C): .gitignore (корневой и вложенные) — мини-парсер
  // без внешних зависимостей; SKIP_DIRS остаётся первой линией экономии.
  const git = new GitignoreStack()
  let totalBytes = 0
  // ТЗ V39-04: ОТДЕЛЬНЫЕ суммарный и временной пределы (произведение
  // пофайлового потолка на число файлов ограничением не являлось).
  const bytesLimit = limits.bytes ?? CODE_INDEX_WALK_BYTES_LIMIT
  const timeLimit = limits.timeMs ?? CODE_INDEX_WALK_TIME_LIMIT_MS
  const now = limits.now ?? Date.now
  const startedAt = now()
  const stop = (by: NonNullable<WalkRootsResult["skipped"]["truncatedBy"]>) => { truncated = true; skipped.truncatedBy ??= by }
  const walk = (dir: string) => {
    if (truncated) return
    if (out.length >= walkLimit) { stop("files"); return }
    // ТЗ V39-04: потоковое чтение каталога (opendir) — плоский каталог из
    // сотен тысяч записей больше не грузится целиком через readdirSync.
    let handle: fs.Dir
    try {
      handle = fs.opendirSync(dir)
    } catch {
      skipped.unreadableDirs++
      incomplete = true
      return
    }
    git.pushDir(dir)
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        // ТЗ-АРХ-4-АУДИТ (P1-11): лимит проверяется на КАЖДОМ принятом файле.
        if (out.length >= walkLimit) { stop("files"); break }
        if (now() - startedAt > timeLimit) { stop("time"); break }
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
          if (git.ignored(full, true)) continue
          walk(full)
          if (truncated) break
        } else if (entry.isFile() && WEB_NODE_EXT_RE.test(entry.name) && !/\.(?:min|bundle)\./i.test(entry.name)) {
          if (git.ignored(full, false)) continue
          try {
            const stat = fs.statSync(full)
            if (stat.size > maxFileBytes) { skipped.oversized++; excludedPaths.push(full); continue }
            if (stat.size === 0) { skipped.empty++; excludedPaths.push(full); continue }
            if (seen.has(full)) continue
            if (totalBytes + stat.size > bytesLimit) { stop("bytes"); break }
            totalBytes += stat.size
            seen.add(full)
            // c19 (аудит, P2 Windows): rel_path — строго POSIX /.
            out.push({ absPath: full, relPath: path.relative(projectRoot, full).split(path.sep).join("/"), mtimeMs: stat.mtimeMs, size: stat.size })
          } catch { /* файл исчез — пропускаем */ }
        }
      }
    } catch {
      skipped.unreadableDirs++
      incomplete = true
    } finally {
      try { handle.closeSync() } catch { /* уже закрыт */ }
      git.popDir()
    }
  }
  for (const root of roots) walk(root)
  return { files: out, truncated, incomplete, skipped, excludedPaths }
}

/**
 * Сбор ghost-файлов для чистки (ТЗ-АРХ-1 §3.15.4, B-09): записи files, чьих
 * путей нет в обходе. При truncated=true массовое удаление ЗАПРЕЩЕНО —
 * выполняется только точечная проверка fs.existsSync: живые на диске файлы,
 * не дошедшие до обхода из-за потолка, НЕ удаляются; подтверждённые призраки
 * (файла нет и на диске) вычищаются как обычно. skippedLive — число живых
 * файлов за потолком (пометка в лог/прогресс вызывающего).
 */
export function collectGhosts(existingAbsPaths: Iterable<string>, presentAbsPaths: ReadonlySet<string>, truncated: boolean): { ghosts: string[]; skippedLive: number } {
  const missing: string[] = []
  for (const absPath of existingAbsPaths) {
    if (!presentAbsPaths.has(absPath)) missing.push(absPath)
  }
  if (!truncated) return { ghosts: missing, skippedLive: 0 }
  const ghosts: string[] = []
  let skippedLive = 0
  for (const absPath of missing) {
    if (fs.existsSync(absPath)) skippedLive++
    else ghosts.push(absPath)
  }
  return { ghosts, skippedLive }
}

parentPort?.on("message", (request: WorkerRequest) => {
  const port = parentPort
  if (!port) return
  try {
    if (request.type === "close") {
      closeQuietly(db)
      db = null
      dbPath = null
      port.postMessage({ type: "done", requestId: request.requestId })
      // ТЗ V39-05: после закрытия БД поток ЗАВЕРШАЕТСЯ (раньше отвечал и
      // оставался жив — хост видел активный threadId после await close()).
      port.close()
      setImmediate(() => process.exit(0))
      return
    }
    if (request.type === "scan") {
      const handle = ensureDb(request.dbPath)
      const walked = walkRoots(request.roots, request.projectRoot, request.maxFileBytes)
      const all = walked.files
      // Сверка с таблицей files: неизменившиеся пропускаются за 0 мс.
      const existing = new Map<string, { mtime_ms: number; size_bytes: number }>()
      for (const row of handle.prepare("SELECT abs_path, mtime_ms, size_bytes FROM files").all() as Array<{ abs_path: string; mtime_ms: number; size_bytes: number }>) {
        existing.set(row.abs_path, row)
      }
      // c21 (аудит, B6/P1): ghost-файлы — записи в files, чьих путей больше НЕТ
      // на диске (удаление/переименование), навсегда оставались в индексе:
      // scan переиндексировал только существующие файлы и никогда не делал
      // DELETE. Каскад FK чистит symbols/edges/subdocuments; symbols_fts (FTS5
      // без FK) чистим вручную — вместе с осиротевшими строками прошлых
      // ревизий (повторные INSERT без DELETE копили дубли).
      // ТЗ-АРХ-1 (B-09): при walked.truncated массовая чистка ЗАПРЕЩЕНА —
      // только подтверждённые fs.existsSync призраки (collectGhosts);
      // live-файлы за потолком обхода помечаются в прогресс-сообщении.
      const present = new Set(all.map(file => file.absPath))
      // ТЗ V39-04: неполный обход (лимит ИЛИ ошибка I/O) запрещает массовое удаление.
      const { ghosts, skippedLive } = collectGhosts(existing.keys(), present, walked.truncated || walked.incomplete)
      // Известно непригодные (oversized/empty) — старые строки инвалидируются.
      invalidateFileRows(handle, walked.excludedPaths.filter(p => existing.has(p)))
      if (skippedLive > 0) {
        parentPort?.postMessage({ type: "progress", requestId: request.requestId, done: 0, total: all.length })
      }
      if (ghosts.length) {
        const purgeTx = handle.transaction(() => {
          const deleteFile = handle.prepare("DELETE FROM files WHERE abs_path = ?")
          for (const absPath of ghosts) deleteFile.run(absPath)
          handle.prepare("DELETE FROM symbols_fts WHERE symbol_id NOT IN (SELECT symbol_id FROM symbols)").run()
        })
        purgeTx()
      }
      const projectRoot = request.projectRoot
      const changed = all.filter(file => {
        const prev = existing.get(file.absPath)
        return !prev || prev.mtime_ms !== file.mtimeMs || prev.size_bytes !== file.size
      })
      let done = 0
      const total = changed.length
      const BATCH = 50
      let unknown = 0
      let excluded = walked.excludedPaths.length
      for (let i = 0; i < changed.length; i += BATCH) {
        const batch = changed.slice(i, i + BATCH)
        const tx = handle.transaction(() => {
          const invalid: string[] = []
          const uncertain: string[] = []
          for (const file of batch) {
            // c19 (аудит, P2 Windows): тот же POSIX-нормализатор, что в walkRoots.
            // ТЗ V39-04: «present» не означает «проиндексирован» — по исходу
            // классификации строки либо обновляются, либо инвалидируются, либо
            // помечаются неизвестными (а не остаются старыми под «fresh»).
            const outcome = classifyIndexCandidate(file.absPath, path.relative(projectRoot, file.absPath).split(path.sep).join("/"), projectRoot, request.maxFileBytes)
            if (outcome.kind === "indexed") commitFileGraph(handle, outcome.graph)
            else if (outcome.kind === "unknown") { uncertain.push(file.absPath); unknown++ }
            else { invalid.push(file.absPath); excluded++ }
          }
          invalidateFileRows(handle, invalid.filter(p => existing.has(p)))
          markFileRowsUnknown(handle, uncertain.filter(p => existing.has(p)))
        })
        tx()
        done += batch.length
        port.postMessage({ type: "progress", requestId: request.requestId, done, total })
      }
      rebindEdges(handle)
      port.postMessage({ type: "done", requestId: request.requestId, totalFiles: all.length, indexed: total, truncated: walked.truncated, incomplete: walked.incomplete, unknown, excluded, skipped: walked.skipped, snapshotGeneration: request.snapshotGeneration })
      return
    }
    if (request.type === "index") {
      const handle = ensureDb(request.dbPath)
      let done = 0
      for (const file of request.files) {
        const outcome = classifyIndexCandidate(file.absPath, file.relPath, request.projectRoot, request.maxFileBytes)
        if (outcome.kind === "indexed") commitFileGraph(handle, outcome.graph)
        else if (outcome.kind === "unknown") markFileRowsUnknown(handle, [file.absPath])
        else invalidateFileRows(handle, [file.absPath])
        done++
        port.postMessage({ type: "progress", requestId: request.requestId, done, total: request.files.length })
      }
      rebindEdges(handle)
      port.postMessage({ type: "done", requestId: request.requestId, indexed: request.files.length })
      return
    }
    if (request.type === "commit") {
      const handle = ensureDb(request.dbPath)
      // ТЗ-c22 (B-06): удалённые файлы (apply_patch Delete File / rm) чистятся
      // до коммитов графов — FTS-строки их символов не переживают удаление
      // записи files (FTS5 без внешнего ключа, cascade не действует).
      // Аудит c22 (P1-9): входящие рёбра освобождаются ДО удаления записи —
      // по индексам, без полных UPDATE ... NOT IN по всей БД.
      if (request.deletedPaths?.length) {
        const delTx = handle.transaction((paths: string[]) => {
          const nullSym = handle.prepare("UPDATE edges SET to_symbol_id = NULL WHERE to_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
          const nullFile = handle.prepare("UPDATE edges SET to_file_id = NULL WHERE to_file_id = (SELECT file_id FROM files WHERE abs_path = ?)")
          const delFts = handle.prepare("DELETE FROM symbols_fts WHERE symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
          const delFile = handle.prepare("DELETE FROM files WHERE abs_path = ?")
          for (const absPath of paths) {
            nullSym.run(absPath)
            nullFile.run(absPath)
            delFts.run(absPath)
            delFile.run(absPath)
          }
        })
        delTx(request.deletedPaths)
      }
      for (const graph of request.graphs) commitFileGraph(handle, graph)
      // Аудит c22 (P1-9): инкрементальная перепривязка — только затронутые
      // файлы/экспорты (полный режим остался для scan/index).
      rebindEdges(handle, { graphs: request.graphs, deletedPaths: request.deletedPaths })
      port.postMessage({ type: "done", requestId: request.requestId, committed: request.graphs.length, deleted: request.deletedPaths?.length ?? 0 })
      return
    }
  } catch (error) {
    port.postMessage({ type: "error", requestId: (request as { requestId?: number }).requestId ?? -1, message: error instanceof Error ? error.message : String(error) })
  }
})
