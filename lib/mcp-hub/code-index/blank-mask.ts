/**
 * Blank-Masking Projection — ядро точности координат композитных файлов.
 *
 * Вместо вырезания подстрок и ручного пересчёта lineOffset/colOffset (который
 * регулярно ошибается на первой строке тега `<script>function a(){` и на
 * смешанных CRLF/LF) строится ВИРТУАЛЬНАЯ ПРОЕКЦИЯ исходного текста той же
 * длины: все символы ВНЕ keepRanges заменяются на пробел ' ', КРОМЕ '\n' и
 * '\r', которые копируются 1-в-1.
 *
 * Следствие: любой offset, line и column, которые возвращают
 * ts.createSourceFile / postcss.parse для проекции, ТОЖДЕСТВЕННО равны
 * offset, line и column в исходном .html. Ни одной формулы пересчёта.
 */

export interface KeepRange {
  start: number
  end: number
}

/**
 * Создаёт виртуальную проекцию исходного текста длины text.length:
 * всё вне keepRanges — пробелы, кроме переводов строк (1-в-1).
 */
export function buildBlankMaskedProjection(source: string, keepRanges: ReadonlyArray<KeepRange>): string {
  const ranges = [...keepRanges].sort((a, b) => a.start - b.start)
  const out: string[] = []
  let cursor = 0
  const push = (chunk: string) => {
    out.push(chunk)
  }
  const blank = (from: number, to: number) => {
    if (to <= from) return
    // Быстрый путь: сплошной блок без переводов строк.
    const slice = source.slice(from, to)
    if (!slice.includes("\n") && !slice.includes("\r")) {
      push(" ".repeat(to - from))
      return
    }
    let buf = ""
    for (let i = from; i < to; i++) {
      const ch = source[i]
      buf += ch === "\n" || ch === "\r" ? ch : " "
    }
    push(buf)
  }
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, source.length))
    const end = Math.max(start, Math.min(range.end, source.length))
    blank(cursor, start)
    push(source.slice(start, end))
    cursor = end
  }
  blank(cursor, source.length)
  return out.join("")
}

/**
 * Маскирование вставок шаблонизаторов (EJS `<% ... %>`, Handlebars/Mustache
 * `{{ ... }}`) валидным идентификатором РОВНО ТОЙ ЖЕ БайтОВОЙ ДЛИНЫ, с
 * сохранением внутренних \n/\r на их точных позициях.
 *
 * `<%= userId %>` (13 байт) → `__TPL_00001_` (13 байт). Парсеры JS и CSS не
 * падают на синтаксической ошибке, а координаты всех остальных символов
 * остаются точными до байта.
 */
export function maskTemplateInsertions(text: string): string {
  const ranges: KeepRange[] = []
  const re = /<%[-=_#]?[\s\S]*?[-=_]?%>|{{[\s\S]*?}}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[0].length > 0) ranges.push({ start: match.index, end: match.index + match[0].length })
  }
  if (!ranges.length) return text
  const parts: string[] = []
  let cursor = 0
  let counter = 0
  for (const range of ranges) {
    parts.push(text.slice(cursor, range.start))
    counter++
    const token = `__TPL_${String(counter).padStart(5, "0")}`
    let replacement = ""
    let tokenIndex = 0
    for (let i = range.start; i < range.end; i++) {
      const ch = text[i]
      if (ch === "\n" || ch === "\r") replacement += ch
      else if (tokenIndex < token.length) replacement += token[tokenIndex++]
      else replacement += "_"
    }
    parts.push(replacement)
    cursor = range.end
  }
  parts.push(text.slice(cursor))
  return parts.join("")
}

/**
 * Комбинация: маскирование шаблонов + blank-проекция диапазона.
 * Порядок важен: сначала нейтрализуем вставки шаблонизатора (они могут
 * находиться и внутри keep-диапазона), затем гасим всё вокруг диапазона.
 */
export function projectedSubdocument(source: string, range: KeepRange): string {
  const masked = maskTemplateInsertions(source)
  return buildBlankMaskedProjection(masked, [range])
}
