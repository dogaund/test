/**
 * ARCH5 §3.5: Delta-Read (ТЗ-c22 E-02) и «рождённый» текст сообщения —
 * слой 4 конвейера ToolResultIngestor (core/tool-result-ingestor.ts).
 *
 * Чистые функции от истории: одинаковая история даёт побайтово одинаковую
 * дельту (стабильность кэша префикса). Базовое сообщение не меняется
 * (100% append-only), полный актуальный текст — в архиве по sourceId.
 */
import { cleanResultTextDetailed } from '../../result-cleanup'
import { effectiveCalls, toolParts } from '../../effective-calls'
import type { ChatMessage } from '../../protocol'
import { FILE_READ_RE, normalizeReadRange, readPaths } from '../file-observations'
import { sourceId } from '../summary-selection'

/** Кэш «рождённого» текста сообщения: для сырых старых — чистка лениво и один раз. */
const birthContentCache = new WeakMap<ChatMessage, string>()

/** Базовая чистка для ключа дедупа: только детерминированные правила без истории. */
function birthClean(text: string): string {
  return cleanResultTextDetailed(text).text
}

/** Текст сообщения «как при рождении» (оригинал до капа, базовая чистка) — ключ дедупа и база дельты. */
export function birthContent(message: ChatMessage): string {
  let value = birthContentCache.get(message)
  if (value === undefined) {
    const raw = message.economyOriginals?.length ? message.economyOriginals[0].content : message.content
    value = birthClean(raw)
    birthContentCache.set(message, value)
  }
  return value
}


/* ------------------------------------------------------------------------- *
 * ТЗ-c22 (E-02): Delta-Read — при повторном чтении ИЗМЕНИВШЕГОСЯ файла,
 * чьё прошлое чтение живо в окне, отдаётся компактный построчный дифф
 * (±3 строки контекста) вместо полного текста. 100% append-only: базовое
 * сообщение не меняется, полный актуальный текст — в архиве по sourceId.
 * Гейты окупаемости и читаемости обязательны (см. buildDeltaRead).
 * ------------------------------------------------------------------------- */
const DELTA_MIN_BASE_TOKENS = 350
const DELTA_MAX_COST_RATIO = 0.55
const DELTA_MAX_CHANGED_RATIO = 0.35
const DELTA_MAX_CHAIN_DEPTH = 2
const DELTA_CONTEXT_LINES = 3
const DELTA_MAX_MIDDLE_LINES = 2000

/** Построчный LCS-дифф (детерминированный, без внешних зависимостей).
 * Возвращает индексы УДАЛЁННЫХ строк базы и ДОБАВЛЕННЫХ строк нового текста. */
function lineDiffIndices(baseLines: string[], nextLines: string[]): { removed: Set<number>; added: Set<number> } {
  // Быстрое отсечение общих префикса/суффикса — типичная правка меняет
  // середину, и LCS работает только на ней.
  let start = 0
  while (start < baseLines.length && start < nextLines.length && baseLines[start] === nextLines[start]) start++
  let endBase = baseLines.length, endNext = nextLines.length
  while (endBase > start && endNext > start && baseLines[endBase - 1] === nextLines[endNext - 1]) { endBase--; endNext-- }
  const removed = new Set<number>()
  const added = new Set<number>()
  const midBase = endBase - start
  const midNext = endNext - start
  if (midBase === 0 && midNext === 0) return { removed, added }
  if (midBase > DELTA_MAX_MIDDLE_LINES || midNext > DELTA_MAX_MIDDLE_LINES) {
    // Слишком большая разница — деградируем в «всё изменено» (гейт
    // окупаемости честно отклонит такую дельту).
    for (let i = start; i < endBase; i++) removed.add(i)
    for (let i = start; i < endNext; i++) added.add(i)
    return { removed, added }
  }
  // Классический LCS-DP по хешам строк (середина ≤ 2000 → ≤ 4M ячеек Int32).
  const width = midNext + 1
  const dp = new Int32Array((midBase + 1) * width)
  for (let i = midBase - 1; i >= 0; i--) {
    for (let j = midNext - 1; j >= 0; j--) {
      dp[i * width + j] = baseLines[start + i] === nextLines[start + j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1])
    }
  }
  let i = 0, j = 0
  while (i < midBase && j < midNext) {
    if (baseLines[start + i] === nextLines[start + j]) { i++; j++ }
    else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) removed.add(start + i++)
    else added.add(start + j++)
  }
  while (i < midBase) removed.add(start + i++)
  while (j < midNext) added.add(start + j++)
  return { removed, added }
}

/** Аудит c22 (P0-1): выровненная последовательность операций диффа —
 * фундамент честного unified-подобного вывода. LCS-наборы индексов
 * (removed/added) разворачиваются в монотонную цепочку equal/delete/insert,
 * из которой сборщик ханков берёт ПРАВИЛЬНЫЕ номера строк обеих версий
 * (раздельные счётчики oldLine/newLine) и не теряет чистые удаления. */
type DeltaDiffOp =
  | { op: 'equal'; text: string; oldIndex: number; newIndex: number }
  | { op: 'delete'; text: string; oldIndex: number }
  | { op: 'insert'; text: string; newIndex: number }

function alignedDiffOps(baseSlice: string[], nextSlice: string[], removed: Set<number>, added: Set<number>): DeltaDiffOp[] {
  const ops: DeltaDiffOp[] = []
  let i = 0
  let j = 0
  while (i < baseSlice.length && j < nextSlice.length) {
    if (removed.has(i)) { ops.push({ op: 'delete', text: baseSlice[i], oldIndex: i }); i++; continue }
    if (added.has(j)) { ops.push({ op: 'insert', text: nextSlice[j], newIndex: j }); j++; continue }
    // Оба индекса «матчатся» LCS — равная строка (сверяем текст для надёжности).
    ops.push({ op: 'equal', text: nextSlice[j], oldIndex: i, newIndex: j })
    i++; j++
  }
  while (i < baseSlice.length) { ops.push({ op: 'delete', text: baseSlice[i], oldIndex: i }); i++ }
  while (j < nextSlice.length) { ops.push({ op: 'insert', text: nextSlice[j], newIndex: j }); j++ }
  return ops
}

/**
 * ARCH7 §3.1 (этап 7.6): инвариант Delta-Read «дельта только при видимой базовой
 * версии». Сообщение видно модели целиком, если его текущее содержимое — это и
 * есть рождённый текст (нет представления поверх оригинала) или само является
 * дельтой цепочки (её база видна выше). Указатели recall, кап поступления и
 * заглушки маскирования показывают модели не базовый текст.
 */
export function baseVisibleToModel(message: ChatMessage): boolean {
  if (message.economySummary || message.economyEmergency || message.economyStale) return false
  if (!message.economyOriginals?.length) return true
  if (/^\[Delta-Read#\d+:/.test(message.content)) return true
  return birthClean(message.content) === birthContent(message)
}

/** Сборка дельты: null — гейт не пройден, полный текст выгоднее/надёжнее. */
export function buildDeltaRead(opts: {
  history: ChatMessage[]
  cleaned: string
  readPathsList: string[]
  reqRange: { start?: number; end?: number }
  symbolsNote?: (absPath: string, changedRanges: Array<[number, number]>) => string | null
}): string | null {
  const { history, cleaned, readPathsList, reqRange } = opts
  if (readPathsList.length !== 1) return null
  const calls = new Map(history.flatMap(message => (message.toolCalls ?? []).map(candidate => [candidate.id, candidate] as const)))
  // ТЗ-АРХ-1 (B-03, §3.5 инвариант 6): прямой счётчик tool-записей от начала
  // истории. Раньше baseOrdinal = history.length - reverseCount + 1 смешивал
  // индексы СООБЩЕНИЙ со счётчиком ИНСТРУМЕНТОВ — номер вызова в шапке дельты
  // («файл менялся с вызова #N») расходился с реальной нумерацией вызовов.
  const toolEntries = history.filter(message => message.role === 'tool')
  // Самое свежее ЖИВОЕ чтение того же файла с покрывающим диапазоном.
  let baseMsg: ChatMessage | undefined
  let baseArgs: Record<string, unknown> | undefined
  let baseOrdinal = 0
  for (let k = toolEntries.length - 1; k >= 0; k--) {
    const message = toolEntries[k]
    if (message.economyError || message.images?.length || message.economySummary || message.economyEmergency || message.economyStale) continue
    // ARCH7 §3.1 (этап 7.6): дельта — только от базы, которую модель ВИДИТ в
    // исходящем контексте. Указатель «не менялся», обрезанное капом или
    // замаскированное представление базой не служит: ищем дальше живой текст.
    if (!baseVisibleToModel(message)) continue
    const executed = calls.get(message.toolCallId ?? '')
    if (!executed) continue
    const executedInner = effectiveCalls(executed)
    const executedPrimary = executedInner.length === 1 ? executedInner[0] : executed
    const executedTool = toolParts(executedPrimary.name).tool
    if (!FILE_READ_RE.test(executedTool)) continue
    const executedPaths = readPaths(executedPrimary)
    if (executedPaths.length !== 1 || executedPaths[0] !== readPathsList[0]) continue
    baseMsg = message
    baseArgs = executedPrimary.arguments
    baseOrdinal = k + 1
    break
  }
  if (!baseMsg || baseArgs === undefined) return null
  // Цепочка дельт ≤ 2: дельта от дельты глубины 2 не строится.
  const baseDepthMatch = /^\[Delta-Read#(\d+):/.exec(baseMsg.content)
  const baseDepth = baseDepthMatch ? Number(baseDepthMatch[1]) : 0
  if (baseDepth >= DELTA_MAX_CHAIN_DEPTH) return null
  const depth = baseDepth + 1
  // Базовый текст (полный оригинал) и его диапазон.
  const baseText = birthContent(baseMsg)
  const baseLines = baseText.split('\n')
  const baseRange = normalizeReadRange(baseArgs, baseLines.length)
  const cleanedLines = cleaned.split('\n')
  // Аудит c22 (P0-1/P2-1): normalizeReadRange возвращает {start: 0-based
  // индекс, end: эксклюзивный индекс} — приводим к 1-based строкам файла,
  // чтобы номера в дельте совпадали с реальными строками (и с выводом
  // read_file_range, который нумерует с 1).
  const reqStart = (reqRange.start ?? 0) + 1
  const reqEnd = reqRange.end ?? cleanedLines.length
  const baseStart = (baseRange.start ?? 0) + 1
  const baseEnd = baseRange.end ?? baseLines.length
  // Диапазон запроса должен быть целиком покрыт базовым чтением — с одним
  // исключением (аудит c22, P0-1): ПОЛНОЕ повторное чтение (без явного
  // диапазона) сравнивается с ПОЛНЫМ базовым — длины могут расходиться
  // (чистые вставки/удаления меняют число строк). Раньше reqEnd = длина
  // нового текста всегда превышала базу при вставке — дельта не строилась
  // никогда, а чистые удаления терялись.
  const reqFull = reqRange.start === undefined && reqRange.end === undefined
  const baseFull = baseRange.start === undefined && baseRange.end === undefined
  if (baseStart > reqStart) return null
  if (reqFull ? !baseFull : baseEnd < reqEnd) return null
  // Подстроки сравнения: baseSlice — СТАРЫЙ текст запрошенного диапазона.
  // Аудит c22 (P0-1): база могла быть диапазонным чтением (baseStart > 1) —
  // срез берётся от начала БАЗОВОГО диапазона, а не от начала файла:
  // baseFrom = reqStart - baseStart (0-based индекс внутри baseLines).
  // ТЗ-АРХ-1 (A-02, §3.5 инвариант 6): при reqFull && baseFull база берётся
  // ЦЕЛИКОМ — резать baseLines по cleanedLines.length ЗАПРЕЩЕНО: когда файл
  // УМЕНЬШИЛСЯ, хвост удалённых строк выпадал из диффа, дельта утверждала
  // «остальные строки идентичны», а модель продолжала верить в удалённый код.
  const baseFrom = reqStart - baseStart
  const baseTo = reqFull && baseFull ? baseLines.length : reqEnd - baseStart + 1
  const baseSlice = baseLines.slice(baseFrom, baseTo)
  const nextSlice = cleanedLines
  // Дифф
  const { removed, added } = lineDiffIndices(baseSlice, nextSlice)
  const changedBase = removed.size
  const changedNext = added.size
  const totalLines = Math.max(1, nextSlice.length)
  // Гейт 1: минимальный размер полного текста.
  if (estimateTextTokensLite(cleaned) < DELTA_MIN_BASE_TOKENS) return null
  // Гейт 3: доля изменённых строк ≤ 35%.
  if ((changedBase + changedNext) / 2 > DELTA_MAX_CHANGED_RATIO * totalLines) return null
  // Аудит c22 (P0-1): сборка ханков — по ВЫРОВНЕННОЙ цепочке операций
  // (equal/delete/insert), а не по одному набору добавленных индексов:
  // чистые удаления (delete без insert) больше не пропадают из дельты, а
  // номера строк считаются раздельно для старой и новой версии.
  const ops = alignedDiffOps(baseSlice, nextSlice, removed, added)
  const changeAt = new Set<number>()
  ops.forEach((entry, idx) => { if (entry.op !== 'equal') changeAt.add(idx) })
  // Хунки с ±3 строками контекста (в пространстве операций).
  const hunks: Array<{ from: number; to: number }> = []
  for (const idx of changeAt) {
    const from = Math.max(0, idx - DELTA_CONTEXT_LINES)
    const to = Math.min(ops.length, idx + DELTA_CONTEXT_LINES + 1)
    const last = hunks[hunks.length - 1]
    if (last && from <= last.to) last.to = Math.max(last.to, to)
    else hunks.push({ from, to })
  }
  const parts: string[] = []
  let removedCount = 0
  let addedCount = 0
  for (const hunk of hunks) {
    const hunkOps = ops.slice(hunk.from, hunk.to)
    if (!hunkOps.some(entry => entry.op !== 'equal')) continue
    // Заголовок: раздельные счётчики и стартовые номера старой/новой версии.
    const first = hunkOps[0]
    const oldFrom = first.op === 'insert' ? (first.newIndex > 0 ? reqStart + first.newIndex - 1 : reqStart) : reqStart + first.oldIndex
    const newFrom = first.op === 'delete' ? (first.oldIndex > 0 ? reqStart + first.oldIndex - 1 : reqStart) : reqStart + first.newIndex
    const oldCount = hunkOps.filter(entry => entry.op !== 'insert').length
    const newCount = hunkOps.filter(entry => entry.op !== 'delete').length
    parts.push(`@@ -${oldFrom},${Math.max(1, oldCount)} +${newFrom},${Math.max(1, newCount)} @@`)
    for (const entry of hunkOps) {
      if (entry.op === 'equal') parts.push(` ${reqStart + entry.oldIndex}\t${entry.text}`)
      else if (entry.op === 'delete') { parts.push(`-${reqStart + entry.oldIndex}\t${entry.text}`); removedCount++ }
      else { parts.push(`+${reqStart + entry.newIndex}\t${entry.text}`); addedCount++ }
    }
  }
  // Изменённые диапазоны строк — для символьных границ (опционально):
  // охват хунка в НОВОЙ версии (от первой до последней затронутой строки).
  const changedRanges: Array<[number, number]> = hunks.map(h => {
    const hunkOps = ops.slice(h.from, h.to)
    const newIdx = hunkOps.filter(entry => entry.op !== 'delete').map(entry => entry.op === 'insert' ? entry.newIndex : entry.newIndex)
    const oldIdx = hunkOps.filter(entry => entry.op !== 'insert').map(entry => entry.oldIndex)
    const lo = Math.min(newIdx[0] ?? oldIdx[0] ?? 0, oldIdx[0] ?? newIdx[0] ?? 0)
    const hi = Math.max(newIdx[newIdx.length - 1] ?? 0, oldIdx[oldIdx.length - 1] ?? 0)
    return [reqStart + lo, reqStart + hi] as [number, number]
  })
  const symbolsNote = opts.symbolsNote ? (opts.symbolsNote(readPathsList[0], changedRanges) ?? "") : ""
  const deltaBody = parts.join('\n')
  const header = `[Delta-Read#${depth}: файл менялся с вызова #${baseOrdinal} (базовый текст — recall:${sourceId(baseMsg)}); +${addedCount}/-${removedCount} строк${symbolsNote ? `; изменённые символы: ${symbolsNote}` : ""}]`
  const footer = `[Остальные строки идентичны вызову #${baseOrdinal}; полный актуальный текст — recall по последнему чтению]`
  const deltaText = `${header}\n${deltaBody}\n${footer}`
  // Гейт 2: экономия ≥ 45% (дельта ≤ 55% полного текста).
  if (estimateTextTokensLite(deltaText) > DELTA_MAX_COST_RATIO * estimateTextTokensLite(cleaned)) return null
  return deltaText
}

/** Дешёвая оценка токенов для гейтов Delta-Read (та же арифметика, что
 * estimateTextTokens, без импорта — модуль держит чистоту зависимостей). */
export function estimateTextTokensLite(text: string): number {
  return Math.ceil(text.length / 3.6)
}
