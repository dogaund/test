/**
 * Единый интерфейс WorkerLLMClient и адаптеры openai/anthropic (§5, §2.1).
 *
 * Оба протокола прячутся за одним интерфейсом: agentic-цикл воркера (worker.ts)
 * не знает, с каким API он говорит. Секрет ключа берётся из env в момент запроса
 * и никогда не логируется.
 */

import type { LLMProvider, ProviderModel, QuotaDimension } from "./types"
import { estimateTextTokens } from "../agent/token-estimate"
import { isContextOverflow } from '../agent/context-overflow'
import { capabilityProfile } from "./capabilities/profile"
import { adaptiveClaude } from "./capabilities/model-policy"
import { isEffortMessage, effortWireMessage, savedEffortChange, supportsMessageEffort, messageEffortEpoch } from './capabilities/anthropic-effort'
import { applyToolSearch, hasToolSearchContent, ToolSearchStreamCapture } from './capabilities/tool-search'
import { attachReasoning, captureReasoning, ReasoningStreamCapture } from "./capabilities/round-trip"
import { normalizeUsage } from "./capabilities/usage-normalizer"
import { anthropicBetas, contextEdits, enforceOnDemandInvariants, hasCompactionSummary, mergeCompactionDelta, stripTaskBudgetRemaining } from "./capabilities/anthropic-betas"
import { prepareCapabilityBody, compatibleFetch, observeCompletion, recordUsageDialect, isOnDemandBetaForced } from "./capabilities/runtime"
import { resolveApiKey } from "./providers-config"
import { llmApiFetch } from "./llm-api-proxy"
import { chatGptAccess } from "./chatgpt-auth"
import { lookupModel, lookupModelOnline, type RegistryHit } from "./models-registry"
import { MODELS_DEV_HOSTS } from "./capabilities/models-dev"
import { supportsReasoningEffort } from "./reasoning-options"
import { isRequestAdmissionError } from "./request-admission"
import { asResponseRecord, messagesFailure, newMessagesDiagnostics, safeProviderMessage, writeMessagesDiagnostics, type MessagesDiagnostics } from "./messages-response"

import { sentContext } from '../agent/context-budget'
import type { ChatMessage, Completion as WorkerCompletion, HeaderLimit, ToolCall, ToolDef } from "../protocol"
/** ARCH7 §2.5: протокольные типы живут в lib/mcp-hub/protocol; реэкспорт для прежних импортёров. */
export type { ChatMessage, ChatRole, CompletionTiming, HeaderLimit, ToolCall, ToolDef, WorkerCompletion } from "../protocol"

/** Результат probe: доступность + «холодный» замер скорости (§1.5). */
export interface ProbeResult {
  ttftMs: number | null
  genMs: number | null
  outputTokens: number
  /** Лимиты из заголовков x-ratelimit-* ответа пробы (§2.5/§2.6). */
  rateLimits?: Partial<Record<QuotaDimension, HeaderLimit>>
}

export interface CompleteOptions {
  ephemeralState?: string
  contextPolicy?: import('../agent/context-policy').ContextPolicyResult
  compactionInstructions?: string
  contextBudget?: import('../agent/context-budget').BudgetSnapshot
  compaction?: boolean
  allowedToolNames?: string[]
  cacheKey?: string
  onRequestBody?: (body: unknown) => void
  /**
   * ТЗ V39-09: допуск КАЖДОЙ фактической сетевой попытки (первой и повторов
   * адаптера) по сериализованному телу. Бросает RequestAdmissionError — тело
   * не отправляется. Вызывается ДО onRequestBody (журнал «отправлено» не
   * получает недопущенное тело).
   */
  admitAttempt?: (body: Record<string, unknown>, info: import("./request-admission").AttemptInfo) => void
  onTextDelta?: (text: string) => void
  /** Ответ принят (заголовки получены; у Anthropic сразу идёт message_start): с этого момента кэш префикса уже записывается. */
  onFirstEvent?: () => void
  messages: ChatMessage[]
  /** Передаётся в нативном режиме tool-calling; в json-prompt режиме пусто. */
  tools?: ToolDef[]
  signal?: AbortSignal
  maxOutputTokens?: number
  /** Per-request override; leaves provider/model defaults untouched. */
  reasoningEffort?: string | number
  /**
   * Д29: таймаут именно этого запроса, выведенный из выученной скорости
   * эндпоинта (см. deriveRequestTimeoutMs). Без него берётся настроенный
   * `provider.limits.requestTimeoutMs`.
   */
  timeoutMs?: number
}

export interface WorkerLLMClient {
  readonly provider: LLMProvider
  /** Pure serialization: no credentials, network, quota reservation or probes. */
  previewBody?(opts: CompleteOptions): Record<string, unknown>
  complete(opts: CompleteOptions): Promise<WorkerCompletion>
  compact?(opts: CompleteOptions): Promise<WorkerCompletion>
  countTokens?(opts: CompleteOptions): Promise<number>
  /**
   * Health-probe (§1.5): короткий РЕАЛЬНЫЙ completion (32–64 токена) в
   * streaming-режиме — проверяет доступность/ключ и даёт «холодный» замер TPS.
   * `prompt` — настраиваемый тестовый промпт активных проб (§пробы 4.5,
   * дефолт — короткое приветствие). Бросает при ошибке подключения/ключа.
   */
  probe(signal?: AbortSignal, prompt?: string): Promise<ProbeResult>
}

/**
 * Потолок токенов «холодного» probe-замера (§1.5): короткий реальный completion.
 *
 * Экспортируется, потому что планировщик проб обязан резервировать квоту ИМЕННО
 * на этот бюджет (Д30). Пока он был приватным, гейт расхода считал резерв по
 * `maxOutputTokens` модели и навсегда блокировал пробу по tpm.
 */
export const PROBE_MAX_TOKENS = 48

/** Число токенов на выходе, если провайдер не прислал usage в стриме (~4 симв/токен). */
/**
 * Д27: время генерации, сообщённое провайдером (`usage.completion_time`), в мс.
 * Значение приходит в СЕКУНДАХ и может быть мусорным (0, отрицательным, NaN) —
 * такие отбрасываем, чтобы не подменить рабочий клиентский замер нулём и не
 * получить деление на ноль в расчёте TPS.
 */
function pickServerGenMs(completionTimeSec: number | undefined): number | null {
  if (typeof completionTimeSec !== "number" || !Number.isFinite(completionTimeSec) || completionTimeSec <= 0) return null
  return Math.max(1, Math.round(completionTimeSec * 1000))
}

function estimateOutputTokens(text: string, toolCalls: ToolCall[]): number {
  let tokens = estimateTextTokens(text)
  for (const tc of toolCalls) tokens += estimateTextTokens(tc.name) + estimateTextTokens(JSON.stringify(tc.arguments ?? {}))
  return Math.max(1, tokens)
}

/**
 * Собирает кадры SSE, объединяя несколько строк data по правилам протокола.
 * Учитывает CRLF/LF, фрагменты UTF-8 и последний кадр без завершающей строки.
 */
async function* sseFrames(res: Response): AsyncGenerator<{event: string; data: string}> {
  if (!res.body) return
  const reader = res.body.getReader(), decoder = new TextDecoder()
  let buffer = "", event = "message", lines: string[] = [], size = 0, completed = false
  const line = (value: string) => {
    if (value.startsWith("event:")) event = value.slice(6).trim()
    if (value.startsWith("data:")) { const data=value.slice(5).replace(/^ /, ""); lines.push(data); size+=data.length }
    if (size > 8 * 1024 ** 2) throw Error("Слишком большой кадр SSE от провайдера")
  }
  try {
    for (;;) {
      const next = await reader.read()
      buffer += next.done ? decoder.decode() : decoder.decode(next.value, {stream:true})
      if (buffer.length + size > 8 * 1024 ** 2) throw Error("Слишком большой кадр SSE от провайдера")
      let index: number
      while ((index=buffer.indexOf("\n")) !== -1) {
        const value=buffer.slice(0,index).replace(/\r$/, ""); buffer=buffer.slice(index+1)
        if (value === "") {
          if (lines.length) yield {event,data:lines.join("\n")}
          event="message";lines=[];size=0
        } else line(value)
      }
      if (next.done) { completed=true;break }
    }
    if (buffer) line(buffer.replace(/\r$/, ""))
    if (lines.length) yield {event,data:lines.join("\n")}
  } finally {
    if (!completed) await reader.cancel().catch(()=>{})
    reader.releaseLock()
  }
}
async function* sseData(res: Response): AsyncGenerator<string> {
  for await (const frame of sseFrames(res)) {
    if(frame.data.trim()==="[DONE]")return
    yield frame.data
  }
}

/** Ответ пришёл как SSE-стрим (а не цельный JSON)? */
function isEventStream(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
}

/**
 * К2 шаг 1: семантический вид ошибки провайдера поверх HTTP-статуса.
 *
 * `context-overflow` — 400 «промпт не влез в окно». Без этого маркера такая
 * ошибка попадала в ветку «прочие 4xx — проброс» матрицы ретраев и валила
 * задачу без единой попытки восстановления: главный разрыв с требованием
 * «работа продолжается».
 *
 * `tools-unsupported` — 400 «эта модель не умеет tool calling». Воркер ВСЕГДА
 * отправляет инструменты, поэтому такая модель непригодна как воркер вообще, а
 * не только для конкретной задачи. Без отдельного маркера ошибка попадала в ту
 * же ветку «прочие 4xx — проброс» и убивала задачу целиком, хотя в пуле рядом
 * стояли модели с поддержкой инструментов: одна неподходящая модель в конфиге
 * заваливала любую делегацию, которой она досталась при выборе.
 *
 * `empty-response` — HTTP 200, но в ответе НИ текста, ни вызовов инструментов.
 * Найдено разбором живого прогона deepseek-v4-pro (задача dt_ef3c571d): провайдер
 * отдавал пустое тело за ~190 мс — слишком быстро для генерации. Воркер трактовал
 * пустоту как «модель написала невалидный JSON», девять раз пере-спрашивал её без
 * паузы и заканчивал вердиктом «верификация не пройдена». Вердикт клеветал на
 * модель: при прямом вызове она отвечает корректным JSON. Это сбой на стороне
 * провайдера, поэтому вид несёт статус 5xx и уходит в лестницу «ротация пары →
 * повтор → failover», а не в ре-промпт.
 */
export type ProviderErrorKind = "generic" | "context-overflow" | "tools-unsupported" | "empty-response"

/**
 * Д70: маркеры КВОТЫ (лимит тарифа), а не окна модели. Проверяются между
 * сильными и слабыми оконными маркерами.
 *
 * Замерено: 4 из 4 квотных тел уходили в диагноз «Контекст не вмещается»,
 * потому что слабые обороты ниже совпадают и с текстами про квоту:
 *   413 «Request exceeds the token quota for this minute (TPM): Limit 6000»
 *   413 «Too many input tokens for tokens per minute (TPM) quota»
 *   413 «… on tokens per day (TPD) … Please reduce the length of your request»
 * Диагноз уводил в противоположное лечение: сжать историю и искать окно больше,
 * тогда как окно тут ни при чём — надо ждать обновления квоты либо снижать
 * резерв на выход.
 */
const QUOTA_MARKERS_RE =
  /\b(TPM|TPD|TPH|TPW|RPM|RPD|RPH|RPW)\b|tokens? per (minute|day|hour|week|second)|requests? per (minute|day|hour|week|second)|quota|rate.?limit/i

/**
 * СЛАБЫЕ маркеры окна: те же слова употребляются и в сообщениях про квоту
 * («too many tokens», «reduce the length»), поэтому применяются только после
 * того, как квотные маркеры не совпали.
 * Сюда же Gemini-стиль: `INVALID_ARGUMENT` с упоминанием токенов.
 */
const CONTEXT_OVERFLOW_RE =
  /too (many|large|long) (input )?tokens|reduce the length|exceeds? the (maximum )?(context|token)/i

/** Gemini/Vertex отдают переполнение как INVALID_ARGUMENT с упоминанием токенов. */
const INVALID_ARGUMENT_TOKENS_RE = /INVALID_ARGUMENT/i

/**
 * Маркеры «модель не умеет инструменты» в теле 400.
 * Groq: «`tool calling` is not supported with this model»; другие провайдеры
 * пишут про function calling / tools в том же ключе.
 * NVIDIA NIM формулирует иначе — «Tool use has not been enabled, because it is
 * unsupported by <model>» (живой отказ llama-3.1-nemoguard-8b-content-safety):
 * ни «tool calling», ни «does not support» в теле нет, и без отдельной
 * альтернативы ошибка уходила в «прочие 4xx» и валила задачу целиком.
 */
const TOOLS_UNSUPPORTED_RE =
  /(tool|function).?call(ing)?\b[^.]{0,40}(is )?not supported|does ?n[o']t support (tool|function)|unsupported.{0,20}(tool|function).?call|tools are not supported|tool use\b[^.]{0,60}(unsupported|not (been )?enabled)/i

/**
 * Д76: сервер УМЕЕТ инструменты, но не сконфигурирован их обслуживать.
 *
 * vLLM за многими OpenAI-совместимыми эндпоинтами при tool-запросе без флагов
 * запуска отдаёт 400: «auto tool choice requires --enable-auto-tool-choice and
 * --tool-call-parser to be set». Замерено в живой телеметрии: 6 таких отказов на
 * двух эндпоинтах (vl-8b ×4, riva ×2). Формально это НЕ «модель не умеет tools»
 * (та же модель у другого провайдера отвечает с инструментами корректно), а
 * недонастройка КОНКРЕТНОГО сервера. Но операционно исход тот же: этот эндпоинт
 * tool-запрос не обслужит никогда, пока провайдер не поправит запуск.
 *
 * Поэтому классифицируем как "tools-unsupported" и лечим тем же путём —
 * markModelToolsUnsupported помечает пару provider+model (а НЕ имя модели
 * глобально), так что связка с другим провайдером остаётся в ротации. Иначе те же
 * 6 отказов повторялись бы на каждой новой задаче до срабатывания брейкера.
 *
 * Маркеры уникальны (литерал флага и оборот «auto tool choice requires»
 * в текстах про квоту/окно не встречаются), ложных срабатываний не дают.
 */
const TOOL_CHOICE_MISCONFIG_RE = /--enable-auto-tool-choice|auto tool choice requires/i

/**
 * Д76: ИСТИННЫЙ предел окна, названный самим провайдером в теле 400.
 *
 * Повод — nvidia/llama-3.1-nemotron-nano-vl-8b-v1. В снимке models.dev у неё
 * context 32768, а живой эндпоинт держит 16384, и в теле ошибки это сказано
 * прямым текстом:
 *   «This model's maximum context length is 16384 tokens. However, you requested
 *    16991 tokens (607 in the messages, 16384 in the completion)»
 * Арифметика сходится до токена: зажим Д52 считает бронь от ОБЪЯВЛЕННОГО окна,
 * поэтому просил min(16384, floor(32768 × 0.95) − 607 − 512) = 16384 — ровно всё
 * окно модели целиком, и запрос был обречён при любом непустом промпте.
 *
 * Лестница К2 при этом лечила не ту болезнь: сжимала историю (бесполезно —
 * переполнял сам max_tokens, а не сообщения) и переключалась на СТРОГО бóльшее
 * окно, то есть в противоположную сторону. Провайдер всё это время говорил
 * правду в теле ответа — её и достаём, чтобы хаб выучил лимит вместо повторения
 * ошибки на каждой новой задаче.
 *
 * null — тело лимита не называет; тогда лестница работает как раньше.
 */
const CONTEXT_LIMIT_RES: RegExp[] = [
  // vLLM / NVIDIA / OpenAI-совместимые: «maximum context length is 16384 tokens».
  /maximum context length is (\d+)/i,
  // Тот же смысл в скобках: «maximum context length (8192)».
  /maximum context length \((\d+)\)/i,
  // Anthropic: «prompt is too long: 200001 tokens > 200000 maximum».
  /prompt is too long:\s*\d+\s*tokens?\s*>\s*(\d+)/i,
  // Часть совместимых прокси: «context window of only 4096 tokens».
  /context (?:window|length) of only (\d+)/i,
]

/**
 * Достаёт из тела ошибки реальный предел окна. Вызывается только там, где
 * classifyErrorKind уже дал "context-overflow", поэтому квотные тела (Д70) сюда
 * не доходят и «Limit 6000» из TPM-сообщения не может быть принят за окно.
 */
export function parseContextLimit(body: string): number | null {
  for (const re of CONTEXT_LIMIT_RES) {
    const m = re.exec(body)
    if (!m) continue
    const n = Number(m[1])
    // Reject numeric corruption, not legitimate provider-reported window sizes.
    if (Number.isSafeInteger(n) && n > 0) return Math.floor(n)
  }
  return null
}

/**
 * Классифицирует тело ответа-ошибки. Только 400-е (и 413 Payload Too Large)
 * могут быть переполнением контекста: 429 — это квота, а не окно.
 */
export function classifyErrorKind(status: number, body: string): ProviderErrorKind {
  if (status !== 400 && status !== 413) return "generic"
  // Проверяем ДО переполнения: тело вида «tool calling is not supported» не
  // содержит маркеров окна, но порядок фиксируем явно, чтобы будущее расширение
  // CONTEXT_OVERFLOW_RE не перехватило capability-ошибку и не увело её в
  // бессмысленную лестницу сжатия истории.
  if (TOOLS_UNSUPPORTED_RE.test(body) || TOOL_CHOICE_MISCONFIG_RE.test(body)) return "tools-unsupported"
  // Однозначные оборо́ты про окно модели — раньше квотных: тело вида «maximum
  // context length is 8192 tokens» остаётся контекстным, даже если рядом
  // упомянут лимит тарифа.
  if (isContextOverflow({status,body})) return "context-overflow"
  // Д70: квота — НЕ окно. Дальше идут слабые маркеры, которые совпадают и с
  // текстами про TPM/TPD, поэтому квотные тела отсекаем здесь. "generic"
  // уводит 413/429 в ветку смены провайдера и ожидания, а не в лестницу
  // сжатия истории и поиска бо́льшего окна.
  if (QUOTA_MARKERS_RE.test(body)) return "generic"
  if (CONTEXT_OVERFLOW_RE.test(body)) return "context-overflow"
  if (INVALID_ARGUMENT_TOKENS_RE.test(body) && /token/i.test(body)) return "context-overflow"
  return "generic"
}

/** Ошибка провайдера с кодом HTTP-статуса и (опц.) retry-after для backoff (§9). */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
    /**
     * Лимиты из заголовков x-ratelimit-* ответа-ошибки (§2.5 п.3 TZ-quota):
     * у 429 с заголовками размерность берётся из семейства, где remaining == 0,
     * а лимиты записываются в профиль пары (source="headers").
     */
    readonly rateLimits?: Partial<Record<QuotaDimension, HeaderLimit>>,
    /** К2: семантический вид ошибки (переполнение контекста и т.п.). */
    readonly kind: ProviderErrorKind = "generic",
    /**
     * Д76: истинный предел окна, названный провайдером в теле 400 (или null).
     * Несём его до лестницы К2, чтобы она исправила потолок, а не сжимала
     * историю и не искала окно больше: при завышенном паспорте оба лечения
     * бесполезны, а второе ведёт в противоположную сторону.
     */
    readonly contextLimitTokens: number | null = null,
    readonly responseDetails?: { httpStatus: number; providerCode?: string; diagnosticId: string; requestId?: string },
  ) {
    super(message)
    this.name = "ProviderError"
  }
}

/** Local admission failure is not an observed provider failure. */
export class LocalQuotaWaitError extends ProviderError {
  constructor(message: string, status: number, retryAfterMs: number | null, readonly scope: "endpoint" | "provider" = "endpoint") {
    super(message, status, retryAfterMs)
  }
}

function parseRetryAfter(headers: Headers): number | null {
  const raw = headers.get("retry-after")
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(raw)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

// ---------------------------------------------------------------------------
// Парсер заголовков x-ratelimit-* (§2.5 TZ-quota-profiles): точный источник
// лимитов без «холодного старта» — лимит известен с первого ответа.
// ---------------------------------------------------------------------------

/**
 * Парсит длительность/сброс окна лимита в МИЛЛИСЕКУНДЫ до сброса. Понимает
 * четыре формата (§2.5): длительность с суффиксами (`6m59s`, `1s`, `500ms`,
 * `2h`), epoch ms (> 10^10), epoch s (> 10^5), относительные секунды (иначе),
 * а также ISO-дату. Возвращает null для нераспознаваемых значений.
 */
function parseResetMs(raw: string | null | undefined, now = Date.now()): number | null {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  // Длительность с буквенными суффиксами: 6m59s / 1s / 500ms / 2h30m / 1d.
  if (/^[0-9]+(?:\.[0-9]+)?(?:ms|s|m|h|d)/i.test(s) && /[a-z]/i.test(s)) {
    const dur = parseDurationMs(s)
    return dur == null ? null : Math.max(0, dur)
  }
  const n = Number(s)
  if (Number.isFinite(n)) {
    if (n > 1e10) return Math.max(0, n - now) // epoch ms
    if (n > 1e5) return Math.max(0, n * 1000 - now) // epoch s
    return Math.max(0, n * 1000) // относительные секунды (RFC ratelimit-reset)
  }
  const date = Date.parse(s) // ISO-дата (Anthropic)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

/** Суммирует токены длительности (`6m59s`, `500ms`, `2h`) в миллисекунды. */
function parseDurationMs(s: string): number | null {
  const re = /([0-9]+(?:\.[0-9]+)?)(ms|s|m|h|d)/gi
  let total = 0
  let matched = false
  let m: RegExpExecArray | null
  while ((m = re.exec(s)) !== null) {
    matched = true
    const v = Number(m[1])
    switch (m[2].toLowerCase()) {
      case "ms": total += v; break
      case "s": total += v * 1000; break
      case "m": total += v * 60_000; break
      case "h": total += v * 3_600_000; break
      case "d": total += v * 86_400_000; break
    }
  }
  return matched ? total : null
}

/** Порог короткого (минутного) окна лимита, мс (§2.5): reset ≤ 90 с → rpm/tpm. */
const MINUTE_WINDOW_MS = 90_000

/** Известные периоды окон квот, мс. */
const KNOWN_WINDOWS_MS = [60_000, 3_600_000, 86_400_000, 604_800_000] as const

/**
 * Д39, барьер 1: доля ведра, после которой вывод периода из арифметики долива
 * считается ненадёжным.
 *
 * `full = limit × reset / consumed` тем точнее, чем меньше израсходовано: при
 * `consumed → limit` дробь вырождается в `full → reset`, и период стягивается к
 * величине reset, то есть к минуте. Прогон формулы на живых заголовках groq
 * (limit=1000 — СУТОЧНЫЙ лимит при reset=86.4 с):
 *
 *   remaining=999 → 86400 s → rpd (верно)
 *   remaining=900 →   864 s → rph
 *   remaining= 10 →    87 s → rpm
 *   remaining=  0 →    86 s → rpm  ← ровно состояние ответа 429
 *
 * Ошибка возникает именно тогда, когда лимит и наблюдается. Порог 0.8 отсекает
 * хвост, где расхождение выходит за допуск ×1.5: на потраченных 80 % оценка
 * занижена в 5 раз.
 */
const BUCKET_TRUST_MAX_SPENT = 0.8

/**
 * Д33: вычисляет ПЕРИОД окна лимита из арифметики «протекающего ведра».
 *
 * OpenAI/Groq/Mistral присылают в `reset` не время до конца окна, а время долива
 * ИЗРАСХОДОВАННОЙ части. Значит период выводится точно:
 *   период = limit × reset / (limit − remaining)
 *
 * Это заменяет прежнюю догадку «reset ≤ 90 с → минута», которая давала неверный
 * ответ на почти полном ведре. Реальный пример: Groq на llama-3.3-70b отдаёт
 * limit-requests=1000 при reset-requests=86.4 с — это СУТОЧНЫЙ лимит (1000 × 86.4 с
 * = ровно 24 ч), но 86.4 с чуть меньше порога 90 с, поэтому он записывался как
 * rpm=1000 при настоящих 30 запросах/мин. Хуже того, знак порога зависел от
 * степени опустошения ведра, и одна и та же величина попадала то в rpm, то в rpd
 * (в живом профиле лежали ОБА значения 1000 одновременно).
 *
 * Возвращает null, если данных для вывода нет или результат не похож ни на одно
 * известное окно — тогда вызывающий остаётся на прежней эвристике.
 */
function inferWindowMs(limit: number, remaining: number | undefined, resetMs: number | null): number | null {
  if (remaining === undefined || resetMs == null || resetMs <= 0) return null
  const consumed = limit - remaining
  if (!(consumed > 0) || !(limit > 0)) return null
  // Д39, барьер 1: на почти пустом ведре арифметика долива вырождается
  // (`full → reset`) и притягивает любое окно к минуте. Молчим, а не угадываем:
  // вызывающий сохранит уже выученное значение вместо того, чтобы испортить его.
  if (consumed > limit * BUCKET_TRUST_MAX_SPENT) return null
  const full = (limit * resetMs) / consumed
  // Ближайшее окно в логарифмической шкале. Допуск узкий (в 1.5 раза) намеренно:
  // у провайдеров с семантикой долива значения совпадают с точностью до
  // округления, а широкий допуск опасен. С запасом в 3 раза «иллюстративные»
  // значения из доков Groq (18000 токенов при reset 7.66 с → 12.8 ч) притягивались
  // к суткам, хотя это минутный TPM. Ошибка в сторону суток дороже всего: она
  // приводит к удержанию ключа до конца дня. Не уверены — возвращаем null и
  // остаёмся на прежней пороговой эвристике, которая склоняется к минуте.
  // Окна перебираются по возрастанию, поэтому при равной ошибке выигрывает
  // более короткое (более строгое) окно.
  let best: number | null = null
  let bestErr = Number.POSITIVE_INFINITY
  for (const w of KNOWN_WINDOWS_MS) {
    const err = Math.abs(Math.log(full / w))
    if (err < bestErr) {
      bestErr = err
      best = w
    }
  }
  return bestErr <= Math.log(1.5) ? best : null
}

/** undefined вместо пустой карты лимитов (чтобы поле rateLimits не засорялось `{}`). */
function nonEmpty(
  m: Partial<Record<QuotaDimension, HeaderLimit>>,
): Partial<Record<QuotaDimension, HeaderLimit>> | undefined {
  return Object.keys(m).length > 0 ? m : undefined
}

/**
 * Снимает лимиты из заголовков ответа (§2.5). Распознаёт семейства OpenAI/Groq/
 * Mistral (`x-ratelimit-limit-requests`/`-tokens` + reset), RFC-draft
 * (`ratelimit-limit`/`-remaining`/`-reset`) и Anthropic (`anthropic-ratelimit-*`).
 * Размерность минутная (rpm/tpm) при reset ≤ 90 с ИЛИ отсутствии reset (Н6),
 * календарная (rpd/tokens-day) — только при явном reset > 90 с
 * (выбор недели делается вызывающим по настройке окна §2.4).
 * Нераспознанные/кривые значения молча игнорируются.
 */
export function parseRateLimitHeaders(
  headers: Headers,
  now = Date.now(),
): Partial<Record<QuotaDimension, HeaderLimit>> {
  const out: Partial<Record<QuotaDimension, HeaderLimit>> = {}
  const num = (v: string | null): number | undefined => {
    if (v == null) return undefined
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const assign = (
    short: QuotaDimension,
    long: QuotaDimension,
    limit: number,
    remaining: number | undefined,
    resetMs: number | null,
    /**
     * Д33: карта период→размерность. Передаётся только для семейств, где `reset`
     * означает долив израсходованного (x-ratelimit-* у OpenAI/Groq/Mistral) —
     * там период вычисляется точно. Для Anthropic и RFC-draft `reset` означает
     * время до конца окна, арифметика долива к ним неприменима, и мы остаёмся
     * на пороговой эвристике.
     */
    byWindow?: Partial<Record<number, QuotaDimension>>,
  ) => {
    const inferred = byWindow ? inferWindowMs(limit, remaining, resetMs) : null
    /*
     * Д39, барьер 1 (продолжение): для семейства с семантикой долива недоверие к
     * ведру должно глушить и ПОРОГОВЫЙ откат, а не только арифметику.
     *
     * Иначе барьер бесполезен: у groq reset суточного лимита равен 86.4 с — это
     * меньше порога MINUTE_WINDOW_MS, поэтому откат выдаёт ровно то же неверное
     * `rpm`, от которого мы отказались. Молчание здесь означает «размерность
     * неизвестна»: наблюдение отбрасывается целиком, профиль остаётся на уже
     * выученном значении.
     */
    if (inferred == null && byWindow !== undefined && remaining !== undefined && limit > 0 && limit - remaining > limit * BUCKET_TRUST_MAX_SPENT) {
      return
    }
    // Н6: без reset-заголовка размерность считаем МИНУТНОЙ (консервативно по
    // времени удержания: ошибка «день вместо минуты» стоит суток простоя ключа,
    // ошибка «минута вместо дня» — нескольких 429, которые быстро до-обучат
    // профиль через EWMA и Retry-After). Календарная — только при явном reset > 90 с.
    const dim =
      (inferred != null ? byWindow?.[inferred] : undefined) ??
      (resetMs == null || resetMs <= MINUTE_WINDOW_MS ? short : long)
    out[dim] = { limit, remaining, resetMs: resetMs ?? undefined }
  }

  // Д33: период → размерность для семейства x-ratelimit-*.
  const REQ_BY_WINDOW: Partial<Record<number, QuotaDimension>> = {
    1_000: "rps",
    60_000: "rpm",
    3_600_000: "rph",
    86_400_000: "rpd",
    604_800_000: "rpw",
  }
  // Д33: к ТОКЕНОВЫМ размерностям арифметику долива намеренно НЕ применяем.
  //
  // Дефект жил только в запросах: у Groq `x-ratelimit-limit-requests` — суточный
  // лимит, замаскированный reset-ом в 86.4 с. Токеновый reset у Groq короткий
  // (0.5–16 с), и пороговая эвристика уже даёт верный `tpm` для всех пяти моделей.
  //
  // Зато цена ошибки здесь максимальна: на почти полном ведре (потрачено 1000 из
  // 1e6 при reset 6m59s) арифметика выводит ~5 суток и притягивает лимит к НЕДЕЛЕ,
  // после чего ключ удерживается 7 суток вместо одних. Правим ровно то, что
  // доказано сломано, и не трогаем то, что работает.

  // --- OpenAI / Groq / Mistral: requests ---
  const reqLimit = num(headers.get("x-ratelimit-limit-requests"))
  if (reqLimit !== undefined) {
    assign("rpm", "rpd", reqLimit, num(headers.get("x-ratelimit-remaining-requests")), parseResetMs(headers.get("x-ratelimit-reset-requests"), now), REQ_BY_WINDOW)
  }
  // --- OpenAI / Groq / Mistral: tokens ---
  const tokLimit = num(headers.get("x-ratelimit-limit-tokens"))
  if (tokLimit !== undefined) {
    assign("tpm", "tokens-day", tokLimit, num(headers.get("x-ratelimit-remaining-tokens")), parseResetMs(headers.get("x-ratelimit-reset-tokens"), now))
  }
  // --- Anthropic ---
  const aReq = num(headers.get("anthropic-ratelimit-requests-limit"))
  if (aReq !== undefined) {
    assign("rpm", "rpd", aReq, num(headers.get("anthropic-ratelimit-requests-remaining")), parseResetMs(headers.get("anthropic-ratelimit-requests-reset"), now))
  }
  const aTok = num(headers.get("anthropic-ratelimit-tokens-limit"))
  if (aTok !== undefined) {
    assign("tpm", "tokens-day", aTok, num(headers.get("anthropic-ratelimit-tokens-remaining")), parseResetMs(headers.get("anthropic-ratelimit-tokens-reset"), now))
  }
  // --- RFC-draft (generic): единственная размерность, тип — по величине reset ---
  const rfcLimit = num(headers.get("ratelimit-limit"))
  if (rfcLimit !== undefined && reqLimit === undefined && tokLimit === undefined) {
    const resetMs = parseResetMs(headers.get("ratelimit-reset"), now)
    // Без явного признака запрос/токен трактуем как запросы (самый частый RFC-кейс).
    assign("rpm", "rpd", rfcLimit, num(headers.get("ratelimit-remaining")), resetMs)
  }
  return out
}

/**
 * Н7 (TZ-rotation-audit): разбор квоты Gemini-стиля из JSON-ТЕЛА ответа 429.
 * Google AI Studio (типичный источник лимитов «RPM 1/1000, RPD 13/250») НЕ
 * отдаёт x-ratelimit-заголовки — квота приходит в теле:
 *   error.details[] с @type QuotaFailure → violations[].quotaMetric/quotaValue,
 *   error.details[] с @type RetryInfo    → retryDelay ("17s").
 * Возвращает лимиты по размерностям (source="headers"-приоритет у ротатора) и
 * retryAfterMs из RetryInfo. Нераспознанное молча игнорируется.
 */
export function parseQuotaErrorBody(
  body: string | null | undefined,
): { limits: Partial<Record<QuotaDimension, HeaderLimit>>; retryAfterMs: number | null } {
  const limits: Partial<Record<QuotaDimension, HeaderLimit>> = {}
  let retryAfterMs: number | null = null
  if (!body) return { limits, retryAfterMs }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { limits, retryAfterMs }
  }
  // Д58: текстовый формат Groq/OpenAI-совместимых — лимит назван ПРЯМО в
  // error.message, структурных details нет:
  //   413 «… on tokens per minute (TPM): Limit 6000, Requested 8645»
  //   429 «… on tokens per day (TPD): Limit 200000, Used 166380, Requested 2000»
  // Без этого разбора лимит не выучивался НИКОГДА: обучение шло только по 429
  // (EWMA по факту потребления), а TPM-переполнение Groq отдаёт как 413, для
  // которого ротация делала failover без записи лимита. Итог — каждая модель
  // groq вечно повторяла заведомо обречённый запрос с полным резервом вывода.
  // Названный лимит точен, поэтому идёт как авторитетный (наравне с заголовками).
  const message = String(((parsed as { error?: { message?: unknown } })?.error?.message) ?? "")
  const stated = message.match(
    /on (?:tokens|requests) per (?:minute|day|hour|week) \((TPM|RPM|TPD|RPD|RPH|RPW|TPW)\)\s*:\s*Limit\s+([\d_]+)(?:,\s*Used\s+([\d_]+))?/i,
  )
  if (stated) {
    const dim = STATED_CODE_TO_DIM[stated[1].toUpperCase()]
    const limit = Number(stated[2].replace(/_/g, ""))
    const used = stated[3] === undefined ? undefined : Number(stated[3].replace(/_/g, ""))
    if (dim && Number.isFinite(limit) && limit > 0) {
      // remaining выставляем ТОЛЬКО когда провайдер сообщил Used (429: окно правда
      // исчерпано). У 413 есть лишь Requested — там окно не исчерпано, запрос просто
      // не влез целиком; remaining=0 пометил бы размерность выбранной и повесил
      // ненужное удержание вместо того, чтобы урезать резерв вывода.
      limits[dim] = {
        limit,
        ...(used === undefined ? {} : { remaining: Math.max(0, limit - used) }),
      }
    }
  }

  const err = (parsed as { error?: unknown })?.error as { details?: unknown } | undefined
  const details = Array.isArray(err?.details) ? (err!.details as Record<string, unknown>[]) : []
  // Сначала вытащим RetryInfo (может стоять до или после QuotaFailure).
  for (const d of details) {
    if (String(d["@type"] ?? "").includes("RetryInfo")) {
      const delay = parseResetMs(typeof d.retryDelay === "string" ? d.retryDelay : undefined)
      if (delay != null) retryAfterMs = delay
    }
  }
  for (const d of details) {
    if (!String(d["@type"] ?? "").includes("QuotaFailure")) continue
    const violations = Array.isArray(d.violations) ? (d.violations as Record<string, unknown>[]) : []
    for (const v of violations) {
      const metric = String(v.quotaMetric ?? "").toLowerCase()
      const value = Number(v.quotaValue)
      if (!Number.isFinite(value) || value <= 0) continue
      const dim = quotaMetricToDim(metric)
      if (!dim) continue
      // 429 QuotaFailure = размерность исчерпана: remaining=0 (чтобы ротатор выбрал
      // именно её в dimFromRateLimit), resetMs — из RetryInfo. quotaValue = точный
      // лимит (source="headers"-приоритет). При повторе берём строжайший лимит.
      const prev = limits[dim]
      if (!prev || value < prev.limit) {
        limits[dim] = { limit: value, remaining: 0, resetMs: retryAfterMs ?? undefined }
      }
    }
  }
  return { limits, retryAfterMs }
}

/**
 * Д58: коды размерностей из текстовых сообщений Groq (TPM/RPM/TPD/RPD/…).
 * Токеновой размерности «в час» в модели квот нет, поэтому TPH не отображаем.
 */
const STATED_CODE_TO_DIM: Record<string, QuotaDimension | undefined> = {
  TPM: "tpm",
  RPS: "rps",
  RPM: "rpm",
  TPD: "tokens-day",
  RPD: "rpd",
  RPH: "rph",
  RPW: "rpw",
  TPW: "tokens-week",
}

/** Отображает Gemini quotaMetric на размерность квоты (§Н7). */
function quotaMetricToDim(metric: string): QuotaDimension | null {
  const isToken = /token/.test(metric)
  // Токеновой размерности «в секунду» в модели квот нет — игнорируем (как TPH).
  if (/per_?second|per_?sec/.test(metric)) return isToken ? null : "rps"
  if (/per_?minute|per_?min/.test(metric)) return isToken ? "tpm" : "rpm"
  if (/per_?day|daily/.test(metric)) return isToken ? "tokens-day" : "rpd"
  // Н3: часовые и недельные метрики тоже встречаются (rph/rpw). Токеновой
  // размерности «в час» в модели квот нет — такую метрику игнорируем, чтобы не
  // приписать часовой лимит минутному окну.
  if (/per_?hour|hourly/.test(metric)) return isToken ? null : "rph"
  if (/per_?week|weekly/.test(metric)) return isToken ? "tokens-week" : "rpw"
  return null
}

/**
 * Объединяет лимиты из заголовков и из JSON-тела 429 (Н7): заголовки уже несут
 * точные reset-окна, тело Gemini — точный quotaValue; при пересечении берём
 * лимит из тела (он авторитетнее — это заявленное значение квоты).
 */
function mergeRateLimits(
  headers: Partial<Record<QuotaDimension, HeaderLimit>> | undefined,
  bodyLimits: Partial<Record<QuotaDimension, HeaderLimit>>,
): Partial<Record<QuotaDimension, HeaderLimit>> | undefined {
  const out: Partial<Record<QuotaDimension, HeaderLimit>> = { ...(headers ?? {}) }
  for (const dim of Object.keys(bodyLimits) as QuotaDimension[]) {
    const b = bodyLimits[dim]!
    const h = out[dim]
    out[dim] = h ? { ...h, limit: b.limit } : b
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function combineSignals(a: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort(a?.reason)
  if (a) {
    if (a.aborted) controller.abort(a.reason)
    else a.addEventListener("abort", onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error("request-timeout")), timeoutMs)
  timer.unref?.()
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      a?.removeEventListener("abort", onAbort)
    },
  }
}

// ---------------------------------------------------------------------------
// OpenAI-совместимый адаптер (Chat Completions)
// ---------------------------------------------------------------------------

/** Активная модель пула по id из view. undefined — если её нет в списке. */
function activeModel(provider: LLMProvider): ProviderModel | undefined {
  return provider.models.find((m) => m.id === provider.model)
}

function requestModel(provider: LLMProvider, opts: CompleteOptions): ProviderModel | undefined {
  const model = activeModel(provider)
  if (opts.reasoningEffort === undefined) return model
  if (!model || !supportsReasoningEffort(opts.reasoningEffort, model.reasoningOptions)) {
    throw new ProviderError(`Effort «${opts.reasoningEffort}» не поддерживается моделью ${provider.model}`, 400)
  }
  return { ...model, reasoningEffort: opts.reasoningEffort }
}

/**
 * Кладёт выбранную оператором глубину размышления в тело запроса
 * OpenAI-совместимого эндпоинта.
 *
 * ПОЧЕМУ ДВА НАБОРА ПОЛЕЙ СРАЗУ. Стандарт знает только `reasoning_effort`, а
 * NVIDIA NIM (основной провайдер пула) его игнорирует и читает управление
 * размышлением из `chat_template_kwargs` — параметров шаблона чата. Отправляем
 * оба: неизвестные поля верхнего уровня OpenAI-совместимые серверы отбрасывают,
 * поэтому лишнее безвредно, а угадывать вид эндпоинта по baseUrl — заведомо
 * хрупко.
 *
 * `undefined` (оператор не выбирал) не трогает тело вообще: провайдер применит
 * своё умолчание.
 */
function applyReasoningToOpenAIBody(body: Record<string, unknown>, model: ProviderModel | undefined): void {
  const value = model?.reasoningEffort
  if (value === undefined || value === "default") return

  // Мержим, а не перезаписываем: в теле уже могут быть чужие параметры шаблона.
  const kwargs: Record<string, unknown> = {
    ...((body.chat_template_kwargs as Record<string, unknown> | undefined) ?? {}),
  }

  if (typeof value === "number") {
    // budget_tokens: числовой бюджет токенов на размышление.
    body.reasoning_effort = "high"
    kwargs.thinking = true
    kwargs.enable_thinking = true
    kwargs.reasoning_budget = value
  } else if (value === "on" || value === "off") {
    // toggle: уровней нет, только «думать / не думать».
    const on = value === "on"
    kwargs.thinking = on
    kwargs.enable_thinking = on
  } else if (value === "none") {
    // Уровень «none» в наборах models.dev означает «не думать».
    body.reasoning_effort = "none"
    kwargs.thinking = false
    kwargs.enable_thinking = false
  } else {
    body.reasoning_effort = value
    kwargs.thinking = true
    kwargs.enable_thinking = true
    // NIM различает «низкое усилие» отдельным флагом, а не строкой уровня.
    if (value === "low" || value === "minimal") kwargs.low_effort = true
  }

  body.chat_template_kwargs = kwargs
}

/**
 * Anthropic uses output_config.effort for catalogued effort levels and
 * thinking.budget_tokens for budget controls. OpenAI fields are never sent.
 */
function applyReasoningToAnthropicBody(body: Record<string, unknown>, model: ProviderModel | undefined): void {
  const value = model?.reasoningEffort
  if (value === "off" || value === "none") { body.thinking = { type: "disabled" }; return }
  if (adaptiveClaude(String(body.model))) {
    body.thinking = { type: "adaptive" }
    if (typeof value === "string" && !["on","default"].includes(value)) body.output_config = { effort: value === "minimal" ? "low" : value }
    return
  }
  if (value === undefined || value === "default") return
  const budgets: Record<string, number> = { minimal:1024,low:1024,medium:2048,high:4096,xhigh:8192,max:16384,on:2048 }
  const requested = typeof value === "number" ? Math.max(1024,Math.floor(value)) : budgets[value] ?? 2048
  const modelLimit = model?.maxOutputTokens ?? 4096
  // The budget is model/chat configuration, not a fraction of this request's output cap.
  body.thinking = { type:"enabled",budget_tokens:Math.max(1024,Math.min(requested,modelLimit-1)) }
  if (typeof value === "string" && model?.reasoningOptions?.some(option=>option.type==="effort" && option.values.includes(value))) body.output_config = { effort:value }
}

class OpenAIAdapter implements WorkerLLMClient {
  constructor(readonly provider: LLMProvider) {}
  async countTokens(opts:CompleteOptions):Promise<number> {
    return new ChatGptAdapter(this.provider).countTokens(opts)
  }

  private endpoint(): string {
    return `${this.provider.baseUrl}/chat/completions`
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" }
    const key = resolveApiKey(this.provider)
    if (key) headers.authorization = `Bearer ${key}`
    return headers
  }

  private mapMessages(messages: ChatMessage[]): unknown[] {
    return messages.map((m) => {
      if (m.role === "tool") {
        const result: unknown[] = [{ role: "tool", tool_call_id: m.toolCallId ?? m.toolName ?? "call", content: m.content }]
        if(m.images?.length)result.push({role:"user",content:[{type:"text",text:`Изображения из результата ${m.toolName ?? m.toolCallId}`},...m.images.map(image=>({type:"image_url",image_url:{url:`data:${image.mimeType};base64,${image.data}`}}))]})
        return result
      }
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        return attachReasoning({
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
          })),
        }, m.reasoningState, capabilityProfile(this.provider))
      }
      // Vision: user-сообщение с изображениями — контент-массив по спецификации
      // Chat Completions (text + image_url с data-URI).
      if (m.role === "user" && m.images && m.images.length > 0) {
        return {
          role: "user",
          content: [
            { type: "text", text: m.content },
            ...m.images.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.data}` },
            })),
          ],
        }
      }
      const mapped = { role: m.role, content: m.content }
      return m.role === "assistant" ? attachReasoning(mapped, m.reasoningState, capabilityProfile(this.provider)) : mapped
    }).flat()
  }

  previewBody(opts: CompleteOptions): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.provider.model,
      messages: this.mapMessages(opts.messages),
      max_tokens: opts.maxOutputTokens ?? this.provider.capabilities.maxOutputTokens,
      // Streaming-режим (§1): позволяет измерить TTFT и время генерации.
      stream: true,
      stream_options: { include_usage: true },
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }))
      body.tool_choice = "auto"
    }
    applyReasoningToOpenAIBody(body, requestModel(this.provider, opts))
    prepareCapabilityBody(body, this.provider, opts)
    return body
  }

  async complete(opts: CompleteOptions): Promise<WorkerCompletion> {
    const body = this.previewBody(opts)
    // Д29: per-call таймаут от автоматики; без него — настроенный.
    const { signal, cleanup } = combineSignals(opts.signal, opts.timeoutMs ?? this.provider.limits.requestTimeoutMs)
    const requestStart = Date.now()
    let res: Response
    try {
      res = await compatibleFetch(this.provider, opts, body, () => llmApiFetch(this.endpoint(), { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal }, this.provider.useProxy !== false))
    } catch (err) {
      cleanup()
      // ТЗ V39-09: отказ допуска — не сетевая ошибка (тело не отправлено).
      if (isRequestAdmissionError(err)) throw err
      throw new ProviderError(`Сбой соединения с провайдером: ${err instanceof Error ? err.message : String(err)}`, 0)
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      cleanup()
      // Н7: у Gemini-стиля квота приходит в JSON-теле 429, а не в заголовках.
      const body = parseQuotaErrorBody(text)
      throw new ProviderError(
        `HTTP ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        parseRetryAfter(res.headers) ?? body.retryAfterMs,
        // §2.5 п.3: несём лимиты из заголовков ответа-ошибки (у 429 размерность и
        // авторитетный лимит берутся из них приоритетнее текстового классификатора),
        // объединяя с точными quotaValue из тела (Н7).
        mergeRateLimits(parseRateLimitHeaders(res.headers), body.limits),
        // К2 шаг 1: 400 с маркером переполнения окна помечаем отдельным видом —
        // матрица ретраев уводит его в лестницу восстановления, а не в провал.
        classifyErrorKind(res.status, text),
        // Д76: если провайдер назвал реальное окно — несём число наверх.
        parseContextLimit(text),
      )
    }
    try {
      opts.onFirstEvent?.()
      const completion = isEventStream(res) ? await this.readStream(res, requestStart, opts.onTextDelta) : await this.readJson(res)
      return observeCompletion(this.provider, completion, body, res)
    } finally {
      cleanup()
    }
  }

  /** Парсит цельный (не-streaming) JSON-ответ; тайминги недоступны. */
  private async readJson(res: Response): Promise<WorkerCompletion> {
    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string
          /**
           * Д36: у reasoning-моделей ответ иногда целиком здесь, а content пуст.
           * Имя поля зависит от провайдера: Groq отдаёт `reasoning`, NVIDIA NIM —
           * `reasoning_content` (проверено живым запросом к z-ai/glm-5.2).
           */
          reasoning?: string
          reasoning_content?: string
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
        }
        finish_reason?: string
      }>
      usage?: { prompt_tokens?: number; completion_tokens?: number; completion_time?: number; prompt_tokens_details?: { cached_tokens?: number } }
      x_groq?: { usage?: { completion_time?: number } }
    }
    const choice = json.choices?.[0]
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map((tc, i) => ({
      id: tc.id ?? `call_${i}`,
      name: tc.function?.name ?? "",
      arguments: safeParseArgs(tc.function?.arguments),
    }))
    // Д27: без стрима клиентских таймингов нет, но замер генерации от провайдера
    // доступен и здесь — раньше такой ответ давал genMs=null и терял TPS целиком
    // (в БД такие пробы лежат с gen_ms=null).
    const serverGenMs = pickServerGenMs(json.usage?.completion_time ?? json.x_groq?.usage?.completion_time)
    // Д36: тот же аварийный запас, что и в стриме — иначе дефект остался бы жить
    // на нестриминговых ответах (моки, прокси без SSE).
    // Д42: сперва снимаем инлайновый <think>…</think>, иначе extractJsonObject
    // возьмёт черновой json из рассуждения (см. splitLeadingReasoning).
    const split = splitLeadingReasoning(choice?.message?.content ?? "", {
      tagName: this.provider.reasoningTag,
      startWithReasoning: this.provider.reasoningStartsOpen,
    })
    const content = split.text
    // Симметрично стрим-пути: серверное поле и срезанный тег СКЛАДЫВАЮТСЯ, а не
    // выбирается одно из двух — провайдер может отдать и то и другое сразу.
    const serverReasoning = pickReasoning(choice?.message)
    const reasoning = [serverReasoning, split.reasoning].filter(Boolean).join("\n")
    recordUsageDialect(this.provider, json.usage)
    return {
      text: content.length === 0 && toolCalls.length === 0 && reasoning.length > 0 ? reasoning : content,
      toolCalls,
      // Рассуждение наружу — только если оно НЕ ушло в text аварийным запасом.
      reasoning: content.length === 0 && toolCalls.length === 0 ? undefined : reasoning || undefined,
      reasoningState: captureReasoning(choice?.message),
      usage: normalizeUsage(json.usage, capabilityProfile(this.provider).usage.dialect),
      usageReported: { input: typeof json.usage?.prompt_tokens === "number", output: typeof json.usage?.completion_tokens === "number" },
      finishReason: choice?.finish_reason ?? "stop",
      timing: { ttftMs: null, genMs: serverGenMs, genMsSource: serverGenMs !== null ? "server" : "stream" },
      rateLimits: nonEmpty(parseRateLimitHeaders(res.headers)),
    }
  }

  /** Парсит SSE-стрим Chat Completions, снимая TTFT и время генерации (§1). */
  private async readStream(res: Response, requestStart: number, onTextDelta?: (text: string) => void): Promise<WorkerCompletion> {
    let text = ""
    let inputTokens = 0
    const rawUsage: Record<string, unknown> = {}
    const reasoningCapture = new ReasoningStreamCapture()
    let outputTokens = 0
    let inputReported = false, outputReported = false
    let finishReason = "stop"
    let firstAt: number | null = null
    let lastAt = 0
    let serverGenMs: number | null = null
    /** Д36: рассуждение reasoning-моделей — аварийный запас, если content пуст. */
    let reasoning = ""
    const toolAcc = new Map<number, { id: string; name: string; args: string }>()
    for await (const data of sseData(res)) {
      if (data === "[DONE]" || data === "") continue
      let json: {
        choices?: Array<{
          delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }
          finish_reason?: string | null
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number; completion_time?: number; prompt_tokens_details?: { cached_tokens?: number } }
        // Groq дублирует usage в служебном поле последнего чанка.
        x_groq?: { usage?: { completion_time?: number } }
      }
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      if (json.usage) {
        inputReported ||= typeof json.usage.prompt_tokens === "number"
        outputReported ||= typeof json.usage.completion_tokens === "number"
        inputTokens = json.usage.prompt_tokens ?? inputTokens
        Object.assign(rawUsage, json.usage)
        outputTokens = json.usage.completion_tokens ?? outputTokens
      }
      serverGenMs = pickServerGenMs(json.usage?.completion_time ?? json.x_groq?.usage?.completion_time) ?? serverGenMs
      const choice = json.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      // Д36: `reasoning` не входит в тип дельты Chat Completions, но приходит у
      // reasoning-моделей. Копим отдельно от text: в обычном случае он не нужен.
      // Имя поля разнится по провайдерам: Groq — `reasoning`, NVIDIA NIM —
      // `reasoning_content`, поэтому принимаем оба.
      const dr = delta as Record<string, unknown>
      reasoningCapture.captureOpenAI(dr)
      const r = pickReasoning(dr)
      if (r.length > 0) {
        if (firstAt === null) firstAt = Date.now()
        lastAt = Date.now()
        reasoning += r
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        if (firstAt === null) firstAt = Date.now()
        lastAt = Date.now()
        text += delta.content
        onTextDelta?.(delta.content)
      }
      if (Array.isArray(delta.tool_calls)) {
        if (firstAt === null) firstAt = Date.now()
        lastAt = Date.now()
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          const cur = toolAcc.get(idx) ?? { id: "", name: "", args: "" }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          toolAcc.set(idx, cur)
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name, arguments: safeParseArgs(c.args) }))
    // Д36: reasoning-модели (Groq `openai/gpt-oss-*`, DeepSeek R1 и родственные)
    // кладут рассуждение в отдельное поле `reasoning`, а в `content` — финальный
    // ответ. Но при коротком запросе они регулярно завершаются с `finish_reason:
    // stop`, ПУСТЫМ content и ответом целиком внутри reasoning. Хаб читал только
    // content, получал "" и считал это отказом: слал ре-промпт «верни валидный
    // JSON», снова получал "" — и так до 4 лишних вызовов на простейшую задачу.
    // Это не только задержка: каждый холостой вызов жёг минутную квоту, из-за
    // чего троттлер потом ждал по 60 с (наблюдалось 71 с на «сколько дней в
    // неделе» против 2 с на такой же задаче).
    //
    // Берём reasoning ТОЛЬКО как аварийный запас — когда иначе ответа нет вовсе
    // (нет ни текста, ни вызовов инструментов). Подмешивать его в обычный ответ
    // нельзя: это внутреннее рассуждение, а не результат.
    // Д42: провайдер без reasoning-парсера присылает рассуждение прямо в content
    // тегами <think>…</think>. Снимаем ведущий блок, иначе первым сбалансированным
    // json окажется ЧЕРНОВИК из рассуждения, а не настоящий ответ.
    const inline = splitLeadingReasoning(text, {
      tagName: this.provider.reasoningTag,
      startWithReasoning: this.provider.reasoningStartsOpen,
    })
    if (inline.reasoning.length > 0) {
      text = inline.text
      reasoning += inline.reasoning
    }
    let reasoningOut: string | undefined = reasoning || undefined
    if (text.length === 0 && toolCalls.length === 0 && reasoning.length > 0) {
      text = reasoning
      reasoningOut = undefined // ушло в text аварийным запасом — не дублируем
    }
    if (!outputReported && outputTokens <= 0) outputTokens = estimateOutputTokens(text, toolCalls)
    recordUsageDialect(this.provider, rawUsage)
    return {
      text,
      toolCalls,
      reasoning: reasoningOut,
      reasoningState: reasoningCapture.state(),
      usage: normalizeUsage({ ...rawUsage, prompt_tokens: inputTokens, completion_tokens: outputTokens }, capabilityProfile(this.provider).usage.dialect), usageReported: { input: inputReported, output: outputReported },
      finishReason,
      timing: {
        ttftMs: firstAt !== null ? Math.max(0, firstAt - requestStart) : null,
        // Д27: замер провайдера точнее клиентского промежутка — предпочитаем его.
        genMs: serverGenMs ?? (firstAt !== null ? Math.max(0, lastAt - firstAt) : null),
        genMsSource: serverGenMs !== null ? "server" : "stream",
      },
      rateLimits: nonEmpty(parseRateLimitHeaders(res.headers)),
    }
  }

  async probe(signal?: AbortSignal, prompt?: string): Promise<ProbeResult> {
    const c = await this.complete({
      messages: [{ role: "user", content: prompt?.trim() || "Reply with a short one-sentence greeting." }],
      maxOutputTokens: PROBE_MAX_TOKENS,
      signal,
    })
    return { ttftMs: c.timing.ttftMs, genMs: c.timing.genMs, outputTokens: c.usage.outputTokens, rateLimits: c.rateLimits }
  }
}

// ---------------------------------------------------------------------------
// Anthropic-совместимый адаптер (Messages API)
// ---------------------------------------------------------------------------

export function providerContextEffects(value: unknown): Pick<WorkerCompletion, 'inputTransformations' | 'contextManagement'> {
  const raw=asResponseRecord(value), management=asResponseRecord(raw?.context_management)
  const records=(items:unknown) => Array.isArray(items) ? items.filter((item):item is Record<string,unknown> => !!asResponseRecord(item)).map(item=>structuredClone(item)) : []
  const inputTransformations=records(raw?.input_transformations), appliedEdits=records(management?.applied_edits)
  return {...(inputTransformations.length?{inputTransformations}:{}),...(appliedEdits.length?{contextManagement:{appliedEdits}}:{})}
}

export function anthropicUsage(raw: Record<string, unknown> | null | undefined, fallbackOutput = 0): WorkerCompletion["usage"] {
  return normalizeUsage(raw, "anthropic", fallbackOutput)
}

class AnthropicAdapter implements WorkerLLMClient {
  constructor(readonly provider: LLMProvider) {}
  async countTokens(opts:CompleteOptions):Promise<number> {
    const {system,messages}=this.build(sentContext(opts.messages))
    const body:Record<string,unknown>={model:this.provider.model,system,messages,...(opts.tools?.length?{tools:opts.tools.map(tool=>({name:tool.name,description:tool.description,input_schema:tool.inputSchema}))}:{})}
    applyToolSearch(body,this.provider,opts)
    const headers=this.headers(),onDemand=opts.messages.some(message=>message.reasoningState?.anthropicCompaction?.length && message.reasoningState.anthropicCompactionOrigin!=='threshold')
    const betas=anthropicBetas(body,{onDemand,base:headers['anthropic-beta']})
    if(betas.length)headers['anthropic-beta']=betas.join(',');else delete headers['anthropic-beta']
    if(betas.length || Array.isArray(body.tools) && body.tools.some(tool=>String(tool.type).startsWith('tool_search_tool_')))headers['anthropic-version']='2026-10-21'
    const {signal,cleanup}=combineSignals(opts.signal,opts.timeoutMs??this.provider.limits.requestTimeoutMs)
    try {
      const response=await llmApiFetch(`${this.endpoint()}/count_tokens`,{method:'POST',headers,body:JSON.stringify(body),signal},this.provider.useProxy!==false)
      if(!response.ok)throw new ProviderError(`count_tokens HTTP ${response.status}: ${await response.text()}`,response.status)
      const value=await response.json() as {input_tokens?:number}
      if(!Number.isSafeInteger(value.input_tokens)||value.input_tokens!<0)throw new Error('count_tokens вернул некорректный счётчик')
      return value.input_tokens!
    } finally {cleanup()}
  }
  async compact(opts:CompleteOptions):Promise<WorkerCompletion> {
    const completion=await this.complete({...opts,compaction:true})
    // Остальные stop_reason (tool_use, max_tokens, refusal, model_context_window_exceeded) разбирает serverCompaction.
    if(!completion.reasoningState?.anthropicCompaction?.length && completion.finishReason==='compaction')throw new Error('Провайдер не вернул подписанный compaction block; исходная история сохранена')
    return completion
  }

  private endpoint(): string {
    return `${this.provider.baseUrl}/v1/messages`
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(this.provider.capabilities.contextManagement?.beta ? {'anthropic-beta':this.provider.capabilities.contextManagement.beta} : {}),
    }
    const key = resolveApiKey(this.provider)
    if (key) {
      headers["x-api-key"] = key
    }
    return headers
  }

  /**
   * Собирает system-строку и messages в формате Anthropic. Последовательные
   * tool-результаты сливаются в один user-ход с несколькими tool_result-блоками
   * (Anthropic требует tool_result сразу после assistant tool_use в роли user).
   */
  private build(messages: ChatMessage[]): { system: string; messages: unknown[] } {
    const systemParts: string[] = []
    const out: Array<{ role: 'user' | 'assistant' | 'system'; content: unknown[]; output_config?: { effort: string } }> = []
    const pushUserBlock = (block: unknown) => {
      const last = out[out.length - 1]
      if (last && last.role === "user") last.content.push(block)
      else out.push({ role: "user", content: [block] })
    }
    const epoch = messageEffortEpoch(messages)
    const summaryIndex = messages.findLastIndex(message => message.economySummary || message.reasoningState?.anthropicCompaction?.length)
    for (const [index, m] of messages.entries()) {
      const effortChange = savedEffortChange(m, this.provider, epoch)
      if (effortChange && supportsMessageEffort(this.provider)) out.push(effortWireMessage(effortChange.meta.effort))
      if (m.role === 'system' && m.meta?.kind === 'effort') {
        if (!isEffortMessage(m)) throw new Error('Effort-сообщение должно содержать только смену effort')
        if (index > summaryIndex && supportsMessageEffort(this.provider)) out.push(effortWireMessage(m.meta.effort))
      } else if (m.role === "system") {
        systemParts.push(m.content)
      } else if (m.role === "user") {
        if (m.content || !m.images?.length) pushUserBlock({ type: "text", text: m.content || "(пусто)" })
        // Vision: изображения — отдельными image-блоками того же user-хода.
        for (const img of m.images ?? []) {
          pushUserBlock({ type: "image", source: { type: "base64", media_type: img.mimeType, data: img.data } })
        }
      } else if (m.role === "tool") {
        pushUserBlock({ type: "tool_result", tool_use_id: m.toolCallId ?? m.toolName ?? "call", content: m.images?.length ? [{type:"text",text:m.content || "(изображение)"},...m.images.map(image=>({type:"image",source:{type:"base64",media_type:image.mimeType,data:image.data}}))] : m.content,
          ...(m.economyError || m.content.startsWith("ОШИБКА ИНСТРУМЕНТА:") ? {is_error:true} : {}) })
      } else {
        if (m.reasoningState?.anthropicToolSearchContent) {
          out.push({ role: 'assistant', content: structuredClone(m.reasoningState.anthropicToolSearchContent) })
          continue
        }
        // assistant
        const content: unknown[] = [...(m.reasoningState?.anthropicCompaction ?? []).map(block=>structuredClone(block))]
        if (m.content) content.push({ type: "text", text: m.content })
        for (const tc of m.toolCalls ?? []) {
          content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments ?? {} })
        }
        const mapped = attachReasoning({ role: "assistant", content }, m.reasoningState ?? (m.thinkingBlocks ? { thinkingBlocks: m.thinkingBlocks } : undefined), capabilityProfile(this.provider))
        const blocks = mapped.content as unknown[]
        const previous = out[out.length - 1]
        // In-turn compaction: assistant-сводка и следующий assistant tool_use — один ход, как в нативном ответе API (сводка, затем продолжение).
        if (blocks.length && previous?.role === 'assistant' && previous.content.some(block => (block as { type?: string })?.type === 'compaction') && !previous.content.some(block => ['tool_use', 'text'].includes((block as { type?: string })?.type ?? ''))) previous.content.push(...blocks)
        else out.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "(пусто)" }] })
      }
    }
    return { system: systemParts.join("\n\n"), messages: out }
  }

  previewBody(opts: CompleteOptions): Record<string, unknown> {
    const { system, messages } = this.build(sentContext(opts.messages))
    const body: Record<string, unknown> = {
      model: this.provider.model,
      max_tokens: opts.maxOutputTokens ?? this.provider.capabilities.maxOutputTokens,
      messages,
      // Streaming-режим (§1): TTFT + время генерации.
      stream: true,
    }
    if (system) body.system = system
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
    }
    applyReasoningToAnthropicBody(body, requestModel(this.provider, opts))
    prepareCapabilityBody(body, this.provider, opts)
    if(opts.compaction) { delete body.context_management; delete body.stop_sequences; delete body.tool_choice; if(body.output_config && typeof body.output_config==='object')delete (body.output_config as Record<string,unknown>).format; body.compaction={type:'summarize',...(opts.compactionInstructions ? {instructions:opts.compactionInstructions.slice(0,16384)} : {})} }
    const compactionBlocks=opts.messages.filter(message=>message.reasoningState?.anthropicCompaction?.length)
    if(opts.compaction || compactionBlocks.some(message=>message.reasoningState?.anthropicCompactionOrigin!=='threshold'))stripTaskBudgetRemaining(body)
    // Threshold-блоки стоят после сжатых сообщений и не переставляются; инварианты нужны только on-demand блокам.
    if(compactionBlocks.length && compactionBlocks.every(message=>message.reasoningState?.anthropicCompactionOrigin!=='threshold') && Array.isArray(body.messages)) {
      const fixed=enforceOnDemandInvariants(body.messages as Array<{role?:unknown;content?:unknown}>)
      if(fixed.repaired) {
        console.warn(`[compaction] ${this.provider.id}/${this.provider.model}: история переупорядочена под инварианты on-demand блока`)
        body.messages=fixed.messages
      }
    }
    return body
  }

  private failResponse(value: unknown, res: Response, report: MessagesDiagnostics, secrets: string[]): void {
    const failure=messagesFailure(value,secrets)
    if(!failure)return
    report.providerCode=failure.code
    const message=`Messages API: отказ провайдера при HTTP ${res.status}${failure.code?`, код ${failure.code}`:""}: ${failure.message}. Диагностика: ${report.id}${report.requestId?`; request-id ${report.requestId}`:""}`
    const semanticCode=["1005","3007","3008","3009","3010","3012"].includes(failure.code??"")
    const status=res.ok||semanticCode?failure.status:res.status
    const quota=parseQuotaErrorBody(JSON.stringify(value))
    throw new ProviderError(message,status,parseRetryAfter(res.headers)??quota.retryAfterMs,mergeRateLimits(parseRateLimitHeaders(res.headers),quota.limits),classifyErrorKind(status,failure.message),parseContextLimit(failure.message),{httpStatus:res.status,providerCode:failure.code,diagnosticId:report.id,requestId:report.requestId})
  }

  async complete(opts: CompleteOptions): Promise<WorkerCompletion> {
    const body=this.previewBody(opts), serialized=JSON.stringify(body)
    const report=newMessagesDiagnostics(this.provider.id,this.provider.model,body as {messages:unknown[];tools?:unknown[];max_tokens:unknown},Buffer.byteLength(serialized))
    const secrets=[resolveApiKey(this.provider)??""]
    const {signal,cleanup}=combineSignals(opts.signal,opts.timeoutMs??this.provider.limits.requestTimeoutMs)
    const started=Date.now()
    try {
      let res:Response
      try {
        const onDemand=!!opts.compaction || opts.messages.some(message=>message.reasoningState?.anthropicCompaction?.length && message.reasoningState?.anthropicCompactionOrigin!=='threshold')
        const buildHeaders=()=>{
          const headers=this.headers(), betas=anthropicBetas(body,{onDemand:onDemand||isOnDemandBetaForced(body),base:headers['anthropic-beta']})
          if(betas.length)headers['anthropic-beta']=betas.join(',');else delete headers['anthropic-beta']
          if(opts.compaction || body.context_management || betas.includes('mid-conversation-output-config-2026-07-01') || Array.isArray(body.tools) && body.tools.some(tool => String(tool.type).startsWith('tool_search_tool_')))headers['anthropic-version']='2026-10-21'
          return headers
        }
        res=await compatibleFetch(this.provider,opts,body,()=>llmApiFetch(this.endpoint(),{method:"POST",headers:buildHeaders(),body:JSON.stringify(body),signal},this.provider.useProxy!==false))
      }
      catch(error) { if (isRequestAdmissionError(error)) throw error; throw new ProviderError(`Сбой соединения с провайдером: ${safeProviderMessage(error instanceof Error?error.message:String(error),secrets)}`,0) }
      report.httpStatus=res.status;report.contentType=(res.headers.get("content-type")??"").slice(0,160)
      const id=res.headers.get("request-id")??res.headers.get("x-request-id")
      if(id&&/^[a-z\d_.:-]{1,160}$/i.test(id))report.requestId=id
      if(!res.ok) {
        const text=await res.text().catch(()=>"")
        let json:unknown;try{json=JSON.parse(text)}catch{}
        if(json)this.failResponse(json,res,report,secrets)
        const detail=safeProviderMessage(text,secrets),quota=parseQuotaErrorBody(text)
        throw new ProviderError(`HTTP ${res.status}: ${detail}. Диагностика: ${report.id}`,res.status,parseRetryAfter(res.headers)??quota.retryAfterMs,mergeRateLimits(parseRateLimitHeaders(res.headers),quota.limits),classifyErrorKind(res.status,text),parseContextLimit(text),{httpStatus:res.status,diagnosticId:report.id,requestId:report.requestId})
      }
      opts.onFirstEvent?.()
      const completion=observeCompletion(this.provider,isEventStream(res)?await this.readStream(res,started,opts.onTextDelta,report,secrets):await this.readJson(res,report,secrets),body,res)
      report.outcome=completion.text.trim()||completion.toolCalls.length?"ok":"empty"
      report.textChars=completion.text.length;report.toolCalls=completion.toolCalls.length;report.finishReason=completion.finishReason
      report.inputTokens=completion.usage.inputTokens;report.outputTokens=completion.usage.outputTokens;report.usageReported=completion.usageReported
      if(contextEdits(body).some(edit=>edit.type==='compact_20260112') && completion.reasoningState?.anthropicCompaction?.length)
        completion.reasoningState={...completion.reasoningState,anthropicCompactionOrigin:'threshold'}
      return {...completion,responseDiagnostics:{id:report.id,httpStatus:report.httpStatus,mode:report.mode,finishReason:completion.finishReason,frames:report.frames,invalidJson:report.invalidJson,thinkingChars:report.thinkingChars??0}}
    } catch(error) {
      report.outcome="error";report.error=safeProviderMessage(error instanceof Error?error.message:String(error),secrets,2000)
      if(error instanceof ProviderError) {
        if(report.error===error.message)throw error
        throw new ProviderError(report.error,error.status,error.retryAfterMs,error.rateLimits,error.kind,error.contextLimitTokens,error.responseDetails)
      }
      throw new ProviderError(`Messages API: ошибка чтения ответа: ${report.error}. Диагностика: ${report.id}`,signal.aborted?0:502)
    } finally {report.elapsedMs=Date.now()-started;writeMessagesDiagnostics(report);cleanup()}
  }

  private async readJson(res:Response,report:MessagesDiagnostics,secrets:string[]):Promise<WorkerCompletion> {
    report.mode="json"
    let value:unknown
    try {value=await res.json()}catch{throw new ProviderError(`Messages API: ответ не является JSON. HTTP ${res.status}; content-type ${report.contentType}. Диагностика: ${report.id}`,502)}
    this.failResponse(value,res,report,secrets)
    let json=asResponseRecord(value)
    if(json&&!Array.isArray(json.content)&&[0,200,"0","200"].includes(json.code as number)&&asResponseRecord(json.data))json=asResponseRecord(json.data)
    if(!json||!Array.isArray(json.content))throw new ProviderError(`Messages API: в ответе нет массива content${json&&Array.isArray(json.choices)?"; получен формат Chat Completions":""}. Диагностика: ${report.id}`,502)
    let text="",thinking=""
    const calls:ToolCall[]=[]
    for(const value of json.content) {
      const block=asResponseRecord(value);if(!block)continue
      if(block.type==="text"&&typeof block.text==="string")text+=block.text
      else if(block.type==="thinking")thinking+=typeof block.thinking==="string"?block.thinking:typeof block.text==="string"?block.text:""
      else if(block.type==="tool_use")calls.push({id:typeof block.id==="string"?block.id:`call_${calls.length}`,name:typeof block.name==="string"?block.name:"",arguments:asResponseRecord(block.input)??{}})
    }
    report.thinkingChars=thinking.length
    if(!text&&!calls.length&&thinking)text=thinking
    const usage=asResponseRecord(json.usage)
    recordUsageDialect(this.provider, usage)
    const contextEffects=providerContextEffects(json)
    const receivedCompaction=json.content.filter((block:unknown)=>asResponseRecord(block)?.type==='compaction') as Array<Record<string,unknown>>
    const compaction=receivedCompaction.filter(hasCompactionSummary)
    const compactionEmpty=receivedCompaction.length>compaction.length
    const reasoningState = {...captureReasoning(json),...(compaction.length?{anthropicCompaction:structuredClone(compaction)}:{}),...(hasToolSearchContent(json.content as Array<Record<string, unknown>>) ? {anthropicToolSearchContent:structuredClone(json.content as Array<Record<string, unknown>>)} : {})}
    return {...contextEffects,...(compactionEmpty?{compactionEmpty:true}:{}),text,toolCalls:calls,reasoning:text===thinking?undefined:thinking||undefined, reasoningState, thinkingBlocks: reasoningState?.thinkingBlocks,
      usage:anthropicUsage(usage, estimateOutputTokens(text,calls)),
      usageReported:{input:typeof usage?.input_tokens==="number",output:typeof usage?.output_tokens==="number"},
      finishReason:typeof json.stop_reason==="string"?json.stop_reason:"end_turn",timing:{ttftMs:null,genMs:null}}
  }

  private async readStream(res:Response,started:number,onTextDelta:CompleteOptions["onTextDelta"],report:MessagesDiagnostics,secrets:string[]):Promise<WorkerCompletion> {
    report.mode="sse"
    let text="",thinking="",inputTokens=0,outputTokens=0,inputReported=false,outputReported=false,finishReason="",recognized=false
    const usageFields: Record<string, unknown> = {}
    const reasoningCapture = new ReasoningStreamCapture()
    const toolSearchCapture = new ToolSearchStreamCapture()
    const compactionBlocks=new Map<number,Record<string,unknown>>()
    const inputTransformations:Array<Record<string,unknown>>=[], appliedEdits:Array<Record<string,unknown>>=[]
    let firstAt:number|null=null,lastAt=0
    const blocks=new Map<number,{id:string;name:string;args:string;input:Record<string,unknown>}>()
    const mark=()=>{firstAt??=Date.now();lastAt=Date.now()}
    for await(const frame of sseFrames(res)) {
      const data=frame.data
      report.frames++;report.dataBytes+=Buffer.byteLength(data)
      if(data.trim()==="[DONE]"){if(recognized)report.messageStop=true;break}
      let value:unknown
      try{value=JSON.parse(data)}catch{report.invalidJson++;continue}
      let event=asResponseRecord(value);if(!event)continue
      if(frame.event==="error"&&event.type!=="error")event={...event,type:"error"}
      this.failResponse(event,res,report,secrets)
      if(!event.type&&asResponseRecord(event.data)?.type)event=asResponseRecord(event.data)!
      const type=typeof event.type==="string"?event.type:frame.event
      if(/^[a-z_]{1,64}$/.test(type)&&(Object.keys(report.events).length<32||report.events[type]))report.events[type]=(report.events[type]??0)+1
      const delta=asResponseRecord(event.delta), index=typeof event.index==="number"?event.index:0
      if(type==="message_start") {
        recognized=true;report.messageStart=true
        const effects=providerContextEffects(event.message)
        inputTransformations.push(...effects.inputTransformations??[])
        appliedEdits.push(...effects.contextManagement?.appliedEdits??[])
        const usage=asResponseRecord(asResponseRecord(event.message)?.usage)
        if(usage) Object.assign(usageFields, usage)
        if(typeof usage?.input_tokens==="number"){inputTokens=usage.input_tokens;inputReported=true}
        if(typeof usage?.output_tokens==="number"){outputTokens=usage.output_tokens;outputReported=true}
      } else if(type==="content_block_start") {
        recognized=true
        const block=asResponseRecord(event.content_block)
        reasoningCapture.captureAnthropic(index, block)
        toolSearchCapture.start(index, block)
        if(block?.type==='compaction')compactionBlocks.set(index,structuredClone(block))
        if(block?.type==="tool_use"){mark();blocks.set(index,{id:typeof block.id==="string"?block.id:`call_${index}`,name:typeof block.name==="string"?block.name:"",args:"",input:asResponseRecord(block.input)??{}})}
        else if(block?.type==="text"&&typeof block.text==="string"&&block.text){mark();text+=block.text;onTextDelta?.(block.text)}
        else if(block?.type==="thinking"&&typeof block.thinking==="string"){mark();thinking+=block.thinking}
      } else if(type==="content_block_delta") {
        recognized=true
        reasoningCapture.deltaAnthropic(index, delta)
        toolSearchCapture.delta(index, delta)
        if(delta?.type==="compaction_delta"){const block=compactionBlocks.get(index);if(block)mergeCompactionDelta(block,delta)}
        else if(delta?.type==="text_delta"&&typeof delta.text==="string"){mark();text+=delta.text;onTextDelta?.(delta.text)}
        else if(delta?.type==="thinking_delta"&&typeof delta.thinking==="string"){mark();thinking+=delta.thinking}
        else if(delta?.type==="input_json_delta"&&typeof delta.partial_json==="string"){mark();const block=blocks.get(index);if(block)block.args+=delta.partial_json}
      } else if(type==="message_delta") {
        recognized=true
        const effects=providerContextEffects(event)
        inputTransformations.push(...effects.inputTransformations??[])
        appliedEdits.push(...effects.contextManagement?.appliedEdits??[])
        const usage=asResponseRecord(event.usage)
        if(usage) Object.assign(usageFields, usage)
        if(typeof usage?.input_tokens==="number"){inputTokens=usage.input_tokens;inputReported=true}
        if(typeof usage?.output_tokens==="number"){outputTokens=usage.output_tokens;outputReported=true}
        if(typeof delta?.stop_reason==="string")finishReason=delta.stop_reason
        if(["provider_success_false","error"].includes(finishReason))this.failResponse({...event,success:false},res,report,secrets)
      } else if(type==="message_stop"){recognized=true;report.messageStop=true;break}
    }
    report.finishReason=finishReason;report.textChars=text.length;report.thinkingChars=thinking.length;report.toolCalls=blocks.size
    if(!recognized)throw new ProviderError(`Messages API: поток не содержит событий Messages (кадров ${report.frames}, ошибок JSON ${report.invalidJson}). Диагностика: ${report.id}`,502)
    if(report.invalidJson)throw new ProviderError(`Messages API: повреждённые данные в потоке (ошибок JSON ${report.invalidJson}). Частичный ответ не принят. Диагностика: ${report.id}`,502)
    if(!report.messageStop&&!finishReason)throw new ProviderError(`Messages API: поток оборвался до завершения ответа. Частичный ответ не принят. Диагностика: ${report.id}`,502)
    const calls:ToolCall[]=[...blocks.entries()].sort((a,b)=>a[0]-b[0]).map(([,block])=>{
      let args=block.input
      if(block.args){try{const parsed=asResponseRecord(JSON.parse(block.args));if(!parsed)throw Error();args=parsed}catch{throw new ProviderError(`Messages API: неполные аргументы инструмента ${block.name}. Диагностика: ${report.id}`,502)}}
      return {id:block.id,name:block.name,arguments:args}
    })
    if(!text&&!calls.length&&thinking)text=thinking
    if(!outputReported)outputTokens=estimateOutputTokens(text,calls)
    recordUsageDialect(this.provider, usageFields)
    const searchContent = toolSearchCapture.content()
    const receivedCompaction=[...compactionBlocks.entries()].sort((a,b)=>a[0]-b[0]).map(([,block])=>block)
    const compaction=receivedCompaction.filter(hasCompactionSummary)
    const compactionEmpty=receivedCompaction.length>compaction.length
    const reasoningState = {...reasoningCapture.state(),...(compaction.length?{anthropicCompaction:compaction}:{}),...(searchContent ? {anthropicToolSearchContent:searchContent} : {})}
    return {inputTransformations,contextManagement:{appliedEdits},...(compactionEmpty?{compactionEmpty:true}:{}),text,toolCalls:calls,reasoning:text===thinking?undefined:thinking||undefined,reasoningState,thinkingBlocks:reasoningState?.thinkingBlocks,usage:anthropicUsage({...usageFields,input_tokens:inputTokens,output_tokens:outputTokens},outputTokens),usageReported:{input:inputReported,output:outputReported},finishReason:finishReason||"end_turn",timing:{ttftMs:firstAt===null?null:Math.max(0,firstAt-started),genMs:firstAt===null?null:Math.max(0,lastAt-firstAt)}}
  }

  async probe(signal?: AbortSignal, prompt?: string): Promise<ProbeResult> {
    const c = await this.complete({
      messages: [{ role: "user", content: prompt?.trim() || "Reply with a short one-sentence greeting." }],
      maxOutputTokens: PROBE_MAX_TOKENS,
      signal,
    })
    return { ttftMs: c.timing.ttftMs, genMs: c.timing.genMs, outputTokens: c.usage.outputTokens }
  }
}

function safeParseArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Фабрика клиента по протоколу провайдера. */
export function createWorkerClient(provider: LLMProvider): WorkerLLMClient {
  if (provider.accountAuth === "chatgpt" || String(provider.models?.find(model=>model.id===provider.model)?.serverCompaction ?? provider.capabilities?.serverCompaction).startsWith('openai-')) return new ChatGptAdapter(provider)
  return provider.protocol === "anthropic" ? new AnthropicAdapter(provider) : new OpenAIAdapter(provider)
}

/** ChatGPT account tokens use the Codex Responses endpoint, not /v1/chat/completions. */
class ChatGptAdapter implements WorkerLLMClient {
  constructor(readonly provider: LLMProvider) {}
  async countTokens(opts:CompleteOptions):Promise<number> {
    if(this.provider.accountAuth==='chatgpt')throw new Error('input_tokens недоступен для ChatGPT account endpoint')
    const body=this.previewBody({...opts,ephemeralState:undefined,contextPolicy:undefined})
    const request={model:this.provider.model,input:body.input,instructions:body.instructions,...(body.tools?{tools:body.tools}:{})}
    const {signal,cleanup}=combineSignals(opts.signal,opts.timeoutMs??this.provider.limits.requestTimeoutMs)
    try {
      const response=await llmApiFetch(`${this.endpoint()}/input_tokens`,{method:'POST',headers:await this.headers(),body:JSON.stringify(request),signal},this.provider.useProxy!==false)
      if(!response.ok)throw new ProviderError(`input_tokens HTTP ${response.status}: ${await response.text()}`,response.status)
      const value=await response.json() as {input_tokens?:number}
      if(!Number.isSafeInteger(value.input_tokens)||value.input_tokens!<0)throw new Error('input_tokens вернул некорректный счётчик')
      return value.input_tokens!
    }finally{cleanup()}
  }
  private endpoint() { return this.provider.accountAuth==='chatgpt' ? 'https://chatgpt.com/backend-api/codex/responses' : `${this.provider.baseUrl.replace(/\/$/,'')}/responses` }
  private async headers():Promise<Record<string,string>> {
    if(this.provider.accountAuth!=='chatgpt')return {'content-type':'application/json',accept:'text/event-stream',authorization:`Bearer ${resolveApiKey(this.provider)??''}`}
    const auth=await chatGptAccess(this.provider.useProxy!==false)
    return {'content-type':'application/json',accept:'text/event-stream',authorization:`Bearer ${auth.token}`,originator:'mcp-hub',...(auth.accountId?{'ChatGPT-Account-Id':auth.accountId}:{}),...(auth.residency?{'x-openai-internal-codex-residency':auth.residency}:{})}
  }
  async compact(opts:CompleteOptions):Promise<WorkerCompletion> {
    const body=this.previewBody({...opts,ephemeralState:undefined,contextPolicy:undefined})
    // c16 (аудит c15, P1): prepareCapabilityBody уже выставил body.prompt_cache_key
    // и body.prompt_cache_options (cacheKey: run.chatId передаёт компактор) — но
    // прежний request собирался только из model/input/instructions/tools и
    // ТЕРЯЛ ключ шардинга. Без ключа OpenAI маршрутизировал /responses/compact
    // мимо тёплого кэша сессии и тарифицировал весь длинный префикс как uncached.
    const request={model:this.provider.model,input:body.input,instructions:body.instructions,...(body.tools?{tools:body.tools}:{}),...(body.prompt_cache_key?{prompt_cache_key:body.prompt_cache_key}:{}),...(body.prompt_cache_options?{prompt_cache_options:body.prompt_cache_options}:{})}
    const {signal,cleanup}=combineSignals(opts.signal,opts.timeoutMs??this.provider.limits.requestTimeoutMs)
    try {
      opts.admitAttempt?.(request as Record<string, unknown>, { index: 0, sentAttempts: 0 })
      opts.onRequestBody?.(request)
      const response=await llmApiFetch(`${this.endpoint()}/compact`,{method:'POST',headers:await this.headers(),body:JSON.stringify(request),signal},this.provider.useProxy!==false)
      if(!response.ok)throw new ProviderError(`Compaction HTTP ${response.status}: ${await response.text()}`,response.status)
      const json=await response.json() as {output?:Array<Record<string,unknown>>;usage?:Record<string,unknown>}
      if(!json.output?.some(item=>item.type==='compaction'))throw new Error('Ответ compact не содержит compaction item')
      return {text:'',toolCalls:[],reasoningState:{responsesReasoning:structuredClone(json.output)},usage:normalizeUsage(json.usage,'openai'),finishReason:'completed',timing:{ttftMs:null,genMs:null}}
    }finally{cleanup()}
  }

  previewBody(opts: CompleteOptions): Record<string, unknown> {
    const input: unknown[] = []
    const instructions: string[] = []
    for (const message of opts.messages) {
      if (message.role === "system") { instructions.push(message.content); continue }
      if (message.role === "tool") {
        input.push({ type: "function_call_output", call_id: message.toolCallId ?? message.toolName ?? "call", output: message.content })
        if(message.images?.length)input.push({role:"user",content:message.images.map(image=>({type:"input_image",image_url:`data:${image.mimeType};base64,${image.data}`}))})
        continue
      }
      if (message.role === "assistant") {
        if (message.reasoningState?.responsesToolSearchOutput) {
          if (message.reasoningState.responsesConfigurationUpdate) input.push(structuredClone(message.reasoningState.responsesConfigurationUpdate))
          input.push(...structuredClone(message.reasoningState.responsesToolSearchOutput))
          continue
        }
        if(message.reasoningState?.responsesConfigurationUpdate)input.push(structuredClone(message.reasoningState.responsesConfigurationUpdate))
        for(const item of message.reasoningState?.responsesReasoning ?? []) input.push(structuredClone(item))
        if (message.content) input.push({ role: "assistant", content: [{ type: "output_text", text: message.content }] })
        for (const call of message.toolCalls ?? []) input.push({ type: "function_call", call_id: call.id,
          name: call.name, arguments: JSON.stringify(call.arguments ?? {}) })
        continue
      }
      input.push({ role: "user", content: [
        { type: "input_text", text: message.content },
        ...(message.images ?? []).map((image) => ({ type: "input_image", image_url: `data:${image.mimeType};base64,${image.data}` })),
      ] })
    }
    const body: Record<string, unknown> = {
      model: this.provider.model,
      instructions: instructions.join("\n\n") || "You are a helpful coding assistant.",
      input, store: false, stream: true, include: ["reasoning.encrypted_content"],
      max_output_tokens: opts.maxOutputTokens ?? this.provider.capabilities.maxOutputTokens,
    }
    const effort = requestModel(this.provider, opts)?.reasoningEffort
    if (typeof effort === "string" && effort !== "default") body.reasoning = { effort }
    if (opts.tools?.length) body.tools = opts.tools.map((tool) => ({ type: "function", name: tool.name,
      description: tool.description, parameters: tool.inputSchema, strict: false }))
    prepareCapabilityBody(body, this.provider, opts)
    return body
  }

  async complete(opts: CompleteOptions): Promise<WorkerCompletion> {
    const body = this.previewBody(opts)
    const headers = await this.headers()
    const { signal, cleanup } = combineSignals(opts.signal, opts.timeoutMs ?? this.provider.limits.requestTimeoutMs)
    const started = Date.now()
    try {
      const res = await compatibleFetch(this.provider, opts, body, () => llmApiFetch(this.endpoint(), {
        method: "POST", headers, signal, body: JSON.stringify(body),
      }, this.provider.useProxy !== false))
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        throw new ProviderError(`ChatGPT: HTTP ${res.status}: ${detail}`, res.status,
          parseRetryAfter(res.headers), nonEmpty(parseRateLimitHeaders(res.headers)),
          classifyErrorKind(res.status, detail))
      }
      let text = "", firstAt: number | null = null, lastAt = started
      let calls: ToolCall[] = [], inputTokens = 0, outputTokens = 0, finishReason = "stop"
      let inputReported = false, outputReported = false
      const encrypted = new Map<string,Record<string,unknown>>()
      let toolSearchOutput: Array<Record<string, unknown>> | undefined
      const rawUsage: Record<string, unknown> = {}
      for await (const data of sseData(res)) {
        if (!data || data === "[DONE]") continue
        let event: Record<string, unknown>
        try { event = JSON.parse(data) as Record<string, unknown> } catch { continue }
        if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
          if (firstAt === null) firstAt = Date.now()
          lastAt = Date.now()
          text += event.delta
          opts.onTextDelta?.(event.delta)
        }
        if (event.type === "response.function_call_arguments.delta") {
          if (firstAt === null) firstAt = Date.now()
          lastAt = Date.now()
        }
        if(event.type === "response.output_item.done") {
          const item=event.item as Record<string,unknown>|undefined
          if((item?.type==='reasoning' || item?.type==='compaction') && typeof item.encrypted_content==='string')encrypted.set(String(item.id ?? encrypted.size),structuredClone(item))
        }
        if (event.type === "response.completed") {
          const response = event.response as { output?: Array<Record<string, unknown>>;
            usage?: { input_tokens?: number; output_tokens?: number }; status?: string } | undefined
          inputReported ||= typeof response?.usage?.input_tokens === "number"
          outputReported ||= typeof response?.usage?.output_tokens === "number"
          Object.assign(rawUsage, response?.usage)
          inputTokens = response?.usage?.input_tokens ?? inputTokens
          outputTokens = response?.usage?.output_tokens ?? outputTokens
          finishReason = response?.status ?? "stop"
          if (response?.output?.some(item => item.type === 'tool_search_call' || item.type === 'tool_search_output')) toolSearchOutput = structuredClone(response.output)
          const parts: string[] = []
          calls = []
          for (const item of response?.output ?? []) {
            if((item.type==='reasoning' || item.type==='compaction') && typeof item.encrypted_content==='string')encrypted.set(String(item.id ?? encrypted.size),structuredClone(item))
            if (item.type === "function_call") calls.push({ id: String(item.call_id ?? item.id ?? "call"),
              name: String(item.name ?? ""), arguments: safeParseArgs(typeof item.arguments === "string" ? item.arguments : "") })
            if (item.type === "message" && Array.isArray(item.content)) {
              for (const part of item.content as Array<{ type?: string; text?: string }>) {
                if (part.type === "output_text" && part.text) parts.push(part.text)
              }
            }
          }
          if (parts.length) text = parts.join("")
          break
        }
        if (event.type === "response.failed") {
          throw new ProviderError("ChatGPT не смог завершить ответ", 502)
        }
      }
      if (!outputReported && outputTokens <= 0) outputTokens = estimateOutputTokens(text, calls)
      if (!text && calls.length === 0) throw new ProviderError("ChatGPT вернул пустой ответ", 502, null, undefined, "empty-response")
      return observeCompletion(this.provider, { text, toolCalls: calls, reasoningState: encrypted.size || toolSearchOutput ? {...(encrypted.size ? {responsesReasoning:[...encrypted.values()]} : {}), ...(toolSearchOutput ? {responsesToolSearchOutput:toolSearchOutput} : {})} : undefined, usage: normalizeUsage({ ...rawUsage, input_tokens: inputTokens, output_tokens: outputTokens }, "openai"), usageReported: { input: inputReported, output: outputReported }, finishReason,
        timing: { ttftMs: firstAt === null ? null : Math.max(0, firstAt - started),
          genMs: firstAt === null ? null : Math.max(0, lastAt - firstAt) } }, body, res)
    } finally { cleanup() }
  }

  async probe(signal?: AbortSignal, prompt?: string): Promise<ProbeResult> {
    const result = await this.complete({ messages: [{ role: "user", content: prompt?.trim() || "Say hello." }],
      signal, maxOutputTokens: PROBE_MAX_TOKENS })
    return { ttftMs: result.timing.ttftMs, genMs: result.timing.genMs, outputTokens: result.usage.outputTokens }
  }
}

// ---------------------------------------------------------------------------
// Авто-обнаружение моделей (§discovery)
// ---------------------------------------------------------------------------

/** Фичи/модальности модели, снятые из «паспорта» /models (§2.6 п.1). */
export interface DiscoveredModelFeatures {
  vision?: boolean
  tools?: boolean
  jsonMode?: boolean
}

export interface DiscoveredModel {
  id: string
  contextTokens?: number
  label?: string
  /** Лимит выходных токенов из /models (§2.6): max_output_tokens / max_completion_tokens. */
  maxOutputTokens?: number
  /** Модальности/фичи (§2.6): vision, tools/function_calling, json_mode. */
  features?: DiscoveredModelFeatures
  /** Цена (только показ в карточке, в ротацию не идёт §2.6). */
  pricing?: { prompt?: number; completion?: number }
  /** Справочно в тултип модели (§2.6). */
  ownedBy?: string
  createdAt?: number
  /**
   * Откуда взялись метаданные реестра (Д43): `provider` — точное совпадение id
   * провайдера, `consensus` — согласие по другим хостам этой же модели
   * (консервативное: минимальный контекст, флаги только при единогласии).
   */
  registrySource?: "provider" | "consensus"
  /** Модель рассуждающая (по реестру) — подсказка для разбора thinking. */
  reasoning?: boolean
}

/**
 * Запрашивает список моделей, доступных ключу провайдера.
 *  - OpenAI-совместимые: GET {baseUrl}/models  → { data: [{ id, ... }] }
 *  - Anthropic:          GET {baseUrl}/v1/models → { data: [{ id, display_name }] }
 *
 * Стандартные ответы обоих API НЕ содержат размер контекста надёжно, поэтому
 * contextTokens берётся только если сервер его вернул (некоторые OpenAI-
 * совместимые прокси, напр. LM Studio/vLLM, кладут его в нестандартные поля).
 * `provider` — это view с уже выбранным ключом (apiKeyEnv резолвится из env).
 */
/**
 * Дополняет запись модели метаданными из реестра models.dev (Д43).
 *
 * Приоритет: ответ сервера ВЫШЕ реестра. Сервер — источник истины про свой
 * собственный эндпоинт, реестр лишь закрывает пробелы, которых в стандартном
 * `/models` нет by design (ни контекста, ни модальностей).
 */
function enrichFromRegistry(providerId: string, m: DiscoveredModel, preFetched?: RegistryHit | null): DiscoveredModel {
  if (!providerId) return m
  const hit = preFetched ?? lookupModel(providerId, m.id)
  if (!hit) return m
  const features: DiscoveredModelFeatures = { ...(m.features ?? {}) }
  if (features.vision === undefined && hit.vision) features.vision = true
  if (features.tools === undefined && hit.tools) features.tools = true
  return {
    ...m,
    contextTokens: m.contextTokens ?? hit.context,
    maxOutputTokens: m.maxOutputTokens ?? hit.output,
    features: Object.keys(features).length > 0 ? features : undefined,
    registrySource: hit.source,
    reasoning: m.reasoning ?? hit.reasoning,
  }
}

/**
 * Id провайдера в реестре: по хосту эндпоинта, затем по id оператора. Без хоста
 * провайдер с произвольным именем («nim», «my-nvidia») получал «консенсус» всех
 * хостов модели: окно nemotron-3-ultra занижалось с 1 000 000 до 202 800, а
 * уровни effort пропадали (замерено на живом integrate.api.nvidia.com).
 */
export function registryProviderId(provider: Pick<LLMProvider, "id" | "baseUrl">): string {
  try { return MODELS_DEV_HOSTS[new URL(provider.baseUrl).hostname] ?? provider.id } catch { return provider.id }
}

export async function discoverModels(provider: LLMProvider, signal?: AbortSignal): Promise<DiscoveredModel[]> {
  // ChatGPT account authentication exposes the Codex Responses endpoint, not a
  // standard /models API. Keep the locally configured subscription model list.
  if (provider.accountAuth === "chatgpt") return provider.models.map((model) => ({
    id: model.id, label: model.label, contextTokens: model.contextTokens,
    maxOutputTokens: model.maxOutputTokens, features: { tools: true },
  }))
  const isAnthropic = provider.protocol === "anthropic"
  const url = isAnthropic ? `${provider.baseUrl}/v1/models` : `${provider.baseUrl}/models`
  const headers: Record<string, string> = { "content-type": "application/json" }
  const key = resolveApiKey(provider)
  if (isAnthropic) {
    headers["anthropic-version"] = "2023-06-01"
    if (key) headers["x-api-key"] = key
  } else if (key) {
    headers.authorization = `Bearer ${key}`
  }

  const { signal: sig, cleanup } = combineSignals(signal, provider.limits.requestTimeoutMs)
  let res: Response
  try {
    res = await llmApiFetch(url, { method: "GET", headers, signal: sig }, provider.useProxy !== false)
  } catch (err) {
    cleanup()
    throw new ProviderError(`Сбой соединения при получении списка моделей: ${err instanceof Error ? err.message : String(err)}`, 0)
  }
  cleanup()
  if (!res.ok) {
    const text = await res.text().catch(() => "")
      throw new ProviderError(
        `HTTP ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        parseRetryAfter(res.headers),
        // §2.5 п.3: лимиты из заголовков ответа-ошибки для приоритета над классификатором.
        nonEmpty(parseRateLimitHeaders(res.headers)),
      )
  }
  const json = (await res.json().catch(() => ({}))) as {
    data?: Array<Record<string, unknown>>
    models?: Array<Record<string, unknown>>
  }
  const rows = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : []
  const out: DiscoveredModel[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : typeof row.name === "string" ? (row.name as string) : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    // Нестандартные поля с размером контекста, встречающиеся у OpenAI-совместимых.
    const ctxRaw =
      (row.context_length as unknown) ??
      (row.max_context_length as unknown) ??
      (row.context_window as unknown) ??
      ((row.meta as Record<string, unknown> | undefined)?.context_length as unknown)
    const contextTokens = typeof ctxRaw === "number" && Number.isFinite(ctxRaw) && ctxRaw > 0 ? Math.floor(ctxRaw) : undefined
    const label = typeof row.display_name === "string" ? row.display_name : undefined
    out.push(
      enrichFromRegistry(provider.capabilities?.modelsDev === "off" ? "" : registryProviderId(provider), {
        id,
        contextTokens,
        label,
        maxOutputTokens: extractMaxOutput(row),
        features: extractFeatures(row),
        pricing: extractPricing(row),
        ownedBy: typeof row.owned_by === "string" ? (row.owned_by as string) : undefined,
        createdAt: typeof row.created === "number" && Number.isFinite(row.created) ? (row.created as number) : undefined,
      }),
    )
  }
  // Д46: модели вне снимка (вышли позже него) добираем из живого реестра
  // models.dev — того же, которым пользуется opencode. Один сетевой запрос на
  // все промахи (кэш в памяти, TTL сутки); сбой сети обнаружению не мешает —
  // модель просто остаётся без метаданных, как до Д43.
  for (let i = 0; i < out.length; i++) {
    if (out[i].registrySource || provider.capabilities?.modelsDev === "off" || provider.capabilities?.modelsDev === "snapshot-only") continue
    const hit = await lookupModelOnline(registryProviderId(provider), out[i].id).catch(() => null)
    if (hit) out[i] = enrichFromRegistry(registryProviderId(provider), out[i], hit)
  }
  return out
}

/** Лимит выходных токенов из разных полей /models (§2.6 п.1). */
function extractMaxOutput(row: Record<string, unknown>): number | undefined {
  const top = row.top_provider as Record<string, unknown> | undefined
  const raw =
    (row.max_output_tokens as unknown) ??
    (row.max_completion_tokens as unknown) ??
    (top?.max_completion_tokens as unknown)
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined
}

/** Модальности/фичи модели из capabilities/features/supported_* (§2.6 п.1). */
function extractFeatures(row: Record<string, unknown>): DiscoveredModelFeatures | undefined {
  const caps = (row.capabilities ?? row.features) as Record<string, unknown> | string[] | undefined
  const has = (name: string): boolean => {
    if (Array.isArray(caps)) return caps.some((c) => typeof c === "string" && c.toLowerCase().includes(name))
    if (caps && typeof caps === "object") {
      for (const [k, v] of Object.entries(caps)) {
        if (k.toLowerCase().includes(name) && v) return true
      }
    }
    // Плоские supported_* поля (vLLM/Together).
    for (const [k, v] of Object.entries(row)) {
      if (k.toLowerCase().includes(name) && (v === true || v === "true")) return true
    }
    return false
  }
  const vision = has("vision")
  const tools = has("tool") || has("function")
  const jsonMode = has("json")
  if (!vision && !tools && !jsonMode) return undefined
  return { vision: vision || undefined, tools: tools || undefined, jsonMode: jsonMode || undefined }
}

/** Цена prompt/completion (OpenRouter-стиль, только для показа §2.6 п.1). */
function extractPricing(row: Record<string, unknown>): { prompt?: number; completion?: number } | undefined {
  const p = row.pricing as Record<string, unknown> | undefined
  if (!p || typeof p !== "object") return undefined
  const toNum = (v: unknown): number | undefined => {
    const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN
    return Number.isFinite(n) ? n : undefined
  }
  const prompt = toNum(p.prompt)
  const completion = toNum(p.completion)
  if (prompt === undefined && completion === undefined) return undefined
  return { prompt, completion }
}

// ---------------------------------------------------------------------------
// Д42: единая точка чтения рассуждения reasoning-моделей
// ---------------------------------------------------------------------------

/**
 * Достаёт рассуждение из message/delta независимо от имени поля у провайдера.
 *
 * Стандарт OpenAI поля рассуждения не описывает, поэтому каждый провайдер зовёт
 * его по-своему: Groq — `reasoning`; NVIDIA NIM, DeepSeek, Qwen —
 * `reasoning_content`; OpenRouter добавляет структурный массив
 * `reasoning_details`. Раньше имена были вписаны прямо в два парсера (JSON и
 * SSE), и каждый новый провайдер требовал правок в обоих. Теперь точка одна.
 */
export function pickReasoning(src: object | undefined): string {
  if (!src) return ""
  // Поля читаются как unknown (Reflect.get): типизированное сообщение ответа и сырой JSON — одинаково.
  for (const f of ["reasoning", "reasoning_content", "reasoning_text"]) {
    const v: unknown = Reflect.get(src, f)
    if (typeof v === "string" && v.length > 0) return v
  }
  // OpenRouter: reasoning_details = [{ type, text }, …]
  const details: unknown = Reflect.get(src, "reasoning_details")
  if (Array.isArray(details)) {
    let acc = ""
    for (const d of details) {
      const t = (d as Record<string, unknown> | null)?.text
      if (typeof t === "string") acc += t
    }
    return acc
  }
  return ""
}

/**
 * Ведущий инлайновый блок рассуждения: <think>…</think> и родственные теги.
 * Набор — по реальным семействам моделей (сверено с парсерами vLLM):
 * think — DeepSeek-R1/Qwen3/GLM/Nemotron; thinking — Claude-подобные шаблоны;
 * reasoning/reason — самодельные шаблоны; thought — Gemma/Granite-стиль;
 * seed:think — ByteDance Seed-OSS. Автоопределение срезает только ВЕДУЩИЙ
 * блок (рассуждение предшествует ответу); нестандартный тег задаётся явно
 * полем reasoningTag провайдера.
 */
const THINK_OPEN = /^\s*<(think|thinking|reasoning|reason|thought|seed:think)\s*>/i

/**
 * Маркер канального формата Harmony (gpt-oss): вместо тегов — сегменты
 * `<|channel|>имя<|message|>текст`. Появляется в content, когда провайдер
 * хостит gpt-oss без серверного парсера (vLLM без --reasoning-parser).
 */
const HARMONY_MARK = "<|channel|>"

/**
 * Разбор канального формата Harmony (gpt-oss). Каналы analysis/commentary —
 * рассуждение, канал final — ответ. Сегменты закрываются <|end|>/<|return|>/
 * <|call|> или следующим маркером. Если канала final нет (стрим оборвался) —
 * как и с незакрытым <think>: всё рассуждение, текста нет.
 */
export function splitHarmonyChannels(content: string): { text: string; reasoning: string } {
  const seg =
    /<\|channel\|>\s*(\w+)[^<]*<\|message\|>([\s\S]*?)(?=<\|end\|>|<\|return\|>|<\|call\|>|<\|start\|>|<\|channel\|>|$)/g
  const reasoningParts: string[] = []
  const finalParts: string[] = []
  let m: RegExpExecArray | null
  while ((m = seg.exec(content)) !== null) {
    if (m[1].toLowerCase() === "final") finalParts.push(m[2])
    else reasoningParts.push(m[2])
  }
  // Ни одного валидного сегмента — формат не Harmony, отдаём как есть.
  if (reasoningParts.length === 0 && finalParts.length === 0) return { text: content, reasoning: "" }
  return { text: finalParts.join("\n").trim(), reasoning: reasoningParts.join("\n").trim() }
}

/**
 * Д42: отделяет ВЕДУЩИЙ инлайновый блок рассуждения от финального ответа.
 *
 * Провайдер на vLLM/llama.cpp БЕЗ `--reasoning-parser` не выносит рассуждение в
 * отдельное поле, а оставляет прямо в `content` тегами <think>…</think>. Для
 * хаба это ТИХИЙ дефект, а не ошибка: `extractJsonObject` берёт ПЕРВЫЙ
 * сбалансированный {…}, а первым идёт ЧЕРНОВОЙ json из рассуждения. Замер до
 * правки: на ответе с черновиком внутри <think> хаб выбирал
 * {"tool":"fs__read","args":{"path":"ЧЕРНОВИК.txt"}} вместо настоящего вызова —
 * то есть читал НЕ ТОТ файл и об ошибке не сообщал.
 *
 * Тег ищем только В НАЧАЛЕ строки: рассуждение всегда предшествует ответу, а
 * привязка к началу не даёт срезать текст у модели, которая упоминает <think>
 * внутри самого ответа.
 */
export function splitLeadingReasoning(
  content: string,
  cfg?: { tagName?: string; startWithReasoning?: boolean; separator?: string },
): { text: string; reasoning: string } {
  // Явно заданный тег — путь AI SDK/opencode: срезаем ВСЕ вхождения.
  if (cfg?.tagName) {
    return extractTaggedReasoning(content, {
      tagName: cfg.tagName,
      startWithReasoning: cfg.startWithReasoning,
      separator: cfg.separator,
    })
  }
  // Канальный формат Harmony (gpt-oss) — маркеры вместо тегов; XML-путь
  // ниже его не понимает в принципе, поэтому ветка идёт первой.
  if (content.includes(HARMONY_MARK)) return splitHarmonyChannels(content)
  const open = content.match(THINK_OPEN)
  if (!open) return { text: content, reasoning: "" }
  const rest = content.slice(open[0].length)
  const close = rest.match(new RegExp(`</${open[1]}\\s*>`, "i"))
  // Незакрытый блок (стрим оборвался) — весь остаток считаем рассуждением.
  if (!close || close.index === undefined) return { text: "", reasoning: rest }
  return {
    text: rest.slice(close.index + close[0].length).trim(),
    reasoning: rest.slice(0, close.index),
  }
}

/**
 * Д44: разбор рассуждения по ЯВНО заданному тегу — алгоритм скопирован с
 * `extractReasoningMiddleware` из AI SDK (ai@7, src/middleware/
 * extract-reasoning-middleware.ts), на котором стоит opencode.
 *
 * ЗАЧЕМ ИМЕННО ТАК. Единого стандарта на тег нет и быть не может: у vLLM под
 * каждое семейство свой парсер (deepseek_r1, qwen3, granite, gpt-oss/harmony с
 * канальными маркерами вместо тегов). Поэтому opencode ничего не угадывает: имя
 * тега задаётся в конфиге и всегда ровно одно, а метаданные (в т.ч. «модель
 * рассуждающая») берутся из реестра models.dev.
 *
 * Отличия от автоопределения выше — намеренные:
 *   - здесь срезаются ВСЕ вхождения тега (флаги `gs`), как в AI SDK, потому что
 *     оператор явно объявил формат;
 *   - `startWithReasoning` покрывает модели, опускающие открывающий тег: текст
 *     дополняется им спереди, ровно как в оригинале.
 */
function extractTaggedReasoning(
  content: string,
  opts: { tagName: string; separator?: string; startWithReasoning?: boolean },
): { text: string; reasoning: string } {
  const separator = opts.separator ?? "\n"
  const openingTag = `<${opts.tagName}>`
  const closingTag = `</${opts.tagName}>`
  const text = opts.startWithReasoning ? openingTag + content : content

  const regexp = new RegExp(`${openingTag}(.*?)${closingTag}`, "gs")
  const matches = Array.from(text.matchAll(regexp))
  if (matches.length === 0) {
    // Незакрытый блок (обрыв генерации): весь остаток — рассуждение, иначе
    // черновик из него утёк бы в ответ (тот же тихий дефект, что и в Д42).
    const openAt = text.indexOf(openingTag)
    if (openAt >= 0) {
      return {
        text: text.slice(0, openAt).trim(),
        reasoning: text.slice(openAt + openingTag.length),
      }
    }
    return { text: content, reasoning: "" }
  }

  const reasoning = matches.map((m) => m[1]).join(separator)
  let out = text
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]
    const before = out.slice(0, m.index)
    const after = out.slice((m.index ?? 0) + m[0].length)
    out = before + (before.length > 0 && after.length > 0 ? separator : "") + after
  }
  return { text: out.trim(), reasoning }
}

// ---------------------------------------------------------------------------
// Устойчивый парсер финального JSON воркера (§5.3 п.4)
// ---------------------------------------------------------------------------

/**
 * Извлекает первый валидный JSON-объект из текста модели: снимает markdown-фенсы,
 * ищет сбалансированный объект (учёт строк/экранирования). null — если не найден.
 *
 * `requireAnyKey` — опциональная проверка формы: подходит только объект, у которого
 * есть хотя бы один из перечисленных ключей. Нужна для разбора финального отчёта:
 * без неё берётся ПЕРВЫЙ сбалансированный {…}, а первым в прозе может идти чужой
 * объект (черновик из рассуждения, пример схемы, сниппет кода) — тогда отчёт
 * «распознан», но пуст, и задача проваливается ЛОЖНО, хотя работа сделана.
 * Режим включается только явно: расширять поиск на пути tool-call опасно — там
 * лишний кандидат означает ВЫПОЛНЕНИЕ не того вызова (см. коммент про
 * splitLeadingReasoning).
 */
export function extractJsonObject(
  text: string,
  options?: { requireAnyKey?: readonly string[] },
): Record<string, unknown> | null {
  if (!text) return null
  // Снимаем ```json ... ``` / ``` ... ```
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates: string[] = []
  if (fenced) candidates.push(fenced[1])
  candidates.push(text)

  const requireAnyKey = options?.requireAnyKey
  if (!requireAnyKey?.length) {
    for (const candidate of candidates) {
      const obj = scanBalancedObject(candidate)
      if (obj) {
        try {
          const parsed = JSON.parse(obj)
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
        } catch {
          // пробуем следующий кандидат
        }
      }
    }
    return null
  }

  for (const candidate of candidates) {
    const hit = findObjectWithAnyKey(candidate, requireAnyKey)
    if (hit) return hit
  }
  /*
   * Отчёт целиком мог уехать внутрь строкового поля обёртки — в плоском тексте он
   * записан экранированными кавычками, и JSON.parse его не берёт. Разэкранируем и
   * просканируем ещё раз: содержательный ответ есть, терять его нельзя.
   */
  for (const candidate of candidates) {
    const unescaped = candidate.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\t/g, "\t")
    if (unescaped === candidate) continue
    const hit = findObjectWithAnyKey(unescaped, requireAnyKey)
    if (hit) return hit
  }
  return null
}

/** Перебирает ВСЕ сбалансированные {…} и возвращает первый с нужным ключом. */
function findObjectWithAnyKey(text: string, keys: readonly string[]): Record<string, unknown> | null {
  let from = 0
  for (;;) {
    const start = text.indexOf("{", from)
    if (start === -1) return null
    const raw = scanBalancedObjectAt(text, start)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>
          if (keys.some((key) => key in obj)) return obj
        }
      } catch {
        // Не JSON — пробуем следующую открывающую скобку.
      }
    }
    from = start + 1
  }
}

/** Находит первый сбалансированный {…}-фрагмент с учётом строковых литералов. */
function scanBalancedObject(text: string): string | null {
  const start = text.indexOf("{")
  return start === -1 ? null : scanBalancedObjectAt(text, start)
}

/** Сбалансированный {…}-фрагмент, начинающийся ровно на позиции `start`. */
function scanBalancedObjectAt(text: string, start: number): string | null {
  let depth = 0
  let inString = false
  let escape = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/**
 * Парсит tool-call из текстового ответа модели в json-prompt режиме.
 * Ожидается объект вида {tool, args} (или {tool, arguments}). null — не найден.
 */
export function parseJsonPromptToolCall(text: string): ToolCall | null {
  const obj = extractJsonObject(text)
  if (!obj) return null
  const name = typeof obj.tool === "string" ? obj.tool : typeof obj.name === "string" ? (obj.name as string) : ""
  if (!name) return null
  const rawArgs = (obj.args ?? obj.arguments) as unknown
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
  return { id: `jp_${Date.now().toString(36)}`, name, arguments: args }
}
