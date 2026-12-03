import fs from "node:fs"
import path from "node:path"
import type Database from "better-sqlite3"
import type { OverlayAwareQueryLayer, SymbolRow, EdgeRow } from "./query-view"
import { parseSymbolMeta } from "./query-view"
import type { DirtyOverlayStore } from "./overlay-store"
import { primaryLangOf } from "./types"
import { estimateTextTokens } from "../agent/token-estimate"

/**
 * ТЗ-АРХ-1 (§4.1, Этап 6.2 — бюджет строк): outline-слой кодового индекса.
 * Рендер оглавления файла (code_outline) и обзора каталога — вынесен из
 * service.ts (координатор <= 1000 строк, R5 check-architecture-guards.mjs).
 * Чистые функции над query-слоем — без состояния сервиса.
 */
export interface OutlineContext {
  query: OverlayAwareQueryLayer
  projectRoot: string
  db: () => Database.Database | null
  overlay: DirtyOverlayStore
}

export function renderFileOutline(ctx: OutlineContext, absPath: string, opts?: { exportedOnly?: boolean; includeImports?: boolean }): string | null {
  const info = ctx.query.fileInfoRow(absPath)
  const symbols = ctx.query.symbolsOf(absPath)
  const text = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : ""
  const lineCount = text ? text.split("\n").length : (info?.line_count ?? 0)
  const rel = path.relative(ctx.projectRoot, absPath).split(path.sep).join("/")
  if (!info && !symbols.length && !ctx.overlay.has(absPath)) {
    // файл ещё не индексирован — быстрая индексация одного файла
    return null
  }
  const composite = symbols.some(s => s.kind.startsWith("html_")) || info?.primary_lang === "html" || info?.primary_lang === "vue" || info?.primary_lang === "svelte"
  const lines: string[] = []
  lines.push(`[${rel} | ${lineCount} строк | ${info?.primary_lang ?? primaryLangOf(path.basename(absPath)) ?? "?"}${composite ? " | composite" : ""}${info?.is_minified ? " | minified" : ""}${info && !info.syntax_ok ? " | частичный разбор (синт.ошибка)" : ""}]`)
  // ТЗ-c18 v2 (этап A): imported_by — сколько файлов тянут этот модуль.
  const importers = ctx.query.importedByOf(absPath)
  if (importers.count > 0) {
    lines.push(`Импортируют (${importers.count}): ${importers.list.slice(0, 5).join(", ")}${importers.count > 5 ? ` (+${importers.count - 5})` : ""}`)
  }

  // Внешние связи файла: HTML_LINKS_* / IMPORTS (§6.1: includeImports, default true).
  const edges = ctx.query.edgesOfFiles([absPath])
  const links = edges.filter(e => e.edge_kind === "HTML_LINKS_SCRIPT" || e.edge_kind === "HTML_LINKS_STYLE" || e.edge_kind === "IMPORTS")
  if (links.length && opts?.includeImports !== false) {
    lines.push("Внешние связи:")
    for (const edge of links.slice(0, 12)) {
      const target = edge.target_key.startsWith("file:") ? path.relative(ctx.projectRoot, edge.target_key.slice(5)).split(path.sep).join("/") : edge.target_key.replace("external_builtin:", "builtin:")
      lines.push(`  L${edge.call_line}  ${edge.edge_kind === "HTML_LINKS_STYLE" ? "link:stylesheet" : edge.edge_kind === "HTML_LINKS_SCRIPT" ? "script" : "import"} -> ${target}`)
    }
  }

  // DOM-узлы и inline-атрибуты.
  const domElements = symbols.filter(s => s.kind === "html_element" || s.kind === "html_form")
  if (domElements.length) {
    lines.push("DOM-узлы и внутритеговые атрибуты:")
    for (const element of domElements.slice(0, 25)) {
      const meta = parseSymbolMeta(element.meta_json)
      const span = element.end_line > element.start_line ? `L${element.start_line}..L${element.end_line}` : `L${element.start_line}`
      let extra = ""
      const inlineStyle = symbols.find(s => s.kind === "html_inline_style" && s.parent_symbol_id === element.symbol_id)
      if (inlineStyle) {
        const important = (meta?.importantProps as string[] | undefined) ?? (parseSymbolMeta(inlineStyle.meta_json)?.importantProps as string[] | undefined)
        extra += ` [INLINE STYLE L${inlineStyle.start_line}${important?.length ? `: ${important.join(", ")} !important` : ""}]`
      }
      const override = edges.find(e => e.edge_kind === "INLINE_OVERRIDES_CSS" && e.from_symbol_id === element.symbol_id)
      if (override) extra += ` ⚠ перекрывает ${override.target_key.slice(4)}`
      const handler = symbols.find(s => s.kind === "html_inline_handler" && s.parent_symbol_id === element.symbol_id)
      if (handler) {
        const callEdges = edges.filter(e => e.from_symbol_id === handler.symbol_id)
        extra += ` [${handler.name.split("@").pop()}="${handler.signature.replace(/^[a-z]+="/, "").slice(0, 60)}"${callEdges.length ? ` -> ${callEdges.map(e => e.target_key.replace("global:", "")).join("; ")}` : ""}]`
      }
      lines.push(`  ${span.padEnd(11)} ${element.qualified_name}${extra}`)
    }
    if (domElements.length > 25) lines.push(`  … ещё ${domElements.length - 25} узлов (code_search/code_symbol)`)
  }

  // CSS.
  const cssVars = symbols.filter(s => s.kind === "css_var" && s.exported)
  if (cssVars.length) lines.push(`CSS-переменные: ${cssVars.slice(0, 10).map(v => v.name).join(", ")}${cssVars.length > 10 ? ` (+${cssVars.length - 10})` : ""}`)
  const cssRules = symbols.filter(s => s.kind === "css_rule")
  if (cssRules.length) {
    lines.push("Стили:")
    for (const rule of cssRules.slice(0, 15)) {
      lines.push(`  L${rule.start_line}${rule.end_line > rule.start_line ? `..L${rule.end_line}` : ""}  ${rule.signature.slice(0, 100)}`)
    }
    if (cssRules.length > 15) lines.push(`  … ещё ${cssRules.length - 15} правил`)
  }

  // Скрипты/код.
  const codeSymbols = symbols.filter(s => ["function", "class", "method", "variable", "cjs_export", "http_route", "web_component"].includes(s.kind))
    // §6.1: exportedOnly (default false) — только экспортированные символы кода.
    .filter(s => opts?.exportedOnly !== true || s.exported === 1)
  if (codeSymbols.length) {
    lines.push("Символы кода:")
    for (const symbol of codeSymbols.slice(0, 30)) {
      const callers = edges.filter(e => e.to_symbol_id === symbol.symbol_id && (e.edge_kind === "CALLS" || e.edge_kind === "DOM_EVENT_CALLS"))
      const inlineCalls = callers.filter(e => e.edge_kind === "DOM_EVENT_CALLS").length
      const hint = inlineCalls ? ` [вызывается из HTML on* x${inlineCalls}]` : callers.length ? ` [вызовов: ${callers.length}]` : ""
      lines.push(`  L${symbol.start_line}${symbol.end_line > symbol.start_line ? `..L${symbol.end_line}` : ""}  ${symbol.signature}${hint}`)
    }
    if (codeSymbols.length > 30) lines.push(`  … ещё ${codeSymbols.length - 30} (code_search)`)
  }

  const httpRoutes = symbols.filter(s => s.kind === "http_route")
  if (httpRoutes.length) lines.push(`Node-роуты: ${httpRoutes.slice(0, 10).map(r => r.name).join("; ")}`)

  // Разделы markdown (этап D).
  const mdSections = symbols.filter(s => s.kind === "md_section")
  if (mdSections.length) {
    lines.push("Разделы:")
    for (const section of mdSections.slice(0, 20)) lines.push(`  ${section.signature.slice(0, 100)}`)
    if (mdSections.length > 20) lines.push(`  … ещё ${mdSections.length - 20} разделов`)
  }

  return lines.join("\n")
}

/** Обзор архитектуры папки: точки входа, HTML-страницы, Node-роуты, хабы. */
export function folderOverview(ctx: OutlineContext, dirPath: string, opts?: { exportedOnly?: boolean; maxDepth?: number; maxFiles?: number }): string | null {
  const db = ctx.db()
  if (!db) return null
  const maxDepth = Math.min(Math.max(opts?.maxDepth ?? 3, 1), 6)
  const maxFiles = Math.min(Math.max(opts?.maxFiles ?? 40, 1), 120)
  const exportedOnly = opts?.exportedOnly ?? true
  const prefix = `${path.relative(ctx.projectRoot, dirPath).split(path.sep).join("/")}/`.replace(/^\//, "")
  // tz13-c20 (P1): фильтр глубины уходит в SQL ДО LIMIT — раньше LIMIT
  // maxFiles брал топ по in_degree без учёта глубины, и при преобладании
  // глубоких файлов обзор возвращал null, хотя файлы нужной глубины были.
  // Глубина относительно каталога = (число '/' в rel_path − в prefix) + 1,
  // т.е. файлы прямо в каталоге имеют глубину 1.
  const prefixSlashes = (prefix.match(/\//g) ?? []).length
  let files = db.prepare(
    `SELECT f.rel_path, f.abs_path, f.line_count, f.primary_lang, f.is_minified,
      (SELECT COUNT(*) FROM symbols s WHERE s.file_id = f.file_id AND s.kind = 'http_route') AS routes,
      (SELECT COUNT(*) FROM edges e WHERE e.to_file_id = f.file_id) AS in_degree
     FROM files f WHERE f.rel_path LIKE ? ESCAPE '\\'
      AND (length(f.rel_path) - length(replace(f.rel_path, '/', ''))) <= ?
      ORDER BY in_degree DESC LIMIT ${maxFiles}`,
  ).all(`${prefix.replace(/[\\%_]/g, m => "\\" + m)}%`, maxDepth + prefixSlashes - 1) as Array<{ rel_path: string; abs_path: string; line_count: number; primary_lang: string; is_minified: number; routes: number; in_degree: number }>
  // Аудит c22 (P1-7): dirtyOverlay — удалённые файлы исчезают из обзора
  // сразу, изменённые отдают свежие line_count/lang/minified из overlay,
  // а файлы, существующие ТОЛЬКО в overlay (созданы после последнего
  // коммита), досыпаются в выдачу.
  const prefixSlashed = prefix
  const depthOf = (rel: string) => (rel.length - rel.replace(/\//g, "").length) - (prefixSlashed.match(/\//g) ?? []).length + 1
  files = files.filter(row => {
    const entry = ctx.overlay.get(row.abs_path)
    return !entry || !entry.deleted
  })
  const seenRels = new Set(files.map(f => f.rel_path))
  const overlayExtras: typeof files = []
  for (const [abs, entry] of ctx.overlay.entriesIterable()) {
    if (entry.deleted) continue
    const rel = entry.graph.relPath
    if (!rel.startsWith(prefix) || seenRels.has(rel)) {
      // заменённый файл: свежие метрики из графа
      if (seenRels.has(rel)) {
        const row = files.find(f => f.rel_path === rel)
        if (row) {
          row.line_count = entry.graph.lineCount
          row.primary_lang = entry.graph.primaryLang as typeof row.primary_lang
          row.is_minified = entry.graph.isMinified ? 1 : 0
          row.routes = entry.graph.symbols.filter(sym => sym.kind === "http_route").length
        }
      }
      continue
    }
    if (depthOf(rel) > maxDepth) continue
    overlayExtras.push({ rel_path: rel, abs_path: abs, line_count: entry.graph.lineCount, primary_lang: entry.graph.primaryLang as "html", is_minified: entry.graph.isMinified ? 1 : 0, routes: entry.graph.symbols.filter(sym => sym.kind === "http_route").length, in_degree: 0 })
  }
  files = [...files, ...overlayExtras].slice(0, maxFiles)
  const scoped = files
  if (!scoped.length) return null
  const lines: string[] = [`[${prefix || "./"} | файлов в индексе: ${scoped.length}${maxDepth < 6 ? `, глубина ≤ ${maxDepth}` : ""}]`]
  const pages = scoped.filter(f => f.primary_lang === "html")
  if (pages.length) lines.push(`HTML-страницы: ${pages.slice(0, 10).map(f => f.rel_path).join(", ")}`)
  const routes = scoped.filter(f => f.routes > 0)
  if (routes.length) lines.push(`Node-роуты: ${routes.slice(0, 8).map(f => `${f.rel_path} (${f.routes})`).join(", ")}`)
  lines.push("Центральные модули (по in-degree):")
  for (const file of scoped.slice(0, 15)) {
    let exportHint = ""
    if (exportedOnly) {
      try {
        const exports = db.prepare(
          "SELECT name FROM symbols WHERE file_id = (SELECT file_id FROM files WHERE rel_path = ?) AND exported = 1 AND kind IN ('function','class','variable','cjs_export','web_component') ORDER BY start_line LIMIT 3",
        ).all(file.rel_path) as Array<{ name: string }>
        if (exports.length) exportHint = ` — export ${exports.map(e => e.name).join(", ")}`
      } catch { /* без экспортов */ }
    }
    lines.push(`  ${String(file.in_degree).padStart(3)} ← ${file.rel_path} (${file.line_count} строк, ${file.primary_lang})${exportHint}`)
  }
  return lines.join("\n")
}

/* ------------------------------------------------------------------------- *
 * ARCH5 §3.5: форматирование outline/excerpt/snippet вынесено из
 * code-index/service.ts (бюджет ≤ 800 строк). Чистые функции над строками
 * индекса: сервис отвечает за свежесть и чтение, здесь — только рендер.
 * ------------------------------------------------------------------------- */

/** code_symbol: тело символа с номерами строк + прямые связи (1-hop). */
export function renderSymbolSnippet(symbol: SymbolRow, text: string[], edges: EdgeRow[]): string {
  const from = Math.max(0, symbol.start_line - 1)
  const to = Math.min(text.length, symbol.end_line)
  const body = text.slice(from, to).map((line, i) => `${String(from + i + 1).padStart(5)}  ${line}`).join("\n")
  const outgoing = edges.filter(e => e.from_symbol_id === symbol.symbol_id)
  const incoming = edges.filter(e => e.to_symbol_id === symbol.symbol_id)
  const related: string[] = []
  for (const edge of outgoing.slice(0, 8)) related.push(`→ ${edge.edge_kind} ${edge.target_key.replace(/^(?:global|dom|css|css_var|route|file|tag):/, "")} (L${edge.call_line})`)
  for (const edge of incoming.slice(0, 8)) related.push(`← ${edge.edge_kind} из ${edge.from_rel_path ?? "?"}:L${edge.call_line}`)
  const meta = parseSymbolMeta(symbol.meta_json)
  const header = `${symbol.qualified_name} — ${symbol.kind} [L${symbol.start_line}..L${symbol.end_line}]${meta?.importantProps ? ` ⚠ !important: ${(meta.importantProps as string[]).join(", ")}` : ""}`
  return [header, related.length ? `Связи: ${related.join("; ")}` : "", body].filter(Boolean).join("\n")
}

/** ТЗ-c22 (E-05): синхронный AST-скелет файла для стадии компакции `skeletons`. */
export function renderOutlineSync(projectRoot: string, absPath: string, symbols: SymbolRow[], info: { rel_path?: string; line_count?: number; primary_lang?: string | null } | undefined | null, opts: { maxLines?: number; maxChars?: number; highlightSymbols?: ReadonlySet<string> } = {}): string | null {
  const maxLines = opts.maxLines ?? 60
  const maxChars = opts.maxChars ?? 2600
  if (!symbols.length) return null
  const lines: string[] = []
  let used = 0
  const header = `[${info?.rel_path ?? path.relative(projectRoot, absPath).split(path.sep).join("/")} | ${info?.line_count ?? "?"} строк | ${info?.primary_lang ?? primaryLangOf(path.basename(absPath)) ?? "?"}]`
  lines.push(header)
  used += header.length + 1
  for (const symbol of symbols) {
    if (lines.length - 1 >= maxLines) break
    const touched = opts.highlightSymbols?.has(symbol.name) || opts.highlightSymbols?.has(symbol.qualified_name)
    const entry = `L${symbol.start_line}-${symbol.end_line} ${symbol.signature.slice(0, 110)}${touched ? " [edited]" : ""}`
    if (used + entry.length + 1 > maxChars) break
    lines.push(entry)
    used += entry.length + 1
  }
  return lines.length > 1 ? lines.join("\n") : null
}

/** ТЗ Точка 5: символьный сборщик рабочего набора (шапка связей ≤ 15%,
 *  полные тела затронутых символов ≤ 65%, 1-hop контекст ≤ 20%). */
export function renderSymbolicExcerpt(projectRoot: string, symbols: SymbolRow[], edges: EdgeRow[], lines: string[], ranges: Array<[number, number]>, tokens: number): string | null {
  const out: string[] = []
  let used = 0
  // ТЗ-c22 (B-17): length/4 занижает реальные токены в 1.5–2× на коде с
  // плотной пунктуацией и кириллицей — Working Set переполнял бюджет и
  // молча отбрасывался целиком (working-set.ts:120). Служебный код имеет
  // право импортировать ../agent/token-estimate (service.ts НЕ входит в
  // WORKER_SOURCES и в бандл воркера не попадает).
  const estimate = estimateTextTokens

  // 1. Шапка связей (≤ 15% бюджета).
  const headerBudget = Math.floor(tokens * 0.15)
  const headerLines: string[] = []
  for (const edge of edges) {
    if (edge.edge_kind === "IMPORTS" || edge.edge_kind === "HTML_LINKS_SCRIPT" || edge.edge_kind === "HTML_LINKS_STYLE" || edge.edge_kind === "REEXPORTS") {
      const target = edge.target_key.startsWith("file:") ? path.relative(projectRoot, edge.target_key.slice(5)).split(path.sep).join("/") : edge.target_key
      headerLines.push(`L${edge.call_line} ${edge.edge_kind === "HTML_LINKS_STYLE" ? "style" : "import"} → ${target}`)
      if (headerLines.length >= 8) break
    }
  }
  const rootVars = symbols.filter(s => s.kind === "css_var" && s.exported).slice(0, 8)
  if (rootVars.length) headerLines.push(`:root vars: ${rootVars.map(v => v.name).join(", ")}`)
  if (headerLines.length) {
    const header = `[связи файла]\n${headerLines.join("\n")}\n`
    if (estimate(header) <= headerBudget) {
      out.push(header)
      used += estimate(header)
    }
  }

  // 2. Полные тела затронутых символов (≤ 65%).
  const bodyBudget = Math.floor(tokens * 0.65)
  const touched = new Map<string, SymbolRow>()
  for (const [from, to] of ranges) {
    for (const symbol of symbols) {
      if (symbol.end_line >= from && symbol.start_line <= to && symbol.kind !== "html_inline_style" && symbol.kind !== "html_inline_handler") {
        if (!touched.has(symbol.symbol_id)) touched.set(symbol.symbol_id, symbol)
      }
    }
  }
  // Приоритет: минимальная длина (компактные символы целиком), потом порядок строк.
  const ordered = [...touched.values()].sort((a, b) => (b.end_line - b.start_line) - (a.end_line - a.start_line)).reverse()
  for (const symbol of ordered) {
    if (used >= bodyBudget + Math.floor(tokens * 0.15)) break
    const symbolLines = symbol.end_line - symbol.start_line + 1
    const from = Math.max(0, symbol.start_line - 1)
    const to = Math.min(lines.length, symbol.end_line)
    let body = `[строки ${symbol.start_line}-${symbol.end_line}] ${symbol.qualified_name} (${symbol.kind})\n` +
      lines.slice(from, to).map((line, i) => `${String(from + i + 1).padStart(5)}  ${line}`).join("\n") + "\n"
    if (symbolLines > 120) {
      // Гигантский символ: сигнатура + окно вокруг правки + закрывающий контур.
      const mid = Math.floor((from + to) / 2)
      const windowFrom = Math.max(from, mid - 20)
      const windowTo = Math.min(to, mid + 20)
      body = `[строки ${symbol.start_line}-${symbol.end_line}] ${symbol.signature} — фрагмент вокруг правки\n` +
        lines.slice(windowFrom, windowTo).map((line, i) => `${String(windowFrom + i + 1).padStart(5)}  ${line}`).join("\n") +
        `\n${String(to).padStart(5)}  ${lines[to - 1] ?? ""}\n`
    }
    const cost = estimate(body)
    if (used + cost > bodyBudget + Math.floor(tokens * 0.15)) continue
    out.push(body)
    used += cost
  }

  // 3. 1-hop межъязыковой контекст (≤ 20%).
  const hopBudget = Math.floor(tokens * 0.2)
  const hopLines: string[] = []
  const touchedIds = new Set(touched.keys())
  for (const edge of edges) {
    if (hopLines.length >= 8) break
    if (edge.from_symbol_id && touchedIds.has(edge.from_symbol_id)) {
      if (edge.edge_kind === "DOM_EVENT_CALLS" || edge.edge_kind === "JS_QUERIES_DOM" || edge.edge_kind === "INLINE_OVERRIDES_CSS" || edge.edge_kind === "USES_CSS_VAR") {
        hopLines.push(`${edge.edge_kind} → ${edge.target_key.replace(/^(?:global|dom|css|css_var|route|file|tag):/, "")} (L${edge.call_line})`)
      }
    }
  }
  // Обратные связи: кто вызывает затронутые функции (кнопка с onclick!).
  for (const edge of edges) {
    if (hopLines.length >= 12) break
    if (edge.to_symbol_id && touchedIds.has(edge.to_symbol_id) && (edge.edge_kind === "CALLS" || edge.edge_kind === "DOM_EVENT_CALLS")) {
      hopLines.push(`← ${edge.edge_kind} из L${edge.call_line}`)
    }
  }
  if (hopLines.length) {
    const hop = `[1-hop контекст]\n${hopLines.join("\n")}\n`
    // ТЗ-c22 (B-17): финальная проверка суммарного бюджета — тела могли
    // занять > 80%, и hop поверх них переполнял tokens (Working Set
    // отбрасывался целиком в working-set.ts:120).
    if (estimate(hop) <= hopBudget && used + estimate(hop) <= tokens) out.push(hop)
  }

  if (!out.length) return null
  return out.join("\n")
}
