/**
 * ТЗ «Гибридный мульти-языковой кодовый индекс» — общие типы.
 *
 * Единая система координат: ВСЕ символы и поддокументы композитного файла
 * (.html со встроенными <script>/<style>/inline-атрибутами) адресуются
 * строками/колонками ИСХОДНОГО файла на диске (1-based). Техника
 * Blank-Masking Projection (blank-mask.ts) гарантирует, что парсеры
 * ts.createSourceFile и postcss.parse возвращают координаты, тождественные
 * исходному файлу, без единой формулы пересчёта.
 */
import { createHash } from "node:crypto"

/** Достоверность ребра графа. */
export type Confidence = "exact" | "scoped" | "heuristic"

/** Виды межъязыковых и внутриязыковых рёбер. */
export type EdgeKind =
  | "IMPORTS"
  | "REEXPORTS"
  | "CALLS"
  | "HTML_LINKS_SCRIPT"
  | "HTML_LINKS_STYLE"
  | "DOM_EVENT_CALLS"
  | "JS_QUERIES_DOM"
  | "JS_TOGGLES_CLASS"
  | "CSS_STYLES_DOM"
  | "INLINE_OVERRIDES_CSS"
  | "DEFINES_CSS_VAR"
  | "USES_CSS_VAR"
  | "JS_MUTATES_CSS_VAR"
  | "CLIENT_CALLS_ROUTE"
  | "NODE_SERVES_HTML"
  | "DEFINES_WEB_COMPONENT"

/** Канонический ключ цели ребра — инкрементальность без перепарсинга соседей. */
export type TargetKeyPrefix =
  | "global"
  | "dom"
  | "css"
  | "css_var"
  | "route"
  | "file"
  | "tag"
  | "external_builtin"

export interface ParsedSubdocument {
  kind:
    | "html_dom"
    | "script_classic"
    | "script_module"
    | "importmap"
    | "style_tag"
    | "inline_style"
    | "inline_handler"
    | "json_data"
    | "template_html"
  lang: "html" | "javascript" | "css" | "json"
  startLine: number
  endLine: number
  startCol: number
  endCol: number
  attrs?: Record<string, unknown>
}

export interface ParsedSymbol {
  symbolId: string
  lang: "javascript" | "typescript" | "css" | "html" | "markdown" | "python"
  kind: string
  name: string
  qualifiedName: string
  subdocKind?: string
  parentSymbolId?: string
  exported: boolean
  startLine: number
  endLine: number
  startCol: number
  endCol: number
  signature: string
  bodySha256: string
  meta?: Record<string, unknown>
}

export interface ParsedEdge {
  fromSymbolId?: string
  toSymbolId?: string
  targetKey: string
  edgeKind: EdgeKind
  confidence: Confidence
  callLine: number
}

export interface ParsedFileGraph {
  relPath: string
  absPath: string
  ext: string
  primaryLang: "html" | "javascript" | "typescript" | "css" | "vue" | "svelte" | "scss" | "less" | "markdown" | "python"
  mtimeMs: number
  sizeBytes: number
  sha256: string
  lineCount: number
  isMinified: boolean
  syntaxOk: boolean
  subdocuments: ParsedSubdocument[]
  symbols: ParsedSymbol[]
  edges: ParsedEdge[]
}

/** Настройки индекса на этапе парсинга (разрешённая секция codeIndex). */
export interface CodeIndexRuntimeSettings {
  enabled: boolean
  maxFileBytes: number
}

/**
 * Потолок обхода дерева индексатора (фикс B-09): при превышении walkRoots
 * помечает результат truncated=true, и массовая чистка ghost-файлов
 * (existing − present) в scan ЗАПРЕЩАЕТСЯ — выполняется только точечная
 * проверка fs.existsSync батчей. Защищает репозитории > 20 000 файлов от
 * удаления «призраков», которые на самом деле просто не дошли до обхода.
 *
 * Аудит тестов ARCH4 (§4): в обязательном прогоне тесты подставляют маленький
 * управляемый лимит через env MCP_HUB_CODE_INDEX_WALK_LIMIT; полномасштабная
 * фиксация 20 000 файлов живёт в stress-профиле.
 */
const envWalkLimit = Number.parseInt(process.env.MCP_HUB_CODE_INDEX_WALK_LIMIT ?? "", 10)
export const CODE_INDEX_WALK_LIMIT = Number.isSafeInteger(envWalkLimit) && envWalkLimit > 0 ? envWalkLimit : 20_000

/** ТЗ V39-04: отдельный суммарный предел объёма обхода (байты) — не
 *  производный от пофайлового потолка × числа файлов. Env — для тестов. */
const envWalkBytes = Number.parseInt(process.env.MCP_HUB_CODE_INDEX_WALK_BYTES ?? "", 10)
export const CODE_INDEX_WALK_BYTES_LIMIT = Number.isFinite(envWalkBytes) && envWalkBytes > 0 ? envWalkBytes : 512 * 1024 ** 2
/** ТЗ V39-04: временной предел одного обхода (мс). */
const envWalkMs = Number.parseInt(process.env.MCP_HUB_CODE_INDEX_WALK_MS ?? "", 10)
export const CODE_INDEX_WALK_TIME_LIMIT_MS = Number.isFinite(envWalkMs) && envWalkMs > 0 ? envWalkMs : 120_000

/**
 * Расширения, обслуживаемые встроенным Контуром 1 (ТЗ-c18 v2, этап D):
 * полный Web/Node-стек + .vue/.svelte + .scss/.less + .md + .py/.pyi.
 * Go/Rust/SQL и прочее отдаётся hybrid-code-router'у (внешний контур).
 */
export const WEB_NODE_EXT_RE = /\.(?:html?|ejs|hbs|vue|svelte|css|scss|less|m?js|cjs|jsx|m?ts|cts|tsx|md|py|pyi)$/i

/** Расширения композитных HTML-документов (включая шаблоны). */
export const HTML_LIKE_RE = /\.(?:html?|ejs|hbs)$/i

/** Расширения CSS. */
export const CSS_EXT_RE = /\.css$/i

/** SCSS/LESS (этап D): разбираются тем же postcss-конвейером + переменные $x/@x. */
export const SCSS_LESS_RE = /\.(?:scss|less)$/i

/** SFC-контейнеры (этап D): <template>+<script>+<style> одним файлом. */
export const SFC_EXT_RE = /\.(?:vue|svelte)$/i

/** Markdown (этап D). */
export const MARKDOWN_EXT_RE = /\.md$/i

/** Python (этап D): лёгкий встроенный экстрактор. */
export const PYTHON_EXT_RE = /\.pyi?$/i

export function primaryLangOf(name: string): "html" | "javascript" | "typescript" | "css" | "vue" | "svelte" | "scss" | "less" | "markdown" | "python" | null {
  if (HTML_LIKE_RE.test(name)) return "html"
  if (/\.vue$/i.test(name)) return "vue"
  if (/\.svelte$/i.test(name)) return "svelte"
  if (CSS_EXT_RE.test(name)) return "css"
  if (/\.scss$/i.test(name)) return "scss"
  if (/\.less$/i.test(name)) return "less"
  if (/\.(?:ts|tsx|mts|cts)$/i.test(name)) return "typescript"
  if (/\.(?:js|mjs|cjs|jsx)$/i.test(name)) return "javascript"
  if (MARKDOWN_EXT_RE.test(name)) return "markdown"
  if (PYTHON_EXT_RE.test(name)) return "python"
  return null
}

/** Стабильный ID символа: sha1(rel_path::kind::qualified_name::ordinal). */
export function makeSymbolId(relPath: string, kind: string, qualifiedName: string, ordinal: number): string {
  return createHash("sha1").update(`${relPath}::${kind}::${qualifiedName}::${ordinal}`).digest("hex")
}

/**
 * Нормализация тела символа для body_sha256: устойчива к сдвигу строк выше
 * (хешируется только текст тела), к CRLF и висячим пробелам.
 */
function normalizeBody(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "")
}

export function bodySha256(text: string): string {
  return createHash("sha256").update(normalizeBody(text)).digest("hex")
}

/**
 * Медианный детектор минификации (ТЗ-c18 v2, этап A): медиана длины непустых
 * строк > 500 символов ИЛИ > 30% строк длиннее 500 — при размере > 4 КБ.
 * Data-URI (data:...;base64,...) вырезаются ДО замера: одиночная длинная
 * строка с base64-картинкой в .html НЕ бракует весь файл.
 */
export function detectMinified(text: string, lineCount: number): boolean {
  if (lineCount <= 1 && text.length > 5000) return true
  if (text.length <= 4096) return false
  const cleaned = stripDataUris(text)
  const lengths: number[] = []
  for (const line of cleaned.split("\n")) {
    if (line.trim()) lengths.push(line.length)
    if (lengths.length > 60_000) break
  }
  if (!lengths.length) return false
  lengths.sort((a, b) => a - b)
  const median = lengths[(lengths.length - 1) >> 1]
  if (median > 500) return true
  let long = 0
  for (const length of lengths) if (length > 500) long++
  return long / lengths.length > 0.3
}

/** Вырезает data:...;base64,payload (мусор не ищется в FTS и не рвёт детектор). */
export function stripDataUris(text: string): string {
  return text.replace(/data:[a-z0-9.+/-]+;base64,[A-Za-z0-9+/=]{16,}/gi, "data:<base64>")
}
