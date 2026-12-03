/**
 * ARCH7 7.8: константы, хелперы и внутренние типы DelegateService, общие для класса
 * и его частей (service-quotas / -pool / -probes / -outcome / -escalation / -run).
 */
import type { DelegateRequest, ProviderHealth, RotationPool, TaskStatus } from "./types"
import { DEFAULT_POOL_ID, DEFAULT_BUDGET_MODE, DEFAULT_MAX_HOLD_WAIT_MS } from "./providers-config"
import { WORKER_LOG_IMAGE_TOTAL_MAX_CHARS } from "./types"
import type { WorkerLogEntry } from "./types"

/**
 * Через сколько перепроверять память для уже принятой задачи, которую гейт не
 * пустил в работу. 5 с: освобождение памяти — событие завершения соседней задачи,
 * а это десятки секунд, поэтому опрашивать чаще смысла нет, реже — задача зря
 * простаивает после освобождения.
 */
export const MEMORY_RETRY_DELAY_MS = 5_000

/** Порог circuit breaker: столько подряд ошибок — провайдер временно отключается. */
export const BREAKER_THRESHOLD = 3

/** На сколько провайдер уходит в open-состояние breaker'а. */
export const BREAKER_COOLDOWN_MS = 60_000

// --- Ретраи по классам HTTP-ошибок провайдера (§A.2.1) -----------------------
/** Максимум повторов на 429 (rate limit) на том же провайдере. */
export const RETRY_429_MAX = 3

/** База экспоненциального backoff на 429, мс. */
export const BACKOFF_BASE_MS = 2_000

/** Потолок задержки backoff, мс. */
export const BACKOFF_CAP_MS = 60_000

/** Амплитуда джиттера backoff (±20 %). */
export const BACKOFF_JITTER = 0.2

/** Повторов на 5xx/сетевую ошибку на том же провайдере. */
export const RETRY_5XX_MAX = 1

/**
 * Д39: сколько раз на 5xx/таймауте разрешено сменить ЭНДПОИНТ внутри того же
 * провайдера, прежде чем уходить на другого провайдера. Раньше такой ротации не
 * было вовсе: повтор шёл на той же паре, и один медленный эндпоинт валил задачу,
 * хотя у провайдера рядом стояли живые модели (замерено на NVIDIA — таймаут
 * minimax-m3 при здоровых nemotron и glm-5.2 и неизрасходованном бюджете).
 * Потолок нужен как страховка от кружения по эндпоинтам: каждая ротация помечает
 * пару через failEndpoint, но при массовом сбое провайдера дешевле уйти сразу.
 */
export const RETRY_5XX_ROTATE_MAX = 3

/**
 * К2: максимум шагов восстановления после context-400 (сжатие и/или свитч окна).
 * Потолок нужен как страховка от патологии «сжали, всё равно 400, сжали...»:
 * каждый шаг лестницы либо уменьшает историю, либо увеличивает окно, поэтому
 * трёх шагов достаточно, а больше означало бы, что провайдер отдаёт 400 не
 * из-за размера, и цикл надо разрывать.
 */
/**
 * Роутер: сколько раз оркестратор может позвать воркеров за одну задачу.
 * Ограничение защищает квоты: без него зацикленная модель раздавала бы подзадачи
 * до упора по итерациям, сжигая суточные лимиты бесплатных провайдеров.
 */
export const ROUTER_MAX_WORKER_CALLS = 8

/**
 * Роутер: предел подзадач в ОДНОМ вызове. Держим на уровне пула параллелизма —
 * больше всё равно встанет в очередь, зато список подзадач не раздувает контекст.
 */
export const ROUTER_MAX_SUBTASKS_PER_CALL = 4

export const RETRY_CONTEXT_MAX = 3

// --- Начальный замер лимитов после дискавери (§2.6 п.2) ----------------------
/** Максимум моделей, замеряемых пробой за один раз (остальные — лениво). */
export const INITIAL_PROBE_MAX_MODELS = 10

/** Пауза между пробами моделей, мс (не спровоцировать RPM свежего ключа). */
export const INITIAL_PROBE_PAUSE_MS = 1_500

/** Промис-пауза без внешних зависимостей. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Н9: пауза, прерываемая AbortSignal (для минутного пейсера — «отложенный старт,
 * «не провал»). Резолвится либо по истечении ms, либо немедленно при abort'е
 * задачи (timeout/отмена оператором), не оставляя висящего таймера.
 */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** Задержка перед повтором на 5xx, мс. */
export const RETRY_5XX_DELAY_MS = 1_000

/**
 * Человекочитаемый срок ожидания: «6 ч 21 мин», «45 с». Нужен в сообщении
 * заказчику об исчерпании лимитов — сырые миллисекунды или «21600с» там
 * бесполезны.
 */
export function formatWaitRu(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total} с`
  const h = Math.floor(total / 3600)
  const m = Math.round((total % 3600) / 60)
  if (h === 0) return `${m} мин`
  return m > 0 ? `${h} ч ${m} мин` : `${h} ч`
}

/** Терминальные статусы задачи — из них переходов нет (см. `finish`). */
export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "done",
  "failed",
  "cancelled",
  "escalated",
])

// --- Активные пробы пула (§пробы) ---------------------------------------------
/** Период тика планировщика активных проб (сами пробы — по адаптивному интервалу эндпоинта). */
export const ACTIVE_PROBE_TICK_MS = 10_000

/** Максимум одновременно выполняющихся активных проб (низкий параллелизм, §пробы 4.4). */
export const ACTIVE_PROBE_CONCURRENCY = 2

/**
 * Д31: окно, по которому разносятся ПЕРВЫЕ пробы эндпоинтов после старта.
 * Держим коротким (минута): разнос нужен лишь чтобы не бить провайдера залпом,
 * а растягивание на весь часовой интервал приводило к голоданию хвоста списка
 * при частых рестартах.
 */
export const PROBE_STARTUP_SPREAD_MS = 60_000

/**
 * Через сколько перепроверять эндпоинт, которому запрещено тратить лимит
 * (удержание размерности, предиктивный блок, пейсинг, throttled). Заметно меньше
 * базового часового интервала: минутные удержания снимаются сами через минуту, и
 * ждать до следующего часа значило бы терять свежесть замеров без причины.
 */
export const PROBE_RECHECK_AFTER_HOLD_MS = 5 * 60_000

// --- Классификация квотного 429 (§квоты 2.2) ----------------------------------
/** Признаки квотного (дневного/недельного) лимита в тексте ошибки провайдера. */
export const QUOTA_429_RE = /\b(daily|weekly|per[ -]?day|per[ -]?week|quota|tpd|rpd|billing|usage limit|exceeded.{0,40}(day|week))\b/i

/** Retry-After дольше этого — считаем 429 квотным, а не минутным rate-limit. */
export const QUOTA_RETRY_AFTER_MIN_MS = 10 * 60_000

// --- Режим brute (§C.2.2) ----------------------------------------------------
/** Потолок параллельных попыток brute. */
export const BRUTE_MAX_ATTEMPTS = 3

// --- Персистентность (ТЗ «Персистентность») ----------------------------------
/** Интервал коалесинг-флаша грязных строк endpoint_state, мс (§3.1). */
export const STATE_FLUSH_INTERVAL_MS = 2_000

/** Задержка первого прогона janitor'а после старта, мс (§5). */
export const JANITOR_FIRST_DELAY_MS = 60_000

/** Интервал janitor'а, мс (§5, раз в 6 часов). */
export const JANITOR_INTERVAL_MS = 6 * 60 * 60 * 1000

// --- Журнал свитчей + ряд TPS (§3.3/§6.3) ------------------------------------
/** Ёмкость кольцевого журнала свитчей эндпоинтов. */
export const SWITCH_JOURNAL_CAP = 200

/** Ёмкость кольцевого ряда замеров TPS. */
export const TPS_SERIES_CAP = 500

/**
 * Д69: держит суммарный объём vision-кадров лога задачи в пределах бюджета.
 *
 * Лог задачи живёт в памяти процесса хаба. Предела на ОДНУ запись недостаточно:
 * записей до 200, и серия скриншотов легко даёт гигабайты — next-server в этой
 * песочнице уже получал OOM-kill, обрывая живые задачи как "hub_restarted".
 *
 * Выбрасываем кадры, начиная с САМЫХ СТАРЫХ записей: свежие кадры нужнее для
 * разбора. Текст сообщений не трогаем никогда — он и есть основная диагностика,
 * а его вклад в память несопоставимо мал.
 */
export function trimTaskLogImages(log: WorkerLogEntry[]): void {
  let total = 0
  for (const e of log) {
    if (!e.images) continue
    for (const img of e.images) total += img.data.length
  }
  if (total <= WORKER_LOG_IMAGE_TOTAL_MAX_CHARS) return

  for (const e of log) {
    if (total <= WORKER_LOG_IMAGE_TOTAL_MAX_CHARS) return
    if (!e.images) continue
    for (const img of e.images) total -= img.data.length
    // Пометка обязательна: молча пропавшие кадры выглядели бы как «модель их не
    // получала», а это прямо противоположный вывод при разборе vision-задачи.
    const dropped = e.images.length
    e.images = undefined
    e.text += ` [кадры (${dropped}) выгружены из журнала: исчерпан бюджет памяти]`
  }
}

/**
 * Аварийный пустой пул «по умолчанию»: возвращается resolvePool() лишь если
 * реестр вообще без пулов (нормализация такого не допускает — страховка типов).
 */
export function makeEmptyDefaultPool(): RotationPool {
  return {
    id: DEFAULT_POOL_ID,
    name: "LLM воркеры",
    role: "workers",
    strategy: "adaptive-speed",
    exploreRatio: 0.15,
    sticky: true,
    warmupSuccesses: 3,
    enabled: true,
    autoCompressHistory: true,
    maxHoldWaitMs: DEFAULT_MAX_HOLD_WAIT_MS,
    budgetMode: DEFAULT_BUDGET_MODE,
    endpoints: [],
    excludedEndpoints: [],
    isDefault: true,
  }
}

export interface BreakerState {
  consecutiveFailures: number
  openUntil: number
  lastDetail?: string
  lastHealth: ProviderHealth
}

export interface RuntimeCounters {
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  savedTokens: number
  inFlight: number
}

/**
 * Контекст выбора провайдера (§B.2.1): whitelist/imageCritical из запроса +
 * исключения. Опциональный `poolId` ограничивает авто-выбор эндпоинтами пула
 * (§5): при передаче DelegateTask поле подхватывается структурно.
 */
export interface SelectContext {
  request: DelegateRequest
  excludedProviders?: string[]
  poolId?: string | null
  /**
   * Живой размер диалога/тул-результатов задачи. Объявлены здесь, чтобы
   * кросс-провайдерный выбор оценивал вместимость контекста ровно так же, как
   * последующий `select()` внутри провайдера. DelegateTask эти поля уже имеет,
   * поэтому `selectProvider(undefined, task)` передаёт их структурно.
   */
  historyChars?: number
  historyTokens?: number
  toolResultChars?: number
  toolResultTokens?: number
}
