/**
 * Ревью tz13-c4 (P1, «правка файлов»): допуск по пробелам для edit_file.
 *
 * Codex/Cursor прощают неточное совпадение заменяемого текста (Cursor —
 * поиск-замена с нечётким совпадением); server-filesystem требует БАЙТ-в-байт
 * oldText. Слабые модели регулярно теряют точность: пишут oldText с другой
 * индентацией, CRLF вместо LF, двойным пробелом — и уходят в циклы повторов
 * одинаковой правки.
 *
 * Здесь — механика допуска: по файлу и «неточному» oldText найти единственное
 * совпадение с точностью до пробельных серий (пробелы/табы/CRLF схлопываются
 * в один пробел) и вернуть ТОЧНЫЙ текст из файла, который можно передать
 * инструменту как исправленный oldText. Регистр и все прочие символы должны
 * совпадать точно — допуск только по пробелам, как просило ревью.
 */

export interface NormalizedText {
  text: string
  /** Индекс начала оригинального фрагмента для каждой позиции нормализованной строки. */
  startAt: Uint32Array
  /** Индекс КОНЦА (эксклюзивно) оригинального фрагмента для каждой позиции. */
  endAt: Uint32Array
}

/** Схлопывает пробельные серии в один пробел, запоминая границы оригинала. */
export function normalizeWhitespace(text: string): NormalizedText {
  let out = ""
  const startAt: number[] = []
  const endAt: number[] = []
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
      let end = index
      while (end < text.length) {
        const next = text.charCodeAt(end)
        if (next === 32 || next === 9 || next === 10 || next === 13 || next === 12 || next === 11) end++
        else break
      }
      out += " "
      startAt.push(index)
      endAt.push(end)
      index = end
    } else {
      out += text[index]
      startAt.push(index)
      endAt.push(index + 1)
      index++
    }
  }
  return { text: out, startAt: Uint32Array.from(startAt), endAt: Uint32Array.from(endAt) }
}

/**
 * Найти needle в haystack с точностью до пробельных серий и вернуть ТОЧНЫЙ
 * фрагмент haystack (границы — по оригиналу), либо null: нет совпадений или
 * совпадение не единственное (неоднозначность не исправляем — риск не той правки).
 * Края needle обрезаются от пробелов: ведущая/хвостовая индентация — самые
 * частые расхождения.
 *
 * ТЗ-3 (B2, дефект D-02): если needle начинается с горизонтального отступа на
 * первой строке, а найденная позиция предваряется на той же строке ТОЛЬКО
 * пробелами/табами файла — ведущий отступ строки файла включается в
 * возвращаемый фрагмент. Иначе замена склеивала отступ файла с собственным
 * отступом newText ("    " + "  const" → "      const"), ломая Python/YAML.
 * Инлайновая замена (needle без ведущего отступа) отступ строки не захватывает.
 */
export function whitespaceTolerantMatch(haystack: string, needle: string): string | null {
  if (!needle.trim() || !haystack) return null
  const hay = normalizeWhitespace(haystack)
  const target = normalizeWhitespace(needle.trim())
  if (target.text.length === 0 || target.text.length > hay.text.length) return null
  const positions: number[] = []
  let from = 0
  for (;;) {
    const at = hay.text.indexOf(target.text, from)
    if (at < 0) break
    positions.push(at)
    from = at + 1
  }
  if (positions.length !== 1) return null
  const at = positions[0]
  const start = hay.startAt[at]
  const end = hay.endAt[at + target.text.length - 1]
  // Отступ первой строки needle (до первого перевода строки) сохранить?
  const firstLineEnd = needle.search(/[\r\n]/)
  const needleIndented = /^[ \t]+/.test(firstLineEnd === -1 ? needle : needle.slice(0, firstLineEnd))
  if (needleIndented && start > 0) {
    const lineStart = Math.max(haystack.lastIndexOf("\n", start - 1), haystack.lastIndexOf("\r", start - 1)) + 1
    const before = haystack.slice(lineStart, start)
    if (/^[ \t]*$/.test(before)) return haystack.slice(lineStart, end)
  }
  return haystack.slice(start, end)
}

/** Похоже ли сообщение об ошибке инструмента на «заменяемый текст не найден».
 *  ТЗ-3 (B2): реальный @modelcontextprotocol/server-filesystem отвечает
 *  "Error: Could not find exact match for edit:\n..." — раньше регэксп его не
 *  распознавал и допуск по пробелам не срабатывал никогда (0% попаданий). */
export const EDIT_NOT_FOUND_RE =
  /(?:could not find exact match(?:\s+for\s+edit)?|no exact match found|exact match not found|(?:string to replace|search string|text to replace|old[_ ]?(?:text|string)|заменяем\w* текст|строк[аи] для замены)[^\n]{0,120}(?:not found|не найден))/i

export interface EditFileArgs {
  path: string
  oldText: string
  newText: string
  /** Откуда прочитаны oldText/newText: ключ верхнего уровня или edits[0] (ТЗ-3 B2). */
  origin: { kind: "flat" | "edits"; oldKey: string; newKey: string }
}

const OLD_TEXT_KEYS = ["oldText", "old_text", "old_string"] as const
const NEW_TEXT_KEYS = ["newText", "new_text", "new_string"] as const

function pickString(container: Record<string, unknown>, keys: readonly string[]): { key: string; value: string } | null {
  for (const key of keys) {
    const value = container[key]
    if (typeof value === "string") return { key, value }
  }
  return null
}

/** Живой прогон c6 (long-1): реальный server-filesystem отвечает Zod-ошибкой
 *  «edits: Invalid input: expected array», когда модель шлёт ПЛОСКУЮ форму
 *  { path, oldText, newText }. Регэксп распознаёт этот класс ошибок для
 *  нормализующего повтора (normalizeEditArgsForRetry). */
export const EDIT_ARRAY_VALIDATION_RE = /edits[^\n]{0,80}expected array/i

/**
 * Разобрать аргументы edit_file в ОДНОправочную форму. ТЗ-3 (B2, дефект D-02):
 * поддержаны обе формы одиночной правки —
 *   • плоская: { path|file_path, oldText|old_text|old_string, newText|... };
 *   • одноэлементный массив edits: { path, edits: [{ oldText, newText }] } —
 *     ровно так принимает официальный @modelcontextprotocol/server-filesystem.
 * Массивы edits длины 0 или ≥ 2 не разбираем: server-filesystem применяет
 * правки последовательно, при провале второй первая уже применена — автоповтор
 * всего вызова повторил бы её.
 */
export function singleEditArgs(args: Record<string, unknown> | undefined): EditFileArgs | null {
  if (!args || typeof args !== "object") return null
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null
  if (path === null) return null
  if (Array.isArray(args.edits)) {
    if (args.edits.length !== 1) return null
    const item = args.edits[0]
    if (!item || typeof item !== "object" || Array.isArray(item)) return null
    const record = item as Record<string, unknown>
    const old = pickString(record, OLD_TEXT_KEYS)
    const next = pickString(record, NEW_TEXT_KEYS)
    if (!old || !next) return null
    return { path, oldText: old.value, newText: next.value, origin: { kind: "edits", oldKey: old.key, newKey: next.key } }
  }
  const flat = args as Record<string, unknown>
  const old = pickString(flat, OLD_TEXT_KEYS)
  const next = pickString(flat, NEW_TEXT_KEYS)
  if (!old || !next) return null
  return { path, oldText: old.value, newText: next.value, origin: { kind: "flat", oldKey: old.key, newKey: next.key } }
}

/**
 * ТЗ-3 (B2, живая находка long-1): плоская форма { path, oldText, newText }
 * → валидная для server-filesystem схема { path, edits: [{ oldText, newText }] }.
 * Возвращает null, если аргументы уже в edits-форме или не одиночная правка.
 */
export function normalizeEditArgsForRetry(callArgs: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const edit = singleEditArgs(callArgs)
  if (!edit || edit.origin.kind !== "flat") return null
  const rest = { ...(callArgs ?? {}) }
  delete rest[edit.origin.oldKey]
  delete rest[edit.origin.newKey]
  return { ...rest, edits: [{ [edit.origin.oldKey]: edit.oldText, [edit.origin.newKey]: edit.newText }] }
}

/**
 * Собрать аргументы повтора edit_file с исправленным oldText (ТЗ-3 B2):
 * исправленный текст подставляется строго в тот ключ (oldText/old_text/
 * old_string) и на тот уровень вложенности (верхний уровень или edits[0]),
 * откуда он был прочитан; остальные поля (dryRun и пр.) сохраняются.
 */
export function buildCorrectedEditArgs(
  callArgs: Record<string, unknown> | undefined,
  correctedOldText: string,
): Record<string, unknown> | null {
  const edit = singleEditArgs(callArgs)
  if (!edit) return null
  if (edit.origin.kind === "flat") return { ...callArgs, [edit.origin.oldKey]: correctedOldText }
  const edits = (callArgs as { edits?: unknown }).edits
  if (!Array.isArray(edits) || edits.length !== 1 || !edits[0] || typeof edits[0] !== "object") return null
  return { ...callArgs, edits: [{ ...(edits[0] as Record<string, unknown>), [edit.origin.oldKey]: correctedOldText }] }
}
