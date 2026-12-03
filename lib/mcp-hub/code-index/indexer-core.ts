/**
 * Оркестратор разбора ОДНОГО файла в ParsedFileGraph (чистая функция без I/O
 записи): диспетчеризация по расширению, композитный разбор .html (Blank-Mask
 проекции блоков <script>/<style>, inline-атрибутов, importmap), сборка
 символов/рёбер/поддокументов в единой системе координат исходного файла.
 *
 * Используется и воркером (массовая индексация), и главным потоком
 * (dirtyOverlay / мгновенный реиндекс одного файла) — один кодовый путь.
 */
import path from "node:path"
import { fileEdgeKey } from "./canonical"
import { createHash } from "node:crypto"
import {
  CSS_EXT_RE,
  HTML_LIKE_RE,
  MARKDOWN_EXT_RE,
  PYTHON_EXT_RE,
  SCSS_LESS_RE,
  SFC_EXT_RE,
  bodySha256,
  detectMinified,
  makeSymbolId,
  primaryLangOf,
  stripDataUris,
  type ParsedEdge,
  type ParsedFileGraph,
  type ParsedSubdocument,
  type ParsedSymbol,
} from "./types"
import { extractMarkdownSections } from "./markdown-extractor"
import { extractPython } from "./python-extractor"
import { projectedSubdocument } from "./blank-mask"
import { scanHtmlDocument, type HtmlDocumentScan, type HtmlOpenTag } from "./html-scanner"
import { analyzeInlineStyle, detectInlineOverrides, extractCss, type CssRuleInfo } from "./css-extractor"
import { extractInlineHandler, extractJs } from "./js-node-extractor"

export interface ParseFileOptions {
  absPath: string
  relPath: string
  projectRoot: string
  text: string
  mtimeMs: number
  sizeBytes: number
}

class GraphBuilder {
  symbols: ParsedSymbol[] = []
  edges: ParsedEdge[] = []
  subdocuments: ParsedSubdocument[] = []
  /** Комментарии с координатами — привязываются к ближайшему нижележащему символу. */
  comments: Array<{ text: string; line: number }> = []
  private ordinals = new Map<string, number>()

  symbol(fields: {
    kind: string
    name: string
    qualifiedName: string
    lang: ParsedSymbol["lang"]
    startLine: number
    endLine: number
    startCol?: number
    endCol?: number
    signature: string
    bodyText: string
    exported?: boolean
    subdocKind?: string
    parentSymbolId?: string
    meta?: Record<string, unknown>
  }): ParsedSymbol {
    // Аудит c22 (P1-5): ключ ординалов — kind::qualifiedName, а не kind: вставка
    // НОВОГО символа выше больше не сдвигает symbolId всех нижних символов
    // (ломала staleFileReads, codeSymbolHint и рёбра).
    // Ординал остаётся только для РЕАЛЬНЫХ коллизий (одноимённые символы
    // одного вида в файле), нумеруясь в порядке пояления в документе.
    const ordinalKey = `${fields.kind}::${fields.qualifiedName}`
    const ordinal = (this.ordinals.get(ordinalKey) ?? 0) + 1
    this.ordinals.set(ordinalKey, ordinal)
    const symbol: ParsedSymbol = {
      symbolId: makeSymbolId(this.relPath, fields.kind, fields.qualifiedName, ordinal),
      lang: fields.lang,
      kind: fields.kind,
      name: fields.name,
      qualifiedName: fields.qualifiedName,
      subdocKind: fields.subdocKind,
      parentSymbolId: fields.parentSymbolId,
      exported: fields.exported ?? false,
      startLine: fields.startLine,
      endLine: fields.endLine,
      startCol: fields.startCol ?? 1,
      endCol: fields.endCol ?? fields.startCol ?? 1,
      signature: stripDataUris(fields.signature).slice(0, 200),
      bodySha256: bodySha256(fields.bodyText),
      meta: fields.meta,
    }
    this.symbols.push(symbol)
    return symbol
  }

  edge(edge: Omit<ParsedEdge, "confidence"> & { confidence?: ParsedEdge["confidence"] }): void {
    this.edges.push({ ...edge, confidence: edge.confidence ?? "exact" })
  }

  subdoc(subdoc: ParsedSubdocument): void {
    this.subdocuments.push(subdoc)
  }

  /** Привязка комментариев к символам (докстринг-стиль) для FTS-поиска. */
  attachComments(): void {
    if (!this.comments.length) return
    const sorted = [...this.symbols].sort((a, b) => a.startLine - b.startLine)
    for (const comment of this.comments) {
      const host = sorted.find(symbol => symbol.startLine >= comment.line && symbol.startLine - comment.line <= 8)
      if (!host) continue
      const meta = (host.meta ?? {}) as Record<string, unknown>
      const list = Array.isArray(meta.comments) ? (meta.comments as string[]) : []
      if (list.length < 5) {
        list.push(comment.text.slice(0, 160))
        meta.comments = list
        host.meta = meta
      }
    }
  }

  constructor(private relPath: string) {}
}

function elementQualifiedName(tag: HtmlOpenTag, id?: string, classes?: string[]): string {
  const parts = [tag.name]
  if (id) parts.push(`#${id}`)
  else if (classes?.length) parts.push(`.${classes[0]}`)
  return parts.join("")
}

/** Сбор комментариев JS/TS (// и блоки) с координатами — для FTS. */
function collectJsComments(text: string): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = []
  let line = 1
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\n") { line++; i++; continue }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      i++
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i++
        if (text[i] === "\n") line++
        i++
      }
      i++
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      const start = i
      while (i < text.length && text[i] !== "\n") i++
      const body = text.slice(start + 2, i).trim()
      if (body.length > 3) out.push({ text: body.slice(0, 160), line })
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i
      const startLine = line
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") line++
        i++
      }
      i += 2
      const body = text.slice(start + 2, start + 2 + Math.min(i - start - 4, 160)).trim()
      if (body.length > 3) out.push({ text: body, line: startLine })
      continue
    }
    i++
  }
  return out.slice(0, 200)
}

/** Разбор композитного HTML-файла. */
function parseHtml(builder: GraphBuilder, source: string, scan: HtmlDocumentScan, opts: ParseFileOptions): { syntaxOk: boolean } {
  let syntaxOk = true

  // importmap страницы — для резолвинга bare-импортов модульных скриптов.
  const importmap = scan.importmaps.find(entry => entry.map)?.map ?? null
  const importmapBlock = scan.importmaps[0]
  if (importmapBlock) {
    builder.subdoc({
      kind: "importmap",
      lang: "json",
      startLine: importmapBlock.startLine,
      endLine: importmapBlock.closeLine ?? importmapBlock.openEndLine,
      startCol: importmapBlock.startCol,
      endCol: importmapBlock.openEndCol,
    })
  }

  // CSS-правила из всех <style> (для INLINE_OVERRIDES_CSS и CSS_STYLES_DOM).
  const styleRules: Array<CssRuleInfo & { startLine: number }> = []
  for (const styleBlock of scan.styles) {
    builder.subdoc({
      kind: "style_tag",
      lang: "css",
      startLine: styleBlock.startLine,
      endLine: styleBlock.closeLine ?? styleBlock.openEndLine,
      startCol: styleBlock.startCol,
      endCol: styleBlock.openEndCol,
    })
    const projection = projectedSubdocument(source, { start: styleBlock.contentStart, end: styleBlock.contentEnd })
    // ТЗ-c18 v2 (этап A): минификацию мерим по СОДЕРЖИМОМУ блока, а не по проекции
    // всего файла — иначе замаскированные base64-строки вокруг блока браковали его.
    if (detectMinified(source.slice(styleBlock.contentStart, styleBlock.contentEnd), (styleBlock.closeLine ?? styleBlock.openEndLine) - styleBlock.startLine + 1)) continue
    const css = extractCss(projection)
    if (!css.syntaxOk) syntaxOk = false
    builder.comments.push(...css.comments)
    for (const rule of css.rules) {
      styleRules.push(rule)
      builder.symbol({
        kind: "css_rule",
        name: rule.selector,
        qualifiedName: rule.selector,
        lang: "css",
        startLine: rule.startLine,
        endLine: rule.endLine,
        startCol: rule.startCol,
        endCol: rule.endCol,
        signature: `${rule.selector} { ${rule.props.slice(0, 6).join("; ")}${rule.props.length > 6 ? "; …" : ""} }`,
        bodyText: projection.split("\n").slice(rule.startLine - 1, rule.endLine).join("\n"),
        subdocKind: "style_tag",
      })
    }
    for (const cssVar of css.vars) {
      builder.symbol({
        kind: "css_var",
        name: cssVar.name,
        qualifiedName: `${cssVar.scope} ${cssVar.name}`.trim(),
        lang: "css",
        startLine: cssVar.line,
        endLine: cssVar.line,
        signature: `${cssVar.name}: ${cssVar.value.slice(0, 80)}`,
        bodyText: `${cssVar.name}: ${cssVar.value}`,
        subdocKind: "style_tag",
        exported: /:root|data-theme/i.test(cssVar.scope),
      })
    }
    for (const at of css.atRules) {
      if (at.kind === "keyframes") {
        builder.symbol({
          kind: "css_keyframes",
          name: at.name,
          qualifiedName: `@keyframes ${at.name}`,
          lang: "css",
          startLine: at.line,
          endLine: at.line,
          signature: `@keyframes ${at.name}`,
          bodyText: `@keyframes ${at.name}`,
          subdocKind: "style_tag",
        })
      } else if (at.kind === "import" && at.href) {
        const target = path.resolve(path.dirname(opts.absPath), at.href.replace(/[?#].*$/, ""))
        builder.edge({ targetKey: fileEdgeKey(target), edgeKind: "HTML_LINKS_STYLE", callLine: at.line })
      }
    }
  }

  // Значимые DOM-элементы + inline-атрибуты.
  const elementSymbolByIndex = new Map<number, ParsedSymbol>()
  for (const element of scan.elements) {
    const tag = element.tag
    const qualified = elementQualifiedName(tag, element.id, element.classes)
    const symbol = builder.symbol({
      kind: tag.name === "form" ? "html_form" : "html_element",
      name: element.id ? `#${element.id}` : element.classes[0] ? `.${element.classes[0]}` : tag.name,
      qualifiedName: qualified,
      lang: "html",
      startLine: tag.startLine,
      endLine: tag.closeLine ?? tag.openEndLine,
      startCol: tag.startCol,
      endCol: tag.openEndCol,
      signature: `<${tag.name}${element.id ? ` id="${element.id}"` : ""}${element.classes.length ? ` class="${element.classes.join(" ")}"` : ""}>`,
      bodyText: source.split("\n").slice(tag.startLine - 1, tag.closeLine ?? tag.openEndLine).join("\n"),
      subdocKind: "html_dom",
    })
    elementSymbolByIndex.set(element.tagIndex, symbol)
    // CSS_STYLES_DOM: правило стилизует элемент.
    void styleRules
  }

  // Inline style="..." и on*="..." атрибуты.
  for (const inline of scan.inlineStyles) {
    const element = scan.elements.find(el => el.tagIndex === inline.tagIndex)
    const tag = scan.tags[inline.tagIndex]
    const analysis = analyzeInlineStyle(inline.attr.value)
    builder.subdoc({
      kind: "inline_style",
      lang: "css",
      startLine: inline.attr.line,
      endLine: inline.attr.line,
      startCol: inline.attr.col,
      endCol: inline.attr.col,
    })
    const parent = elementSymbolByIndex.get(inline.tagIndex)
    const qualified = `${elementQualifiedName(tag, element?.id, element?.classes)}@style`
    builder.symbol({
      kind: "html_inline_style",
      name: qualified,
      qualifiedName: qualified,
      lang: "html",
      startLine: inline.attr.line,
      endLine: inline.attr.line,
      startCol: inline.attr.col,
      endCol: inline.attr.col + inline.attr.value.length,
      signature: `style="${inline.attr.value.slice(0, 120)}"`,
      bodyText: inline.attr.value,
      parentSymbolId: parent?.symbolId,
      subdocKind: "inline_style",
      meta: {
        importantProps: analysis.important,
        inlineVars: analysis.definedVars,
        usedVars: analysis.usedVars,
        props: analysis.props,
      },
    })
    for (const cssVar of analysis.definedVars) {
      builder.edge({ fromSymbolId: parent?.symbolId, targetKey: `css_var:${cssVar}`, edgeKind: "DEFINES_CSS_VAR", callLine: inline.attr.line })
    }
    for (const cssVar of analysis.usedVars) {
      builder.edge({ fromSymbolId: parent?.symbolId, targetKey: `css_var:${cssVar}`, edgeKind: "USES_CSS_VAR", callLine: inline.attr.line })
    }
    // INLINE_OVERRIDES_CSS: конфликт специфичности inline vs <style>/внешний CSS.
    if (element) {
      const overrides = detectInlineOverrides(element, analysis, inline.attr.line, styleRules)
      for (const conflict of overrides) {
        builder.edge({
          fromSymbolId: parent?.symbolId,
          targetKey: `css:${conflict.ruleSelector}`,
          edgeKind: "INLINE_OVERRIDES_CSS",
          callLine: inline.attr.line,
        })
      }
    }
  }

  for (const handler of scan.inlineHandlers) {
    const element = scan.elements.find(el => el.tagIndex === handler.tagIndex)
    const tag = scan.tags[handler.tagIndex]
    builder.subdoc({
      kind: "inline_handler",
      lang: "javascript",
      startLine: handler.attr.line,
      endLine: handler.attr.line,
      startCol: handler.attr.col,
      endCol: handler.attr.col,
      attrs: { event: handler.event },
    })
    const parent = elementSymbolByIndex.get(handler.tagIndex)
    const qualified = `${elementQualifiedName(tag, element?.id, element?.classes)}@${handler.event}`
    const handlerSymbol = builder.symbol({
      kind: "html_inline_handler",
      name: qualified,
      qualifiedName: qualified,
      lang: "html",
      startLine: handler.attr.line,
      endLine: handler.attr.line,
      startCol: handler.attr.col,
      endCol: handler.attr.col + handler.attr.value.length,
      signature: `${handler.event}="${handler.attr.value.slice(0, 100)}"`,
      bodyText: handler.attr.value,
      parentSymbolId: parent?.symbolId,
      subdocKind: "inline_handler",
    })
    // Разбор тела обработчика: вызываемые функции → DOM_EVENT_CALLS.
    const result = extractInlineHandler(handler.attr.value, {
      fileName: opts.absPath,
      relPath: opts.relPath,
      projectRoot: opts.projectRoot,
    })
    for (const edge of result.edges) {
      if (edge.edgeKind === "CALLS" || edge.edgeKind === "DOM_EVENT_CALLS") {
        builder.edge({
          fromSymbolId: handlerSymbol.symbolId,
          toSymbolId: edge.toSymbolId,
          targetKey: edge.targetKey,
          edgeKind: "DOM_EVENT_CALLS",
          confidence: edge.confidence,
          callLine: handler.attr.line,
        })
      }
    }
  }

  // Скрипты: classic (общая page_global_scope) и module (изоляция).
  for (const script of scan.scripts) {
    builder.subdoc({
      kind: script.role === "module" ? "script_module" : "script_classic",
      lang: "javascript",
      startLine: script.startLine,
      endLine: script.closeLine ?? script.openEndLine,
      startCol: script.startCol,
      endCol: script.openEndCol,
      attrs: script.src ? { src: script.src } : undefined,
    })
    if (script.src) {
      const target = path.resolve(path.dirname(opts.absPath), script.src.replace(/[?#].*$/, ""))
      builder.edge({ targetKey: fileEdgeKey(target), edgeKind: "HTML_LINKS_SCRIPT", callLine: script.startLine })
      continue // внешний файл — тело не парсим (его индексирует собственная запись)
    }
    const projection = projectedSubdocument(source, { start: script.contentStart, end: script.contentEnd })
    if (detectMinified(source.slice(script.contentStart, script.contentEnd), (script.closeLine ?? script.openEndLine) - script.startLine + 1)) continue
    // ТЗ-c18 v2 (этап D): lang="ts" у <script> в .vue/.svelte — TS-режим;
    // svelte context="module" и vue <script setup> — изолированная модульная область.
    const langAttr = script.attrs.find(attr => attr.name === "lang")?.value ?? ""
    const moduleScope = script.role === "module" || script.attrs.some(attr => (attr.name === "context" && /module/i.test(attr.value)) || attr.name === "setup")
    const result = extractJs(projection, {
      fileName: opts.absPath,
      relPath: opts.relPath,
      projectRoot: opts.projectRoot,
      scriptKind: /^(?:ts|typescript)$/i.test(langAttr) ? "ts" : "js",
      importmap: moduleScope ? importmap : null,
      pageGlobalScope: script.role === "classic" && !moduleScope,
      scopePrefix: `script@L${script.startLine}`,
    })
    if (!result.syntaxOk) syntaxOk = false
    builder.comments.push(...collectJsComments(projection))
    for (const symbol of result.symbols) builder.symbols.push(symbol)
    for (const edge of result.edges) builder.edges.push(edge)
  }

  // JSON-блоки.
  for (const json of scan.jsonBlocks) {
    builder.subdoc({
      kind: "json_data",
      lang: "json",
      startLine: json.block.startLine,
      endLine: json.block.closeLine ?? json.block.openEndLine,
      startCol: json.block.startCol,
      endCol: json.block.openEndCol,
    })
    builder.symbol({
      kind: "html_json_data",
      name: json.id || `json@L${json.block.startLine}`,
      qualifiedName: `script#${json.id}@L${json.block.startLine}`,
      lang: "html",
      startLine: json.block.startLine,
      endLine: json.block.closeLine ?? json.block.openEndLine,
      signature: `keys: ${json.keys.slice(0, 8).join(", ")}`,
      bodyText: json.keys.join(","),
      subdocKind: "json_data",
    })
  }

  // Шаблонные <script type="text/html">: рекурсивный разбор разметки.
  for (const template of scan.templateScripts) {
    builder.subdoc({
      kind: "template_html",
      lang: "html",
      startLine: template.startLine,
      endLine: template.closeLine ?? template.openEndLine,
      startCol: template.startCol,
      endCol: template.openEndCol,
    })
    const inner = scanHtmlDocument(source.slice(template.contentStart, template.contentEnd))
    for (const element of inner.elements) {
      const innerOffset = template.contentStart
      builder.symbol({
        kind: "html_element",
        name: element.id ? `#${element.id}` : element.tag.name,
        qualifiedName: `template:${elementQualifiedName(element.tag, element.id, element.classes)}`,
        lang: "html",
        startLine: lineOfOffset(source, innerOffset) + element.tag.startLine - 1,
        endLine: lineOfOffset(source, innerOffset) + (element.tag.closeLine ?? element.tag.openEndLine) - 1,
        signature: `<${element.tag.name}> (в шаблоне)`,
        bodyText: "",
        subdocKind: "template_html",
      })
    }
  }

  // Внешние связи: <script src>, <link>, <form action>, hx-*.
  for (const link of scan.links) {
    if (link.kind === "script" || link.kind === "stylesheet" || link.kind === "modulepreload") {
      const target = path.resolve(path.dirname(opts.absPath), link.href.replace(/[?#].*$/, ""))
      builder.edge({
        targetKey: fileEdgeKey(target),
        edgeKind: link.kind === "stylesheet" ? "HTML_LINKS_STYLE" : "HTML_LINKS_SCRIPT",
        callLine: link.line,
      })
    } else if ((link.kind === "form" || link.kind === "hx") && link.attrs.method) {
      const method = /^https?:/i.test(link.href) ? undefined : link.attrs.method.toUpperCase()
      if (method) builder.edge({ targetKey: `route:${method} ${link.href}`, edgeKind: "CLIENT_CALLS_ROUTE", callLine: link.line })
    }
  }

  return { syntaxOk }
}

function lineOfOffset(source: string, offset: number): number {
  let line = 1
  for (let i = 0; i < Math.min(offset, source.length); i++) if (source[i] === "\n") line++
  return line
}

/** Разбор файла .css. */
function parseCssFile(builder: GraphBuilder, text: string): boolean {
  const css = extractCss(text)
  builder.comments.push(...css.comments)
  for (const rule of css.rules) {
    builder.symbol({
      kind: "css_rule",
      name: rule.selector,
      qualifiedName: rule.selector,
      lang: "css",
      startLine: rule.startLine,
      endLine: rule.endLine,
      startCol: rule.startCol,
      endCol: rule.endCol,
      signature: `${rule.selector} { ${rule.props.slice(0, 6).join("; ")}${rule.props.length > 6 ? "; …" : ""} }`,
      bodyText: text.split("\n").slice(rule.startLine - 1, rule.endLine).join("\n"),
    })
    for (const target of rule.targets) {
      if (target.startsWith("#")) builder.edge({ targetKey: `dom:${target}`, edgeKind: "CSS_STYLES_DOM", callLine: rule.startLine })
      else if (target.startsWith(".") || target.startsWith("[")) builder.edge({ targetKey: `css:${target}`, edgeKind: "CSS_STYLES_DOM", callLine: rule.startLine })
    }
  }
  for (const cssVar of css.vars) {
    builder.symbol({
      kind: "css_var",
      name: cssVar.name,
      qualifiedName: `${cssVar.scope} ${cssVar.name}`.trim(),
      lang: "css",
      startLine: cssVar.line,
      endLine: cssVar.line,
      signature: `${cssVar.name}: ${cssVar.value.slice(0, 80)}`,
      bodyText: `${cssVar.name}: ${cssVar.value}`,
      exported: /:root|data-theme/i.test(cssVar.scope),
    })
  }
  for (const at of css.atRules) {
    if (at.kind === "keyframes") {
      builder.symbol({
        kind: "css_keyframes",
        name: at.name,
        qualifiedName: `@keyframes ${at.name}`,
        lang: "css",
        startLine: at.line,
        endLine: at.line,
        signature: `@keyframes ${at.name}`,
        bodyText: `@keyframes ${at.name}`,
      })
    }
  }
  return css.syntaxOk
}

/** Разбор .md: заголовки как разделы md_section (этап D). */
function parseMarkdownFile(builder: GraphBuilder, text: string): boolean {
  for (const section of extractMarkdownSections(text)) {
    const prefix = "#".repeat(section.level)
    builder.symbol({
      kind: "md_section",
      name: section.title,
      qualifiedName: `${prefix} ${section.title}`.slice(0, 200),
      lang: "markdown",
      startLine: section.startLine,
      endLine: section.endLine,
      signature: `${prefix} ${section.title}`.slice(0, 200),
      bodyText: text.split("\n").slice(section.startLine - 1, section.endLine).join("\n"),
    })
  }
  return true
}

/** Разбор .py/.pyi: лёгкий встроенный экстрактор (этап D). */
function parsePythonFile(builder: GraphBuilder, opts: ParseFileOptions): boolean {
  const result = extractPython({ absPath: opts.absPath, relPath: opts.relPath, projectRoot: opts.projectRoot, text: opts.text })
  builder.comments.push(...result.comments)
  for (const symbol of result.symbols) builder.symbols.push(symbol)
  for (const edge of result.edges) builder.edges.push(edge)
  return result.syntaxOk
}

/**
 * Разбор одного файла в граф. Чистая функция: одинаковый (text, stat) даёт
 * побайтово одинаковый граф — основа стабильности symbolId между прогонами.
 */
export function parseFileGraph(opts: ParseFileOptions): ParsedFileGraph {
  const primaryLang = primaryLangOf(opts.relPath) ?? primaryLangOf(path.basename(opts.absPath)) ?? "javascript"
  const lineCount = opts.text.split("\n").length
  const isMinified = detectMinified(opts.text, lineCount)
  const builder = new GraphBuilder(opts.relPath)
  let syntaxOk = true

  const base = path.basename(opts.absPath)
  if (isMinified && !HTML_LIKE_RE.test(base) && !SFC_EXT_RE.test(base)) {
    // Минифицированный бандл: 1 узел minified_block без парсинга внутренностей.
    // Семейства языков символов: SFC → html, scss/less → css (унификация фильтров code_search).
    const symbolLang = primaryLang === "vue" || primaryLang === "svelte" ? "html" : primaryLang === "scss" || primaryLang === "less" ? "css" : primaryLang
    builder.symbol({
      kind: "minified_block",
      name: base,
      qualifiedName: base,
      lang: symbolLang,
      startLine: 1,
      endLine: lineCount,
      signature: `минифицированный блок (${opts.sizeBytes} Б, ${lineCount} строк)`,
      bodyText: "",
    })
  } else if (HTML_LIKE_RE.test(base) || SFC_EXT_RE.test(base)) {
    // Композитные документы: .html/.ejs/.hbs и SFC .vue/.svelte — один и тот же
    // конвейер HTML5-FSM + Blank-Masking (этап D).
    const scan = scanHtmlDocument(opts.text)
    builder.subdoc({
      kind: "html_dom",
      lang: "html",
      startLine: 1,
      endLine: scan.lineCount,
      startCol: 1,
      endCol: 1,
    })
    const htmlResult = parseHtml(builder, opts.text, scan, opts)
    syntaxOk = htmlResult.syntaxOk
  } else if (CSS_EXT_RE.test(base) || SCSS_LESS_RE.test(base)) {
    syntaxOk = parseCssFile(builder, opts.text)
  } else if (MARKDOWN_EXT_RE.test(base)) {
    syntaxOk = parseMarkdownFile(builder, opts.text)
  } else if (PYTHON_EXT_RE.test(base)) {
    syntaxOk = parsePythonFile(builder, opts)
  } else {
    // JS/TS-файл.
    const ext = path.extname(opts.absPath).toLowerCase()
    const scriptKind = ext === ".tsx" ? "tsx" : ext === ".jsx" ? "jsx" : ext === ".ts" || ext === ".mts" || ext === ".cts" ? "ts" : "js"
    const result = extractJs(opts.text, {
      fileName: opts.absPath,
      relPath: opts.relPath,
      projectRoot: opts.projectRoot,
      scriptKind,
    })
    syntaxOk = result.syntaxOk
    builder.comments.push(...collectJsComments(opts.text))
    for (const symbol of result.symbols) builder.symbols.push(symbol)
    for (const edge of result.edges) builder.edges.push(edge)
  }

  builder.attachComments()

  return {
    relPath: opts.relPath.split(path.sep).join("/"),
    absPath: opts.absPath,
    ext: path.extname(opts.absPath).toLowerCase(),
    primaryLang,
    mtimeMs: opts.mtimeMs,
    sizeBytes: opts.sizeBytes,
    sha256: createHash("sha256").update(opts.text).digest("hex"),
    lineCount,
    isMinified,
    syntaxOk,
    subdocuments: builder.subdocuments,
    symbols: builder.symbols,
    edges: builder.edges,
  }
}
