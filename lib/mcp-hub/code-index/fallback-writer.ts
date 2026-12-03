import fs from "node:fs"
import type Database from "better-sqlite3"
import { commitFileGraph, openCodeGraphDbWrite, rebindEdges } from "./schema"
import { walkRoots, classifyIndexCandidate, invalidateFileRows, markFileRowsUnknown } from "./worker-entry"
import type { OverlayReceipt } from "./overlay-store"
import type { ParsedFileGraph } from "./types"

/**
 * ARCH5 §3.5: пишущий фоллбэк ГЛАВНОГО потока (воркер недоступен/упал) и
 * лексический fallback по файлам — вынесены из code-index/service.ts
 * (бюджет ≤ 800 строк). Один писатель на проект: вызываются только через
 * CodeIndexWorkerHost.runMainThreadWrite (ТЗ V39-05).
 */
export interface FallbackWriterHost {
  dbPath: string
  projectRoot: string
  getFallbackDb(): Database.Database | null
  setFallbackDb(db: Database.Database | null): void
  reopenDb(): void
  /** Снятие overlay-записей по квитанциям (ABA-защита). */
  commitOverlay(receipts?: Map<string, OverlayReceipt>): void
}

/** Чанкованный фоллбэк без воркера (ТЗ V39-04: тот же обход и классификация, что у воркера;
 *  ТЗ V39-05: вызывается только после барьера писателя). */
export async function chunkedIndexFallback(host: FallbackWriterHost, roots: string[], maxFileBytes: number): Promise<{ truncated: boolean; unknown: number }> {
  const walked = walkRoots(roots, host.projectRoot, maxFileBytes)
  const files = walked.files
  const truncated = walked.truncated || walked.incomplete
  let db: Database.Database | null = null
  const existing = new Map<string, { mtime_ms: number; size_bytes: number }>()
  let ghosts: string[] = []
  let unknown = 0
  if (fs.existsSync(host.dbPath)) {
    db ??= host.getFallbackDb() ?? openCodeGraphDbWrite(host.dbPath)
    host.setFallbackDb(db)
    const present = new Set(files.map(file => file.absPath))
    const rows = db.prepare("SELECT abs_path, mtime_ms, size_bytes FROM files").all() as Array<{ abs_path: string; mtime_ms: number; size_bytes: number }>
    for (const row of rows) existing.set(row.abs_path, { mtime_ms: row.mtime_ms, size_bytes: row.size_bytes })
    const missing = rows.map(row => row.abs_path).filter(absPath => !present.has(absPath))
    // ТЗ-АРХ-1 (B-09): при неполном обходе массовое удаление запрещено.
    ghosts = truncated ? missing.filter(absPath => !fs.existsSync(absPath)) : missing
    invalidateFileRows(db, [...new Set([...ghosts, ...walked.excludedPaths.filter(p => existing.has(p))])])
  }
  let since = 0
  let changedCount = 0
  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const prev = existing.get(file.absPath)
    if (prev && prev.mtime_ms === file.mtimeMs && prev.size_bytes === file.size) continue
    const outcome = classifyIndexCandidate(file.absPath, file.relPath, host.projectRoot, maxFileBytes)
    if (outcome.kind === "indexed" || prev) {
      db ??= host.getFallbackDb() ?? openCodeGraphDbWrite(host.dbPath)
      host.setFallbackDb(db)
    }
    if (outcome.kind === "indexed") { commitFileGraph(db!, outcome.graph); changedCount++ }
    else if (outcome.kind === "unknown") { unknown++; if (prev) markFileRowsUnknown(db!, [file.absPath]) }
    else if (prev) { invalidateFileRows(db!, [file.absPath]); changedCount++ }
    if (i - since >= 3) {
      since = i
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  if (db && (changedCount > 0 || ghosts.length > 0)) {
    rebindEdges(db)
    host.reopenDb()
  }
  return { truncated, unknown }
}

/** Фоллбэк без воркера: короткий синхронный коммит в главном потоке
 *  (включая удаление files/symbols/symbols_fts для deletedPaths).
 *  Аудит c22 (P1-9): входящие рёбра освобождаются до DELETE (по индексам),
 *  перепривязка — инкрементальная (только затронутые файлы/экспорты).
 *  ТЗ-АРХ-1 §3.15.3: удаление overlay-записей — по квитанциям (ABA). */
export function commitGraphsFallback(host: FallbackWriterHost, graphs: ParsedFileGraph[], deletedPaths: string[], receipts?: Map<string, OverlayReceipt>): void {
  try {
    const db = host.getFallbackDb() ?? openCodeGraphDbWrite(host.dbPath)
    host.setFallbackDb(db)
    if (deletedPaths.length) {
      const deleteTx = db.transaction(() => {
        const nullSym = db!.prepare("UPDATE edges SET to_symbol_id = NULL WHERE to_symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
        const nullFile = db!.prepare("UPDATE edges SET to_file_id = NULL WHERE to_file_id = (SELECT file_id FROM files WHERE abs_path = ?)")
        const delFts = db!.prepare("DELETE FROM symbols_fts WHERE symbol_id IN (SELECT symbol_id FROM symbols WHERE file_id IN (SELECT file_id FROM files WHERE abs_path = ?))")
        const delFile = db!.prepare("DELETE FROM files WHERE abs_path = ?")
        for (const absPath of deletedPaths) {
          nullSym.run(absPath)
          nullFile.run(absPath)
          delFts.run(absPath)
          delFile.run(absPath)
        }
      })
      deleteTx()
    }
    for (const graph of graphs) commitFileGraph(db, graph)
    rebindEdges(db, { graphs, deletedPaths })
    host.commitOverlay(receipts)
    host.reopenDb()
  } catch { /* overlay продолжает служить чтениям (committed:false не вытесняется) */ }
}

/** ТЗ V39-04: ограниченный лексический fallback по ФАЙЛАМ при неполном покрытии индекса. */
export function lexicalFallbackSearch(projectRoot: string, maxFileBytes: number, needle: string, lim: { maxFiles: number; maxBytes: number; maxHits: number; timeMs: number }): { hits: string[]; truncated: boolean } {
  const query = needle.trim().replace(/^[#.]/, "")
  if (!query || query.length < 2) return { hits: [], truncated: false }
  const walked = walkRoots([projectRoot], projectRoot, maxFileBytes, lim.maxFiles, { bytes: lim.maxBytes, timeMs: lim.timeMs })
  const hits: string[] = []
  const started = Date.now()
  let truncated = walked.truncated || walked.incomplete
  const lower = query.toLowerCase()
  for (const file of walked.files) {
    if (hits.length >= lim.maxHits || Date.now() - started > lim.timeMs) { truncated = true; break }
    let text: string
    try { text = fs.readFileSync(file.absPath, "utf8") } catch { continue }
    if (text.includes("\0") || !text.toLowerCase().includes(lower)) continue
    const lines = text.split("\n")
    for (let i = 0; i < lines.length && hits.length < lim.maxHits; i++) {
      if (lines[i]!.toLowerCase().includes(lower)) hits.push(`${file.relPath}:${i + 1}  ${lines[i]!.trim().slice(0, 140)}`)
    }
  }
  return { hits, truncated }
}
