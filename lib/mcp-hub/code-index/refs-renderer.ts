import fs from "node:fs"
import path from "node:path"
import type Database from "better-sqlite3"
import { parseSymbolMeta, type SymbolRow, type EdgeRow, type OverlayAwareQueryLayer } from "./query-view"
import type { DirtyOverlayStore } from "./overlay-store"

/**
 * ТЗ-АРХ-1 (§4.1, Этап 6.2 — бюджет строк): refs-слой кодового индекса.
 * Рендеринг связей символов (imported_by, транзитивные зависимые, лексические
 * совпадения, алиасы, граф зависимостей файла) — вынесен из service.ts
 * (координатор <= 1000 строк, инвариант R5 check-architecture-guards.mjs).
 * Чистые функции над (db, query, overlay) — без состояния сервиса.
 */
export interface RefsContext {
  db: () => Database.Database | null
  query: OverlayAwareQueryLayer
  overlay: DirtyOverlayStore
  projectRoot: string
  settings: () => { maxRefsPerCall?: number; maxFileBytes?: number }
}

/** Как в service.ts (приватный хелпер вырезан вместе с refs-слоем). */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]]/g, "\\$&")
}

/**
 * Глобальный поиск определений по имени (c19, P1): symbols + edges без
 * обязательного path. Одно определение → полный вид символа (как {path,
 * symbol}); несколько → список DEFINITIONS + общий граф использования.
 */
export async function globalSymbolRefs(ctx: RefsContext, symbolRef: string, opts: { direction?: "dependents" | "dependencies" | "both"; depth?: number; includeBody?: boolean; includeLexical?: boolean; maxRefs: number; maxNodes?: number }): Promise<string | null> {
  const db = ctx.db()
  if (!db) return null
  let defs: SymbolRow[] = []
  try {
    defs = db.prepare<unknown[], SymbolRow>(
      `SELECT s.*, f.rel_path, f.abs_path FROM symbols s JOIN files f ON f.file_id = s.file_id
       WHERE s.name = ? OR s.qualified_name = ?
       ORDER BY (s.exported = 1) DESC, LENGTH(s.qualified_name), f.rel_path LIMIT 12`,
    ).all(symbolRef, symbolRef)
    if (!defs.length) {
      // Добор подстрокой (сокращения: Mgr, Ctx) — как LIKE-fallback code_search.
      defs = db.prepare<unknown[], SymbolRow>(
        `SELECT s.*, f.rel_path, f.abs_path FROM symbols s JOIN files f ON f.file_id = s.file_id
         WHERE (s.name LIKE ? OR s.qualified_name LIKE ?) AND s.kind IN ('function','class','method','variable','cjs_export','web_component','http_route')
         ORDER BY (s.exported = 1) DESC, f.rel_path, s.start_line LIMIT 12`,
      ).all(`%${symbolRef}%`, `%${symbolRef}%`)
    }
  } catch {
    return null
  }
  // Аудит c22 (P1-7): dirtyOverlay — определения из файлов overlay устарели
  // или удалены: вырезаем и досыпаем живые символы overlay-графов.
  {
    const needle = symbolRef.toLowerCase()
    const overlayFiles = new Set(ctx.overlay.keysIterable())
    const overlayDefs: SymbolRow[] = []
    for (const [, entry] of ctx.overlay.entriesIterable()) {
      if (entry.deleted) continue
      for (const row of ctx.query.overlaySymbols(entry.graph)) {
        if (["function", "class", "method", "variable", "cjs_export", "web_component", "http_route"].includes(row.kind) &&
            (row.name.toLowerCase().includes(needle) || row.qualified_name.toLowerCase().includes(needle))) {
          overlayDefs.push(row)
        }
      }
    }
    defs = [...defs.filter(row => !overlayFiles.has(row.abs_path)), ...overlayDefs].slice(0, 12)
  }
  if (!defs.length) return null
  // Единственное определение — полный вид (тело + связи), как с path.
  if (defs.length === 1) {
    return renderSymbolRefs(ctx, defs[0].abs_path, defs[0], db, opts)
  }
  // Несколько определений: DEFINITIONS + суммарный граф использования.
  const lines: string[] = [`REFS symbol="${symbolRef}" — определений в проекте: ${defs.length}`]
  lines.push("DEFINITIONS:")
  for (const def of defs.slice(0, 10)) {
    lines.push(`  ${def.rel_path}:${def.start_line}  ${def.signature.slice(0, 100)}${def.exported ? " [export]" : ""}`)
  }
  if (defs.length > 10) lines.push(`  … ещё ${defs.length - 10} (уточни запрос или передай path)`)
  const defIds = defs.map(d => d.symbol_id)
  const placeholders = defIds.map(() => "?").join(",")
  try {
    const usages = db.prepare<unknown[], EdgeRow>(
      `SELECT e.edge_id, e.from_file_id, e.from_symbol_id, e.to_symbol_id, e.target_key, e.edge_kind, e.confidence, e.call_line, f.rel_path AS from_rel_path
       FROM edges e JOIN files f ON f.file_id = e.from_file_id
       WHERE e.to_symbol_id IN (${placeholders}) ORDER BY f.rel_path, e.call_line LIMIT ?`,
    ).all(...defIds, opts.maxRefs)
    if (usages.length) {
      lines.push(`CALL SITES & USAGES (${usages.length}):`)
      for (const edge of usages.slice(0, opts.maxRefs)) {
        lines.push(`  ${edge.from_rel_path}:${edge.call_line}  [${edge.edge_kind}]${edge.confidence === "heuristic" ? " (эвристика)" : ""}`)
      }
    }
  } catch { /* без графа использования */ }
  lines.push("[Уточни файл (path) или qualified name, чтобы получить тело символа и полный граф его связей.]")
  return lines.join("\n")
}

/** Полный вид символа: тело + imported_by + связи + транзитивные зависимые + алиасы. */
export function renderSymbolRefs(ctx: RefsContext, absPath: string, symbol: SymbolRow, db: Database.Database, opts: { direction?: "dependents" | "dependencies" | "both"; depth?: number; includeBody?: boolean; includeLexical?: boolean; maxRefs: number; maxNodes?: number }): string {
  const direction = opts.direction ?? "both"
  const depth = Math.min(Math.max(opts.depth ?? 2, 1), 3)
  const maxNodes = Math.min(Math.max(opts.maxNodes ?? 50, 1), 150)
  const lines: string[] = []
  const meta = parseSymbolMeta(symbol.meta_json)
  lines.push(`REFS ${symbol.qualified_name} — ${symbol.kind} [${symbol.rel_path}:${symbol.start_line}..L${symbol.end_line}]${meta?.importantProps ? ` ⚠ !important: ${(meta.importantProps as string[]).join(", ")}` : ""}${direction !== "both" ? ` (direction=${direction}, depth=${depth})` : ` (depth=${depth})`}`)
  if (direction !== "dependencies") {
    const importers = ctx.query.importedByOf(absPath)
    if (importers.count > 0) lines.push(`Импортируют файл (${importers.count}): ${importers.list.slice(0, 5).join(", ")}${importers.count > 5 ? ` (+${importers.count - 5})` : ""}`)
  }
  // Тело: авто (≤ 120 строк), includeBody:true — до 120 с маркером, false — сигнатура.
  // ТЗ-c22 (B-09b): includeBody:true больше НЕ вываливает тело на 800 строк
  // целиком (вопреки собственному комментарию и подсказке схемы) — жёсткий
  // лимит 120 строк + маркер обрезки с готовым вызовом read_file_range.
  const BODY_MAX_LINES = 120
  const span = symbol.end_line - symbol.start_line + 1
  if (opts.includeBody === false) {
    lines.push(symbol.signature)
  } else {
    const text = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8").split("\n") : []
    const from = Math.max(0, symbol.start_line - 1)
    const to = Math.min(text.length, symbol.end_line)
    if (span <= BODY_MAX_LINES) {
      lines.push(text.slice(from, to).map((line, i) => `${String(from + i + 1).padStart(5)}  ${line}`).join("\n"))
    } else if (opts.includeBody === true) {
      const clampedTo = Math.min(to, from + BODY_MAX_LINES)
      lines.push(text.slice(from, clampedTo).map((line, i) => `${String(from + i + 1).padStart(5)}  ${line}`).join("\n"))
      lines.push(`[… тело обрезано: показано ${clampedTo - from} из ${span} строк (L${symbol.start_line}..L${symbol.end_line}); остальное — read_file_range {path:"${symbol.rel_path}", offset:${clampedTo + 1}, limit:120}]`)
    } else {
      lines.push(`${symbol.signature} — тело ${span} строк (includeBody:true покажет первые ${BODY_MAX_LINES})`)
    }
  }
  // Прямые связи (1-hop) + глобальные входящие из других файлов.
  const edges = ctx.query.edgesOfFiles([absPath])
  const outgoing = edges.filter(e => e.from_symbol_id === symbol.symbol_id)
  const incoming = edges.filter(e => e.to_symbol_id === symbol.symbol_id)
  let globalIncoming: EdgeRow[] = []
  try {
    globalIncoming = db.prepare<unknown[], EdgeRow>(
      `SELECT e.edge_id, e.from_file_id, e.from_symbol_id, e.to_symbol_id, e.target_key, e.edge_kind, e.confidence, e.call_line, f.rel_path AS from_rel_path
       FROM edges e JOIN files f ON f.file_id = e.from_file_id
       WHERE e.to_symbol_id = ? AND e.from_file_id != (SELECT file_id FROM files WHERE abs_path = ?)
       ORDER BY e.call_line LIMIT ?`,
    ).all(symbol.symbol_id, absPath, opts.maxRefs)
  } catch { globalIncoming = [] }
  const related: string[] = []
  if (direction !== "dependents") for (const edge of outgoing.slice(0, opts.maxRefs)) related.push(`→ ${edge.edge_kind} ${edge.target_key.replace(/^(?:global|dom|css|css_var|route|file|tag):/, "")} (L${edge.call_line})`)
  if (direction !== "dependencies") for (const edge of [...incoming, ...globalIncoming].slice(0, opts.maxRefs)) related.push(`← ${edge.edge_kind} из ${edge.from_rel_path ?? "?"}:L${edge.call_line}`)
  if (related.length) lines.push(`Связи: ${related.join("; ")}`)
  const heuristicCount = [...incoming, ...globalIncoming].filter(e => e.confidence === "heuristic").length
  if (heuristicCount > 0) lines.push(`[Найдено ${heuristicCount} динамических вызовов (AST-эвристика); для строгой проверки типов LSP вызови serena__find_referencing_symbols]`)
  // Транзитивные зависимые (ТЗ §6.3: IMPACT DEPENDENTS direct/transitive).
  if (direction !== "dependencies") {
    try {
      const fileIdRow = db.prepare("SELECT file_id FROM files WHERE abs_path = ?").get(absPath) as { file_id: number } | undefined
      if (fileIdRow) {
        const transitive = transitiveImporters(db, [fileIdRow.file_id], depth, maxNodes)
        if (transitive.size) {
          const byDepth = new Map<number, string[]>()
          for (const [fid, d] of transitive) {
            const rel = (db.prepare("SELECT rel_path FROM files WHERE file_id = ?").get(fid) as { rel_path: string } | undefined)?.rel_path
            if (!rel) continue
            const bucket = byDepth.get(d) ?? []
            bucket.push(rel)
            byDepth.set(d, bucket)
          }
          const importers = ctx.query.importedByOf(absPath)
          const sections: string[] = []
          for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
            const paths = byDepth.get(d)!.slice(0, 10)
            sections.push(`  [d${d}] ${paths.join(", ")}${byDepth.get(d)!.length > 10 ? ` (+${byDepth.get(d)!.length - 10})` : ""}`)
          }
          lines.push(`IMPACT DEPENDENTS (direct: ${importers.count}, transitive: ${transitive.size}):\n${sections.join("\n")}`)
        }
      }
    } catch { /* транзитивный граф необязателен */ }
  }
  // Локальные алиасы в файлах-импортёрах (ТЗ §4.2: import { X as Y } / * as ns).
  if (direction !== "dependencies") {
    const aliasLines = aliasUsages(ctx, absPath, symbol.name, opts.maxRefs)
    if (aliasLines.length) lines.push(`АЛИАСЫ ИМПОРТЁРОВ (lexical_approx):\n${aliasLines.join("\n")}`)
  }
  // Опциональный лексический fallback (ТЗ §4.2 п.4).
  if (opts.includeLexical) {
    const lexical = lexicalNameMatches(ctx, symbol.name, absPath, opts.maxRefs)
    if (lexical.length) lines.push(`OTHER NAME MATCHES (lexical_approx):\n${lexical.join("\n")}`)
  }
  return lines.join("\n")
}

/**
 * Транзитивные импортёры файлов (BFS по рёбрам IMPORTS/REEXPORTS/
 * HTML_LINKS_*): fileId → глубина 1..maxDepth. ТЗ §6.3 depth 1..3.
 */
function transitiveImporters(db: Database.Database, fileIds: number[], maxDepth: number, maxNodes: number): Map<number, number> {
  const depthByFile = new Map<number, number>()
  const roots = new Set(fileIds)
  let frontier = [...fileIds]
  for (let d = 1; d <= maxDepth && frontier.length && depthByFile.size < maxNodes; d++) {
    const placeholders = frontier.map(() => "?").join(",")
    let rows: Array<{ fid: number }> = []
    try {
      rows = db.prepare(
        `SELECT DISTINCT e.from_file_id AS fid FROM edges e
         WHERE e.to_file_id IN (${placeholders}) AND e.edge_kind IN ('IMPORTS','REEXPORTS','HTML_LINKS_SCRIPT','HTML_LINKS_STYLE')`,
      ).all(...frontier) as Array<{ fid: number }>
    } catch { break }
    const next: number[] = []
    for (const row of rows) {
      if (!row || row.fid == null || roots.has(row.fid) || depthByFile.has(row.fid)) continue
      depthByFile.set(row.fid, d)
      if (depthByFile.size >= maxNodes) break
      next.push(row.fid)
    }
    frontier = next
  }
  return depthByFile
}

/**
 * Локальные имена символа в файле-импортёре (ТЗ §4.2 п.2):
 * `import { X as Y }` → Y; `import * as ns` → ns.X;
 * `const { X: Y } = require('...')` → Y. Импорт обязан идти из модуля
 * определения (сверка базового имени источника), иначе чужой X даёт ложный
 * алиас. Возвращает пары [имя, контекст] для скана использования.
 */
function localAliases(importerText: string, symbolName: string, defRelPath: string): string[] {
  const defBase = path.basename(defRelPath).replace(/\.[^.]+$/, "")
  const aliases = new Set<string>()
  const sourceMatches = (source: string): boolean => {
    const srcBase = path.basename(source.replace(/['"]/g, "")).replace(/\.[^.]+$/, "")
    return srcBase === defBase || source.includes(defBase)
  }
  // import { A as B, C } from './def'
  for (const m of importerText.matchAll(/import\s*\{([^}]*)\}\s*from\s*(['"][^'"]+['"])/g)) {
    if (!sourceMatches(m[2])) continue
    for (const part of m[1].split(",")) {
      const seg = part.trim()
      const asMatch = /^([\w$]+)\s+as\s+([\w$]+)$/.exec(seg)
      if (asMatch && asMatch[1] === symbolName) aliases.add(asMatch[2])
    }
  }
  // import * as ns from './def' → использование ns.symbolName
  for (const m of importerText.matchAll(/import\s+\*\s+as\s+([\w$]+)\s+from\s*(['"][^'"]+['"])/g)) {
    if (sourceMatches(m[2])) aliases.add(`${m[1]}.${symbolName}`)
  }
  // const { X: Y } = require('./def')
  for (const m of importerText.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*(['"][^'"]+['"])/g)) {
    if (!sourceMatches(m[2])) continue
    for (const part of m[1].split(",")) {
      const seg = part.trim()
      const asMatch = /^([\w$]+)\s*:\s*([\w$]+)$/.exec(seg)
      if (asMatch && asMatch[1] === symbolName) aliases.add(asMatch[2])
    }
  }
  return [...aliases]
}

/** Строки использования алиасов в файлах-импортёрах определения. */
function aliasUsages(ctx: RefsContext, defAbsPath: string, symbolName: string, maxRefs: number): string[] {
  const db = ctx.db()
  if (!db) return []
  const defRelPath = path.relative(ctx.projectRoot, defAbsPath).split(path.sep).join("/")
  let importers: Array<{ abs_path: string; rel_path: string }> = []
  try {
    importers = db.prepare(
      `SELECT DISTINCT f.abs_path, f.rel_path FROM edges e JOIN files f ON f.file_id = e.from_file_id
       WHERE e.to_file_id = (SELECT file_id FROM files WHERE abs_path = ?) LIMIT 12`,
    ).all(defAbsPath) as Array<{ abs_path: string; rel_path: string }>
  } catch { return [] }
  const out: string[] = []
  for (const importer of importers) {
    if (out.length >= maxRefs) break
    let text: string
    try {
      text = fs.readFileSync(importer.abs_path, "utf8")
    } catch { continue }
    for (const alias of localAliases(text, symbolName, defRelPath)) {
      const dotted = alias.includes(".")
      const re = new RegExp(`${dotted ? escapeRegExp(alias) : `(?<![\\w$.])${escapeRegExp(alias)}`}\\b`, "g")
      const split = text.split("\n")
      for (let i = 0; i < split.length && out.length < maxRefs; i++) {
        re.lastIndex = 0
        if (re.test(split[i])) out.push(`  ${importer.rel_path}:${i + 1}  ${alias}${alias !== symbolName ? ` (alias of ${symbolName})` : ""}`)
      }
    }
  }
  return out
}

/** ТЗ-c22 (B-09c): приоритизированный лексический поиск вместо слепого
 * `ORDER BY rel_path LIMIT 60` — на проектах 200+ файлов он видел только
 * первые 60 по алфавиту (a*…c*) и был слеп к src/…, lib/…, views/… .
 * Приоритеты: 0 — соседи по импорт-графу; 1 — тот же каталог; 2 — тот же
 * язык; 3 — прочие не-минифицированные. Бюджеты вместо лимита: 500 файлов,
 * 8 МБ, ранний выход при maxRefs. */
function lexicalNameMatches(ctx: RefsContext, symbolName: string, exceptAbsPath: string, maxRefs: number): string[] {
  const db = ctx.db()
  if (!db) return []
  let files: Array<{ abs_path: string; rel_path: string; primary_lang: string | null; is_minified: number }> = []
  try {
    files = db.prepare("SELECT f.abs_path, f.rel_path, f.primary_lang, f.is_minified FROM files f WHERE f.is_minified = 0 ORDER BY f.rel_path").all() as Array<{ abs_path: string; rel_path: string; primary_lang: string | null; is_minified: number }>
  } catch { return [] }
  const totalFiles = files.length
  // Приоритет 0: соседи по импорт-графу (импортируют exceptAbsPath или импортируются им).
  const neighborSet = new Set<string>()
  try {
    const neighbors = db.prepare(
      `SELECT DISTINCT f2.abs_path AS abs FROM edges e JOIN files f1 ON f1.file_id = e.from_file_id JOIN files f2 ON f2.file_id = e.to_file_id
       WHERE (f1.abs_path = ? OR f2.abs_path = ?) AND e.to_file_id IS NOT NULL`,
    ).all(exceptAbsPath, exceptAbsPath) as Array<{ abs: string }>
    for (const row of neighbors) neighborSet.add(row.abs)
  } catch { /* без графа — просто без приоритета 0 */ }
  const defDir = (() => {
    const row = files.find(file => file.abs_path === exceptAbsPath)
    if (!row?.rel_path) return null
    const idx = row.rel_path.lastIndexOf("/")
    return idx === -1 ? "" : row.rel_path.slice(0, idx)
  })()
  const defLang = files.find(file => file.abs_path === exceptAbsPath)?.primary_lang ?? null
  const priority = (file: { abs_path: string; rel_path: string; primary_lang?: string | null }): number => {
    if (neighborSet.has(file.abs_path)) return 0
    if (defDir !== null && (file.rel_path === defDir || file.rel_path.startsWith(`${defDir}/`))) return 1
    if (defLang && file.primary_lang === defLang) return 2
    return 3
  }
  files = files
    .filter(file => file.abs_path !== exceptAbsPath)
    .sort((a, b) => priority(a) - priority(b) || (a.rel_path < b.rel_path ? -1 : a.rel_path > b.rel_path ? 1 : 0))
  const MAX_LEXICAL_FILES = 500
  const MAX_LEXICAL_BYTES = 8 * 1024 * 1024
  const out: string[] = []
  const re = new RegExp(`(?<![\\w$.])${escapeRegExp(symbolName)}\\b`, "g")
  let readBytes = 0
  let scanned = 0
  for (const file of files) {
    if (out.length >= maxRefs) break
    if (scanned >= MAX_LEXICAL_FILES || readBytes >= MAX_LEXICAL_BYTES) break
    scanned++
    let text: string
    try {
      const stat = fs.statSync(file.abs_path)
      if (stat.size > (ctx.settings().maxFileBytes ?? 2 * 1024 * 1024)) continue
      readBytes += stat.size
      text = fs.readFileSync(file.abs_path, "utf8")
    } catch { continue }
    const split = text.split("\n")
    for (let i = 0; i < split.length && out.length < maxRefs; i++) {
      re.lastIndex = 0
      if (re.test(split[i])) out.push(`  ${file.rel_path}:${i + 1}`)
    }
  }
  // Обрыв по бюджету без полного покрытия — честно подсказываем grep.
  if (scanned < files.length && out.length < maxRefs) {
    out.push(`  [лексический поиск проверил ${scanned}/${totalFiles} файлов; для полного grep используй hub__grep_files]`)
  }
  return out
}

/** Граф зависимостей файла для code_refs {path}: imported_by + импорты (+ транзитивность). */
export function fileDependencyGraph(ctx: RefsContext, absPath: string, maxRefs: number, direction: "dependents" | "dependencies" | "both" = "both", depth = 2, maxNodes = 50): string | null {
  const db = ctx.db()
  if (!db) return null
  const info = ctx.query.fileInfoRow(absPath)
  const symbols = ctx.query.symbolsOf(absPath)
  if (!info && !symbols.length && !ctx.overlay.has(absPath)) return null
  const rel = path.relative(ctx.projectRoot, absPath).split(path.sep).join("/")
  const lines: string[] = [`ГРАФ ФАЙЛА ${rel} (${info?.line_count ?? 0} строк, ${info?.primary_lang ?? "?"})${direction !== "both" ? ` (direction=${direction}, depth=${depth})` : ` (depth=${depth})`}`]
  const edges = ctx.query.edgesOfFiles([absPath])
  if (direction !== "dependencies") {
    const importers = ctx.query.importedByOf(absPath)
    if (importers.count > 0) {
      lines.push(`Импортируют (direct: ${importers.count}): ${importers.list.slice(0, 5).join(", ")}${importers.count > 5 ? ` (+${importers.count - 5})` : ""}`)
    } else {
      lines.push("Импортируют: никто (листовой модуль)")
    }
    // Транзитивные зависимые: [d2] файлы, импортирующие импортёров (ТЗ §6.3).
    try {
      const fileIdRow = db.prepare("SELECT file_id FROM files WHERE abs_path = ?").get(absPath) as { file_id: number } | undefined
      if (fileIdRow) {
        const transitive = transitiveImporters(db, [fileIdRow.file_id], depth, maxNodes)
        const byDepth = new Map<number, string[]>()
        for (const [fid, d] of transitive) {
          const relPath = (db.prepare("SELECT rel_path FROM files WHERE file_id = ?").get(fid) as { rel_path: string } | undefined)?.rel_path
          if (!relPath) continue
          const bucket = byDepth.get(d) ?? []
          bucket.push(relPath)
          byDepth.set(d, bucket)
        }
        for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
          const paths = byDepth.get(d)!.slice(0, 10)
          lines.push(`Транзитивно [d${d}] (${byDepth.get(d)!.length}): ${paths.join(", ")}${byDepth.get(d)!.length > 10 ? ` (+${byDepth.get(d)!.length - 10})` : ""}`)
        }
      }
    } catch { /* транзитивность необязательна */ }
  }
  if (direction !== "dependents") {
    const imports = edges.filter(e => e.edge_kind === "IMPORTS" || e.edge_kind === "REEXPORTS" || e.edge_kind === "HTML_LINKS_SCRIPT" || e.edge_kind === "HTML_LINKS_STYLE")
    if (imports.length) {
      lines.push(`Зависимости (${imports.length}):`)
      for (const edge of imports.slice(0, Math.max(maxRefs, 20))) {
        const target = edge.target_key.startsWith("file:") ? path.relative(ctx.projectRoot, edge.target_key.slice(5)).split(path.sep).join("/") : edge.target_key.replace("external_builtin:", "внешний: ")
        lines.push(`  L${edge.call_line}  ${edge.edge_kind === "HTML_LINKS_STYLE" ? "style" : edge.edge_kind === "HTML_LINKS_SCRIPT" ? "script" : "import"} -> ${target}`)
      }
    } else {
      lines.push("Зависимости: нет")
    }
  }
  return lines.join("\n")
}

