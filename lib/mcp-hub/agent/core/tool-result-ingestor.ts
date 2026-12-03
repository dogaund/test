/**
 * ТЗ-АРХ-1, Столп 2 (§3.3, Слой A): ToolResultIngestor — ЕДИНСТВЕННЫЙ
 * конвейер нормализации результатов инструментов, работающий ровно один
 * раз при рождении результата (t=0), до первой отправки модели.
 *
 * Слои конвейера (реализация — ingest-economy.ts, нижний слой DAG §4.2):
 *  1. ANSI / trailing-ws / коллапс повторов строк (включая ошибки);
 *  2. структурный дайджест консоли `digestCommandResult`;
 *  3. ScreenshotDiff (JPEG@60 + кроп/дедуп);
 *  4. Delta-Read с починенным baseSlice (фикс A-02) и проверкой полноты
 *     (реализация — core/ingest-delta-read.ts);
 *  5. ObservationDedup + REPEAT_READ_NOTE;
 *  6. авто-`since` для логов;
 *  6a. дайджест снимков страниц браузера (ARCH7 §3.4, этап 7.6);
 *  7. сохранение полного оригинала в архив (`art_<id>` / `source:<id>`);
 *  8. усечение по arrivalCap(profile, kind) — quality / economy / worker.
 *
 * Оба контура — `agent/session.ts` (основной цикл хода) и
 * `delegate/worker.ts` (подзадачи) — вызывают ЭТУ точку входа. Прежний
 * ретро-контур чистки существующей истории (applyExistingEconomy /
 * stableEconomyView) УДАЛЁН (Этап 6.1): сообщения, прошедшие t=0,
 * байт-в-байт стабильны до конца жизни (кэш префикса), а единственное
 * оставшееся правило «скриншоты старше последних 3» живёт стадией
 * old-screenshots компактатора (physical-compaction.ts).
 *
 * Контракт исхода (IngestOutcome): нормализованный content, опциональный
 * economySource (ключ дедупа), признак economyIngested (финальность
 * представления) и телеметрия Delta-Read (deltaRead / deltaSavedTokens).
 */

import { cleanResultTextDetailed, filterConsoleNoise, filterLogSince, planListCap } from '../../result-cleanup'
import { ToolClassifier } from '../../tool-classes'
import { SHELL_TOOL_RE } from '../classify'
import { classifyWriteCall } from '../../delegate/file-edits'
import { effectiveCalls, toolParts } from '../../effective-calls'
import type { ChatMessage, ToolCall } from '../../protocol'
import { CODE_TOOL_RE, FILE_READ_RE, normalizeReadRange, readPaths } from '../file-observations'
import { economyHash } from '../token-economy-store'
import { sourceId } from '../summary-selection'
import { DEFAULT_EXPERIMENTS } from '../../defaults/experiments'
import { defaultIngestConfig, type IngestConfig } from './policy/settings-snapshot'
import { birthContent, buildDeltaRead, estimateTextTokensLite } from './ingest-delta-read'
import { isPageSnapshotTool, snapshotDigest } from '../../snapshot-digest'

export const REPEAT_READ_LIMIT = 3
export const REPEAT_READ_NOTE = '[ты повторяешь чтение без изменений, смени подход]'

/**
 * ТЗ-5 (аудит c6/c8, «Ingest (t=0) / Zero-Rewrite Ingest Normalization»).
 *
 * Безпотерьная чистка и дедуп результата инструмента выполняются строго один
 * раз — В МОМЕНТ РОЖДЕНИЯ tool-сообщения (до первой отправки модели), а не
 * ретроактивно при пересечении порога T. Прошлые сообщения остаются
 * побайтово неизменными до эпохальной компакции, поэтому кэш префикса
 * провайдера не сбрасывается «чисткой на пороге» (дефект S2 внешнего аудита:
 * именно она разворачивала E-lazy 120k против Q 59k на long-1).
 *
 * Что делает при рождении (оба режима — Quality тоже получает чистый вход):
 *  - ANSI/base64/TSV/минификация/схлопывание повторов (cleanResultTextDetailed);
 *  - фильтр шума консоли для консольных инструментов (filterConsoleNoise);
 *  - авто-since для повторных watch-команд (только строки новее прошлого запуска);
 *  - повторное чтение неизменившегося файла (равный контент по хешу) рождается
 *    коротким указателем на раннее сообщение: «[файл не менялся с вызова #N;
 *    содержимое — recall:ID]» — полный текст доступен через recall;
 *  - дубликат наблюдения — короткий указатель «[recall:ID duplicate]»;
 *  - кап длинных списков (planListCap) с указателем на скрытый хвост.
 *
 * Сообщение помечается economyIngested: ретро-контуру applyExistingEconomy
 * запрещено перекрашивать его повторно (байты финальны); исключение —
 * «изображение постарело» (окно последних трёх скриншотов, ровно один раз).
 */

export interface IngestOptions {
  /** История чата ДО нового сообщения (включая текущий ход). */
  history: ChatMessage[]
  /** Внешний вызов (может быть обёрткой call_tool/batch_call). */
  call: ToolCall
  /** Финальный текст результата (уже после arrival-капа и fileDiff). */
  content: string
  isError: boolean
  /** Картинки результата (для стабильного sourceId представления). */
  images?: Array<{ mimeType: string; data: string }>
  /**
   * ТЗ «Гибридный кодовый индекс», Точка 4: подсказка о запрошенном символе
   * для code_symbol — кросс-инструментальный дедуп с уже видимыми чтениями
   * файла (body_sha256 совпал → рождается указатель, а не повтор тела).
   */
  codeSymbolHint?: { symbolId: string; qualifiedName: string; bodySha256: string; startLine: number; endLine: number }
  /** ARCH6 §4.2: Delta-Read из политики хода (policy.context.deltaRead).
   *  Не задан — документированный дефолт методики (DEFAULT_EXPERIMENTS). */
  deltaRead?: boolean
  /** ARCH6 §4.5: настройки поступления из снимка хода (runtime.hub.ingest).
   *  Не задан — заводские значения конфигурации хаба. */
  hub?: IngestConfig
}
/** Дефолт Delta-Read без политики хода (прямые вызовы ингестора); вычисляется при вызове (ARCH7 R8+ (в)). */
const defaultDeltaRead = (): boolean => (DEFAULT_EXPERIMENTS as readonly string[]).includes('delta-read')

export interface IngestOutcome {
  content: string
  /** sourceId представления = economySource исходного сообщения (64 hex). */
  economySource?: string
  /** ТЗ-c22 (E-07): применён Delta-Read (компактный дифф вместо полного
   *  текста) — телеметрия экономии A/B-бенчмарка. */
  deltaRead?: boolean
  /** ТЗ-c22 (E-07): сколько токенов сэкономил Delta-Read против полного
   *  текста (оценка по cleaned). */
  deltaSavedTokens?: number
  /** Сообщение прошло t=0-нормализацию: ретро-чистка его больше не меняет. */
  economyIngested?: boolean
  /** ТЗ-АРХ-1 (§3.5.10): Hermes-гард — жёсткий отказ на N-й повтор чтения. */
  hardRefusal?: boolean
}

function dedupKey(name: string, args: unknown, content: string): string {
  return economyHash({ name, args, content })
}

/**
 * c16 (аудит c15, P2-7): ключ дедупа чтений — по НОРМАЛИЗОВАННОМУ диапазону
 * (tool + пути + normalizeReadRange + контент), а не по сырому объекту
 * аргументов: алиасы полей (offset/limit vs start_line/end_line) и разный
 * порядок ключей больше не мешают повторному чтению того же диапазона
 * родиться указателем recall:ID.
 */
function readDedupKey(name: string, args: Record<string, unknown>, content: string, paths: string[]): string {
  return economyHash({ name, paths, range: normalizeReadRange(args), content })
}

/**
 * Нормализация результата при рождении. Чистая функция от истории и вызова:
 * одинаковая история даёт побайтово одинаковый результат (стабильность кэша).
 * Возвращает ТОЛЬКО новые поля; вызывающий код строит представление как
 * { ...bornMessage, content, economySource, economyOriginals: [bornMessage] }.
 */
export function ingestToolResult(opts: IngestOptions): IngestOutcome {
  const { history, call, content, isError, images, codeSymbolHint } = opts
  if (!content || content === '(пустой результат)') return { content }
  // c16 (аудит c15, P2-7): базовая безпотерьная чистка работает и для
  // ОШИБОЧНЫХ результатов — сырые ANSI-коды, дубли строк и base64-мусор в
  // логах упавших вызовов раньше съедали окно без всякой чистки. Дедуп и
  // наблюдения на ошибках НЕ выполняются: ошибка — не наблюдение, её
  // «повтор» зависит от причины сбоя, а не от состояния мира.
  if (isError) {
    const errorConfig = opts.hub ?? defaultIngestConfig()
    const cleanedError = errorConfig.cleanResults === false ? content : cleanResultTextDetailed(content).text
    return cleanedError === content ? { content, economyIngested: true } : { content: cleanedError, economyIngested: true }
  }
  const inner = effectiveCalls(call)
  if (!inner.length || inner.some(candidate => classifyWriteCall(candidate.name, candidate.arguments))) return { content }
  const primary = inner.length === 1 ? inner[0] : call
  if (/^(recall|context__recall|recall_context|recovery__resolve|ask_user)$/.test(primary.name)) return { content }
  const tool = toolParts(primary.name).tool

  const config = opts.hub ?? defaultIngestConfig()
  const classifier = new ToolClassifier(config.observationTools)
  const classified = (method: 'isConsole' | 'isNetwork' | 'isList' | 'isObservation') =>
    inner.every(candidate => {
      const parts = toolParts(candidate.name)
      return classifier[method](parts.server, parts.tool)
    })
  // Аудит c22 (P2-3): shell-подобные инструменты ВНЕШНИХ MCP (ssh__exec_command
  // и т.п.) не попадают в паттерны классификатора консоли — но их вывод — тот
  // же «сырой вывод команды»: прогоняем через единый bash-filter (шум
  // прогресс-баров/логов больше не попадает в контекст).
  const shellLike = inner.every(candidate => /^(?:exec_command|run_command|execute_command|bash|shell_command|run_shell_command|shell)$/i.test(toolParts(candidate.name).tool))
  const consoleLike = classified('isConsole') || shellLike

  let cleaned = content
  if (config.cleanResults !== false) cleaned = cleanResultTextDetailed(cleaned).text
  if (config.noiseFilter !== false && consoleLike) cleaned = filterConsoleNoise(cleaned)
  if (config.logSinceAuto !== false && (consoleLike || classified('isNetwork'))) {
    const calls = new Map(history.flatMap(message => (message.toolCalls ?? []).map(candidate => [candidate.id, candidate] as const)))
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index]
      if (message.role !== 'tool' || message.economyError) continue
      const previous = calls.get(message.toolCallId ?? '')
      if (!previous) continue
      const previousInner = effectiveCalls(previous)
      const previousPrimary = previousInner.length === 1 ? previousInner[0] : previous
      if (toolParts(previousPrimary.name).tool !== tool) continue
      if (message.economyAt) cleaned = filterLogSince(cleaned, message.economyAt).text
      break
    }
  }

  // Дедуп: полный повтор вызова с тем же контентом (файл не изменился).
  // ТЗ-5 (c13, C12-1 аудита): «живыми» источниками считаются только
  // сообщения, чей полный текст ДЕЙСТВИТЕЛЬНО виден модели в текущем окне.
  // Раньше ключ считался по economyOriginals[0] — ПОЛНОМУ исходнику, который
  // пережил эпохальную компакцию внутри скелета: новое чтение файла
  // совпадало с давно вытесненным оригиналом и рождалось указателем
  // «файл не менялся с вызова #N» на сообщение, где модели виден только
  // скелет, — перманентная блокировка чтения (read-lock). Флаги
  // economySummary/economyEmergency/economyStale отмечают замещённые
  // представления — их в дедуп не считаем. Эпоха (записи/команды между
  // чтениями) проверяется как в ретро-контуре applyExistingEconomy:
  // сильная формулировка «файл не менялся» допускается только при
  // неизменной эпохе, иначе — слабый указатель duplicate.
  //
  // c16 (аудит c15, P2-7): ДИАПАЗОННЫЕ чтения (read_file_range с явными
  // offset/limit) тоже дедуплицируются — раньше fullRead требовал пустой
  // normalizeReadRange, а isObservation('', 'read_file_range') = false, и
  // повторные чтения одного и того же диапазона строк заменой recall:ID не
  // становились, хотя системный промпт требует читать код именно так. Ключ —
  // по нормализованному диапазону (readDedupKey), сильная формулировка —
  // «диапазон не менялся».
  const readPathsList = inner.length === 1 && (FILE_READ_RE.test(tool) || CODE_TOOL_RE.test(tool)) ? readPaths(inner[0]) : []
  const hasRange = inner.length === 1 && (Object.keys(normalizeReadRange(inner[0].arguments)).length > 0 || CODE_TOOL_RE.test(tool))
  const fullRead = readPathsList.length > 0 && !hasRange
  const rangeRead = readPathsList.length > 0 && hasRange
  const codeTool = inner.length === 1 && CODE_TOOL_RE.test(tool)
  const observation = classified('isObservation')
  let pointer: { id: string; ordinal: number; epochMatch: boolean; codeSymbolCovered?: boolean } | undefined
  let repeats = 0
  if (config.dedupResults !== false && (fullRead || rangeRead || observation)) {
    const key = fullRead || rangeRead
      ? readDedupKey(primary.name, primary.arguments, cleaned, readPathsList)
      : dedupKey(primary.name, primary.arguments, cleaned)
    const calls = new Map(history.flatMap(message => (message.toolCalls ?? []).map(candidate => [candidate.id, candidate] as const)))
    const seen = new Map<string, { id: string; ordinal: number; epochAtSeen: number }>()
    let ordinal = 0
    let epoch = 0
    for (const message of history) {
      if (message.role !== 'tool') continue
      ordinal++
      const executed = calls.get(message.toolCallId ?? '')
      if (!executed) continue
      const executedInner = effectiveCalls(executed)
      const writeOrShell = executedInner.some(candidate => classifyWriteCall(candidate.name, candidate.arguments) || SHELL_TOOL_RE.test(toolParts(candidate.name).tool))
      if (writeOrShell) epoch++
      const liveSource = !message.economySummary && !message.economyEmergency && !message.economyStale
      if (message.economyError || message.images?.length || !liveSource) continue
      const executedPrimary = executedInner.length === 1 ? executedInner[0] : executed
      const executedTool = toolParts(executedPrimary.name).tool
      const messageKey = FILE_READ_RE.test(executedTool) || CODE_TOOL_RE.test(executedTool)
        ? readDedupKey(executedPrimary.name, executedPrimary.arguments, birthContent(message), readPaths(executedPrimary))
        : dedupKey(executedPrimary.name, executedPrimary.arguments, birthContent(message))
      if (!seen.has(messageKey)) seen.set(messageKey, { id: sourceId(message), ordinal, epochAtSeen: epoch })
    }

    // ТЗ «Гибридный кодовый индекс», Точка 4: КРОСС-ИНСТРУМЕНТАЛЬНЫЙ дедуп —
    // тело символа уже видно модели через живое чтение файла (диапазон/полный
    // текст): economyFileSnapshots того сообщения несут symbolIds с body_sha256.
    // c21 (аудит, B11/P2): мёртвая проверка !seen.get(`code_symbol:…`) убрана —
    // в seen лежат только SHA-256-хеши вызовов (dedupKey/readDedupKey), ключей
    // с префиксом code_symbol: там не бывает, условие всегда было true.
    // Ordinal считается инкрементально по ходу цикла: history.slice(0,
    // history.indexOf(message)) на каждом покрытии делал скан O(N²).
    if (codeSymbolHint) {
      let toolOrdinal = 0
      for (let index = 0; index < history.length; index++) {
        const message = history[index]
        if (message.role !== 'tool') continue
        toolOrdinal++
        if (message.economyError) continue
        const liveSource = !message.economySummary && !message.economyEmergency && !message.economyStale
        if (!liveSource) continue
        const covered = (message.economyFileSnapshots ?? []).some(snapshot =>
          snapshot.symbolIds?.some(entry => entry.id === codeSymbolHint.symbolId && entry.bodySha256 === codeSymbolHint.bodySha256))
        if (covered) {
          pointer = { id: sourceId(message), ordinal: toolOrdinal, epochMatch: false, codeSymbolCovered: true }
          break
        }
      }
    }
    const hit = pointer ? undefined : seen.get(key)
    if (hit) {
      pointer = { id: hit.id, ordinal: hit.ordinal, epochMatch: epoch === hit.epochAtSeen }
      for (const message of history) {
        if (message.role === 'tool' && message.content.includes(`recall:${hit.id}]`)) repeats++
      }
    }
  }

  // sourceId представления — по СЫРОМУ сообщению (как в applyExistingEconomy):
  // представление и исходник находят друг друга в архиве, recall и view.json.
  // ТЗ-5 (c13, C12-1): 16-символьный sourceId(bornMessage), а не 64-символьный
  // economyHash. С общим идентификатором findRecallSource находит СЫРОЙ
  // оригинал через economyOriginals (рекурсия внутрь идёт РАНЬШЕ проверки
  // самого контейнера), а архив archiveContextAsync ложится под тем же
  // именем файла. С 64-символьным хешем recall возвращал представление
  // (указатель/кап списка) вместо полного текста.
  const source = sourceId({ role: 'tool', content, toolCallId: call.id, images } satisfies ChatMessage)

  let final = cleaned
  let appliedDeltaRead = false
  let deltaSavedTokens = 0
  let hardRefusal: boolean | undefined
  if (pointer) {
    final = pointer.codeSymbolCovered
      ? `[символ ${codeSymbolHint?.qualifiedName ?? ''} (актуальные строки ${codeSymbolHint?.startLine ?? '?'}..${codeSymbolHint?.endLine ?? '?'}) не менялся с вызова #${pointer.ordinal}; содержимое уже в контексте — recall:${pointer.id}]`
      : codeTool && pointer.epochMatch
        ? `[символ/скелет не менялся с вызова #${pointer.ordinal}; содержимое — recall:${pointer.id}]`
        : fullRead && pointer.epochMatch
      ? `[файл не менялся с вызова #${pointer.ordinal}; содержимое — recall:${pointer.id}]`
      : rangeRead && pointer.epochMatch
        ? `[диапазон не менялся с вызова #${pointer.ordinal}; содержимое — recall:${pointer.id}]`
        : `[recall:${pointer.id} duplicate]`
    // ТЗ-АРХ-1 (§3.5.10, инвариант 10 — Hermes Anti-Reread Guard): на 3-й
    // полный повтор чтения неизменного файла исход помечается hardRefusal —
    // вызывающие контуры (session.ts / delegate/worker.ts) проводят его как
    // isError в loopGuard и записи хода: жёсткий отказ, а не только заметка.
    if (fullRead && pointer.epochMatch && repeats + 1 >= REPEAT_READ_LIMIT) { final += `\n${REPEAT_READ_NOTE}`; hardRefusal = true }
  } else if ((fullRead || rangeRead) && readPathsList.length === 1 && !codeTool && !isError && (opts.deltaRead ?? defaultDeltaRead())) {
    // ТЗ-c22 (E-02): Delta-Read — точного совпадения нет (файл ИЗМЕНИЛСЯ),
    // но прошлое живое чтение того же файла есть: вместо полной простыни
    // рождается компактный дифф (гейты окупаемости/доли изменений/глубины
    // цепочки — внутри buildDeltaRead; не прошёл — полный текст как раньше).
    // Базовое сообщение не меняется (append-only, Prompt Cache цел), полный
    // актуальный текст остаётся в economyOriginals[0] и архиве по sourceId.
    const deltaText = buildDeltaRead({ history, cleaned, readPathsList, reqRange: normalizeReadRange(primary.arguments, cleaned.split('\n').length) })
    if (deltaText) {
      final = deltaText
      appliedDeltaRead = true
      deltaSavedTokens = Math.max(0, estimateTextTokensLite(cleaned) - estimateTextTokensLite(deltaText))
    }
  } else if (inner.length === 1 && isPageSnapshotTool(primary.name)) {
    // ARCH7 §3.4 п.1 (этап 7.6): снимок страницы — оглавление ≤ 1,5K токенов
    // (заголовки, ориентиры, интерактивные элементы с ref); полный снимок — в
    // архиве по sourceId, фрагмент — recall {id, pattern}.
    const digest = snapshotDigest(cleaned, source)
    if (digest) final = digest
  } else if (config.listMaxRows && classified('isList')) {
    const plan = planListCap(cleaned, config.listMaxRows)
    if (plan) final = `${plan.head}\n[recall:${source} hidden=${plan.hiddenRows}L]`
  }

  if (final === content) return { content, economyIngested: true }
  return { content: final, economySource: source, economyIngested: true, ...(appliedDeltaRead ? { deltaRead: true, deltaSavedTokens } : {}) , ...(hardRefusal ? { hardRefusal } : {}) }
}
