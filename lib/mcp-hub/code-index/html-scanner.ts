/**
 * Потоковый HTML5-токенизатор (детерминированный конечный автомат, O(N),
 * ~1–2 мс на файл 100 КБ, без внешних пакетов).
 *
 * Устойчив к невалидной вёрстке (незакрытые <p>/<li>/<img>, булевы атрибуты)
 * и решает главную ловушку композитных файлов:
 *
 *  - внутри <script> отслеживаются кавычки JS ('...', "...", `...` c
 *    экранированием и ${}-подстановками), комментарии // и /* ... *\/,
 *    а также HTML5 script-data-escaped `<!-- ... -->` — поэтому строка
 *    `const tpl = "</script>";` НЕ закрывает тег преждевременно;
 *  - внутри <style> пропускаются CSS-строки и /* ... *\/-комментарии;
 *  - внутренности <svg> не индексируются потежно (фиксируется только корень);
 *  - значения src/href="data:..." пропускаются без выделения подстрок.
 *
 * Все координаты — 1-based строки/колонки ИСХОДНОГО файла; атрибуты несут
 * байтовые offsets значений (для Blank-Masking проекций inline-обработчиков).
 */

export interface HtmlAttr {
  name: string
  value: string
  /** Байтовый диапазон ЗНАЧЕНИЯ атрибута (без кавычек). */
  valueStart: number
  valueEnd: number
  line: number
  col: number
}

export interface HtmlOpenTag {
  name: string
  attrs: HtmlAttr[]
  /** Позиция '<'. */
  startLine: number
  startCol: number
  /** Позиция сразу после '>' открывающего тега. */
  openEndLine: number
  openEndCol: number
  selfClosing: boolean
  /** Строка парного закрывающего тега (для непустых элементов), если найдена. */
  closeLine?: number
}

export interface RawTextBlock extends HtmlOpenTag {
  /** Байтовые offsets содержимого МЕЖДУ тегами (без учёта самих тегов). */
  contentStart: number
  contentEnd: number
}

export type ScriptRole = "classic" | "module" | "importmap" | "json" | "template" | "other"

export interface ScriptBlockInfo extends RawTextBlock {
  role: ScriptRole
  typeAttr?: string
  src?: string
}

export interface SignificantElement {
  tag: HtmlOpenTag
  tagIndex: number
  id?: string
  classes: string[]
  /** Почему элемент попал в индекс (для отладки/описаний). */
  reason: "id" | "name" | "slot" | "data" | "hx" | "alpine" | "custom" | "semantic" | "form"
}

export interface HtmlLink {
  kind: "script" | "stylesheet" | "modulepreload" | "form" | "hx"
  href: string
  line: number
  attrs: Record<string, string>
}

export interface HtmlDocumentScan {
  tags: HtmlOpenTag[]
  elements: SignificantElement[]
  scripts: ScriptBlockInfo[]
  styles: RawTextBlock[]
  importmaps: Array<RawTextBlock & { map: Record<string, string> | null }>
  links: HtmlLink[]
  inlineStyles: Array<{ tagIndex: number; attr: HtmlAttr }>
  inlineHandlers: Array<{ tagIndex: number; attr: HtmlAttr; event: string }>
  jsonBlocks: Array<{ block: RawTextBlock; id: string; keys: string[] }>
  templateScripts: RawTextBlock[]
  lineCount: number
}

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
])

const SEMANTIC_CONTAINERS = new Set([
  "header", "nav", "main", "section", "article", "aside", "footer", "dialog",
  "form", "template",
])

/** Атрибуты, делающие элемент значимым. */
const DATA_ATTR_RE = /^data-(?:testid|test|action|id)$/i
const ON_ATTR_RE = /^on:?[a-z][a-z0-9]{1,23}$/i
const ALPINE_EVENT_RE = /^(?:@|x-on:)([a-z:.]+)$/i

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f"
}

function isNameChar(ch: string): boolean {
  return !isWs(ch) && ch !== "=" && ch !== ">" && ch !== "/" && ch !== "<"
}

/** Позиция → 1-based line/col через предвычисленные границы строк. */
class LineIndex {
  private starts: number[] = [0]
  constructor(text: string) {
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") this.starts.push(i + 1)
  }
  get lineCount(): number {
    return this.starts.length
  }
  lineAt(offset: number): number {
    let lo = 0, hi = this.starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.starts[mid] <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  colAt(offset: number): number {
    return offset - this.starts[this.lineAt(offset) - 1] + 1
  }
  at(offset: number): { line: number; col: number } {
    return { line: this.lineAt(offset), col: this.colAt(offset) }
  }
}

/** JS-осведомлённый пропуск RawText-содержимого <script>: возвращает конец контента. */
function scanScriptContent(text: string, from: number, endLimit: number): number {
  let i = from
  let state: "code" | "sq" | "dq" | "tpl" = "code"
  let tplBraceDepth = 0
  while (i < endLimit) {
    const ch = text[i]
    const next = i + 1 < endLimit ? text[i + 1] : ""
    if (state === "code") {
      if (ch === "'") state = "sq"
      else if (ch === '"') state = "dq"
      else if (ch === "`") state = "tpl"
      else if (ch === "/" && next === "/") {
        while (i < endLimit && text[i] !== "\n") i++
        continue
      } else if (ch === "/" && next === "*") {
        i += 2
        while (i < endLimit && !(text[i] === "*" && text[i + 1] === "/")) i++
        i++
        continue
      } else if (ch === "<" && next === "!" && text.slice(i + 2, i + 4) === "--") {
        // HTML5 script-data-escaped: <!-- ... -->
        i += 4
        while (i < endLimit && !(text[i] === "-" && text.slice(i + 1, i + 3) === "->")) i++
        i += 2
        continue
      } else if (ch === "<" && next === "/") {
        const rest = text.slice(i + 2, i + 10).toLowerCase()
        if (rest.startsWith("script") && (isWs(text[i + 9]) || text[i + 9] === ">" || text[i + 9] === "/")) {
          return i
        }
      }
    } else if (state === "tpl" && tplBraceDepth === 0) {
      if (ch === "\\") { i += 2; continue }
      if (ch === "`") state = "code"
      else if (ch === "$" && next === "{") { tplBraceDepth = 1; i += 2; continue }
    } else if (state === "tpl") {
      if (ch === "{") tplBraceDepth++
      else if (ch === "}") tplBraceDepth--
      else if (ch === '"' || ch === "'" || ch === "`") {
        // строка внутри подстановки ${...}
        const quote = ch
        i++
        while (i < endLimit && text[i] !== quote) {
          if (text[i] === "\\") i++
          i++
        }
      }
    } else {
      if (ch === "\\") { i += 2; continue }
      if ((state === "sq" && ch === "'") || (state === "dq" && ch === '"')) state = "code"
    }
    i++
  }
  return endLimit
}

/** CSS-осведомлённый пропуск RawText-содержимого <style>. */
function scanStyleContent(text: string, from: number, endLimit: number): number {
  let i = from
  while (i < endLimit) {
    const ch = text[i]
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < endLimit && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      while (i < endLimit && text[i] !== quote) {
        if (text[i] === "\\") i++
        i++
      }
      i++
      continue
    }
    if (ch === "<" && text[i + 1] === "/") {
      const rest = text.slice(i + 2, i + 8).toLowerCase()
      if (rest.startsWith("style") && (isWs(text[i + 7]) || text[i + 7] === ">" || text[i + 7] === "/")) return i
    }
    i++
  }
  return endLimit
}

/** Классификация <script> по атрибуту type. */
function scriptRole(typeAttr: string | undefined): ScriptRole {
  if (!typeAttr) return "classic"
  const t = typeAttr.trim().toLowerCase()
  if (t === "" || t === "text/javascript" || t === "application/javascript" || t === "module") return t === "module" ? "module" : "classic"
  if (t === "importmap") return "importmap"
  if (t === "application/json" || t === "application/ld+json") return "json"
  if (t === "text/html" || t === "text/x-template") return "template"
  return "other"
}

/**
 * Сканирует HTML-документ за один линейный проход.
 * Не бросает исключений: любой мусор просто заканчивает текущий токен.
 */
export function scanHtmlDocument(source: string): HtmlDocumentScan {
  const lines = new LineIndex(source)
  const tags: HtmlOpenTag[] = []
  const elements: SignificantElement[] = []
  const scripts: ScriptBlockInfo[] = []
  const styles: RawTextBlock[] = []
  const importmaps: Array<RawTextBlock & { map: Record<string, string> | null }> = []
  const links: HtmlLink[] = []
  const inlineStyles: Array<{ tagIndex: number; attr: HtmlAttr }> = []
  const inlineHandlers: Array<{ tagIndex: number; attr: HtmlAttr; event: string }> = []
  const jsonBlocks: Array<{ block: RawTextBlock; id: string; keys: string[] }> = []
  const templateScripts: RawTextBlock[] = []

  // Стек открытых тегов для сопоставления closeLine и пропуска <svg>.
  const openStack: Array<{ tagIndex: number; name: string; svgDepthAtOpen: number }> = []
  let svgDepth = 0

  let i = 0
  const n = source.length

  const parseOpenTag = (): { tag: HtmlOpenTag; index: number } | null => {
    // source[i] === '<', имя начинается с [A-Za-z]
    const startOffset = i
    let j = i + 1
    let name = ""
    while (j < n && isNameChar(source[j])) { name += source[j]; j++ }
    if (!name) return null
    const attrs: HtmlAttr[] = []
    let selfClosing = false
    // Разбор атрибутов до '>' (учитывая кавычки значений).
    while (j < n) {
      while (j < n && isWs(source[j])) j++
      if (j >= n) break
      if (source[j] === ">") { j++; break }
      if (source[j] === "/") {
        if (source[j + 1] === ">") { selfClosing = true; j += 2; break }
        j++
        continue
      }
      let attrName = ""
      const attrNameStart = j
      while (j < n && isNameChar(source[j])) { attrName += source[j]; j++ }
      if (!attrName) { j++; continue }
      while (j < n && isWs(source[j])) j++
      let value = ""
      let valueStart = attrNameStart + attrName.length
      let valueEnd = valueStart
      if (source[j] === "=") {
        j++
        while (j < n && isWs(source[j])) j++
        if (source[j] === '"' || source[j] === "'") {
          const quote = source[j]
          valueStart = j + 1
          let k = valueStart
          while (k < n && source[k] !== quote) k++
          value = source.slice(valueStart, k)
          valueEnd = k
          j = k < n ? k + 1 : k
        } else {
          valueStart = j
          let k = j
          while (k < n && !isWs(source[k]) && source[k] !== ">") k++
          value = source.slice(valueStart, k)
          valueEnd = k
          j = k
        }
      }
      const attrPos = lines.at(attrNameStart)
      attrs.push({
        name: attrName.toLowerCase(),
        value,
        valueStart,
        valueEnd,
        line: attrPos.line,
        col: attrPos.col,
      })
    }
    const endPos = lines.at(j)
    const tag: HtmlOpenTag = {
      name: name.toLowerCase(),
      attrs,
      startLine: lines.at(startOffset).line,
      startCol: lines.at(startOffset).col,
      openEndLine: endPos.line,
      openEndCol: endPos.col,
      selfClosing,
    }
    const index = tags.length
    tags.push(tag)
    i = j
    return { tag, index }
  }

  const findAttr = (tag: HtmlOpenTag, name: string): HtmlAttr | undefined =>
    tag.attrs.find(attr => attr.name === name)

  const recordElementReason = (tag: HtmlOpenTag): SignificantElement["reason"] | null => {
    if (findAttr(tag, "id")) return "id"
    if (tag.name === "form" || findAttr(tag, "name")) return tag.name === "form" ? "form" : "name"
    if (findAttr(tag, "slot")) return "slot"
    if (tag.attrs.some(attr => DATA_ATTR_RE.test(attr.name))) return "data"
    if (tag.attrs.some(attr => attr.name.startsWith("hx-"))) return "hx"
    if (tag.attrs.some(attr => ALPINE_EVENT_RE.test(attr.name) || attr.name === "x-data")) return "alpine"
    if (tag.name.includes("-")) return "custom"
    if (SEMANTIC_CONTAINERS.has(tag.name)) return "semantic"
    return null
  }

  while (i < n) {
    const ch = source[i]
    if (ch !== "<") { i++; continue }
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    if (source.startsWith("<!", i) || source.startsWith("<?", i)) {
      const end = source.indexOf(">", i)
      i = end === -1 ? n : end + 1
      continue
    }
    if (source.startsWith("</", i)) {
      let j = i + 2
      let name = ""
      while (j < n && isNameChar(source[j])) { name += source[j]; j++ }
      const closePos = lines.at(i)
      name = name.toLowerCase()
      while (j < n && source[j] !== ">") j++
      j = j < n ? j + 1 : j
      // Сопоставление с ближайшим открытым тегом того же имени.
      for (let s = openStack.length - 1; s >= 0; s--) {
        if (openStack[s].name === name) {
          const entry = openStack[s]
          if (entry.svgDepthAtOpen === svgDepth - 1 && name === "svg") {
            // закрывающий корневой svg
          }
          if (tags[entry.tagIndex]) tags[entry.tagIndex].closeLine = closePos.line
          openStack.splice(s)
          if (name === "svg") svgDepth = Math.max(0, svgDepth - 1)
          break
        }
      }
      i = j
      continue
    }
    if (!/[A-Za-z]/.test(source[i + 1] ?? "")) { i++; continue }
    const startOffset = i
    const parsed = parseOpenTag()
    if (!parsed) { i = startOffset + 1; continue }
    const { tag, index } = parsed

    // <svg>: фиксируем корень, внутренности пропускаем.
    if (tag.name === "svg") {
      if (svgDepth === 0) {
        const id = findAttr(tag, "id")?.value ?? ""
        if (id || findAttr(tag, "class")?.value) {
          elements.push({ tag, tagIndex: index, id: id || undefined, classes: (findAttr(tag, "class")?.value ?? "").split(/\s+/).filter(Boolean), reason: "id" })
        }
      }
      if (!tag.selfClosing) {
        svgDepth++
        openStack.push({ tagIndex: index, name: "svg", svgDepthAtOpen: svgDepth })
      }
      continue
    }
    if (svgDepth > 0) continue // внутри svg — не индексируем

    const inSvgSkip = false
    void inSvgSkip

    if (tag.name === "script") {
      const typeAttr = findAttr(tag, "type")?.value
      const role = scriptRole(typeAttr)
      const srcAttr = findAttr(tag, "src")?.value
      const contentStart = i
      const contentEnd = scanScriptContent(source, i, n)
      // Позиция закрывающего тега
      const closeTagStart = contentEnd
      const closeSearch = source.indexOf(">", closeTagStart)
      i = closeTagStart >= n ? n : (closeSearch === -1 ? n : closeSearch + 1)
      const block: ScriptBlockInfo = {
        ...tag,
        closeLine: lines.at(Math.min(closeTagStart, n - 1 < 0 ? 0 : n - 1)).line,
        role,
        typeAttr,
        src: srcAttr,
        contentStart,
        contentEnd,
      }
      if (srcAttr) {
        links.push({ kind: "script", href: srcAttr, line: tag.startLine, attrs: attrMap(tag) })
      }
      if (role === "importmap") {
        let map: Record<string, string> | null = null
        try {
          const parsedMap = JSON.parse(source.slice(contentStart, contentEnd)) as { imports?: Record<string, string> }
          map = parsedMap.imports ?? null
        } catch { map = null }
        importmaps.push({ ...block, map })
      } else if (role === "json") {
        const keys: string[] = []
        try {
          const parsed = JSON.parse(source.slice(contentStart, contentEnd)) as Record<string, unknown>
          keys.push(...Object.keys(parsed).slice(0, 20))
        } catch { /* битый JSON — ключи не извлекаем */ }
        jsonBlocks.push({ block, id: findAttr(tag, "id")?.value ?? "", keys })
      } else if (role === "template") {
        templateScripts.push({ ...tag, closeLine: block.closeLine, contentStart, contentEnd })
      } else if (role === "classic" || role === "module") {
        scripts.push(block)
      }
      continue
    }

    if (tag.name === "style") {
      const contentStart = i
      const contentEnd = scanStyleContent(source, i, n)
      const closeTagStart = contentEnd
      const closeSearch = source.indexOf(">", closeTagStart)
      i = closeTagStart >= n ? n : (closeSearch === -1 ? n : closeSearch + 1)
      styles.push({ ...tag, closeLine: lines.at(Math.min(closeTagStart, Math.max(0, n - 1))).line, contentStart, contentEnd })
      continue
    }

    if (tag.name === "link") {
      const rel = (findAttr(tag, "rel")?.value ?? "").toLowerCase()
      const href = findAttr(tag, "href")?.value ?? ""
      if (href && !href.startsWith("data:")) {
        if (rel.includes("stylesheet")) links.push({ kind: "stylesheet", href, line: tag.startLine, attrs: attrMap(tag) })
        else if (rel.includes("modulepreload")) links.push({ kind: "modulepreload", href, line: tag.startLine, attrs: attrMap(tag) })
      }
      continue
    }

    // Обычный элемент: значимость, inline-атрибуты, внешние связи.
    const reason = recordElementReason(tag)
    if (reason) {
      elements.push({
        tag,
        tagIndex: index,
        id: findAttr(tag, "id")?.value,
        classes: (findAttr(tag, "class")?.value ?? "").split(/\s+/).filter(Boolean),
        reason,
      })
    }
    for (const attr of tag.attrs) {
      if (attr.name === "style" && attr.value.trim()) {
        inlineStyles.push({ tagIndex: index, attr })
      } else if (ON_ATTR_RE.test(attr.name)) {
        // ТЗ-c18 v2 (этап D): on:click (Svelte) лежит в том же реестре событий.
        inlineHandlers.push({ tagIndex: index, attr, event: attr.name.slice(2).replace(/^:/, "") })
      } else if (ALPINE_EVENT_RE.test(attr.name)) {
        const m = ALPINE_EVENT_RE.exec(attr.name)
        if (m) inlineHandlers.push({ tagIndex: index, attr, event: m[1] })
      } else if (/^hx-(?:get|post|put|delete|patch)$/i.test(attr.name) && attr.value && !attr.value.startsWith("data:")) {
        links.push({ kind: "hx", href: attr.value, line: attr.line, attrs: { method: attr.name.slice(3).toUpperCase(), ...attrMap(tag) } })
      }
    }
    if (tag.name === "form") {
      const action = findAttr(tag, "action")?.value
      if (action && !action.startsWith("data:")) {
        const method = (findAttr(tag, "method")?.value ?? "GET").toUpperCase()
        links.push({ kind: "form", href: action, line: tag.startLine, attrs: { method, ...attrMap(tag) } })
      }
    }
    if (!tag.selfClosing && !VOID_ELEMENTS.has(tag.name)) {
      openStack.push({ tagIndex: index, name: tag.name, svgDepthAtOpen: svgDepth })
    }
  }

  return {
    tags,
    elements,
    scripts,
    styles,
    importmaps,
    links,
    inlineStyles,
    inlineHandlers,
    jsonBlocks,
    templateScripts,
    lineCount: lines.lineCount,
  }
}

function attrMap(tag: HtmlOpenTag): Record<string, string> {
  const out: Record<string, string> = {}
  for (const attr of tag.attrs) if (attr.value) out[attr.name] = attr.value
  return out
}
