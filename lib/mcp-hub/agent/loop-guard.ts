/**
 * ТЗ(13) H4 «loop-guard» v3 (ревью tz13-c4, P0-1): защита от зацикливания.
 *
 * v2 ловила петли по сигнатуре «инструмент + нормализованные аргументы +
 * нормализованный результат», но нормализация была ОДНА на всё — normalizeErrorText
 * обрезала текст до 200 символов и вымораживала цифры. Для АРГУМЕНТОВ это
 * склеивало разные правки одного места (первые 200 символов JSON у edit_file —
 * путь и начало oldText), для РЕЗУЛЬТАТОВ — прятало изменение набора упавших
 * тестов (4 → 3 → 2). Итог: ход останавливался на нормальном цикле
 * «правка → тест → правка → тест» с падающим числом провалов (зонд ревью c4).
 *
 * v3 (по образцу Hermes Agent — сравнивается ИСХОД, а не только вызов):
 *  - сигнатура аргументов: sha1 канонического JSON (ключи отсортированы),
 *    БЕЗ обрезки и БЕЗ вымораживания цифр — разные правки = разные вызовы;
 *  - сигнатура результата: sha1 нормализованного ХВОСТА вывода (итог и список
    *    упавших почти всегда в конце); маскируются только заведомо волатильные
 *    вещи (uuid, hex-id, длительности, таймстемпы) — счётчики провалов и коды
 *    возврата остаются значимыми;
 *  - чередование A-B-A-B — петля ТОЛЬКО если повторяются и результаты;
 *  - продвижение: тот же вызов с ДРУГИМ результатом после правки между его
 *    повторами (изменился набор упавших/код выхода) — серии сбрасываются,
 *    подсказок и стопа нет.
 *
 * Ловится то же, что и v2:
 *  - один и тот же ПРОВАЛ (ошибка инструмента ИЛИ код возврата ≠ 0) подряд:
 *    2-й раз — подсказка, 3-й — остановка хода (endReason "loop-guard");
 *  - «тот же вызов → тот же результат» (даже успешный) 3+ раза подряд;
 *  - чередование A-B-A-B с повторяющимися результатами и «тот же вызов →
 *    разные результаты» без правок между повторами.
 *
 * Стоп срабатывает ТОЛЬКО если подсказка уже была показана модели в ПРЕДЫДУЩЕМ
 * запросе: три одинаковых упавших вызова в одной пачке одного ответа — не повод
 * останавливать ход, модель подсказку ещё не видела (граница запроса —
 * beginLoopGuardRequest).
 *
 * Включается флагом MCP_HUB_EXPERIMENT=loop-guard или галочкой в интерфейсе.
 * Логика чистая: офлайн-проигрывание по журналам использует те же функции,
 * что и живой ход.
 */

import { createHash } from "node:crypto"
import { SHELL_TOOL_RE } from "./classify"

const LOOP_GUARD_HINT =
  "[подсказка хаба: тот же сбой повторяется второй раз подряд. Смени подход: проверь аргументы и путь, прочитай файл/документацию или выбери другой инструмент]"
const LOOP_GUARD_IDENTICAL_HINT =
  "[подсказка хаба: тот же вызов даёт тот же результат уже третий раз подряд — продвижения нет. Не повторяй его: измени аргументы, подход или заверши ход с промежуточным итогом]"
const LOOP_GUARD_ALTERNATION_HINT =
  "[подсказка хаба: вызовы чередуются без продвижения (A-B-A-B). Определи, чего не хватает для выхода из цикла, измени подход или спроси пользователя]"

/** Предел событий в памяти: хватает и на A-B-A-B, и на поиск правки между повторами. */
const MAX_EVENTS = 12
/** Сколько символов хвоста результата участвует в сигнатуре. */
const RESULT_TAIL_CHARS = 1500
/** Предел якорей в подсказке о затянувшемся ходе — не о нём. */

/** Одно наблюдение вызова инструмента. */
interface LoopEvent {
  /** Инструмент + sha1 канонических аргументов.
   *  Правки одного места с разным oldText/newText дают РАЗНЫЕ сигнатуры. */
  call: string
  /** sha1 нормализованного хвоста результата. */
  result: string
  ok: boolean
  /** Вызов похож на правку файлов — между повторами теста это «контекст сменился». */
  write: boolean
}

export interface LoopGuardState {
  /** Последние события хода (кольцо). */
  events: LoopEvent[]
  /** Серия одинаковых провалов: сигнатура (вызов+результат) и счётчик. */
  errorStreak: { sig: string; count: number } | null
  /** Серия одинакового ИСХОДА провала, НЕЗАВИСИМО от промежуточных вызовов
   *  (правок/чтений): Hermes сравнивает исход — та же команда с тем же итогом
   *  после любой interleaved-активности — всё ещё отсутствие продвижения. */
  outcomeStreak: { sig: string; count: number } | null
  /** Серия «тот же вызов → тот же результат» (любая успешность). */
  identicalStreak: { sig: string; count: number } | null
  /** Серия одинаковых ВЫЗОВОВ (аргументы) с разными результатами — только подряд. */
  callStreak: { sig: string; count: number } | null
  /** Полных циклов чередования A-B в хвосте (растёт, пока паттерн держится). */
  alternationCycles: number
  /** ТЗ-c22 (B-12): подсказки, отданные в ТЕКУЩЕМ запросе (станут «показанными»
   *  со следующего). Set вместо одиночной строки: батч из двух разных
   *  зацикленных вызовов больше не затирает первую подсказку второй. */
  hintsReturned: Set<string>
  /** Сигнатуры, чья подсказка модель уже ВИДЕЛА (из прошлых запросов). */
  hintsSeen: Set<string>
  /** Сколько раз сработало правило продвижения (диагностика/тесты). */
  progressResets: number
}

export function newLoopGuardState(): LoopGuardState {
  return { events: [], errorStreak: null, outcomeStreak: null, identicalStreak: null, callStreak: null, alternationCycles: 0, hintsReturned: new Set(), hintsSeen: new Set(), progressResets: 0 }
}

/**
 * Граница запроса к модели: подсказки, отданные в прошлом запросе, считаются
 * показанными. Вызывать в начале каждой итерации цикла хода.
 */
export function beginLoopGuardRequest(state: LoopGuardState): void {
  // ТЗ-c22 (B-12): все подсказки текущего запроса переходят в «показанные»
  // (раньше одиночная строка затиралась — первая подсказка батча терялась
  // и повтор зацикливания снова получал её вместо стопа).
  if (state.hintsReturned.size > 0) {
    for (const sig of state.hintsReturned) state.hintsSeen.add(sig)
    state.hintsReturned.clear()
  }
}

/** Нормализация текста: без ANSI (включая одиночный ESC), пробелы схлопнуты, цифры → N, hex/uuid → ID. */
export function normalizeErrorText(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // Одиночный ESC без CSI-скобок тоже вычищаем: терминальный мусор приходит
    // и в таком виде, и сигнатура «той же» ошибки не должна от него зависеть.
    .replace(/\u001b/g, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "ID")
    .replace(/0x[0-9a-f]+/gi, "ID")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200)
}

/**
 * Канонический JSON: ключи объектов отсортированы на всех уровнях — порядок
 * ключей в аргументах не должен менять сигнатуру вызова.
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/**
 * Ревью c4 (P0-1): сигнатура аргументов — ПОЛНЫЙ хеш канонического JSON,
 * без обрезки до 200 символов и без вымораживания цифр. У edit_file первые
 * 200 символов JSON — это путь и начало oldText: разные правки одного места
 * обязаны давать разные сигнатуры, иначе страж ловит нормальный цикл
 * «правка → тест». Не-JSON строка хешируется как есть.
 */
function canonicalArgsHash(argsJson: string): string {
  let canonical = argsJson
  try {
    canonical = stableStringify(JSON.parse(argsJson))
  } catch {
    // не JSON — хешируем сырой текст как есть
  }
  return createHash("sha1").update(canonical).digest("hex")
}

/** Сигнатура аргументов вызова: полный хеш канонического JSON. */
export function normalizeArgs(argsJson: string): string {
  return canonicalArgsHash(argsJson)
}

/**
 * Нормализация хвоста результата: ANSI вычищается, пробелы схлопнуты,
 * маскируются только ЗАВЕДОМО волатильные фрагменты (uuid, hex-id,
 * длительности, таймстемпы) — они меняются между прогонами той же команды.
 * Цифры-счётчики (число упавших, код возврата, номера строк) остаются
 * значимыми: их изменение — это продвижение, а не шум.
 */
function normalizeResultTail(text: string, tailChars = RESULT_TAIL_CHARS): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b/g, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "ID")
    .replace(/0x[0-9a-f]+/gi, "ID")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/gi, "DATE")
    .replace(/\d+(?:[.,]\d+)?\s*(?:мс|ms|мкм|us|ns|сек|s\b|sec(?:onds)?|min)/gi, "T")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-tailChars)
}

/**
 * Ревью c4 (P0-1): сигнатура результата — хеш нормализованного ХВОСТА вывода:
 * итог и список упавших печатаются в конце, а начало (заголовки, окружение)
 * у повторных прогонов одной команды совпадает и не должно различать сигнатуры.
 */
export function resultSignature(resultText: string): string {
  return createHash("sha1").update(normalizeResultTail(resultText)).digest("hex")
}

/** Похоже ли имя инструмента на правку файлов (между повторами теста — «контекст сменился»). */
const WRITE_CALL_RE = /(^|_)(write|edit|create|move|rename|copy|replace|patch|append|delete|remove|mkdir|touch|apply)(_|$)/i
export function isWriteLikeCall(toolName: string): boolean {
  const bare = toolName.split("__").at(-1) ?? toolName
  return WRITE_CALL_RE.test(bare)
}

export interface LoopGuardDecision {
  /** Сколько раз подряд повторяется срабатывание (для заметок). */
  count: number
  /** Показать подсказку сменить подход. */
  hint: boolean
  /** Остановить ход с endReason "loop-guard" (только после показанной подсказки). */
  stop: boolean
  /** Какая подсказка (текст выбирает вызывающий). */
  reason: "repeat-error" | "identical-result" | "alternation" | null
}

const NO_DECISION: LoopGuardDecision = { count: 0, hint: false, stop: false, reason: null }

export interface LoopGuardCall {
  tool: string
  /** JSON аргументов (строка). */
  args: string
  isError: boolean
  resultText: string
  /** run_command и прочие консольные инструменты: код возврата ≠ 0 / таймаут.
   *  Необязательно: если не задано, определяется по тексту результата
   *  (detectExitFailure) — тот же маркер, что печатает formatCommandResult. */
  exitFailed?: boolean
  /** ТЗ-3 (B5): явный признак записи от вызывающего — развёрнутая классификация
   *  обёрток call_tool/batch_call (isWriteLikeCall над inner-именем).
   *  Если не задано — вычисляется по isWriteLikeCall(call.tool), как раньше. */
  write?: boolean
}

/** Консольные инструменты: ненулевой код возврата/таймаут в тексте результата.
 *  ТЗ-3 (B5): префиксованные имена (hub__run_command, ssh__exec_command)
 *  тоже консольные — сравниваем bare-имя после последнего "__".
 *  c12: регэксп вынесен в classify.ts (SHELL_TOOL_RE) — его использует и
 *  файрвол прямого взаимодействия оркестратора (isConsoleCall). */
const EXIT_FAILED_RE = /\[(?:код возврата (?:[1-9]\d*|сигнал)|ПРЕРВАНО)/
export function detectExitFailure(tool: string, resultText: string): boolean {
  const bare = tool.split("__").at(-1) ?? tool
  return SHELL_TOOL_RE.test(bare) && EXIT_FAILED_RE.test(resultText)
}

/**
 * Учесть очередной вызов инструмента. Чистая функция над состоянием хода.
 *
 * Продвижение (ревью c4, P0-1): тот же вызов (та же сигнатура аргументов)
 * с ДРУГИМ результатом, а между его повторами была правка файлов — модель
 * двигается (набор упавших/код выхода изменился), все серии сбрасываются.
 *
 * Стоп — только если подсказка по этой же сигнатуре уже была показана ранее
 * (hintsSeen), т.е. модель имела шанс сменить подход и не сделала этого.
 */
export function observeCall(state: LoopGuardState, call: LoopGuardCall): LoopGuardDecision {
  const callSig = `${call.tool}::${canonicalArgsHash(call.args)}`
  const resSig = resultSignature(call.resultText)
  const fullSig = `${callSig}::${resSig}`
  // Код возврата ≠ 0 определяется и по тексту результата — вызывающий может
  // не передать exitFailed, а петля «тест-правка-тест» должна ловиться
  // независимо от того, кто заметил маркер.
  const failed = call.isError || call.exitFailed === true || detectExitFailure(call.tool, call.resultText)
  // ТЗ-3 (B5): запись через обёртку call_tool/batch_call видна вызывающему
  // через явное поле write (классификация по развёрнутому вызову).
  const write = call.write ?? isWriteLikeCall(call.tool)

  // Продвижение: предыдущий повтор ЭТОГО вызова дал другой результат, и
  // между повторами (или в самом этом вызове) была правка файлов.
  let prevIdx = -1
  for (let index = state.events.length - 1; index >= 0; index--) {
    if (state.events[index].call === callSig) { prevIdx = index; break }
  }
  const progressed =
    prevIdx >= 0 &&
    state.events[prevIdx].result !== resSig &&
    (write || state.events.slice(prevIdx + 1).some(event => event.write))

  state.events.push({ call: callSig, result: resSig, ok: !failed, write })
  if (state.events.length > MAX_EVENTS) state.events.shift()

  if (progressed) {
    state.errorStreak = null
    state.outcomeStreak = null
    state.identicalStreak = null
    state.callStreak = null
    state.alternationCycles = 0
    state.progressResets += 1
  }

  // Чередование A-B-A-B по хвосту событий. Ревью c4 (P0-1): петля — только
  // если повторяются И ВЫЗОВЫ, И РЕЗУЛЬТАТЫ: чередование «правка → тест»
  // с меняющимися исходами — это работа, а не петля.
  const tail = state.events.slice(-4)
  const tailAlternates =
    tail.length === 4 &&
    tail[0].call === tail[2].call && tail[1].call === tail[3].call && tail[0].call !== tail[1].call &&
    tail[0].result === tail[2].result && tail[1].result === tail[3].result
  state.alternationCycles = tailAlternates ? state.alternationCycles + 1 : 0
  // Каноническая (сортированная) пара: хвост [A,B,A,B] даёт «A|B», а следующий
  // [B,A,B,A] — тоже «A|B»: сигнатура подсказки стабильна между вызовами.
  const altSig = tailAlternates ? `alt:${[tail[0].call, tail[1].call].sort().join("|")}` : null

  let decision: LoopGuardDecision = { ...NO_DECISION, count: 0 }

  if (failed) {
    if (state.errorStreak?.sig === fullSig) state.errorStreak.count += 1
    else state.errorStreak = { sig: fullSig, count: 1 }
    decision = { count: state.errorStreak.count, hint: state.errorStreak.count === 2 && !state.hintsSeen.has(fullSig) && !state.hintsReturned.has(fullSig), stop: state.errorStreak.count >= 3 && state.hintsSeen.has(fullSig), reason: state.errorStreak.count >= 2 ? "repeat-error" : null }
    if (decision.hint) state.hintsReturned.add(fullSig)
  } else {
    state.errorStreak = null
    // ТЗ-c22 (B-12): успешный повтор ТОГО ЖЕ вызова разрывает серию одинаковых
    // исходов — флакающий тест прошёл (test(fail) → test(pass) → test(fail)
    // раньше давал count=2 и ложную подсказку, а третьим — ложный стоп).
    if (state.outcomeStreak?.sig.startsWith(`${callSig}::`)) {
      state.outcomeStreak = null
    }
  }

  // Тот же ИСХОД провала, даже с промежуточными правками/чтениями между
  // повторами: серия ошибок выше сбрасывается любым успешным вызовом, а
  // исход-то не изменился — Hermes сравнивает именно его. Подсказка на 2-м
  // таком повторе, стоп — как обычно, только после показанной подсказки.
  // hintsReturned.has(fullSig): подсказка по этой сигнатуре УЖЕ отдана в
  // текущем запросе — пачке одного ответа достаточно одной подсказки.
  if (failed) {
    if (state.outcomeStreak?.sig === fullSig) state.outcomeStreak.count += 1
    else state.outcomeStreak = { sig: fullSig, count: 1 }
    const outcomeCount = state.outcomeStreak.count
    if (!decision.hint && !decision.stop && outcomeCount >= 2 && !state.hintsReturned.has(fullSig)) {
      decision = { count: outcomeCount, hint: !state.hintsSeen.has(fullSig), stop: outcomeCount >= 3 && state.hintsSeen.has(fullSig), reason: "repeat-error" }
      if (decision.hint) state.hintsReturned.add(fullSig)
    } else if (outcomeCount > decision.count) {
      // подсказку не дублируем, но счётчик серии исхода честнее серии ошибок
      decision = { ...decision, count: outcomeCount }
    }
  }

  // «Тот же вызов → тот же результат» — только для УСПЕШНЫХ вызовов: у провалов
  // строже правило серий ошибок (подсказка на 2-м), и перекрывать его
  // повторной подсказкой identical-result на 3-м не нужно.
  if (state.identicalStreak?.sig === fullSig) state.identicalStreak.count += 1
  else state.identicalStreak = { sig: fullSig, count: 1 }
  if (!failed && !decision.hint && !decision.stop && state.identicalStreak.count >= 3) {
    decision = { count: state.identicalStreak.count, hint: state.identicalStreak.count === 3 && !state.hintsReturned.has(fullSig), stop: state.identicalStreak.count >= 4 && state.hintsSeen.has(fullSig), reason: "identical-result" }
    if (decision.hint) state.hintsReturned.add(fullSig)
  }

  // Тот же вызов с РАЗНЫМИ результатами ПОДРЯД, без чего-либо между ними —
  // «перезапуски в надежде на другой исход»: подсказка с 5-го. Любой
  // промежуточный вызов (правка между повторами теста — нормальный цикл)
  // разрывает серию. Правки с изменившимся исходом уже сбросили её выше.
  // ТЗ-3 (B5): текущее событие уже добавлено в state.events выше —
  // предыдущим является events[length - 2], а не [length - 1] (тот
  // тавтологично совпадал с самим собой и не разрывал серию никогда).
  const previousEvent = state.events.length >= 2 ? state.events[state.events.length - 2] : undefined
  if (state.callStreak?.sig === callSig && previousEvent && previousEvent.call === callSig) state.callStreak.count += 1
  else state.callStreak = { sig: callSig, count: 1 }
  if (!decision.hint && !decision.stop && state.callStreak.count >= 5 && resultsVary(state, callSig)) {
    decision = { count: state.callStreak.count, hint: state.callStreak.count === 5 && !state.hintsReturned.has(`call:${callSig}`), stop: state.callStreak.count >= 6 && state.hintsSeen.has(`call:${callSig}`), reason: "alternation" }
    if (decision.hint) state.hintsReturned.add(`call:${callSig}`)
  }

  // A-B-A-B с повторяющимися результатами: два подтверждённых цикла —
  // подсказка; три и подсказка показана — стоп.
  if (!decision.hint && !decision.stop && state.alternationCycles >= 2 && altSig) {
    decision = { count: state.alternationCycles, hint: state.alternationCycles === 2 && !state.hintsReturned.has(altSig), stop: state.alternationCycles >= 3 && state.hintsSeen.has(altSig), reason: "alternation" }
    if (decision.hint) state.hintsReturned.add(altSig)
  }

  return decision
}

/** Есть ли среди последних событий одного вызова хотя бы два разных результата. */
function resultsVary(state: LoopGuardState, callSig: string): boolean {
  const results = new Set(state.events.filter(e => e.call === callSig).map(e => e.result))
  return results.size >= 2
}

/** Совместимость v1: ошибка инструмента как провальный вызов без аргументов. */
export function observeError(state: LoopGuardState, toolName: string, errorText: string): LoopGuardDecision {
  return observeCall(state, { tool: toolName, args: "", isError: true, resultText: errorText })
}

/** Совместимость v1: успешный вызов сбрасывает серии ошибок (включая исход). */
export function observeSuccess(state: LoopGuardState): void {
  state.errorStreak = null
  state.outcomeStreak = null
}

/** Выбрать текст подсказки по причине. */
export function loopGuardHintText(reason: LoopGuardDecision["reason"]): string {
  if (reason === "identical-result") return LOOP_GUARD_IDENTICAL_HINT
  if (reason === "alternation") return LOOP_GUARD_ALTERNATION_HINT
  return LOOP_GUARD_HINT
}

/**
 * Подсказка про затянувшийся ход: включается, когда ход идёт дольше 2,5×
 * медианы успешных ходов того же класса. Класс здесь — проект (бенч-задачи
 * изолированы по проектам), медиана — по последним успешным ходам класса.
 * ARCH6 §4.5: чистая функция — методику loop-guard проверяет вызывающий
 * (turn-engine: config.runtime.experiments.loopGuard).
 */
export function longTurnHintNeeded(elapsedMs: number, successfulTurnDurationsMs: number[], multiplier = 2.5): boolean {
  if (successfulTurnDurationsMs.length < 3) return false
  const sorted = [...successfulTurnDurationsMs].sort((a, b) => a - b)
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
  return median > 0 && elapsedMs > multiplier * median
}
