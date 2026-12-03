/**
 * Лёгкий встроенный Python-экстрактор (ТЗ-c18 v2, этап D): классы, def/async def
 * (по отступам), декораторы, докстринги, import/from…import… с as-алиасами и
 * ЛОКАЛЬНЫМ резолвингом модулей (относительные и корневые) — 0 внешних зависимостей.
 *
 * Go/Rust/SQL сознательно НЕ реализуются — их принимает hybrid-code-router
 * (внешний codebase-memory-mcp или детерминированная подсказка).
 *
 * Координаты — 1-based строки исходного файла; end_line блока = последняя
 * непустая некомментарная строка перед первым выровненным или внешним оператором.
 */
import fs from "node:fs"
import path from "node:path"
import type { ParsedEdge, ParsedSymbol } from "./types"
import { bodySha256, makeSymbolId } from "./types"
import { fileEdgeKey } from "./canonical"

export interface PyExtractResult {
  symbols: ParsedSymbol[]
  edges: ParsedEdge[]
  /** Комментарии (#) с координатами — привяжутся к ближайшим символам для FTS. */
  comments: Array<{ text: string; line: number }>
  syntaxOk: boolean
}

const CLASS_RE = /^class\s+([A-Za-z_]\w*)\s*[(:]/
const DEF_RE = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/
const DECORATOR_RE = /^@([A-Za-z_][\w.]*)/
const IMPORT_RE = /^import\s+([\w.]+(?:\s*,\s*[\w.]+)*)\s*(?:#.*)?$/
const FROM_IMPORT_RE = /^from\s+([.\w]*)\s+import\s+(.*)$/

/** Отрезает хвостовой #комментарий вне строковых литералов. */
function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === "\\") i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function indentOf(line: string): number {
  const ws = /^[ \t]*/.exec(line)?.[0] ?? ""
  return ws.replace(/\t/g, "    ").length
}

/** Докстринг после заголовка def/class: первая содержательная строка. */
function readDocstring(lines: string[], from: number): { text: string; endLine: number } | null {
  let i = from
  while (i < lines.length && !lines[i].trim()) i++
  if (i >= lines.length) return null
  const stripped = lines[i].trim()
  for (const quote of ['"""', "'''"]) {
    if (stripped.startsWith(quote)) {
      let text = stripped.slice(3)
      let end = i
      if (text.includes(quote)) text = text.slice(0, text.indexOf(quote))
      else {
        for (let j = i + 1; j < lines.length; j++) {
          const close = lines[j].indexOf(quote)
          if (close >= 0) { text += `\n${lines[j].slice(0, close)}`; end = j; break }
          text += `\n${lines[j]}`
          end = j
        }
      }
      const first = text.split("\n").map(l => l.trim()).find(l => l.length > 3)
      return first ? { text: first.slice(0, 160), endLine: end } : null
    }
  }
  return null
}

/** Резолвит python-модуль в файл проекта: base/parts.py или base/parts/__init__.py. */
function resolvePyModule(parts: string[], baseDir: string): string | null {
  const joined = parts.join("/")
  if (!joined) return null
  for (const candidate of [`${baseDir}/${joined}.py`, `${baseDir}/${joined}/__init__.py`]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* нет — следующий кандидат */ }
  }
  return null
}

interface ScopeEntry {
  indent: number
  name: string
  isClass: boolean
}

/** Разбор python-файла в символы/рёбра (чистая функция, без записи на диск). */
export function extractPython(opts: { absPath: string; relPath: string; projectRoot: string; text: string }): PyExtractResult {
  const lines = opts.text.split("\n")
  const symbols: ParsedSymbol[] = []
  const edges: ParsedEdge[] = []
  const comments: Array<{ text: string; line: number }> = []
  const ordinals = new Map<string, number>()
  const scopes: ScopeEntry[] = []

  interface Block {
    kind: "class" | "def"
    indent: number
    startLine: number
    headerEnd: number
    name: string
    signature: string
    decorators: string[]
    docstring: string | null
    docstringEnd: number
  }
  const blocks: Block[] = []

  let decorators: Array<{ name: string; line: number }> = []
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]
    const code = stripComment(raw)
    const trimmed = code.trim()
    const lineNo = i + 1

    if (!trimmed) { i++; continue }
    if (trimmed.startsWith("#")) {
      const body = trimmed.replace(/^#+\s*/, "")
      if (body.length > 3) comments.push({ text: body.slice(0, 160), line: lineNo })
      i++
      continue
    }
    const decorator = DECORATOR_RE.exec(trimmed)
    if (decorator && !CLASS_RE.test(trimmed) && !DEF_RE.test(trimmed)) {
      decorators.push({ name: decorator[1], line: lineNo })
      i++
      continue
    }
    const isClass = CLASS_RE.test(trimmed)
    const isDef = !isClass && DEF_RE.test(trimmed)
    if (isClass || isDef) {
      // Заголовок может занимать несколько строк (до баланса скобок и ':').
      let header = trimmed
      let headerEnd = lineNo
      if (!trimmed.endsWith(":") || (trimmed.match(/\(/g)?.length ?? 0) > (trimmed.match(/\)/g)?.length ?? 0)) {
        for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
          header += ` ${stripComment(lines[j]).trim()}`
          headerEnd = j + 1
          const opens = (header.match(/\(/g) ?? []).length
          const closes = (header.match(/\)/g) ?? []).length
          if (opens <= closes && header.trimEnd().endsWith(":")) break
        }
      }
      const name = (isClass ? CLASS_RE : DEF_RE).exec(trimmed)?.[1] ?? ""
      const doc = readDocstring(lines, headerEnd)
      blocks.push({
        kind: isClass ? "class" : "def",
        indent: indentOf(raw),
        startLine: decorators.length ? decorators[0].line : lineNo,
        headerEnd,
        name,
        signature: header.replace(/\s+/g, " ").slice(0, 160),
        decorators: decorators.map(d => d.name),
        docstring: doc?.text ?? null,
        docstringEnd: doc?.endLine ?? headerEnd,
      })
      decorators = []
      i = Math.max(headerEnd, doc?.endLine ?? headerEnd)
      continue
    }
    const importMatch = IMPORT_RE.exec(trimmed)
    if (importMatch) {
      for (const moduleName of importMatch[1].split(/\s*,\s*/)) {
        const resolved = resolvePyModule(moduleName.split("."), opts.projectRoot)
        edges.push({
          targetKey: resolved ? fileEdgeKey(resolved) : `external_builtin:${moduleName}`,
          edgeKind: "IMPORTS",
          confidence: "exact",
          callLine: lineNo,
        })
      }
      i++
      continue
    }
    const fromMatch = FROM_IMPORT_RE.exec(trimmed)
    if (fromMatch) {
      const moduleName = fromMatch[1]
      const dots = /^\.+/.exec(moduleName)?.[0] ?? ""
      const rest = moduleName.slice(dots.length)
      let baseDir = path.dirname(opts.absPath)
      for (let d = 1; d < dots.length; d++) baseDir = path.dirname(baseDir)
      let resolved: string | null = null
      if (rest) {
        resolved = resolvePyModule(rest.split("."), dots ? baseDir : opts.projectRoot)
      } else {
        // from . import x — имена сами являются модулями текущего пакета.
        const firstName = /\(? \s*([A-Za-z_]\w*)/.exec(` ${fromMatch[2]}`)?.[1]
        if (firstName) resolved = resolvePyModule([firstName], baseDir)
      }
      edges.push({
        targetKey: resolved ? fileEdgeKey(resolved) : `external_builtin:${dots ? `.${rest}` : rest || moduleName}`,
        edgeKind: "IMPORTS",
        confidence: "exact",
        callLine: lineNo,
      })
      i++
      continue
    }
    i++
  }

  // Символы: границы блока = до первого содержательного оператора с indent <= своего.
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b]
    let endLine = lines.length
    for (let j = block.docstringEnd; j < lines.length; j++) {
      const code = stripComment(lines[j])
      if (!code.trim() || code.trim().startsWith("#")) continue
      if (indentOf(code) <= block.indent) { endLine = j; break }
    }
    // Подрезать пустой хвост.
    while (endLine > block.headerEnd && !lines[endLine - 1].trim()) endLine--
    if (endLine < block.headerEnd) endLine = block.headerEnd

    while (scopes.length && scopes[scopes.length - 1].indent >= block.indent) scopes.pop()
    const parent = scopes[scopes.length - 1]
    const kind = block.kind === "class" ? "class" : parent?.isClass ? "method" : "function"
    const qualifiedName = parent ? `${parent.name}.${block.name}` : block.name
    const ordinal = (ordinals.get(kind) ?? 0) + 1
    ordinals.set(kind, ordinal)
    symbols.push({
      symbolId: makeSymbolId(opts.relPath, kind, qualifiedName, ordinal),
      lang: "python",
      kind,
      name: block.name,
      qualifiedName,
      exported: !block.name.startsWith("_"),
      startLine: block.startLine,
      endLine,
      startCol: block.indent + 1,
      endCol: block.indent + 1,
      signature: block.signature,
      bodySha256: bodySha256(lines.slice(block.startLine - 1, endLine).join("\n")),
      meta: {
        decorators: block.decorators.length ? block.decorators : undefined,
        docstring: block.docstring ?? undefined,
        // Докстринг сразу в FTS-текст символа (schema.ts читает meta.comments).
        comments: block.docstring ? [block.docstring] : undefined,
      },
    })
    scopes.push({ indent: block.indent, name: block.name, isClass: block.kind === "class" })
  }

  return { symbols, edges, comments, syntaxOk: true }
}
