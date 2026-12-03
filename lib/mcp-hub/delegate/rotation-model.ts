/**
 * ARCH7 7.8: модель ротации — типы состояния эндпоинта, профилей квот и значков,
 * константы окон, порогов и скоринга, чистые хелперы. rotation.ts реэкспортирует
 * прежние публичные имена, импорты потребителей не меняются.
 */
import type { EndpointRef, LLMProvider, PoolBudgetMode, ProviderHealth, ProviderKey, ProviderModel, QuotaDimension, QuotaDimStatsPublic, RotationStrategy, ScoreWeights, VisionCapability } from "./types"
import { DEFAULT_SCORE_WEIGHTS } from "./providers-config"

// ===========================================================================
// Многомерные квоты и профили лимитов провайдер×модель (TZ-quota-profiles §1)
// ===========================================================================

/** Все размерности квоты, в порядке от секундных к календарным. */
export const QUOTA_DIMENSIONS: QuotaDimension[] = ["rps", "rpm", "tpm", "rph", "rpd", "rpw", "tokens-day", "tokens-week"]

/**
 * Короткие скользящие размерности (секунда и минута) — короткое удержание,
 * событие `rate`. rps живёт по той же семантике, что rpm, только окно 1 с:
 * освобождается само в пределах секунды, поэтому ожидание всегда
 * предпочтительнее провала.
 */
export const MINUTE_DIMS: ReadonlySet<QuotaDimension> = new Set<QuotaDimension>(["rps", "rpm", "tpm"])

/** Н3: почасовая (скользящий час) размерность запросов — среднее удержание. */
export const HOUR_DIMS: ReadonlySet<QuotaDimension> = new Set<QuotaDimension>(["rph"])

/** Токеновые размерности (единица — токены, не запросы). */
export const TOKEN_DIMS: ReadonlySet<QuotaDimension> = new Set<QuotaDimension>(["tpm", "tokens-day", "tokens-week"])

/**
 * Период окна каждой размерности, мс (Д39, барьер 2). Нужен, чтобы сравнивать
 * размерности по ДЛИНЕ окна, а не по имени.
 */
export const DIM_WINDOW_MS: Readonly<Record<QuotaDimension, number>> = {
  rps: 1_000,
  rpm: 60_000,
  tpm: 60_000,
  rph: 3_600_000,
  rpd: 86_400_000,
  rpw: 604_800_000,
  "tokens-day": 86_400_000,
  "tokens-week": 604_800_000,
}

/** Размерности одного рода (запросы/токены) — сравнивать можно только внутри рода. */
export function sameKind(a: QuotaDimension, b: QuotaDimension): boolean {
  return TOKEN_DIMS.has(a) === TOKEN_DIMS.has(b)
}

/** Один выученный лимит размерности (§1.2). limit=0 — ещё не пойман. */
export interface LearnedLimit {
  limit: number
  hits: number
  source: "429" | "headers" | "declared"
  updatedAt: number
  /**
   * Внутренний счётчик наблюдений «потребление превысило лимит без 429»
   * (§3.4, протухание). НЕ публичный, НЕ персистится.
   */
  overshoots?: number
  /**
   * Ручной 0 (declared): ось безлимитна — enforcement её не блокирует, а обучение
   * (429/headers) по ней заморожено. limit хранится = 0. Персистится.
   */
  unlimited?: boolean
  /**
   * Д73: последнее значение ОТ КАЖДОГО источника отдельно (в отличие от
   * `limit`/`source`, где хранится лишь победивший по приоритету). Нужен, чтобы
   * показать «все известные значения» в форме и удалять лимиты одного источника
   * (сброс по источнику), не теряя значения других. Персистится.
   */
  bySource?: Partial<Record<"429" | "headers" | "declared", { limit: number; updatedAt: number }>>
}

/** Профиль лимитов пары провайдер×модель (§1.2): обучение общее на пару. */
export interface QuotaProfile {
  providerId: string
  model: string
  limits: Partial<Record<QuotaDimension, LearnedLimit>>
}

/**
 * 2.3 (наблюдаемость): одно наблюдение практического лимита — обновление
 * профиля пары. Сервис журналирует его событием `limit_observed`, чтобы
 * оператор видел, ОТКУДА взялся лимит и как он менялся.
 */
export interface LimitObservation {
  providerId: string
  model: string
  dimension: QuotaDimension
  source: "429" | "headers" | "declared"
  /**
   * Ключ, с которого пришло наблюдение — СПРАВОЧНЫЙ контекст, не ключ агрегации.
   * Заполняется только для source="429" (у declared/headers источник —
   * провайдер-уровень, конкретного ключа нет). Выученный лимит по-прежнему общий
   * на все ключи пары провайдер×модель (P2/P3), keyId его НЕ разделяет.
   */
  keyId?: string
  /** Предыдущее значение лимита (0 — размерность ещё не была известна). */
  from: number
  /** Новое значение лимита. */
  to: number
  at: number
}

/** 2.3: сколько наблюдений держим в очереди, если сервис их не сливает. */
export const LIMIT_OBSERVATIONS_MAX = 200

/** Стабильный ключ профиля (провайдер × модель, БЕЗ ключа — P2/P3/P4). */
export function profileKey(providerId: string, model: string): string {
  return `${providerId}\u0000${model}`
}

/** Скользящее минутное окно rpm/tpm, мс. */
export const MINUTE_MS = 60_000

/** Окно rps — скользящая секунда. Счётчик переиспользует отметки minuteRequests. */
export const SECOND_MS = 1_000

/**
 * Джиттер секундного удержания. У MINUTE_JITTER_MS (2 с) шкала больше самого
 * секундного окна — с ним rps-удержание держало бы эндпоинт в 2–3 раза дольше
 * лимита; секундной шкале — секундный разброс.
 */
export const SECOND_JITTER_MS = 250

/** Н3: скользящее часовое окно rph, мс. */
export const HOUR_MS = 60 * 60_000

/** Джиттер к концу минутного удержания, мс (1–3 с). */
export const MINUTE_JITTER_MS = 2_000

/** Н3: джиттер к концу часового удержания rph, мс. */
export const HOUR_JITTER_MS = 5_000

/** Запас безопасности предиктивного удержания (§3.3): календарные окна. */
export const PREDICT_SAFETY_CALENDAR = 0.95

/** Запас безопасности предиктивного удержания (§3.3): минутные окна (можно упереться). */
export const PREDICT_SAFETY_MINUTE = 1.0

/**
 * Н9: запас безопасности минутного ТОКЕНОВОГО окна (tpm). Ниже 1.0 — не стартуем
 * итерацию, если `minuteTokens + оценка > tpm × 0.95`, чтобы всплеск токенов не
 * пробивал лимит (в отличие от rpm, где точный резерв даёт in-flight-счётчик).
 */
export const PREDICT_SAFETY_TPM = 0.95

/**
 * Н9: множитель интервала минутного пейсера. Обязан быть ≥ 1.0 — иначе пейсер
 * сам разгоняет темп выше RPM и провоцирует 429. 1.05 даёт небольшой запас на
 * дрейф часов провайдера: интервал = 60000/rpm × 1.05 мс между стартами.
 */
export const PACE_FACTOR = 1.05

/**
 * 2.1 (budget pacing): во сколько раз в режиме `steady` разрешено обгонять
 * равномерный целевой темп календарного окна. 1.0 — жёстко равномерно (любой
 * всплеск ждёт), 1.5 — компромисс из ТЗ: короткие пики допустимы, но квота
 * доживает до конца окна. В режиме `burst` пейсинг окна не применяется вообще.
 */
export const STEADY_BUDGET_OVERSHOOT = 1.5

/** Протухание выученного лимита (§3.4): нет 429 размерности дольше этого. */
export const LIMIT_FORGET_MS = 14 * 24 * 60 * 60 * 1000

/** Сколько раз потребление должно превысить лимит без 429, чтобы забыть его (§3.4). */
export const LIMIT_FORGET_OVERSHOOTS = 3

/** Читает лёгкую проекцию ошибки провайдера для классификатора размерности (§2.1). */
export interface QuotaErrorInfo {
  status?: number
  retryAfterMs?: number | null
  message?: string
}

/**
 * Классифицирует 429 по размерности квоты (§2.1). Приоритет — текст тела, затем
 * величина retry-after; без признаков → "unknown". Различение rpm/tpm и
 * rpd/tokens-day по локальным счётчикам (§2.2) делает уже ротатор — здесь
 * короткое окно по умолчанию даёт `rpm`, длинное — `tokens-day`.
 */
export function classifyQuotaDimension(err: QuotaErrorInfo): QuotaDimension | "unknown" {
  const text = (err.message ?? "").toLowerCase()
  // 1. По тексту тела (приоритетный сигнал). rps распознаём ТОЛЬКО по явному
  // тексту: короткий retry-after (1–2 с) слишком часто сопровождает и rpm-429,
  // эвристика по нему приписывала бы минутным лимитам секундную размерность.
  if (/requests?\s*per\s*second|\brps\b/.test(text)) return "rps"
  // Д85 (dahl, живой прогон s21): 429 model_concurrency — это НЕ квота, а занятый
  // слот конкурентности с честным Retry-After≈10 с (замер: слот реально свободен
  // через ~6 с). Раньше текст не распознавался и при RA≤90 с уходил в ветку rpm:
  // удержание до КОНЦА минуты + джиттер держало живой эндпоинт до ~70 с и
  // скармливало очередь серии acquire=null («модель недоступна: лимиты/breaker»,
  // 202 из 222 провалов X0). Размерность rps даёт удержание = max(RA, сброс
  // секунды) + секундный джиттер ≈ RA, т.е. честные ~10 с.
  if (/model_concurrency|concurrency capacity|at concurrency/.test(text)) return "rps"
  if (/tokens?\s*per\s*minute|\btpm\b/.test(text)) return "tpm"
  if (/requests?\s*per\s*minute|\brpm\b|rate ?limit.*minute.*request/.test(text)) return "rpm"
  if (/requests?\s*per\s*hour|\brph\b|hourly.*request/.test(text)) return "rph" // Н3
  if (/requests?\s*per\s*week|\brpw\b|weekly.*request/.test(text)) return "rpw" // Н3
  if (/tokens?\s*per\s*week|weekly/.test(text)) return "tokens-week"
  if (/requests?\s*per\s*day|\brpd\b|daily.*request/.test(text)) return "rpd"
  if (/tokens?\s*per\s*day|daily\s*quota|daily.*token/.test(text)) return "tokens-day"
  // 2. По retry-after, если текст не распознан.
  const ra = err.retryAfterMs
  if (typeof ra === "number" && ra > 0) {
    if (ra <= 90_000) return "rpm" // короткое окно (rpm/tpm — уточнит §2.2)
    if (ra <= 6 * 60 * 60_000) return "tokens-day" // длинное окно (или rpd — уточнит §2.2)
    return "tokens-day" // очень длинное → окно провайдера (day/week — по §2.4)
  }
  // 3. Без признаков.
  return "unknown"
}

/** Сериализует активные раздельные удержания в JSON (истёкшие отбрасываются). */
export function serializeHeldByDim(held: Partial<Record<QuotaDimension, number>>, now: number): string | null {
  const active: Partial<Record<QuotaDimension, number>> = {}
  let any = false
  for (const d of Object.keys(held) as QuotaDimension[]) {
    const v = held[d]
    if (v !== undefined && v > now) {
      active[d] = v
      any = true
    }
  }
  return any ? JSON.stringify(active) : null
}

/** Разбирает JSON раздельных удержаний (кривой/пустой → {}). */
export function parseHeldByDim(raw: string | null | undefined): Partial<Record<QuotaDimension, number>> {
  if (!raw) return {}
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>
    const out: Partial<Record<QuotaDimension, number>> = {}
    for (const d of QUOTA_DIMENSIONS) {
      const v = obj[d]
      if (typeof v === "number" && Number.isFinite(v)) out[d] = v
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Сериализация скользящего часа запросов (`rph`, схема v5) — только метки внутри
 * окна. Пустое окно даёт null, чтобы не хранить `"[]"` для каждого эндпоинта.
 */
export function serializeHourRequests(list: number[], now: number): string | null {
  const from = now - HOUR_MS
  const live = list.filter((t) => t >= from)
  return live.length > 0 ? JSON.stringify(live) : null
}

/**
 * Разбор скользящего часа запросов из персиста с отсечением устаревших меток.
 *
 * Отсечение обязано происходить на загрузке: окно СКОЛЬЗЯЩЕЕ, и если хаб стоял
 * два часа, все метки уже вне окна — восстановить их «как есть» значило бы
 * держать эндпоинт заблокированным по несуществующему расходу. Кривой JSON и
 * нечисловые элементы игнорируются (тот же контракт, что у parseHeldByDim).
 */
export function parseHourRequests(raw: string | null | undefined, now: number): number[] {
  if (!raw) return []
  try {
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    const from = now - HOUR_MS
    return arr.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= from).sort((a, b) => a - b)
  } catch {
    return []
  }
}

/** Разбирает JSON лимитов профиля (кривой/пустой → {}). */
/** Д73: безопасно восстанавливает per-source значения из JSON профиля. */
function sanitizeBySource(raw: unknown): LearnedLimit["bySource"] {
  if (!raw || typeof raw !== "object") return undefined
  const src = raw as Record<string, unknown>
  const out: NonNullable<LearnedLimit["bySource"]> = {}
  for (const k of ["429", "headers", "declared"] as const) {
    const v = src[k] as { limit?: unknown; updatedAt?: unknown } | undefined
    if (!v || typeof v.limit !== "number" || !Number.isFinite(v.limit)) continue
    // declared=0 — намеренный маркер безлимита, его надо СОХРАНИТЬ. Для headers/429
    // 0 или отрицательное — это «нет данных», отбрасываем.
    const keep = k === "declared" ? v.limit >= 0 : v.limit > 0
    if (keep) out[k] = { limit: v.limit, updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now() }
  }
  return Object.keys(out).length ? out : undefined
}

export function parseProfileLimits(raw: string | null | undefined): Partial<Record<QuotaDimension, LearnedLimit>> {
  if (!raw) return {}
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>
    const out: Partial<Record<QuotaDimension, LearnedLimit>> = {}
    for (const d of QUOTA_DIMENSIONS) {
      const v = obj[d] as Partial<LearnedLimit> | undefined
      const unlim = (v as { unlimited?: unknown } | undefined)?.unlimited === true
      if (v && typeof v.limit === "number" && Number.isFinite(v.limit) && (v.limit > 0 || unlim)) {
        out[d] = {
          limit: v.limit,
          hits: typeof v.hits === "number" ? v.hits : 0,
          source: v.source === "headers" ? "headers" : v.source === "declared" ? "declared" : "429",
          updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now(),
          overshoots: 0,
          unlimited: unlim || undefined,
          bySource: sanitizeBySource((v as { bySource?: unknown }).bySource),
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** Порог circuit breaker пары. */
export const PAIR_BREAKER_THRESHOLD = 3

/**
 * Д73: атрибуция квотного 429. `OWN_SHARE` — если своя доля потребления ключа
 * ниже этого при заметном вкладе ДРУГИХ моделей, 429 считаем общим лимитом
 * провайдера, а не своим (модель не пессимизируем). `CEILING` — доля от РУЧНОГО
 * провайдерского лимита, при которой суммарное потребление признаём «у потолка».
 */
export const ACCOUNT_WIDE_OWN_SHARE = 0.7

export const ACCOUNT_WIDE_CEILING = 0.9

/** Д73: срок жизни подсказки «похоже на общий лимит» (25 ч — перекрывает суточное окно). */
export const ACCOUNT_WIDE_HINT_TTL_MS = 25 * 60 * 60 * 1000

/** Cooldown open-состояния пары. */
const PAIR_BREAKER_COOLDOWN_MS = 60_000

/**
 * Бан «мёртвого» эндпоинта (Д78). Каждое открытие breaker жёстким сбоем
 * (health "error": 5xx/сеть/таймаут) без единого успеха между открытиями —
 * одно подтверждение смерти. После DEAD_BAN_STRIKES подтверждений подряд
 * эндпоинт банится на DEAD_BAN_MS: исключается из выбора БЕЗ half-open проб
 * (жёсткий бан, решение заказчика), причина видна в диагностике no_provider.
 * Квотные 429 и context_overflow страйк НЕ дают — это не смерть эндпоинта.
 * Бан переживает рестарт 1:1 (в отличие от breaker→half-open), иначе HMR/
 * рестарт в dev сбрасывал бы сутки бана и снова жёг время на мёртвый API.
 */
export const DEAD_BAN_STRIKES = 3

export const DEAD_BAN_MS = 24 * 60 * 60 * 1000

/** Коэффициент EWMA (доля нового замера) для задержки и скорости. */
export const EWMA_ALPHA = 0.3

/** Множитель задержки над средней, после которого пара считается «медленной» (failover). */
export const SLOW_FACTOR = 2.5

/** Минимальная база для сравнения «медленности», мс (чтобы шум не триггерил). */
export const SLOW_FLOOR_MS = 2_000

// --- adaptive-speed --------------------------------------------------------
/** Если у эндпоинта не было трафика дольше этого — принудительно перепроверяем (explore stale). */
export const STALE_MS = 15 * 60_000

/**
 * Exploit-группа «лучших» (§2.2): в неё входят эндпоинты, чей score ≥ этой доли
 * от лидера. Основной трафик делится между ними взвешенно по score, а не уходит
 * строго топ-1 — «лучшИМ эндпоинтАМ» из ТЗ.
 */
export const EXPLOIT_TOP_MARGIN = 0.9

/**
 * Запас под ответ модели при оценке «влезает ли контекст» (доля окна).
 * Единый источник — окно профиля worker (CONTEXT_TABLE.worker.window, ARCH7 7.3). Пре-фильтр `fits()` и пороги
 * пре-флайта обязаны считать жёсткую границу одинаково, иначе ротатор пропустит
 * эндпоинт, который пре-флайт тут же забракует.
 */

/**
 * Н5: адаптивная доля explore. `exploreEff = exploreRatio × (1 + K × (1 −
 * topSize/candidates))` — чем меньше эндпоинтов в топ-группе, тем чаще пробуем
 * остальных. K — сила адаптации (до ×(1+K) при топ-группе из одного).
 */
export const EXPLORE_ADAPT_K = 1

/** Н5: верхний кламп адаптивной доли explore. */
export const EXPLORE_MAX = 0.5

/**
 * Н5: пол веса кандидата во взвешенном explore — чтобы даже эндпоинт с нулевым
 * score изредка получал шанс (вдруг ожил), но «почти топ» перепроверялся чаще.
 */
export const EXPLORE_WEIGHT_FLOOR = 0.05

/**
 * Н11: минимальный интервал между принудительными stale-перепроверками ОДНОГО
 * эндпоинта. Не даёт первым запросам после простоя пула хлынуть подряд на самые
 * залежавшиеся (часто худшие) эндпоинты.
 */
export const STALE_REPROBE_MIN_INTERVAL_MS = STALE_MS

/**
 * 2.2: нижний кламп множителя «запаса квоты» к score внутри exploit-группы.
 * Эндпоинт с почти исчерпанным календарным окном депроритизируется, но не
 * исключается полностью — иначе пул терял бы возможность узнать, что окно уже
 * сброшено.
 *
 * Д42: было 0.3, и это создавало МЁРТВУЮ ЗОНУ. Множитель равен доле остатка
 * квоты, поэтому кламп в 0.3 склеивал в одно значение весь диапазон остатка от
 * 30% до 0: замер показывал одинаковую долю трафика (19.3%) и при 30%, и при
 * 10% остатка — то есть ровно там, где осторожность нужнее всего, реакция
 * пропадала. Порог опущен до 0.02: весь ранее работавший участок (остаток ≥ 2%)
 * проходит через кламп без изменений, а ниже него множитель продолжает падать
 * монотонно вместо плато. Полное исчерпание окна — работа предиктивного
 * удержания (§3.3), а не скоринга.
 */
export const QUOTA_HEADROOM_FLOOR = 0.02

/**
 * Д45: минимальный резерв вывода в токенах. Ниже него effectiveMaxOut не
 * урезает: запрос, которому не хватает даже этого, отсекает fitsBudget честным
 * отказом, а не молчаливым нулевым бюджетом ответа.
 */
// OUT_RESERVE_FLOOR — пол окна профиля worker (CONTEXT_TABLE.worker.window.minEffective): он нужен и порогам сжатия (Д76).

/**
 * Seed'ит avgTps/avgTtftMs из «холодного» probe-замера (§1.5), но ТОЛЬКО если
 * рабочей статистики ещё нет (значение === 0). Реальные EWMA-замеры probe не
 * перетирает — холодная оценка нужна лишь чтобы у неопробованного эндпоинта уже
 * была величина в единицах TPS для score/ранжирования.
 */
export function seedColdSpeed(
  s: { avgTps: number; avgTtftMs: number },
  speed?: { genMs?: number | null; ttftMs?: number | null; outputTokens?: number },
): void {
  if (!speed) return
  const genMs = speed.genMs ?? 0
  const out = speed.outputTokens ?? 0
  if (genMs > 0 && out > 0 && s.avgTps === 0) s.avgTps = (out / genMs) * 1000
  const ttft = speed.ttftMs ?? 0
  if (ttft > 0 && s.avgTtftMs === 0) s.avgTtftMs = ttft
}

/** Эффективный размер контекстного окна модели (её contextTokens или дефолт провайдера). */
export function modelContext(provider: LLMProvider, model: ProviderModel): number {
  return model.contextTokens && model.contextTokens > 0 ? model.contextTokens : provider.capabilities.maxContextTokens
}

// ===========================================================================
// Квоты (§квоты): окно потребления, автообучение лимита, «мягкое» замедление
// ===========================================================================

/** Настройки окна квоты провайдера (проекция ProviderLimits для ротатора). */
export interface QuotaWindowConfig {
  window: "day" | "week"
  /** Час (UTC, 0–23) сброса окна. */
  resetHour: number
  /** День недели сброса для window="week" (ISO: 1=пн … 7=вс). */
  resetDay: number
  /** Порог «мягкого» лимита: доля от лучшей скорости окна (0 = выключено). */
  slowdownFactor: number
}

/** Дефолт окна квоты: суточное, сброс в 00:00 UTC, порог замедления 0.4. */
export const DEFAULT_QUOTA_WINDOW: QuotaWindowConfig = { window: "day", resetHour: 0, resetDay: 1, slowdownFactor: 0.4 }

export const DAY_MS = 24 * 60 * 60 * 1000

/** Начало ТЕКУЩЕГО окна квоты для настроек cfg (epoch ms, UTC-границы). */
export function quotaWindowStart(cfg: QuotaWindowConfig, now = Date.now()): number {
  const d = new Date(now)
  let s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), cfg.resetHour)
  if (s > now) s -= DAY_MS
  if (cfg.window === "week") {
    const wd = new Date(s).getUTCDay() // 0=вс … 6=сб
    const iso = wd === 0 ? 7 : wd // ISO 1=пн … 7=вс
    s -= ((iso - cfg.resetDay + 7) % 7) * DAY_MS
  }
  return s
}

/** Момент СЛЕДУЮЩЕГО сброса окна квоты (epoch ms). */
export function quotaWindowReset(cfg: QuotaWindowConfig, now = Date.now()): number {
  return quotaWindowStart(cfg, now) + (cfg.window === "week" ? 7 * DAY_MS : DAY_MS)
}

/**
 * Н3: начало текущих КАЛЕНДАРНЫХ суток (epoch ms) с учётом часа сброса окна.
 * Считается независимо от того, настроен ли провайдер на day или week — суточная
 * аналитика (rpd/tokens-day) должна вестись всегда.
 */
export function dayWindowStart(cfg: QuotaWindowConfig, now = Date.now()): number {
  return quotaWindowStart({ ...cfg, window: "day" }, now)
}

/** Н3: начало текущей КАЛЕНДАРНОЙ недели (epoch ms) — всегда, независимо от cfg.window. */
export function weekWindowStart(cfg: QuotaWindowConfig, now = Date.now()): number {
  return quotaWindowStart({ ...cfg, window: "week" }, now)
}

/** EWMA-коэффициент автообучения квоты (доля нового замера потреблённых токенов). */
export const QUOTA_LEARN_ALPHA = 0.5

/** Минимум успешных замеров окна, прежде чем детект замедления активен. */
export const SLOWDOWN_MIN_SAMPLES = 3

/**
 * Размер окна скользящей медианы TPS для детекта замедления. Мгновенный TPS
 * (tokens/gen_ms) на коротких генерациях раздувается на порядок (шум замера),
 * поэтому и пик окна, и сравнение с порогом считаются по медиане последних
 * N замеров — одиночный выброс не задирает базу и не даёт ложных срабатываний.
 */
export const SLOWDOWN_MEDIAN_WINDOW = 5

/** Медиана непустого массива чисел (не мутирует вход). */
export function medianOf(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** Сколько подряд «медленных» замеров нужно, чтобы пометить эндпоинт throttled. */
export const SLOWDOWN_CONSECUTIVE = 2

/** Штраф score замедленного (throttled) эндпоинта — трафик уходит на быстрые. */
export const THROTTLE_SCORE_PENALTY = 0.2

/**
 * Д38: штраф score «структурно медленного» эндпоинта (isSlow: средняя задержка
 * выше SLOW_FACTOR × средней по остальным). Такой эндпоинт берётся последним, но
 * НЕ исключается — если он ускорится, замеры вернут ему score. Штраф применяется
 * к КОНКРЕТНОЙ паре провайдер+модель (EndpointState заведён на stateKey), поэтому
 * та же модель у другого, быстрого провайдера не задета.
 */
export const SLOW_SCORE_PENALTY = 0.3

/**
 * Д38: минимальный интервал между explore-пробами структурно медленного
 * эндпоинта. Нужен из-за петли обратной связи: понижая score, штраф выбивает
 * эндпоинт из exploit-группы, из-за чего topSize падает и адаптивная доля
 * explore (EXPLORE_ADAPT_K) РАСТЁТ — то есть пессимизация сама по себе начинала
 * отдавать медленному больше трафика (замерено 24% при exploreRatio 0.15 на пуле
 * из двух эндпоинтов, где explore всегда попадает в единственного «остального»).
 * Проба медленного стоит десятки секунд, поэтому пробуем его редко, но регулярно —
 * ускорится, и замеры вернут ему score.
 */
export const SLOW_REPROBE_MIN_INTERVAL_MS = 5 * 60_000

// ===========================================================================
// PoolRotator — кросс-провайдерная ротация ЭНДПОИНТОВ пула (§5, §6)
// ===========================================================================

/** Служебный оверхед промпта (system/схемы), токены — как в service.estimateNeededTokens. */

// --- score-функция выбора эндпоинта (§1.6) ---------------------------------
/**
 * Веса компонентов score эндпоинта в рабочей фазе adaptive-speed. Выбор больше
 * не сводится к «максимум TPS»: учитываем скорость генерации (TPS), отзывчивость
 * (TTFT), надёжность (доля успехов) и свежесть замеров. Дефолтные веса —
 * DEFAULT_SCORE_WEIGHTS (§1.6), оператор может переопределить их на уровне
 * пула (RotationPool.scoreWeights); перед применением веса нормируются к сумме 1.
 */
export function effectiveWeights(w?: ScoreWeights): ScoreWeights {
  const src = w ?? DEFAULT_SCORE_WEIGHTS
  const sum = src.tps + src.ttft + src.reliability + src.recency
  if (!(sum > 0)) return DEFAULT_SCORE_WEIGHTS
  return { tps: src.tps / sum, ttft: src.ttft / sum, reliability: src.reliability / sum, recency: src.recency / sum }
}

/**
 * Период полураспада «уверенности» в замере (§2.6): чем дольше эндпоинт не
 * получал трафика, тем меньше доверия его агрегатам. confidence = 0.5^(age/T),
 * не ниже DECAY_FLOOR — застаревшая статистика теряют приоритет, но эндпоинт не
 * исключается (его перепроверят фоновый probe/explore/калибровка).
 */
export const DECAY_HALFLIFE_MS = 10 * 60_000

export const DECAY_FLOOR = 0.25

/** Cooldown half-open (§2.7): совпадает с общим breaker-cooldown пары/эндпоинта. */
export const HALF_OPEN_COOLDOWN_MS = PAIR_BREAKER_COOLDOWN_MS

/**
 * P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5): база и потолок экспоненциального backoff для
 * health "provider-busy" (429 "service overload" — providerCode 1305 / текст "overload",
 * см. isProviderBusy429() в service-quotas.ts). Это НЕ лимит аккаунта (то считает
 * recordQuotaDim/календарное окно, не трогаем), а временная перегрузка на стороне
 * провайдера — ждать нужно растущими интервалами, а не до конца календарного окна.
 *
 * Формула и сама конвенция (база × 2^(n-1), с потолком) НЕ придуманы с нуля — это тот же
 * паттерн, что уже применяется в lib/mcp-hub/code-index/worker-host.ts:scheduleRestart()
 * (RESTART_BASE_DELAY_MS × 2^(n-1)) для перезапуска воркера индекса кода.
 * 2с → 4с → 8с → 16с → 32с → 64с → 128с → 256с → потолок 300с (5 мин): для временной
 * перегрузки провайдера этого достаточно, не держать эндпоинт сутками, как при квоте.
 */
export const PROVIDER_BUSY_BASE_BACKOFF_MS = 2_000
export const PROVIDER_BUSY_MAX_BACKOFF_MS = 5 * 60_000

/** Стабильный ключ состояния эндпоинта (провайдер × модель × ключ). */
export function endpointStateKey(providerId: string, model: string, keyId: string): string {
  return `${providerId}\u0000${model}\u0000${keyId}`
}

/**
 * Итог фиксации провала эндпоинта (§3): открылся ли circuit breaker этим
 * провалом и был ли эндпоинт в фазе half-open. Используется сервисом для записи
 * события `breaker` (open / half-open-fail) в персистентный журнал.
 */
export interface FailureOutcome {
  breakerOpened: boolean
  wasHalfOpen: boolean
  /** Установлено НОВЫЕ квотное удержание (§квоты) — для события `quota` в журнале. */
  quotaHeld: boolean
  /**
   * Установлено НОВОЕ минутное удержание rpm/tpm (§3.1 TZ-quota) — для события
   * `rate` в журнале (короткая пауза в секундах, не «квота до завтра»).
   */
  rateHeld: boolean
  /**
   * P5: установлено НОВОЕ удержание из-за "provider-busy" (429 service overload) — для
   * события `quota`/reason="provider-busy" в журнале (отдельно от quotaHeld/rateHeld).
   */
  busyHeld?: boolean
  /** Размерность, по которой пойман лимит (для журнала `quota_dim=…`). */
  quotaDim?: QuotaDimension | "unknown"
}

/** Кандидат-эндпоинт, уже разрешённый в конкретные объекты (провайдер/модель/ключ). */
export interface ResolvedEndpoint {
  ref: EndpointRef
  provider: LLMProvider
  model: ProviderModel
  key: ProviderKey
  stateKey: string
  /** Эффективный размер контекстного окна модели эндпоинта (токены). */
  contextTokens: number
  /** Резерв на ответ модели эндпоинта (токены). */
  maxOutputTokens: number
}

/**
 * Эффективная vision-способность эндпоинта: у модели поле необязательное и
 * означает переопределение, поэтому при его отсутствии значение берётся из
 * capabilities провайдера (см. ProviderModel.vision).
 */
export function endpointVision(c: ResolvedEndpoint): VisionCapability {
  // Оба поля обязательны по типам, но конфиг читается с диска и мог быть записан
  // до их появления. Неизвестность трактуем как "none": пустить картинку на
  // модель, которая её не видит, хуже честного отказа.
  return c.model.vision ?? c.provider.capabilities?.vision ?? "none"
}

/** Настройки выбора эндпоинта из пула (стратегия и её параметры + контекст/sticky). */
export interface PoolSelectOptions {
  strategy: RotationStrategy
  /** Доля исследования в рабочей фазе adaptive-speed (0..1). */
  exploreRatio: number
  /** Успехов на эндпоинт для завершения калибровки. */
  warmupSuccesses: number
  /** Оценка промпта в токенах (без резерва на ответ) — для фильтра по контексту (§4). */
  neededPromptTokens?: number
  /** Sticky (§3.3): ключ текущего эндпоинта задачи — держимся его, пока он пригоден. */
  stickyTo?: string
  /** Пользовательские веса score-функции adaptive-speed (§1.6); без них — дефолт. */
  scoreWeights?: ScoreWeights
  /**
   * 2.1: режим расходования календарного бюджета окна. `steady` включает
   * выравнивание темпа (эндпоинт, обогнавший целевой темп окна больше чем в
   * `STEADY_BUDGET_OVERSHOOT` раз, временно исключается из выбора и ждёт);
   * `burst`/отсутствие — прежнее поведение без пейсинга окна.
   */
  budgetMode?: PoolBudgetMode
  /**
   * Бенч (§3 ТЗ бенча): пары под прогоном изолированы от обычного трафика
   * флагом benching; собственные задачи бенча идут с allowBenching=true.
   */
  allowBenching?: boolean
}

/**
 * Как именно был выбран эндпоинт последним `select()` — для причин в журнале
 * свитчей (§3.3): explore (плановая перепроверка), score (быстрейший по §1.6),
 * calibration/stale (докалибровка), sticky/order (прочее).
 */
export type PickWhy = "sticky" | "calibration" | "stale" | "explore" | "score" | "order"

/**
 * Пригодность конкретного эндпоинта в наборе кандидатов (диагностика sticky-break).
 * "rate" — минутный лимит (rpm/tpm) исчерпан/удержан: секунды паузы (§3.3 TZ-quota).
 */
export type EndpointUsability =
  | "ok"
  | "context"
  | "breaker"
  | "banned"
  | "quota"
  | "rate"
  | "throttled"
  | "absent"

/** ТЗ бенча §4: бейдж пары провайдер+модель. Отсутствие бейджа = unrated (ведёт себя как basic). */
export type BenchBadge = "reference" | "capable" | "basic" | "weak" | "dead"

/**
 * ТЗ бенча §4: оси бейджа — P (послушность: формат/протокол), K (знания),
 * R (рассуждение). Знаменатели pDen/kDen/rDen — сколько задач по оси реально
 * прошло: UI берёт долю value/den. kRu/kEn — то же знание, разбитое по языку
 * набора (k = kRu + kEn), для раздельных шкал в UI. Легаси-строки из БД без
 * знаменателей → поля undefined, потребитель показывает голое число без дроби.
 */
export interface BadgeAxes {
  p: number
  k: number
  r: number
  pDen?: number
  kDen?: number
  rDen?: number
  kRu?: number
  kRuDen?: number
  kEn?: number
  kEnDen?: number
}

/** Разбор JSON осей бейджа из БД. Мусор → null (бейдж остаётся, оси недоступны). */
export function parseBadgeAxes(raw: string | null | undefined): BadgeAxes | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<BadgeAxes> | null
    if (typeof v !== "object" || v === null) return null
    const den = (x: unknown): number | undefined => {
      const n = Number(x)
      return Number.isFinite(n) && n > 0 ? n : undefined
    }
    // Числитель разбивки может быть 0 (модель не знает язык) — 0 валиден, а вот
    // отсутствие поля → undefined, чтобы UI не рисовал шкалу без данных.
    const num = (x: unknown): number | undefined => {
      if (x == null) return undefined
      const n = Number(x)
      return Number.isFinite(n) && n >= 0 ? n : undefined
    }
    return {
      p: Number(v.p) || 0,
      k: Number(v.k) || 0,
      r: Number(v.r) || 0,
      pDen: den(v.pDen),
      kDen: den(v.kDen),
      rDen: den(v.rDen),
      kRu: num(v.kRu),
      kRuDen: den(v.kRuDen),
      kEn: num(v.kEn),
      kEnDen: den(v.kEnDen),
    }
  } catch {
    return null
  }
}

/**
 * Оси из УЖЕ разобранного значения (переносимый badges.json), а не из строки БД.
 * Переиспользует валидацию parseBadgeAxes, чтобы правки файла руками не могли
 * протащить в рантайм мусор вместо чисел.
 */
export function parseBadgeAxesValue(v: unknown): BadgeAxes | null {
  if (v == null) return null
  try {
    return parseBadgeAxes(JSON.stringify(v))
  } catch {
    return null
  }
}

/**
 * Вердикт пары для переносимого хранилища (TZ-badges-persistence §3.3).
 * Ключ СТРУКТУРНЫЙ (раздельные providerId и model): имена моделей содержат «/»,
 * поэтому склейка разбиралась бы неоднозначно. keyId здесь отсутствует
 * намеренно — бейдж это свойство пары, а не ключа.
 */
export interface BadgeExport {
  providerId: string
  model: string
  badge: BenchBadge
  axes: BadgeAxes | null
  at: number
}

export interface EndpointState {
  providerId: string
  model: string
  keyId: string
  avgLatencyMs: number
  avgTps: number
  avgTtftMs: number
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  consecutiveFailures: number
  breakerOpenUntil: number
  /**
   * Д78: подряд идущих подтверждений смерти (открытий breaker жёстким сбоем без
   * успеха между ними). Успех или истёкший бан сбрасывают в 0.
   */
  deadStrikes: number
  /**
   * P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5): подряд идущих отказов "provider-busy" (429
   * service overload) на ЭТОМ эндпоинте — база экспоненциального backoff
   * (PROVIDER_BUSY_BASE_BACKOFF_MS × 2^(n-1)). Сбрасывает только успех (recordSuccess/
   * setProbeResult ok). Намеренно НЕ персистится (как recentTps/lastStalePickAt) — после
   * перезапуска сервиса достаточно начать отсчёт backoff заново, это не критично для
   * корректности, в отличие от deadStrikes/bannedUntil.
   */
  providerBusyStrikes?: number
  /**
   * Д78: эндпоинт забанен как мёртвый до этого момента (epoch ms). 0 = не забанен.
   * Пока bannedUntil > now — breakerPhase возвращает "open" (полное исключение,
   * без half-open проб). Переживает рестарт 1:1.
   */
  bannedUntil: number
  /**
   * ТЗ бенча §4: бейдж пары провайдер+модель (схема v10). Хранится в каждой
   * строке эндпоинта пары (setBadge проставляет всем ключам пары одинаково).
   * undefined/null = unrated. Переживает рестарт 1:1.
   */
  badge?: BenchBadge | null
  /** ТЗ бенча §4: оси последнего прогона {p,k,r} или null. */
  badgeAxes?: BadgeAxes | null
  /** ТЗ бенча §4: момент присвоения бейджа (epoch ms), 0 = не присваивался. */
  badgeAt?: number
  lastHealth: ProviderHealth
  lastDetail?: string
  lastUsedAt?: number
  /**
   * Н11: момент последней принудительной stale-перепроверки этого эндпоинта.
   * Транзиентное поле (не персистится) — ограничивает частоту stale-пиков.
   */
  lastStalePickAt?: number
  /**
   * Д38: момент последней explore-перепроверки СТРУКТУРНО МЕДЛЕННОГО эндпоинта.
   * Транзиентное поле (не персистится) — ограничивает частоту дорогих проб.
   */
  lastSlowPickAt?: number
  /**
   * Half-open (§2.7): после истечения cooldown эндпоинт пускается в выбор ОДНИМ
   * пробным вызовом. Пока пробный вызов «в полёте» — эндпоинт снова исключён из
   * выбора, чтобы не хлынул полный трафик на ещё не подтверждённый эндпоинт.
   */
  trialInFlight?: boolean
  // --- Квоты (§квоты) ------------------------------------------------------
  /** Начало текущего окна квоты (epoch ms). 0 = окно ещё не открывалось. */
  windowStartedAt: number
  /** Токены, потреблённые в текущем окне квоты. */
  windowTokens: number
  /** Лучшая (пиковая) мгновенная скорость в текущем окне, ток/с — база детекта замедления. */
  windowBestTps: number
  /** Число успешных замеров скорости в текущем окне. */
  windowSamples: number
  /**
   * Последние сырые TPS-замеры окна (кольцо ≤ SLOWDOWN_MEDIAN_WINDOW) для
   * скользящей медианы: мгновенный TPS коротких генераций шумит на порядок,
   * медиана игнорирует одиночные выбросы (в отличие от EWMA). Транзиентное
   * поле — не персистится, после рестарта буфер набирается заново.
   */
  recentTps?: number[]
  /** Подряд идущих «медленных» замеров (для гистерезиса детекта). */
  slowStreak: number
  /** Эндпоинт замедлен «мягким» лимитом (TPS ниже порога от windowBestTps). */
  throttled: boolean
  /** Автообученная скорость в замедленном режиме, ток/с (EWMA). */
  throttledTps: number
  /** Удержание по квоте: эндпоинт исключён из выбора до этого момента (epoch ms). */
  quotaHeldUntil: number
  /** Автообученный лимит токенов на окно (EWMA по пойманным квотным 429). 0 = не выучен. */
  learnedQuotaTokens: number
  /** Сколько раз ловили квотный лимит. */
  quotaHits: number
  /** Токены, потраченные на активные пробы (§пробы), накопительно. */
  probeTokens: number
  // --- Многомерные квоты (TZ-quota-profiles §1.3) — потребление на КАЖДЫЙ ключ ---
  /** Кольцевой счётчик стартов запросов скользящей минуты (для rpm); отметки времени. */
  minuteRequests: number[]
  /** Кольцевой счётчик токенов скользящей минуты (для tpm). */
  minuteTokens: { t: number; n: number }[]
  /** Н3: кольцевой счётчик стартов запросов скользящего часа (для rph). */
  hourRequests: number[]
  /** Запросы в текущем календарном окне суток (для rpd). */
  windowRequests: number
  /**
   * Н3: календарные СУТКИ учёта — независимы от окна провайдера. Ведём
   * запросы/токены дня отдельно (dayRequests/dayTokens) со своим моментом старта,
   * чтобы rpd/tokens-day считались даже когда провайдер настроен на week.
   */
  dayStartedAt: number
  dayRequests: number
  dayTokens: number
  /**
   * Н3: календарная НЕДЕЛЯ учёта — независима от окна провайдера. Ведём
   * запросы/токены недели (weekRequests/weekTokens) со своим моментом старта,
   * чтобы rpw/tokens-week считались даже когда провайдер настроен на day.
   */
  weekStartedAt: number
  weekRequests: number
  weekTokens: number
  /** Раздельные удержания по размерностям (epoch ms; отсутствие = нет). */
  heldUntilByDim: Partial<Record<QuotaDimension, number>>
  /**
   * Н9: число запросов «в полёте» на эндпоинт (стартовали, ещё не завершились).
   * Предиктивная проверка резервирует их (used + inFlight + 1), чтобы K
   * параллельных выборов не пробили RPM хором. Транзиентное — при рестарте 0.
   */
  inFlightRequests: number
  reservedTokens?: number
  /**
   * Н9: момент старта последнего запроса эндпоинта (для минутного пейсера).
   * Транзиентное поле — после рестарта пейсинг стартует «с чистого листа».
   */
  lastRequestStartAt?: number
}

/** Публичный снимок состояния эндпоинта (для агрегатов сервиса/UI). */
export interface EndpointStateSnapshot {
  providerId: string
  model: string
  keyId: string
  avgLatencyMs: number
  avgTps: number
  avgTtftMs: number
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  consecutiveFailures: number
  breakerOpenUntil: number
  /** Д78: подряд идущих подтверждений смерти эндпоинта. */
  deadStrikes: number
  /** Д78: забанен как мёртвый до (epoch ms), 0 = нет. */
  bannedUntil: number
  /** ТЗ бенча §4: бейдж пары (null/undefined = unrated). */
  badge?: BenchBadge | null
  /** ТЗ бенча §4: оси бейджа {p,k,r} или null. */
  badgeAxes?: BadgeAxes | null
  /** ТЗ бенча §4: момент присвоения бейджа (epoch ms), 0 = не присваивался. */
  badgeAt?: number
  lastHealth: ProviderHealth
  lastDetail?: string
  lastUsedAt?: number
  // --- Квоты (§квоты) ---
  windowStartedAt: number
  windowTokens: number
  windowBestTps: number
  throttled: boolean
  throttledTps: number
  quotaHeldUntil: number
  learnedQuotaTokens: number
  quotaHits: number
  /** Токены, потраченные на активные пробы (§пробы), накопительно. */
  probeTokens: number
  /** Ближайший сброс окна квоты (epoch ms) по настройкам провайдера. */
  windowResetAt: number
  /** Запросы в текущем календарном окне (для rpd). */
  windowRequests: number
  /**
   * Метки запросов в СКОЛЬЗЯЩЕМ ЧАСЕ (размерность `rph`). Фактически всегда были
   * в снапшоте (он строится через `...state`), но не объявлялись — из-за чего
   * расход часа нельзя было проверить типобезопасно. Персистится со схемы v5.
   */
  hourRequests: number[]
  /**
   * Н3: независимые счётчики по КАЖДОМУ календарному окну. Ведутся всегда,
   * независимо от того, какое из окон настроено «легаси»-окном провайдера, —
   * поэтому и в снапшоте должны быть видны по отдельности.
   */
  dayRequests: number
  weekRequests: number
  dayTokens: number
  weekTokens: number
  /** Раздельные удержания по размерностям (epoch ms). */
  heldUntilByDim: Partial<Record<QuotaDimension, number>>
  /** Публичная многомерная телеметрия (§4.1): только пойманные/потребляемые размерности. */
  dims: QuotaDimStatsPublic[]
}
