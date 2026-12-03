/**
 * Per-call cleanup of tool result text BEFORE size-limiting:
 *
 * 1. ANSI escape codes are stripped (colored logs from CLIs).
 * 2. Trailing whitespace is trimmed on every line.
 * 3. Long runs of identical lines are collapsed into one line + a marker
 *    ("…предыдущая строка ×N") — typical for repetitive logs.
 * 4. Pretty-printed JSON payloads are re-serialized compactly (minified):
 *    −30–50% of the size with zero data loss.
 *
 * All steps are cheap (single pass / native JSON), run on every call and are
 * individually safe: if anything doesn't apply, the text passes through as-is.
 */

import fs from "node:fs"
import crypto from "node:crypto"
import path from "node:path"
import { blobsDir } from "./cache-store"
import { DEFAULT_CONSOLE_TOOLS } from "./defaults/tool-classes"

/** CSI sequences (colors, cursor), OSC sequences (titles, links) and stray ESC codes. */
 
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

/** Strips ANSI escape sequences (colors, cursor movement, OSC) from CLI/log output. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "")
}

/** Removes trailing spaces/tabs at the end of every line — pure token waste. */
function trimTrailingWhitespace(text: string): string {
  return text.replace(/[ \t]+$/gm, "")
}

/** Minimum consecutive identical lines before the run is collapsed. */
const REPEAT_THRESHOLD = 5

/**
 * Collapses runs of 5+ consecutive identical NON-EMPTY lines into the line
 * itself plus an explicit marker, so repetitive logs ("connection refused" ×200)
 * stop flooding the context. Empty-line runs are squeezed to a single blank
 * line. File contents rarely have 5+ identical consecutive non-empty lines,
 * and the marker makes any collapse explicit to the agent.
 */
function collapseRepeatedLines(text: string): string {
  if (!text.includes("\n")) return text
  const lines = text.split("\n")
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    let run = 1
    while (i + run < lines.length && lines[i + run] === line) run++
    if (line.trim() === "") {
      // Squeeze blank runs (keep max 2 newlines worth of separation)
      out.push(line)
      if (run > 1) out.push("")
      i += run
      continue
    }
    if (run >= REPEAT_THRESHOLD) {
      out.push(line)
      out.push(`[…предыдущая строка повторяется ×${run}, ${run - 1} повторов скрыто хабом]`)
    } else {
      for (let k = 0; k < run; k++) out.push(line)
    }
    i += run
  }
  return out.join("\n")
}

/** Don't attempt JSON.parse on payloads above this size (protects the event loop). */
const JSON_MINIFY_MAX_CHARS = 4_000_000

/**
 * If the text is a pretty-printed JSON document, re-serializes it compactly.
 * Lossless: parse + stringify of the SAME data. Returns the original text when
 * it isn't valid JSON, is already compact, or minification doesn't help.
 */
function minifyJson(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length > JSON_MINIFY_MAX_CHARS) return text
  const first = trimmed[0]
  if (first !== "{" && first !== "[") return text
  // Already single-line JSON — nothing to gain
  if (!trimmed.includes("\n")) return text
  try {
    const parsed: unknown = JSON.parse(trimmed)
    const compact = JSON.stringify(parsed)
    return compact.length < text.length ? compact : text
  } catch {
    return text
  }
}

// ---------------------------------------------------------------------------
// JSON → компактная таблица (TSV) для однородных массивов
// ---------------------------------------------------------------------------
//
// Многие MCP отдают массивы одинаковых по форме объектов (network-запросы,
// git log, список файлов, строки БД). В JSON каждый ключ повторяется в каждом
// элементе — на списках это даёт кратный перерасход. Конвертация в таблицу с
// одной строкой-заголовком и TAB-разделителем убирает повторяющиеся ключи и
// скобки/кавычки, экономя обычно 2–4× БЕЗ потери данных (обратимо).

/** Массив короче этого не окупает накладные расходы заголовка/подписи. */
const TABLE_MIN_ROWS = 3
/** Слишком много столбцов → таблица становится разреженной; отдаём как есть. */
const TABLE_MAX_COLS = 40
/** Доля строк, которые должны нести колонку, чтобы считать массив однородным. */
const TABLE_HOMOGENEITY = 0.6
/** Таблица должна быть заметно короче минифицированного JSON, иначе смысла нет. */
const TABLE_MAX_RATIO = 0.85

/** Скаляр — то, что кладётся в ячейку «как есть» (без вложенного JSON). */
function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
}

/** Экранирует значение ячейки: TAB/перевод строки/обратный слэш → безопасная форма. */
function encodeCell(value: unknown): string {
  if (value === undefined) return "" // ключа нет в этом объекте
  if (value === null) return "\\N" // отличаем отсутствие ключа от JSON null
  let s: string
  if (isScalar(value)) {
    s = String(value)
  } else {
    // Вложенные объекты/массивы сохраняем как компактный JSON внутри ячейки.
    try {
      s = JSON.stringify(value)
    } catch {
      return ""
    }
  }
  if (!/[\t\n\r\\]/.test(s)) return s
  return s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n")
}

/** Достаёт из распарсенного JSON массив-кандидат: корневой массив или единственный доминирующий массив-поле объекта-обёртки. */
function pickTableArray(
  parsed: unknown,
): { rows: Record<string, unknown>[]; label: string; extras: Record<string, unknown> | null } | null {
  const asRows = (arr: unknown[]): Record<string, unknown>[] | null => {
    if (arr.length < TABLE_MIN_ROWS) return null
    if (!arr.every((el) => el !== null && typeof el === "object" && !Array.isArray(el))) return null
    return arr as Record<string, unknown>[]
  }

  if (Array.isArray(parsed)) {
    const rows = asRows(parsed)
    return rows ? { rows, label: "", extras: null } : null
  }
  if (parsed && typeof parsed === "object") {
    // Обёртка вида { "requests": [...] } / { "commits": [...] }: берём единственный
    // массив объектов, только если остальные поля примитивны (иначе теряем контекст).
    const entries = Object.entries(parsed as Record<string, unknown>)
    const arrayFields = entries.filter(([, v]) => Array.isArray(v))
    if (arrayFields.length !== 1) return null
    const otherComplex = entries.some(([, v]) => !Array.isArray(v) && v !== null && typeof v === "object")
    if (otherComplex) return null
    const [key, arr] = arrayFields[0]
    const rows = asRows(arr as unknown[])
    if (!rows) return null
    // Скалярные поля обёртки (total, page, hasMore, ...) НЕЛЬЗЯ терять —
    // возвращаем их отдельно, чтобы вывести перед таблицей.
    const extraEntries = entries.filter(([k]) => k !== key)
    const extras = extraEntries.length > 0 ? Object.fromEntries(extraEntries) : null
    return { rows, label: key, extras }
  }
  return null
}

/**
 * Конвертирует однородный JSON-массив объектов в компактную TSV-таблицу с
 * заголовком-подписью, объясняющей формат агенту. Возвращает null, если
 * массив неоднороден, слишком мал/широк, или экономии нет.
 */
function jsonArrayToTable(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.length > JSON_MINIFY_MAX_CHARS) return null
  const first = trimmed[0]
  if (first !== "{" && first !== "[") return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  const picked = pickTableArray(parsed)
  if (!picked) return null
  const { rows, label, extras } = picked

  // Собираем колонки в порядке первого появления; считаем встречаемость.
  const colOrder: string[] = []
  const colCount = new Map<string, number>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!colCount.has(key)) {
        colCount.set(key, 0)
        colOrder.push(key)
      }
      colCount.set(key, colCount.get(key)! + 1)
    }
  }
  if (colOrder.length === 0 || colOrder.length > TABLE_MAX_COLS) return null

  // Однородность: большинство строк должны разделять большинство колонок.
  const threshold = rows.length * TABLE_HOMOGENEITY
  const columns = colOrder.filter((c) => (colCount.get(c) ?? 0) >= threshold)
  // Все колонки должны быть «частыми» — иначе массив разношёрстный, таблица врёт.
  if (columns.length === 0 || columns.length !== colOrder.length) return null

  // Значения колонок должны быть преимущественно скалярами (иначе выгода мала).
  for (const col of columns) {
    let scalarish = 0
    let present = 0
    for (const row of rows) {
      if (!(col in row)) continue
      present++
      if (isScalar(row[col])) scalarish++
    }
    if (present > 0 && scalarish / present < 0.5) return null
  }

  const headerLine = columns.join("\t")
  const bodyLines = rows.map((row) => columns.map((col) => encodeCell(row[col])).join("\t"))
  const table = [headerLine, ...bodyLines].join("\n")

  const compactJson = JSON.stringify(parsed)
  const source = label ? `поле "${label}"` : "JSON-массив"
  // Короткая подпись — фиксированный оверхед; не учитываем её в гейте экономии,
  // иначе на небольших (но хорошо сжимаемых) массивах она перевешивает выгоду.
  const note =
    `[TSV, сжато хабом из ${source}: ${rows.length}×${columns.length}. ` +
    `1-я строка — заголовок, TAB-разделитель; \\N=null, пусто=нет ключа, ` +
    `вложенное — компактный JSON, экранировано \\t \\n \\r \\\\.]\n`
  // Скалярные поля обёртки не теряем — выводим их строкой перед таблицей.
  const extrasLine = extras ? `Остальные поля: ${JSON.stringify(extras)}\n` : ""
  const out = note + extrasLine + table

  // Экономия оценивается по самой таблице против минифицированного JSON
  // (структурный выигрыш от удаления повторяющихся ключей). Дополнительно
  // требуем, чтобы итог с подписью не превышал исходный текст.
  if (table.length > compactJson.length * TABLE_MAX_RATIO) return null
  if (out.length >= text.length) return null
  return out
}

/** Лениво: верхний уровень модуля не читает импорты (ARCH7 R8+ (в)). */
let consoleTools: Set<string> | null = null

export function isConsoleTool(server: string, tool: string): boolean {
  return (consoleTools ??= new Set(DEFAULT_CONSOLE_TOOLS)).has(`${server}__${tool}`)
}

/** Строка консоли уровня info/log/debug/verbose — почти всегда шум для агента. */
const NOISE_LINE_RE = /^\s*[\[<(]?\s*(log|info|debug|verbose|trace)\s*[\])>:.]/i

/** Фильтр применяется только когда лог достаточно большой, чтобы это окупалось. */
const CONSOLE_FILTER_MIN_CHARS = 2_000

/**
 * Фильтрует info/log/debug-сообщения из вывода консольных инструментов,
 * оставляя warning/error и всё, что не удалось классифицировать. Скрытое
 * помечается явным маркером, чтобы агент знал, как получить полный лог.
 */
export function filterConsoleNoise(text: string): string {
  if (text.length < CONSOLE_FILTER_MIN_CHARS) return text
  const lines = text.split("\n")
  const kept: string[] = []
  let hidden = 0
  let i = 0
  while (i < lines.length) {
    if (NOISE_LINE_RE.test(lines[i])) {
      hidden++
      i++
      // Многострочные сообщения: продолжения с отступом относятся к той же записи
      while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !NOISE_LINE_RE.test(lines[i])) {
        hidden++
        i++
      }
      continue
    }
    kept.push(lines[i])
    i++
  }
  if (hidden === 0 || kept.join("\n").length > text.length * 0.7) return text
  kept.push(`[Хаб скрыл ${hidden} info/log/debug строк консоли (показаны только warning/error и неклассифицированные). Нужен полный лог — уточните аргументы вызова.]`)
  return kept.join("\n")
}

// ---------------------------------------------------------------------------
// Вырезание base64-блобов из текста (ТЗ п.3)
// ---------------------------------------------------------------------------
//
// Некоторые MCP инлайнят data-URI прямо в текстовый результат (иконки,
// скриншоты, PDF), раздувая контекст на тысячи мусорных токенов. Детектим
// `data:<mime>;base64,<...>` длиннее порога → сохраняем декодированный бинарь
// на диск, а в тексте оставляем короткий маркер с путём и размером. Работает
// и внутри JSON-строк: маркер не содержит кавычек/бэкслэшей, так что JSON
// остаётся валидным.

/** Порог полезной длины base64-части: короче — дешевле оставить как есть. */
const BASE64_MIN_CHARS = 512
/**
 * data:<mime>;base64,<payload>. Payload — непрерывная последовательность
 * base64-символов (БЕЗ пробелов): inline data-URI всегда однострочный, а запрет
 * пробелов не даёт «съесть» следующий за блобом обычный текст ("... after").
 */
const DATA_URI_RE = /data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+)?(?:;[a-zA-Z0-9.=-]+)*;base64,([A-Za-z0-9+/]+={0,2})/g

/** Сопоставляет mime-типу расширение файла для наглядности сохранённого артефакта. */
function extForMime(mime: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "application/pdf": "pdf",
    "application/zip": "zip",
    "application/json": "json",
    "text/plain": "txt",
    "text/csv": "csv",
  }
  return map[mime.toLowerCase()] ?? "bin"
}

/**
 * Заменяет длинные inline base64 data-URI на маркер `[изображение сохранено:
 * /path, N КБ]`, сохраняя декодированный бинарь на диск (dedup по sha1). При
 * недоступности FS (read-only и т.п.) молча возвращает исходный текст.
 */
function stripBase64Blobs(text: string): string {
  if (!text.includes(";base64,")) return text
  let dir: string
  try {
    dir = blobsDir()
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    return text
  }
  let saved = 0
  const out = text.replace(DATA_URI_RE, (match, mime: string | undefined, payload: string) => {
    const clean = payload.replace(/\s+/g, "")
    if (clean.length < BASE64_MIN_CHARS) return match
    try {
      const buf = Buffer.from(clean, "base64")
      if (buf.length === 0) return match
      const hash = crypto.createHash("sha1").update(buf).digest("hex").slice(0, 16)
      const type = mime || "application/octet-stream"
      const file = path.join(dir, `${hash}.${extForMime(type)}`)
      if (!fs.existsSync(file)) fs.writeFileSync(file, buf)
      saved++
      const kb = Math.max(1, Math.round(buf.length / 1024))
      const kind = type.startsWith("image/") ? "изображение" : "файл"
      return `[${kind} сохранено хабом: ${file}, ${kb} КБ, ${type}]`
    } catch {
      return match
    }
  })
  return saved > 0 ? out : text
}

// ---------------------------------------------------------------------------
// Схлопывание стектрейсов (ТЗ п.4)
// ---------------------------------------------------------------------------
//
// Стектрейсы в консольных логах тонут в кадрах `at .../node_modules/...`,
// которые агенту почти всегда бесполезны. Сохраняем первые значимые кадры
// (обычно код приложения), схлопываем идущие подряд node_modules-кадры в один
// маркер, по аналогии с collapseRepeatedLines.

/** Строка кадра стектрейса: "    at fn (path:line:col)" / "    at path:line:col". */
const STACK_FRAME_RE = /^\s*at\s+/
/** Кадр из зависимостей/рантайма — кандидат на схлопывание. */
const VENDOR_FRAME_RE = /(node_modules|node:internal|node:|\(internal\/|webpack-internal|\.next\/)/
/** Сколько подряд идущих vendor-кадров нужно, чтобы схлопывать. */
const STACK_VENDOR_THRESHOLD = 3

/**
 * Схлопывает длинные хвосты `at node_modules/...`/`at node:internal/...` в
 * стектрейсах: значимые кадры приложения остаются, серия из 3+ vendor-кадров
 * подряд заменяется одним маркером. Обычные строки проходят без изменений.
 */
function collapseStackTraces(text: string): string {
  if (!/^\s*at\s+/m.test(text)) return text
  const lines = text.split("\n")
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    // Серия vendor-кадров подряд.
    if (STACK_FRAME_RE.test(line) && VENDOR_FRAME_RE.test(line)) {
      let run = 0
      while (i < lines.length && STACK_FRAME_RE.test(lines[i]) && VENDOR_FRAME_RE.test(lines[i])) {
        run++
        i++
      }
      if (run >= STACK_VENDOR_THRESHOLD) {
        const indent = line.match(/^\s*/)?.[0] ?? "    "
        out.push(`${indent}[…${run} кадров node_modules/internal схлопнуто хабом]`)
      } else {
        // Мало кадров — восстанавливаем как есть.
        for (let k = i - run; k < i; k++) out.push(lines[k])
      }
      continue
    }
    out.push(line)
    i++
  }
  return out.join("\n")
}

/**
 * Признак стектрейса ВНУТРИ сериализованной JSON-строки: перевод строки там
 * экранирован как `\n` (два символа), после него — пробелы и `at `. Дешёвый
 * пре-фильтр перед JSON.parse.
 */
const JSON_ESCAPED_FRAME_RE = /\\n\s*at\s/

/**
 * Схлопывает стектрейсы внутри строковых значений JSON-пейлоада (типичный
 * случай: {"error":{"stack":"Error...\n at ..."}} от MCP-обёрток API).
 *
 * Гарантии отсутствия багов в любых случаях:
 * - не-JSON, невалидный JSON, слишком большой пейлоад → исходный текст как есть;
 * - обход через replacer JSON.stringify — объекты не пересобираются вручную,
 *   поэтому ключи вида "__proto__"/"constructor" не теряются и не мутируют
 *   прототипы;
 * - двойно-экранированные трейсы (literal "\\n") не трогаем — после parse там
 *   нет реальных переводов строк, collapseStackTraces просто не совпадёт;
 * - если после схлопывания результат не короче исходника — возвращаем исходник;
 * - результат всегда валидный JSON (стандартная сериализация).
 */
function collapseStackTracesInJson(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length > JSON_MINIFY_MAX_CHARS) return text
  const first = trimmed[0]
  if (first !== "{" && first !== "[") return text
  if (!JSON_ESCAPED_FRAME_RE.test(trimmed)) return text
  try {
    const parsed: unknown = JSON.parse(trimmed)
    let changed = false
    const result = JSON.stringify(parsed, (_key, value: unknown) => {
      if (typeof value === "string" && value.includes("\n") && /^\s*at\s+/m.test(value)) {
        const collapsed = collapseStackTraces(value)
        if (collapsed !== value) {
          changed = true
          return collapsed
        }
      }
      return value
    })
    if (!changed || typeof result !== "string") return text
    // Схлопывание + попутная минификация обязаны давать выигрыш, иначе — как есть.
    return result.length < text.length ? result : text
  } catch {
    return text
  }
}

/**
 * Побайтовая экономия по КАЖДОМУ правилу чистки за один блок (ТЗ п.6).
 * Значения — сколько символов убрало правило (before − after, ≥0). Правила,
 * которые не сработали (или не применялись из-за ранних return'ов пайплайна),
 * остаются 0.
 */
export interface CleanupSavings {
  /** Удаление ANSI-escape последовательностей. */
  ansi: number
  /** Вырезание inline base64-блобов на диск с заменой на маркер (ТЗ п.3). */
  base64: number
  /** Схлопывание стектрейсов (в JSON-строках и в plain-тексте, ТЗ п.4). */
  stacktrace: number
  /** JSON-массив объектов → компактная TSV-таблица. */
  tsv: number
  /** Минификация pretty-printed JSON. */
  minify: number
  /** Схлопывание повторяющихся строк + обрезка хвостовых пробелов. */
  collapse: number
}

function emptySavings(): CleanupSavings {
  return { ansi: 0, base64: 0, stacktrace: 0, tsv: 0, minify: 0, collapse: 0 }
}

/**
 * Как cleanResultText, но дополнительно возвращает разбивку экономии по
 * правилам. Логика 1-в-1 совпадает с cleanResultText (та делегирует сюда),
 * поэтому поведение чистки не меняется — считаем только дельты длины.
 */
export function cleanResultTextDetailed(text: string): { text: string; savings: CleanupSavings } {
  const savings = emptySavings()
  if (!text) return { text, savings }

  const afterAnsi = stripAnsi(text)
  savings.ansi = Math.max(0, text.length - afterAnsi.length)

  // Base64-блобы вырезаем ПЕРВЫМ делом (ТЗ п.3): маркер короткий и не ломает
  // JSON, так что дальнейшая минификация/таблица работают по очищенному тексту.
  const afterBase64 = stripBase64Blobs(afterAnsi)
  savings.base64 = Math.max(0, afterAnsi.length - afterBase64.length)

  // Стектрейсы внутри JSON-строк схлопываем ДО таблицы/минификации: дальше
  // JSON-ветка возвращается раньше и трейсы в строковых значениях не увидит.
  const afterJsonStacks = collapseStackTracesInJson(afterBase64)
  savings.stacktrace = Math.max(0, afterBase64.length - afterJsonStacks.length)

  const out = afterJsonStacks
  // JSON first: if the payload is JSON, structural compaction supersedes
  // line-level cleanup. Однородный массив объектов сжимаем в TSV-таблицу
  // (убирает повторяющиеся ключи — 2–4× на списках); иначе минифицируем.
  const table = jsonArrayToTable(out)
  if (table !== null) {
    savings.tsv = Math.max(0, out.length - table.length)
    return { text: table, savings }
  }
  const minified = minifyJson(out)
  if (minified !== out) {
    savings.minify = Math.max(0, out.length - minified.length)
    return { text: minified, savings }
  }
  const afterTrim = trimTrailingWhitespace(out)
  const trimSaved = Math.max(0, out.length - afterTrim.length)
  // Стектрейсы схлопываем до минификации строк-повторов (ТЗ п.4).
  const afterStacks = collapseStackTraces(afterTrim)
  savings.stacktrace += Math.max(0, afterTrim.length - afterStacks.length)
  const afterCollapse = collapseRepeatedLines(afterStacks)
  const collapseSaved = Math.max(0, afterStacks.length - afterCollapse.length)
  // trimTrailingWhitespace + collapseRepeatedLines считаем одним классом "collapse".
  savings.collapse = trimSaved + collapseSaved
  return { text: afterCollapse, savings }
}

// ---------------------------------------------------------------------------
// Агрессивное схлопывание длинных списков: схема + первые N + «…ещё M похожих»
// ---------------------------------------------------------------------------
//
// TSV уже убирает повторяющиеся ключи, но на списках из сотен однотипных
// объектов даже TSV — это сотни строк в контексте. Для list_*-инструментов
// (и любого крупного однородного массива) агенту почти всегда достаточно
// «схемы + первых N строк», а хвост можно дочитать по требованию через
// hub__read_result. Здесь — ЧИСТАЯ функция, решающая ЧТО показать; сам
// указатель read_result (id) подставляет менеджер, у которого есть ResultStore.

/** Подпись, которой начинается TSV-таблица из jsonArrayToTable (для детекции). */
const TSV_NOTE_PREFIX = "[TSV, сжато хабом"

export interface ListCapPlan {
  /** Отображаемая «голова»: подпись/схема + заголовок + первые N строк (БЕЗ маркера хвоста). */
  head: string
  /** Сколько строк реально показано. */
  shownRows: number
  /** Сколько строк скрыто (дочитываются через read_result). */
  hiddenRows: number
  /** Всего строк в списке. */
  totalRows: number
  /** Существительное для маркера: «строк» (TSV) / «элементов» (JSON-массив). */
  unit: string
}

/** Максимум сэмплируемых элементов JSON-массива при выводе схемы. */
const JSON_SCHEMA_SAMPLE = 20

/** Тип значения ячейки для строки-схемы JSON-массива. */
function schemaType(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

/**
 * Планирует схлопывание TSV-таблицы (из jsonArrayToTable) до первых maxRows
 * строк. Возвращает null, если это не наша TSV-таблица или строк не больше лимита.
 */
function planTsvCap(text: string, maxRows: number): ListCapPlan | null {
  if (!text.startsWith(TSV_NOTE_PREFIX)) return null
  const lines = text.split("\n")
  // lines[0] — подпись note; далее опционально "Остальные поля: …", затем
  // строка-заголовок TSV, затем строки-данные.
  const hasExtras = lines.length > 1 && lines[1].startsWith("Остальные поля:")
  const bodyStart = hasExtras ? 3 : 2 // индекс первой строки-данных
  const totalRows = lines.length - bodyStart
  if (totalRows <= maxRows || totalRows <= 0) return null
  const head = lines.slice(0, bodyStart + maxRows).join("\n")
  return { head, shownRows: maxRows, hiddenRows: totalRows - maxRows, totalRows, unit: "строк" }
}

/**
 * Планирует схлопывание корневого JSON-массива объектов до схемы + первых
 * maxRows элементов. Работает и на минифицированном (однострочном) массиве.
 * Возвращает null, если это не массив объектов или элементов не больше лимита.
 */
function planJsonArrayCap(text: string, maxRows: number): ListCapPlan | null {
  const trimmed = text.trim()
  if (trimmed[0] !== "[") return null
  if (trimmed.length > JSON_MINIFY_MAX_CHARS) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length <= maxRows) return null
  // Только массив ОБЪЕКТОВ: у массива скаляров нет схемы и он уже компактен.
  const sample = parsed.slice(0, JSON_SCHEMA_SAMPLE)
  if (!sample.every((el) => el !== null && typeof el === "object" && !Array.isArray(el))) return null

  // Схема — объединение ключей в порядке появления + тип первого встреченного значения.
  const order: string[] = []
  const types = new Map<string, string>()
  for (const el of sample) {
    for (const [k, v] of Object.entries(el as Record<string, unknown>)) {
      if (!types.has(k)) {
        types.set(k, schemaType(v))
        order.push(k)
      }
    }
  }
  const schemaStr = order.map((k) => `${k}:${types.get(k)}`).join(", ")
  const note =
    `[Список сжат хабом: показаны первые ${maxRows} из ${parsed.length} элементов. ` +
    `Схема элемента: {${schemaStr}}. Каждая строка ниже — один элемент (компактный JSON).]`
  const rows = parsed.slice(0, maxRows).map((el) => JSON.stringify(el))
  const head = [note, ...rows].join("\n")
  return { head, shownRows: maxRows, hiddenRows: parsed.length - maxRows, totalRows: parsed.length, unit: "элементов" }
}

/**
 * Единая точка входа: план схлопывания длинного списка (TSV или JSON-массив).
 * maxRows — сколько строк/элементов оставить. null — если схлопывать нечего.
 */
export function planListCap(text: string, maxRows: number): ListCapPlan | null {
  if (maxRows <= 0) return null
  return planTsvCap(text, maxRows) ?? planJsonArrayCap(text, maxRows)
}

// ---------------------------------------------------------------------------
// Semantic-фильтр логов по времени: только записи новее since (ТЗ)
// ---------------------------------------------------------------------------
//
// console/network-инструменты при повторном вызове отдают ВЕСЬ накопленный лог
// заново. Хаб помнит время предыдущего вызова того же инструмента и может
// вернуть только НОВЫЕ записи (с меткой времени ≥ since). Записи без метки
// (и отступ-продолжения многострочных сообщений) наследуют судьбу предыдущей
// записи, чтобы не рвать многострочные стектрейсы.

/** ISO-8601 дата-время в любом месте строки лога. */
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?/
/** Эпоха (10=сек / 13=мс) в скобках: `[1700000000000]`, `(1700000000)`. */
const BRACKET_EPOCH_RE = /[[(](\d{13}|\d{10})(?:\.\d+)?[\])]/

/** Достаёт из строки лога метку времени в мс эпохи; null — если её нет. */
function extractLineTimestamp(line: string): number | null {
  const iso = line.match(ISO_TS_RE)
  if (iso) {
    const ms = Date.parse(iso[0])
    if (!Number.isNaN(ms)) return ms
  }
  const ep = line.match(BRACKET_EPOCH_RE)
  if (ep) {
    const n = Number(ep[1])
    if (Number.isFinite(n)) return ep[1].length === 13 ? n : n * 1000
  }
  return null
}

/**
 * Нормализует значение параметра since в мс эпохи. Принимает: число (сек или
 * мс — по величине), число-строку, ISO-8601-строку. `0`/отрицательное → 0
 * (=«весь лог»). null — если распарсить не удалось.
 */
export function parseSince(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return 0
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === "string") {
    const t = value.trim()
    if (!t) return null
    if (/^\d+$/.test(t)) return parseSince(Number(t))
    const ms = Date.parse(t)
    return Number.isNaN(ms) ? null : ms
  }
  return null
}

export interface SinceFilterResult {
  text: string
  /** Сколько записей скрыто как «старее since». */
  hidden: number
  /** Сколько строк с распознанной меткой времени встречено (0 = фильтр неприменим). */
  matched: number
}

/**
 * Оставляет в тексте лога только строки с меткой времени ≥ sinceMs (плюс их
 * многострочные продолжения). Строки без меток и весь текст короче 3 строк
 * (минифицированный JSON-блоб) не трогаются. Ничего не удаляет, если ни одной
 * метки не найдено или всё новее since — тогда возвращает исходный текст.
 */
export function filterLogSince(text: string, sinceMs: number): SinceFilterResult {
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return { text, hidden: 0, matched: 0 }
  const lines = text.split("\n")
  // Однострочный/крошечный ввод (минифицированный JSON) фильтровать построчно нельзя.
  if (lines.length < 3) return { text, hidden: 0, matched: 0 }

  const kept: string[] = []
  let hidden = 0
  let matched = 0
  let lastDropped = false
  for (const line of lines) {
    const ts = extractLineTimestamp(line)
    if (ts === null) {
      const isContinuation = /^\s+\S/.test(line)
      if (isContinuation && lastDropped) {
        hidden++
        continue
      }
      kept.push(line)
      if (!isContinuation) lastDropped = false
      continue
    }
    matched++
    if (ts < sinceMs) {
      hidden++
      lastDropped = true
      continue
    }
    lastDropped = false
    kept.push(line)
  }
  if (matched === 0 || hidden === 0) return { text, hidden: 0, matched }
  kept.push(
    `[Хаб скрыл ${hidden} записей старее предыдущего вызова (since=${new Date(sinceMs).toISOString()}); ` +
      `показаны только новые. Нужен полный лог — вызовите с since:0.]`,
  )
  return { text: kept.join("\n"), hidden, matched }
}
