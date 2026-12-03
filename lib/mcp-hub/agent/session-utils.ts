
import type { TurnPolicy } from "./core/policy/build"
import { livePolicy } from "./core/policy/live"
import { getChat, getProject } from "./store"
import type { RequestTextPart } from "./request-preview"
import { estimateTextTokens } from "./token-estimate"
import { imageDimsFromBase64, visionTokensFor } from "./image-dims"
import { DELEGATE_TOOL_ALIASES, isDelegationTool } from "./delegation-context"
/* ТЗ-АРХ-1 (§4.1): утилиты и типы оркестратора хода, выделенные из
 * agent/session.ts: чистые предикаты, форматтеры, константы и контракты
 * (EndpointLease, AgentDeps, AgentEvent); session.ts реэкспортирует наружу. */
import type { TurnEndReason } from './turn-budget'
import { isContextOverflow } from './context-overflow'
import { safeParseRecordArgs, delegateRecordHasAppliedEdits } from './core/records'
import { unresolvedToolActions } from './tool-action-journal'
import { classifyWriteCall, type LineDiff } from '@/lib/mcp-hub/delegate/file-edits'
import { ProviderError } from '@/lib/mcp-hub/delegate/llm-client'
import type { ChatMessage, ToolDef } from '@/lib/mcp-hub/protocol'
import { effectiveCalls } from '../effective-calls'
import type { AgentChat, AgentProject } from "./types"
import { MAX_PERSIST_KICKS, MAX_PERSIST_CONSECUTIVE_FAILURES, MAX_PERSIST_STAGNANT_KICKS } from "./core/goal/machine"
import { terminalPersistReason } from "./core/goal/texts"

export * from "./session-types"

/**
 * ТЗ-5 (c13, C12-7): поле хаба в аргументы вызова делегирования — прямого ИЛИ
 * обёрнутого. Диспетчер call_tool исполняет внутренний инструмент с
 * args.arguments, batch_call — с args.calls[].arguments: поле обязано лечь
 * именно туда, иначе внутренний delegate его не увидит.
 */
export function withDelegationField(args: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  const bag = args.arguments
  if (bag && typeof bag === "object" && !Array.isArray(bag)) {
    return { ...args, arguments: { ...(bag as Record<string, unknown>), [field]: value } }
  }
  const calls = args.calls
  if (Array.isArray(calls)) {
    return { ...args, calls: calls.map(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof (entry as Record<string, unknown>).arguments !== "object" || !(entry as Record<string, unknown>).arguments) return entry
      const child = entry as Record<string, unknown>
      return { ...child, arguments: { ...(child.arguments as Record<string, unknown>), [field]: value } }
    }) }
  }
  return { ...args, [field]: value }
}

/**
 * Гонка промиса с abort-сигналом. Обёртка обязательна вокруг ЛЮБОГО await,
 * который не принимает сигнал сам (например, вызов MCP-инструмента): зависший
 * инструмент иначе держит цикл бесконечно, и кнопка «Стоп» не срабатывает —
 * abort() некому услышать (живой случай: cdt__navigate_page при недоступном
 * Chrome). Проигравший промис глотает свой результат/ошибку в фоне.
 */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {})
    return Promise.reject(new Error("прервано пользователем"))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      p.catch(() => {})
      reject(new Error("прервано пользователем"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener("abort", onAbort)
        reject(e)
      },
    )
  })
}

/** Усечение результата инструмента в истории; полный текст уходит в артефакт. */

/**
 * Сколько эндпоинтов агент готов сменить внутри одного хода при сбоях.
 *
 * ПО УМОЛЧАНИЮ БЕЗ ЛИМИТА. Прежний потолок в 3 ронял ход с «не влезает в
 * лимиты», хотя в пуле оставались годные модели, до которых перебор просто не
 * дошёл. Это безопасно от зацикливания: каждый НАСТОЯЩИЙ сбой уводит эндпоинт
 * в откат ротации (lease.failure), так что acquire рано или поздно вернёт null
 * на исчерпанном пуле и ход завершится штатно; вдобавок весь цикл ограничен
 * DEFAULT_AGENT_MAX_ITERATIONS. Переключения по 429 и так не тратят этот лимит.
 *
 * Задать конечный потолок можно env-переменной MAX_ENDPOINT_SWITCHES=<число>.
 * Положительное целое = столько переключений; 0, отрицательное, пустое или
 * нечисловое значение = безлимит.
 */
export const MAX_ENDPOINT_SWITCHES = ((): number => {
  const raw = process.env.MAX_ENDPOINT_SWITCHES?.trim()
  if (!raw) return Number.POSITIVE_INFINITY
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : Number.POSITIVE_INFINITY
})()

/**
 * Сколько раз за ход можно ПОДОЖДАТЬ квотное окно (429), когда весь пул
 * исчерпан и переключаться не на что. Ожидание — не смерть хода: квота
 * восстанавливается за секунды, а падение с сырым 429 бросало работу
 * на полпути (наблюдалось вживую: groq TPM 8000, retry через 18.6с).
 */
export const MAX_RATE_WAITS = 4

/**
 * Провалы вызовов инструментов ПОДРЯД, после которых модель признаётся
 * непригодной для этого хода и принудительно меняется. Не 2 (одиночная
 * опечатка в аргументах с последующей поправкой — норма даже у сильных
 * моделей), но и не больше: третий провал без единого успеха между ними —
 * уже устойчивый паттерн «модель не умеет в инструменты».
 */
export const MAX_CONSEC_TOOL_FAILS = 3

/**
 * Одинаковые текстовые ответы ПОДРЯД в режиме «Добиваться окончания», после
 * которых модель признаётся зациклившейся и принудительно меняется. Отповеди
 * и директивы на неё не действуют — она дословно повторяет одну фразу
 * (наблюдалось вживую: 17 проверок подряд с «Нет, я не могу писать файлы»).
 * Три повтора, а не два: единичный повтор формулировки бывает и у здоровой
 * модели, а третий дословный — уже устойчивый цикл.
 */
export { MAX_SAME_PERSIST_REPLIES } from "./core/policy/table"
// ТЗ-5 (S3 аудита): потолок проверок «без единого рабочего tool-вызова» ВНУТРИ
// одного хода — слабая модель с РАЗНЫМИ отговорками обходила детектор точных
// повторов и крутилась до maxIterations/бюджета. 3 разноцветных отказа подряд —
// эскалация модели, как у одинаковых ответов.
export { MAX_PERSIST_PROBES_WITHOUT_TOOLS } from "./core/policy/table"
// c21 (аудит, B5/P1): ЖЁСТКИЙ потолок ОБЩЕГО числа проверок окончания за один
// ход. samePersistReplies и persistProbesWithoutTools сбрасываются одним
// мелким бесполезным чтением (не правкой) между пробами — без общего лимита
// ход мог выжечь весь maxIterations / turnInputBudget чередой
// «проба → мелкое чтение → текст → проба». Счётчик НЕ сбрасывается при смене
// модели — это бюджет хода, а не модели. 8 (из рекомендации аудита 6–8):
// достаточный запас для честной многошаговой приёмки.
export { MAX_PERSIST_PROBES_PER_TURN } from "./core/policy/table"

/**
 * Режим «Надзиратель»: после скольких вето ПОДРЯД надзиратель перехватывает
 * ход (рабочий цикл переезжает на пул ROUTER до конца хода). Два, а не одно:
 * одна неудача воркера — рабочий момент, серия — воркер не справляется
 * (решение заказчика: «вето + перехват»).
 *
 * ТЗ-АРХ-2 (§3.4.2): константа живёт в core/supervisor-controller.ts —
 * единственный исполнитель (раньше копия расходилась с ядром).
 */
export { SUPERVISOR_TAKEOVER_VETOES } from "./core/supervisor-controller"

/** Потолок одного ожидания квоты: дольше не ждём, чтобы не висеть часами. */
export const MAX_RATE_WAIT_MS = 120_000

/** Квотная ошибка (429 / rate limit)? Такие ретраебельны по определению. */
export function isRateLimitError(err: unknown): boolean {
  if (err instanceof ProviderError) return err.status === 429
  const msg = err instanceof Error ? err.message : String(err)
  return /\b429\b|rate.?limit/i.test(msg)
}

/**
 * Сколько ждать до повтора: retry-after провайдера, либо «try again in N s»
 * из текста ошибки, либо консервативные 20с. Всегда в пределах потолка.
 */
export function rateLimitWaitMs(err: unknown): number {
  let ms: number | null = null
  if (err instanceof ProviderError && err.retryAfterMs != null) ms = err.retryAfterMs
  if (ms == null) {
    const msg = err instanceof Error ? err.message : String(err)
    const m = /try again in\s+([\d.]+)\s*s/i.exec(msg) ?? /retry.{0,10}?([\d.]+)\s*s/i.exec(msg)
    if (m) ms = Math.ceil(Number.parseFloat(m[1]) * 1000)
  }
  if (ms == null || !Number.isFinite(ms) || ms <= 0) ms = 20_000
  // +1с запаса: провайдеры округляют вниз, и повтор ровно в срок ловит 429 снова.
  return ms + 1_000
}

/** Ожидание, прерываемое стоп-кнопкой: спать сквозь abort нельзя. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done)
  })
}

/**
 * c16 (аудит c15, P0-1): transient-сбой хода — повтор без участия человека
 * (429/квота, обрыв сети, 5xx, таймаут, кулдауны). Такие исходы продолжаются
 * ретраем БЕЗ нового PERSIST_KICK в историю чата. Экспорт — для тестов.
 */
export function isTransientPersistError(err: unknown): boolean {
  if (!err) return false
  if (err instanceof ProviderError) return err.status === 429 || err.status >= 500
  if (isRateLimitError(err)) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /fetch failed|network|econnreset|econnrefused|etimedout|epipe|socket hang up|aborted|timeout|таймаут|обрыв|соединени\w*|кулдаун\w*|подождите минуту/i.test(msg) || /\b(?:502|503|504)\b/.test(msg)
}

/**
 * c16 (аудит c15, P0-1/P1-4): терминальный исход — повтор бессмыслен без
 * действия пользователя (выключенные пулы, закреплённая модель без vision/
 * tool calling, 413 после аварийного сжатия, loop-guard, recovery-stuck).
 * Возвращает текст причины для continuation.status = "blocked".
 * Экспорт — для тестов.
 */
export function terminalPersistOutcome(outcome: { error?: unknown; endReason?: TurnEndReason }): string | undefined {
  // Маппинг терминальных endReason — core/goal/texts.ts; здесь остаются только
  // причины ПО ТЕКСТУ ошибки (пулы/ключи/vision), зависящие от формата
  // ошибок хаба.
  const reason = terminalPersistReason(outcome)
  if (reason) return reason
  const err = outcome.error
  if (!err) return undefined
  const msg = err instanceof Error ? err.message : String(err)
  if (/^no-vision$/.test(msg) || /не умеет смотреть картинки/i.test(msg))
    return "Закреплённая модель не умеет смотреть картинки — выберите vision-модель или уберите вложение."
  if (/все пулы выключены/i.test(msg))
    return "Все пулы выключены — работать некому. Включите пул «LLM воркеры» или ROUTER и разрешите продолжение."
  if (/пул .* выключен/i.test(msg)) return msg
  if (/в пуле нет ни одной модели с поддержкой картинок/i.test(msg)) return msg
  if (/не поддерживает вызов инструментов/i.test(msg) || /ни одна модель в пуле не умеет вызывать инструменты/i.test(msg))
    return "Агенту нужна модель с поддержкой tool calling — добавьте её в пул или смените закреплённую модель."
  if (/сейчас недоступна: лимиты/i.test(msg) || /нет доступных LLM-эндпоинтов/i.test(msg))
    return `${msg.slice(0, 200)} — проверьте пулы и ключи, затем разрешите продолжение.`
  if (isContextOverflow(err) && !isTransientPersistError(err))
    return "Запрос не влезает в контекст даже после аварийного сжатия — уменьшите задачу, включите экономию токенов или выберите модель с большим окном."
  return undefined
}

/**
 * «Запрос не влез» — окно модели или минутный лимит токенов (groq отдаёт
 * TPM-переполнение как 413 с «Request too large … Limit N, Requested M»).
 * Такой сбой лечится не сменой ключа, а моделью с бОльшим лимитом или сжатием
 * истории; без распознавания ход падал сырым HTTP 413 в чат (наблюдалось
 * вживую: Limit 6000, Requested 10205).
 */
export function isTooLargeError(message: string): boolean {
  return isContextOverflow(message)
}

/** Фактический размер запроса, названный провайдером («Requested 10205»). */
export function statedRequestedTokens(message: string): number {
  const m = /Requested (\d+)/i.exec(message)
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 && n < 100_000_000 ? n : 0
}

/**
 * Инструмент делегирования в выдаче хаба. Публикуется под ГОЛЫМ именем
 * "delegate" (buildDelegateTools; getExposedTools префикс НЕ навешивает), и
 * модель зовёт его именно так. Исторически здесь сверялось "hub__delegate" —
 * из-за этого argsForCall не доклеивал agent_router/agent_endpoint, подзадача
 * агента-роутера уходила в штатную оркестрацию ROUTER и исполнялась в пуле
 * ROUTER — на модели самого агента, независимо от галочек пула воркеров
 * (наблюдалось вживую). Сверяем ОБА имени на случай смены публикации.
 */

/**
 * Общий лимит текста вложений на одно сообщение. Отдельный файл ограничен
 * MAX_TEXT_CHARS, но десять файлов по лимиту всё равно переполнили бы контекст.
 */

/** Размер файла для заголовка блока в промпте. */
export function formatBytes(bytes: number): string {
  if (!bytes) return "размер неизвестен"
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`
}

/** Остаточные <think>-теги в тексте (llm-client режет основные случаи, это страховка). */
const THINK_TAG_RE = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi

/** Данные журнала прерванных действий для служебного уведомления восстановления. */
export function recoveryContext(chatId: string): string {
  const pending = unresolvedToolActions(chatId)
  // ARCH7 7.6: «отменено пользователем» (Стоп) отличимо от сбоя — исход всё равно сверяется.
  return JSON.stringify({remaining:pending.length, actions:pending.slice(0,3).map(action => ({runId:action.runId,callId:action.callId,name:action.name,args:JSON.stringify(action.args ?? {}).slice(0,8000),argsHash:action.argsHash,...(action.status === "cancelled" ? {cancelledByUser:true} : {})}))})
}

export const NO_WRITE_PROMPT = "Записи файлов в этом ходе нет: файловый сервер не подключён. Не пытайся менять файлы; предложи пользователю подключить файловый сервер."
export const NO_WRITE_WARNING = "В наборе инструментов хода нет инструмента записи файлов: агент сможет только читать. Подключите файловый сервер в настройках проекта."

/**
 * Д7 (P3): подсказка, когда в наборе хода нет инструмента исполнения команд.
 * Формулировки задач long-* требуют «добавь тесты и проверь» — модель без этой
 * подсказки стабильно зовёт несуществующий bash_command и тратит вызовы
 * (в живых прогонах G4/long-2/long-3 — до recovery-цикла). С подсказкой проверка
 * уходит в чтение файлов. Появляется только когда ни одного shell-инструмента
 * в наборе нет; при включённом run_command молчит.
 */
// ARCH7 7.6 (R29): короче — промпт и схемы ядра ≤ 3K токенов.
export const NO_SHELL_PROMPT = "Команд в этом ходе нет (bash/run_command отсутствуют): не вызывай bash_command и подобные. Проверяй работу чтением файлов."

/** Есть ли в наборе хода инструмент исполнения команд (встроенный run_command или shell-инструмент MCP-сервера). */
export function hasShellTool(tools: ReadonlyArray<{ name: string }>): boolean {
  return tools.some((t) => /^(run_command|bash|exec_command|execute_command)$/i.test(t.name.split("__").pop() ?? t.name))
}

/** Есть ли в наборе хода инструмент, способный писать (мета-обёртки batch_call/call_tool не считаются). */
export function hasWriteTool(tools: ReadonlyArray<{ name: string }>): boolean {
  return tools.some((t) => {
    if (/(^|__)(batch_call|call_tool)$/.test(t.name) || /^(notes|tasks|recovery)__/.test(t.name)) return false
    return classifyWriteCall(t.name, {}) !== null
  })
}

// Лимита проверок «всё ли сделано?» нет намеренно: режим «Добиваться
// окончания» давит до честного «yes», а прервать его всегда можно
// стоп-кнопкой или выключением галочки (liveContinuation() перечитывается
// на каждой итерации цикла).

/**
 * Максимум авто-пинков простаивающего чата между сообщениями пользователя.
 * Пинки идут, пока модель не подтвердит «yes»; лимит — предохранитель от
 * вечного цикла, когда модель упорно отписывается без работы и без «yes».
 * c17 (аудит c16, D-03): теперь лимит реально проверяется — раньше константа
 * была мёртвым кодом, и осциллирующие правки файлов (постоянный прогресс)
 * могли молотить ходы бесконечно. Экспорт — для тестов.
 */
/** ARCH6 §3.3: лимиты машины цели — policy/table GOAL_LIMITS; реэкспорт для тестов. */
export { MAX_PERSIST_KICKS, MAX_PERSIST_CONSECUTIVE_FAILURES, MAX_PERSIST_STAGNANT_KICKS }

/**
 * c17 (аудит c16, D-11): общий символьный потолок ТЕКСТОВЫХ вложений одного
 * сообщения (только последнее user-сообщение возит полные файлы в контексте).
 * ~400k символов ≈ 100–160k токенов: умещается в наименьшие окна воркеров
 * вместе с системным промптом и историей. Экспорт — для тестов.
 */
export const MAX_TOTAL_ATTACHMENT_CHARS = 400_000

/* ARCH5 §3.5: определения сессионных инструментов — core/session-tool-defs.ts. */
export {
  TASK_TOOL_DEFS,
  RECOVERY_NOTE_AFTER,
  RECOVERY_STOP_AFTER,
  recoveryRefusalNote,
  parseTasksArg,
  RECOVERY_TOOL,
  ASK_USER_TOOL,
} from "./core/session-tool-defs"

/* ARCH6 §3.3: тексты и предикаты завершения — в core/goal/texts.ts (реэкспорт для тестов). */
export {
  PERSIST_KICK,
  PERSIST_LAZY_YES_REBUKE,
  PERSIST_INCOMPLETE_MARKERS,
  looksIncompletePersistReply,
  UNAPPLIED_EDIT_INSTRUCTION_RE,
  hasUnappliedEditInReply,
  PERSIST_AUTO_ANSWER,
  PERSIST_SCREENSHOT_REBUKE,
} from "./core/goal/texts"

/* ------------------------------------------------------------------------- *
 * ТЗ-c22 (B-11a): правки воркеров через hub__delegate/hub__task_status.
 * У оркестратора ROUTER запись хода имеет fileDiff: undefined — реальный
 * список правок лежит в JSON-тексте result (fileEdits: FileEditReport[]).
 * ТЗ-АРХ-1 (§4.2 DAG): предикаты записей хода — в core/records.ts;
 * реэкспорт сохранён для приёмочных тестов ТЗ-c22.
 * ------------------------------------------------------------------------- */
export { delegateRecordHasAppliedEdits } from "./core/records"

/** Была ли в записи хода фактическая правка файла (самим агентом или
 * делегированным воркером) — общая семантика для B-10 и B-11a.
 * ТЗ-c22: экспортировано для приёмочных тестов. */
export function recordHasFileEdit(r: { name: string; args: string; result: string; isError?: boolean; fileDiff?: string }): boolean {
  if (r.isError) return false
  if ((r.fileDiff ?? "").trim().length > 0) return true
  if (delegateRecordHasAppliedEdits(r)) return true
  return effectiveCalls({ name: r.name, arguments: safeParseRecordArgs(r.args) })
    .some(inner => Boolean(classifyWriteCall(inner.name, inner.arguments)))
}

/** ТЗ-c22 (B-13): вставка служебного user-пина со строгим чередованием
 * ролей. Anthropic Messages API / Mistral / часть OpenAI-совместимых прокси
 * отклоняют два `user` подряд HTTP 400 (roles must alternate) — если
 * последнее видимое сообщение тоже user (iter === 0 или сразу после другого
 * автопина), перед пином кладётся assistant-placeholder. Append-only без
 * мутации исходного user-сообщения — Prompt Cache префикса и sourceId
 * сохранены; economyAutoKick не выдаёт себя за сообщение пользователя. */
export function pushAutoKickUser(messages: ChatMessage[], content: string): void {
  const lastNonState = [...messages].reverse().find(m => !m.economyState)
  // ТЗ-АРХ-1 (§3.2.5, жёсткий инвариант A-09): user/auto-kick не идёт после
  // tool-результата без промежуточного assistant — placeholder кладётся и
  // после user (чередование user→assistant→user, c22 B-13), и после tool
  // (tool→assistant→user). Валидно на Anthropic/OpenAI/Mistral.
  if (lastNonState?.role === "user" || lastNonState?.role === "tool") {
    messages.push({ role: "assistant", economyAutoKick: true, content: "(пустой ответ)" })
  }
  messages.push({ role: "user", economyAutoKick: true, content })
}

/* ТЗ-АРХ-4-АУДИТ (P0-01/P0-04): веб-гейты и тексты завершения вынесены в
 * core/web-gates.ts (бюджет строк R5) — реэкспорт сохраняет импорты. */
export {
  PERSIST_BROWSER_REBUKE,
  PERSIST_CONSOLE_REBUKE,
  PERSIST_CONSOLE_ERRORS_REBUKE,
  PERSIST_BROWSER_UNAVAILABLE_REBUKE,
  PERSIST_PROBE_BROWSER_UNAVAILABLE_SUFFIX,
  PERSIST_UNAPPLIED_CODE_REBUKE,
  PERSIST_FAILED_CHECK_REBUKE,
  consoleResultHasErrors,
  navigationTargetInProject,
  BROWSER_TOOL_PREFIXES,
  hasBrowserTools,
  WEB_FILE_RE,
  isWebWrite,
  fsPathToFileUrl,
  isBrowserNavigateTool,
  isConsoleTool,
  isScreenshotTool,
} from "./core/web-gates"

/**
 * Зачистка артефактов слабых моделей в финальном тексте:
 * - имитация служебного суффикса «[выполнено инструментов: N]» (настоящие
 *   счётчики живут в toolCalls);
 * - покорёженные Harmony-токены («<|channel>thought», «<channel|>»,
 *   «<|channel|>») — строгий парсер каналов их не узнаёт, и мусор утекал
 *   в текст. Режем строки, состоящие ТОЛЬКО из таких обрывков, в любом
 *   месте текста (наблюдалось вживую и в конце, и в середине), а не лишь
 *   в хвосте, как раньше.
 */
export function scrubModelArtifacts(text: string): string {
  return text
    .replace(/\n?\[выполнено инструментов: \d+\]\s*$/u, "")
    .replace(/^[ \t]*(?:<[|]?channel[|]?>?[ \t]*\w*[ \t]*)+$/gimu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Лимит визуальных делегаций (распознаваний скриншотов vision-моделью) за
 * ход: каждый скриншот — +1 LLM-вызов; без потолка цикл проверки мог бы
 * жечь vision-квоту бесконтрольно.
 */
export const MAX_VISION_DELEGATIONS = 8

/** ТЗ-5 (c13, новация 3): максимум строк целевого чтения по кредиту правки. */
export const PATCH_READ_CREDIT_MAX_LINES = 80

/** Предел base64-объёма одного изображения для делегации (~4 МБ бинарных). */
export const MAX_VISION_IMAGE_B64 = 5_600_000

/**
 * Промпт распознавания скриншота — чек-лист верификатора UI, а не «опиши
 * картинку»: описание беднее взгляда, поэтому спрашиваем ровно то, что
 * нужно для вердикта «работает / сломано».
 */
export const VISION_VERIFY_PROMPT =
  "Это скриншот веб-страницы, сделанный при проверке работы проекта. Перечисли: " +
  "(1) какие элементы интерфейса видны (заголовки, кнопки, канвас, формы, игровое поле); " +
  "(2) признаки поломки — пустая/белая страница, сырой HTML/код вместо рендера, наложения элементов, " +
  "обрезанный текст, сообщения об ошибках; " +
  "(3) вывод: похоже ли это на работающее приложение. Отвечай кратко, по пунктам, на русском."

/** ARCH6: isDoneReply — в core/goal/predicates.ts. */

export function splitThinking(text: string): { text: string; thinking: string } {
  let thinking = ""
  const clean = text
    .replace(THINK_TAG_RE, (_m, inner: string) => {
      thinking += (thinking ? "\n\n" : "") + inner.trim()
      return ""
    })
    .trim()
  return { text: clean, thinking }
}

/** LineDiff хоста → человекочитаемый unified-подобный текст для карточек чата. */
export function renderLineDiff(diff: LineDiff): string {
  const lines: string[] = []
  for (const h of diff.hunks) {
    if (h.kind === "insert") lines.push(`@@ строка ${h.line} @@`, `+ ${h.after ?? ""}`)
    else if (h.kind === "delete") lines.push(`@@ строка ${h.line} @@`, `- ${h.before ?? ""}`)
    else lines.push(`@@ строка ${h.line} @@`, `- ${h.before ?? ""}`, `+ ${h.after ?? ""}`)
  }
  if (diff.truncated) lines.push("…[дифф подрезан]")
  return lines.join("\n")
}

/** ТЗ-АРХ-3 (§3.2.2): оценка контекста СЛЕДУЮЩЕГО хода без его запуска —
 * вынесена из session.ts (бюджет строк KPI §3.0). Считает ровно то, что
 * уйдёт провайдеру: та же сборка сообщений и инструменты, что в loop(). */
export function estimateChatContext(
  chatId: string,
  toolsForTurn: (project: AgentProject, policy: TurnPolicy) => ToolDef[],
  buildMessages: (chat: AgentChat, project: AgentProject, policy: TurnPolicy, canDelegate?: boolean, textParts?: Map<number, RequestTextPart[]>, precomputedTools?: ToolDef[]) => ChatMessage[],
): { system: number; delegation: number; history: number; images: number; tools: number; total: number } | null {
  const chat = getChat(chatId)
  if (!chat) return null
  const project = getProject(chat.projectId)
  if (!project) return null
  const policy = livePolicy(chat)
  const tools = toolsForTurn(project, policy)
  const canDelegate = tools.some((t) => DELEGATE_TOOL_ALIASES.has(t.name))
  const messages = buildMessages(chat, project, policy, canDelegate, undefined, tools)
  const systemFull = estimateTextTokens(messages[0]?.content ?? "")
  const noDelegate = buildMessages(chat, project, policy, false, undefined, tools)
  const delegationPrompt = Math.max(0, systemFull - estimateTextTokens(noDelegate[0]?.content ?? ""))
  const history = messages.slice(1).reduce((n, m) => n + estimateTextTokens(m.content), 0)
  const images = messages.reduce((n, m) => n + (m.images?.reduce((k, img) => k + visionTokensFor(imageDimsFromBase64(img.data)), 0) ?? 0), 0)
  const delegateTools = tools.filter((t) => isDelegationTool(t.name))
  const plainTools = tools.filter((t) => !isDelegationTool(t.name))
  const delegation = delegationPrompt + (delegateTools.length ? estimateTextTokens(JSON.stringify(delegateTools)) : 0)
  const toolsTokens = estimateTextTokens(JSON.stringify(plainTools))
  return {
    system: systemFull - delegationPrompt, delegation, history, images, tools: toolsTokens,
    total: systemFull - delegationPrompt + delegation + history + images + toolsTokens,
  }
}
