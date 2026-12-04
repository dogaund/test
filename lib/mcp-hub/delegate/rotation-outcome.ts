/**
 * ARCH7 7.8: исходы запросов PoolRotator — успех, отказ, результат пробы, запись
 * исчерпания квоты по измерениям, уточнение окон, перерасход и замедление.
 * Функции получают ротатор первым аргументом.
 */
import type { ProviderHealth, QuotaDimension } from "./types"
import { QUOTA_DIMENSIONS, MINUTE_DIMS, TOKEN_DIMS, profileKey, SECOND_JITTER_MS, MINUTE_JITTER_MS, classifyQuotaDimension, PAIR_BREAKER_THRESHOLD, ACCOUNT_WIDE_OWN_SHARE, ACCOUNT_WIDE_CEILING, DEAD_BAN_STRIKES, DEAD_BAN_MS, EWMA_ALPHA, seedColdSpeed, quotaWindowReset, QUOTA_LEARN_ALPHA, SLOWDOWN_MIN_SAMPLES, SLOWDOWN_MEDIAN_WINDOW, medianOf, SLOWDOWN_CONSECUTIVE, HALF_OPEN_COOLDOWN_MS, endpointStateKey, PROVIDER_BUSY_BASE_BACKOFF_MS, PROVIDER_BUSY_MAX_BACKOFF_MS } from "./rotation-model"
import type { FailureOutcome, EndpointState } from "./rotation-model"
import type { PoolRotator } from "./rotation"
import * as quotaPart from "./rotation-quota"

/**
 * Д86 (dahl, ротация-тесты 2026-12-01): признак «занят ГЛОБАЛЬНЫЙ пул слотов
 * модели» в теле ошибки (429 model_concurrency). Параллельно с dahl такую
 * семантику транслирует любой провайдер, у которого слоты конкурентности
 * выделяются на модель, а не на ключ. Текст — тот же, по которому ошибку
 * классифицирует service-quotas.ts (PROVIDER_BUSY_CONCURRENCY_RE).
 */
const MODEL_POOL_BUSY_RE = /model_concurrency|concurrency capacity|at concurrency/i
import * as blockPart from "./rotation-block"

/**
 * Ловит квотный 429 в разрезе размерности (TZ-quota §2.1–§3.1). Уточняет
 * rpm↔tpm и rpd↔tokens-day по локальным счётчикам (§2.2), обучает лимит
 * профиля пары (общий на все ключи — P3) и ставит раздельное удержание ЭТОГО
 * ключа. Возвращает пойманную размерность и какого типа удержание поставлено.
 */
function recordQuotaDim(
  svc: PoolRotator,
  s: EndpointState,
  now: number,
  retryAfterMs: number | null | undefined,
  detail?: string,
  rateLimits?: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
): { dim: QuotaDimension | "unknown"; quotaHeld: boolean; rateHeld: boolean } {
  s.quotaHits++
  // §2.5 п.3: если 429 пришёл с заголовками — размерность берём из семейства,
  // где remaining == 0 (приоритетнее текстового классификатора). Авторитетный
  // лимит из заголовков уже записан вызывающим (applyRateLimitHeaders,
  // source="headers"), поэтому EWMA-обучение по 429 для такой размерности НЕ
  // выполняем (иначе перетёрли бы точный заголовочный лимит).
  const headerDim = quotaPart.dimFromRateLimit(svc, rateLimits)
  let dim: QuotaDimension | "unknown"
  if (headerDim) {
    dim = headerDim
  } else {
    dim = classifyQuotaDimension({ status: 429, retryAfterMs, message: detail })
    // §2.2: уточнение по локальным счётчикам, если классификатор дал грубый ответ.
    if (dim === "rpm" || dim === "tpm") {
      // Короткое окно: что ближе к своему лимиту — запросы или токены?
      dim = refineMinuteDim(svc, s, now, dim)
    } else if (dim === "rpd" || dim === "tokens-day") {
      dim = refineCalendarDim(svc, s, now, dim)
    }
  }
  if (dim === "unknown") {
    // Нет признаков (§2.1): консервативно трактуем как календарный токен-лимит.
    const quotaHeld = recordQuotaExhausted(svc, s, now, retryAfterMs)
    return { dim, quotaHeld, rateHeld: false }
  }
  // Токеновая размерность длинного окна выбирается по настройке провайдера (§2.4).
  if (dim === "tokens-day") dim = quotaPart.tokensDimOf(svc, s.providerId)
  // Обучаем лимит профиля по фактическому потреблению до срабатывания (§3.1).
  // Для размерности из заголовков лимит уже авторитетно записан (source="headers").
  if (!headerDim) {
    // Д73/Д74: атрибуция 429. Account-wide различение «общий пул ключа vs
    // собственный лимит модели» имеет смысл ТОЛЬКО когда оператор задал ручной
    // провайдерский лимит (provider.limits.declaredLimits). Без него у провайдера
    // нет общего лимита на ключ (случай groq: квоты чисто per-model), и 429
    // однозначно относится к собственному лимиту модели — его и учим.
    const own = quotaPart.consumptionOf(svc, s, dim, now)
    const provLim = svc.provDeclared.get(s.providerId)?.[dim]
    const hasProvLimit = typeof provLim === "number" && provLim > 0
    if (hasProvLimit) {
      // Ручной провайдерский лимит есть → возможен общий пул. Если основную часть
      // пула выжгли ДРУГИЕ модели ключа (своя доля мала) либо суммарное потребление
      // у потолка — это общий лимит: модель НЕ пессимизируем, иначе она запомнит
      // ложный заниженный «свой» лимит и будет вечно себя душить. Временное
      // удержание ниже всё равно защищает «здесь и сейчас».
      const acct = quotaPart.accountConsumptionOf(svc, s.providerId, s.keyId, dim, now)
      const provAtCeiling = acct >= provLim! * ACCOUNT_WIDE_CEILING
      const lowShare = acct > 0 && acct - own > 0 && own / acct < ACCOUNT_WIDE_OWN_SHARE
      if (provAtCeiling || lowShare) {
        svc.accountWideHints.set(`${s.providerId}::${s.keyId}::${dim}`, { observed: acct, at: now })
      } else if (own > 0) {
        quotaPart.learnProfileLimit(svc, s.providerId, s.model, dim, own, "429", now, s.keyId)
      }
    } else if (own > 0) {
      quotaPart.learnProfileLimit(svc, s.providerId, s.model, dim, own, "429", now, s.keyId)
    }
  }
  if (MINUTE_DIMS.has(dim)) {
    // Короткое окно (секунда/минута): удержание до Retry-After или до сброса
    // СВОЕГО окна + джиттер своей шкалы. Сброс окна считает dimWindowResetAt —
    // он знает и секундное под-окно rps, и минутные rpm/tpm.
    const jitter = dim === "rps" ? SECOND_JITTER_MS : MINUTE_JITTER_MS
    const shortReset = blockPart.dimWindowResetAt(svc, s, dim, now) + Math.floor(Math.random() * jitter)
    const until = Math.max(retryAfterMs ? now + retryAfterMs : 0, shortReset)
    const wasHeld = (s.heldUntilByDim[dim] ?? 0) > now
    s.heldUntilByDim[dim] = until
    return { dim, quotaHeld: false, rateHeld: !wasHeld }
  }
  // Календарная размерность: держим до сброса окна (или дольше по Retry-After).
  // Н3: держим до сброса ЕЁ окна — у суток, недели и часа собственные
  // расписания, единый `quotaWindowReset` окна провайдера давал промах.
  const until = Math.max(blockPart.dimWindowResetAt(svc, s, dim, now), retryAfterMs ? now + retryAfterMs : 0)
  const wasHeld = (s.heldUntilByDim[dim] ?? 0) > now || s.quotaHeldUntil > now
  s.heldUntilByDim[dim] = until
  // Для обратной совместимости токен-дневную квоту дублируем в легаси-поля.
  if (TOKEN_DIMS.has(dim)) {
    s.quotaHeldUntil = Math.max(s.quotaHeldUntil, until)
    if (s.windowTokens > 0) {
      s.learnedQuotaTokens =
        s.learnedQuotaTokens === 0
          ? s.windowTokens
          : Math.round(s.learnedQuotaTokens * (1 - QUOTA_LEARN_ALPHA) + s.windowTokens * QUOTA_LEARN_ALPHA)
    }
  }
  return { dim, quotaHeld: !wasHeld, rateHeld: false }
}

/** §2.2: rpm↔tpm по тому, чьё потребление ближе к выученному лимиту профиля. */
function refineMinuteDim(svc: PoolRotator, s: EndpointState, now: number, hint: "rpm" | "tpm"): QuotaDimension {
  const p = quotaPart.profileOf(svc, s.providerId, s.model)
  const ratio = (dim: QuotaDimension): number => {
    const lim = p?.limits[dim]?.limit ?? 0
    return lim > 0 ? quotaPart.consumptionOf(svc, s, dim, now) / lim : 0
  }
  const rRpm = ratio("rpm")
  const rTpm = ratio("tpm")
  if (rRpm === 0 && rTpm === 0) return hint // нет знания — доверяем тексту/эвристике
  return rTpm > rRpm ? "tpm" : "rpm"
}

/** §2.2: rpd↔tokens-day по тому, чьё потребление ближе к выученному лимиту. */
function refineCalendarDim(svc: PoolRotator, s: EndpointState, now: number, hint: "rpd" | "tokens-day"): QuotaDimension {
  const p = quotaPart.profileOf(svc, s.providerId, s.model)
  const tokDim = quotaPart.tokensDimOf(svc, s.providerId)
  const ratio = (dim: QuotaDimension): number => {
    const lim = p?.limits[dim]?.limit ?? 0
    return lim > 0 ? quotaPart.consumptionOf(svc, s, dim, now) / lim : 0
  }
  const rRpd = ratio("rpd")
  const rTok = ratio(tokDim)
  if (rRpd === 0 && rTok === 0) return hint
  return rTok > rRpd ? tokDim : "rpd"
}

/**
 * Пойман квотный лимит (§квоты): выучиваем «сколько токенов даёт окно» по
 * фактическому потреблению (EWMA — знание уточняется с каждым попаданием) и
 * удерживаем эндпоинт до сброса окна квоты (либо дольше, если Retry-After
 * провайдера указывает позже). true — удержание установлено впервые.
 */
function recordQuotaExhausted(svc: PoolRotator, s: EndpointState, now: number, retryAfterMs?: number | null): boolean {
  const wasHeld = s.quotaHeldUntil > now
  // Попадание уже посчитано вызывающим `recordQuotaDim` — второй инкремент
  // здесь удваивал `quotaHits` для 429 без распознанной размерности.
  if (s.windowTokens > 0) {
    s.learnedQuotaTokens =
      s.learnedQuotaTokens === 0
        ? s.windowTokens
        : Math.round(s.learnedQuotaTokens * (1 - QUOTA_LEARN_ALPHA) + s.windowTokens * QUOTA_LEARN_ALPHA)
  }
  const cfg = svc.quotaCfg(s.providerId)
  s.quotaHeldUntil = Math.max(quotaWindowReset(cfg, now), retryAfterMs ? now + retryAfterMs : 0)
  return !wasHeld
}

/**
 * §3.4: если фактическое потребление ключа по размерности с выученным (по 429)
 * лимитом ≥ этого лимита, а запрос всё равно прошёл — это «промах» знания.
 * Копим счётчик; проверку возраста делает forgetStaleLimits().
 */
function noteOvershoot(svc: PoolRotator, s: EndpointState, now: number): void {
  const p = quotaPart.profileOf(svc, s.providerId, s.model)
  if (!p) return
  for (const dim of QUOTA_DIMENSIONS) {
    const lim = p.limits[dim]
    if (!lim || lim.source !== "429" || lim.limit <= 0) continue
    if (quotaPart.consumptionOf(svc, s, dim, now) >= lim.limit) {
      lim.overshoots = (lim.overshoots ?? 0) + 1
      svc.profilesDirty.add(profileKey(p.providerId, p.model))
    }
  }
}

/**
 * Детект «мягкого» лимита (§квоты): пока квотный 429 не пойман, провайдер
 * может просто замедлить выдачу. Сырой мгновенный TPS шумит на порядок
 * (короткая генерация ⇒ tokens/gen_ms раздувается), поэтому оцениваем
 * СГЛАЖЕННУЮ скорость — скользящую медиану последних SLOWDOWN_MEDIAN_WINDOW
 * замеров: медиана игнорирует одиночные выбросы и не задирает пик окна.
 * Сравниваем медиану с лучшей МЕДИАННОЙ скоростью текущего окна:
 * SLOWDOWN_CONSECUTIVE подряд оценок ниже slowdownFactor × пика — эндпоинт
 * помечается throttled и депроритизируется (штраф score + sticky-break).
 * Восстановление скорости снимает пометку. Оценки в throttled-режиме
 * автообучают throttledTps — «скорость на лимите».
 */
function trackSlowdown(svc: PoolRotator, s: EndpointState, tps: number): void {
  const cfg = svc.quotaCfg(s.providerId)
  s.windowSamples++
  // Скользящая медиана: буфер последних сырых замеров окна.
  const buf = (s.recentTps ??= [])
  buf.push(tps)
  if (buf.length > SLOWDOWN_MEDIAN_WINDOW) buf.shift()
  const smoothed = medianOf(buf)
  // Пик окна учится по медиане — одиночный шумовой выброс его не задирает.
  if (smoothed > s.windowBestTps) s.windowBestTps = smoothed
  if (!(cfg.slowdownFactor > 0) || s.windowBestTps <= 0 || s.windowSamples < SLOWDOWN_MIN_SAMPLES) return
  const slow = smoothed < s.windowBestTps * cfg.slowdownFactor
  if (slow) {
    s.slowStreak++
    if (s.slowStreak >= SLOWDOWN_CONSECUTIVE) {
      s.throttled = true
      s.throttledTps = s.throttledTps === 0 ? smoothed : s.throttledTps * (1 - EWMA_ALPHA) + smoothed * EWMA_ALPHA
    }
  } else {
    s.slowStreak = 0
    s.throttled = false
  }
}

/** Реализация DelegateService.recordSuccess (контракт описан у метода класса). */
export function recordSuccess(
  svc: PoolRotator,
  providerId: string,
  model: string,
  keyId: string,
  sample: { latencyMs: number; genMs?: number; ttftMs?: number; outputTokens?: number; workerTokens?: number },
): void {
  const s = svc.ensure(providerId, model, keyId)
  const now = Date.now()
  quotaPart.rollWindow(svc, s, now)
  const latencyMs = Math.max(0, sample.latencyMs)
  s.avgLatencyMs = s.avgLatencyMs === 0 ? latencyMs : Math.round(s.avgLatencyMs * (1 - EWMA_ALPHA) + latencyMs * EWMA_ALPHA)
  const genMs = sample.genMs ?? 0
  const outputTokens = sample.outputTokens ?? 0
  if (genMs > 0 && outputTokens > 0) {
    const tps = (outputTokens / genMs) * 1000
    s.avgTps = s.avgTps === 0 ? tps : s.avgTps * (1 - EWMA_ALPHA) + tps * EWMA_ALPHA
    trackSlowdown(svc, s, tps)
  }
  const ttftMs = sample.ttftMs ?? 0
  if (ttftMs > 0) {
    s.avgTtftMs = s.avgTtftMs === 0 ? ttftMs : Math.round(s.avgTtftMs * (1 - EWMA_ALPHA) + ttftMs * EWMA_ALPHA)
  }
  s.tasksDone++
  // Н1: запросы учитываются ТОЛЬКО в noteRequestStart() перед каждым HTTP-вызовом
  // (worker onRequestStart, probe). Повторный инкремент здесь давал N+1 на задачу.
  // Н2: токены окон (минутное tpm + окно квоты) учитываются ПО ИТЕРАЦИЯМ через
  // noteUsage() из onUsage-колбэка сессии — здесь копим ТОЛЬКО накопительную
  // статистику workerTokens, иначе токены задачи попали бы в окна дважды.
  const wtok = sample.workerTokens ?? 0
  s.workerTokens += wtok
  noteOvershoot(svc, s, now) // §3.4: потребление могло превысить лимит без 429 (проверка на завершении задачи)
  s.consecutiveFailures = 0
  s.breakerOpenUntil = 0
  // Д78: успех = эндпоинт жив, снимаем подтверждения смерти и (истёкший) бан.
  s.deadStrikes = 0
  // P5: успех закрывает и серию overload-попаданий — следующий 429 начнёт backoff с нуля.
  s.providerBusyStrikes = 0
  s.bannedUntil = 0
  // Н10: легаси-поле `quotaHeldUntil` КАЛЕНДАРНОЕ по происхождению — оба его
  // сеттера (`recordQuotaDim` для токеновых окон и `recordQuotaExhausted` для
  // 429 без распознанной размерности) пишут туда сброс окна квоты. Снимать его
  // успехом нельзя: задача А, стартовавшая до исчерпания квоты, финиширует
  // после того, как задача Б поймала квотное удержание, и стирала бы валидный
  // hold — следующий запрос ловил гарантированный 429. Календарное удержание
  // снимают только `rollWindow` (сброс окна) и свежие заголовки с remaining > 0.
  // Успех снимает только МИНУТНЫЕ удержания (rpm/tpm). Календарные
  // (rpd/tokens-day|week), поставленные заголовком remaining=0 или 429,
  // остаются до rollWindow (сброса окна) или явного remaining > 0 —
  // иначе гонка: успех задачи А стирает валидный rpd-hold задачи Б.
  for (const d of Object.keys(s.heldUntilByDim) as QuotaDimension[]) {
    if (MINUTE_DIMS.has(d)) delete s.heldUntilByDim[d]
  }
  s.trialInFlight = false // успех пробного вызова закрывает half-open (§2.7)
  s.lastHealth = "ok"
  s.lastDetail = undefined
  s.lastUsedAt = now
  svc.dirty.add(endpointStateKey(providerId, model, keyId))
}

/** Реализация DelegateService.recordFailure (контракт описан у метода класса). */

/**
 * ARCH7 TZ-permanent-ban (отчёт REPORT-TZ-ARCH7-VERIFY2.md §5.2 P1, §5.3 п.1):
 * критерий «постоянного» (permanent) отказа провайдера — такого, для которого три
 * подтверждения подряд (DEAD_BAN_STRIKES) перед суточным баном бессмысленны, потому что
 * повтор того же запроса без смены ключа/региона/модели заведомо даст тот же результат.
 *
 * Правило строго формальное (не эвристика «на глаз») и разбирает ТОЛЬКО то, что уже
 * есть в `detail` — строке вида `HTTP ${status}: ${body}`, в которую ProviderError.message
 * форматируется в lib/mcp-hub/delegate/llm-client.ts (см. например строки 937, 1332, 1767:
 * `` `HTTP ${res.status}: ${detail}` ``). Никаких новых сетевых запросов не делается.
 *
 * Критерий (по данным живого прогона — дамп 06-rotation-pools-state.json):
 *   1. HTTP 410 (Gone) — модель снята с эксплуатации (EOL). Тело не разбирается: сам код
 *      410 уже однозначен (живой пример: nvidia google/gemma-4-31b-it, "has reached its
 *      end of life on 2026-11-24...").
 *   2. HTTP 400 с телом, содержащим специфичную геоблок-формулировку (живой пример:
 *      google/gemini-3.6-flash — `"message": "User location is not supported for the API
 *      use.", "status": "FAILED_PRECONDITION"`). Прочие 400 (переполнение контекста,
 *      валидация запроса и т.п.) НЕ считаются постоянными — остаются как раньше.
 *   3. HTTP 403, тело которого не похоже на JSON-ответ API (не начинается с `{` или `[`)
 *      — то есть HTML/иная "страница блокировки" (живой пример: cerebras —
 *      `<!DOCTYPE html>...`, классический вид страницы блокировки Cloudflare). Обычный
 *      403 с JSON-телом (включая настоящие auth-ошибки вида `{"error":{"message":
 *      "Forbidden"}}` и tier-ошибки вида mistral `{"type":"tier_not_allowed",...}`) НЕ
 *      считается постоянным: это лечится сменой ключа/тарифа, не геоблоком, и не должно
 *      мгновенно банить эндпоинт на сутки — такие случаи остаются на обычном пути (3
 *      подтверждения) и на кнопке "Разблокировать" при необходимости.
 *
 * Явно НЕ считается permanent (сознательно, чтобы не плодить ложные суточные баны):
 * 401, прочие 403 (auth/tier с JSON-телом), 429 (rate-limited/quota — отдельная ветка
 * выше по функции), 5xx/таймаут/сетевые ошибки (health "error" без HTTP-префикса в
 * detail, напр. "task-timeout" или "5xx исчерпаны") — они остаются на старом пути
 * DEAD_BAN_STRIKES, тесты tests/dead-endpoint-ban.test.ts не меняются.
 */
/**
 * P2: экспортировано для isAuthLike403() в service-quotas.ts — тот же разбор формата
 * `HTTP ###: <тело>`, что использует isPermanentFailureDetail() ниже.
 */
export const HTTP_DETAIL_RE = /^HTTP (\d{3}):\s*([\s\S]*)$/
/** Google/Gemini: единственная подтверждённая живыми данными геоблок-формулировка 400. */
const GEO_BLOCK_400_RE = /user location is not supported/i

/**
 * P2 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2): экспортировано для classifyError() в
 * service-quotas.ts — тот же критерий JSON-vs-не-JSON тела используется для различения
 * "no-key" (401/403 JSON от самого API) и "blocked" (403 HTML/не-JSON — геоблок/Cloudflare).
 */
export function isJsonLikeBody(body: string): boolean {
  const t = body.trimStart()
  return t.startsWith("{") || t.startsWith("[")
}

/** Экспортировано для тестов (permanent-ban.test.ts) — само по себе не мутирует состояние. */
export function isPermanentFailureDetail(health: ProviderHealth, detail?: string): boolean {
  // Только "error" (5xx/сеть/410/400 — всё, что НЕ 401/403) и "no-key" (401/403, см.
  // classifyError в service-quotas.ts) в принципе могут нести HTTP-статус 410/400/403 в
  // detail. P2: 403 с не-JSON телом теперь классифицируется отдельным health "blocked" —
  // добавлен сюда, чтобы permanent-ban не сломался после переклассификации (см. REPORT-
  // TZ-ARCH7-ROTATION-P2-P5-P6.md). "rate-limited"/"quota"/"provider-busy" — это 429, сюда не попадает.
  if (health !== "error" && health !== "no-key" && health !== "blocked") return false
  if (!detail) return false
  const m = HTTP_DETAIL_RE.exec(detail)
  if (!m) return false
  const status = Number(m[1])
  const body = m[2]
  if (status === 410) return true
  if (status === 400) return GEO_BLOCK_400_RE.test(body)
  if (status === 403) return !isJsonLikeBody(body)
  return false
}

export function recordFailure(
  svc: PoolRotator,
  providerId: string,
  model: string,
  keyId: string,
  health: ProviderHealth,
  detail?: string,
  retryAfterMs?: number | null,
  /**
   * Лимиты из заголовков x-ratelimit-* ответа-ошибки (§2.5 п.3): у 429 с
   * заголовками размерность берётся из семейства, где remaining == 0 —
   * приоритетнее текстового классификатора.
   */
  rateLimits?: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
): FailureOutcome {
  const s = svc.ensure(providerId, model, keyId)
  const now = Date.now()
  quotaPart.rollWindow(svc, s, now)
  // Д78: суточный бан истёк — снимаем и обнуляем счётчик подтверждений, чтобы
  // эндпоинт получил честный старт (первый же half-open trial ниже решит его
  // судьбу заново). Держим ДО расчёта фазы, иначе истёкший бан торчал бы "open".
  if (s.bannedUntil !== 0 && s.bannedUntil <= now) {
    s.bannedUntil = 0
    s.deadStrikes = 0
    // P5: живой ответ пробы тоже закрывает серию overload-попаданий.
    s.providerBusyStrikes = 0
  }
  const wasOpen = s.breakerOpenUntil > now
  const wasHalfOpen = svc.breakerPhase(s) === "half-open"
  // Квотный 429 — НЕ отказ эндпоинта: ключ исправен, просто окно исчерпано, и
  // задача уходит на другой эндпоинт/в лестницу ожидания (Н4), а не падает.
  // Учитывать его в `tasksFailed`/`consecutiveFailures` нельзя:
  //  - reliability = tasksDone/(tasksDone+tasksFailed) входит в score с весом
  //    0.15, поэтому бесплатный ключ, ежедневно упирающийся в rpd (штатный
  //    сценарий Н1/Н2), навсегда деградировал бы в ранжировании и получал
  //    меньше трафика ПОСЛЕ сброса окна — прямо против «ключ не простаивает»;
  //  - счётчик подряд идущих отказов копил бы квотные попадания, и первая же
  //    реальная ошибка открывала бы breaker досрочно.
  // Квотные попадания уже считает `quotaHits` (см. `recordQuotaDim`).
  // Д85: provider-busy (429 model_concurrency у dahl, z.ai 1305 overload,
  // 503 «all hosts are at capacity») — та же природа «не наш отказ»: чужая
  // временная занятость. Копить consecutiveFailures/tasksFailed нельзя:
  // бесплатный тариф dahl ловит concurrency-429 регулярно (замер: каждая
  // 2-я пара длинных запросов), серия из 3 мгновенно открывала бы pair-breaker
  // и роняла очередь в acquire=null (202 из 222 провалов X0).
  if (health !== "quota" && health !== "provider-busy") {
    s.tasksFailed++
    s.consecutiveFailures++
  }
  s.lastHealth = health
  s.lastDetail = detail
  s.lastUsedAt = now
  s.trialInFlight = false
  let breakerOpened = false
  let quotaHeld = false
  let rateHeld = false
  let busyHeld = false
  let quotaDim: QuotaDimension | "unknown" | undefined
  if (health === "quota") {
    // Пойман лимит квоты. Классифицируем размерность (§2.1) и держим ключ по
    // ЕЁ шкале времени: минутные (rpm/tpm) — секунды (событие `rate`),
    // календарные (rpd/tokens-*) — до сброса окна (событие `quota`).
    const res = recordQuotaDim(svc, s, now, retryAfterMs, detail, rateLimits)
    quotaDim = res.dim
    quotaHeld = res.quotaHeld
    rateHeld = res.rateHeld
  } else if (health === "provider-busy") {
    // P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5): 429 "service overload" (providerCode 1305 /
    // текст "overload") — это НЕ лимит аккаунта (recordQuotaDim/календарное окно сюда не
    // подключаем, т.к. это чужая, временная перегрузка на стороне провайдера, а не
    // исчерпанная квота ключа), а экспоненциальный backoff по числу подряд идущих
    // overload-попаданий на этом эндпоинте. Конвенция (база × 2^(n-1), с потолком) — та
    // же, что уже применяется в lib/mcp-hub/code-index/worker-host.ts:scheduleRestart()
    // для перезапуска воркера; переиспользована, а не придумана заново. Счётчик сбрасывает
    // только успех (recordSuccess/setProbeResult ok) — обычный breaker-реопен тут не при
    // делах, т.к. retry без смены ключа/региона всё равно упрётся в тот же overload.
    s.providerBusyStrikes = (s.providerBusyStrikes ?? 0) + 1
    // S21 Д89 (dahl free, 2026-12-04): занятость пула МОДЕЛИ (model_concurrency)
    // освобождается за секунды (Retry-After=10 с), а при успехе ~1 из 4 счётчик
    // strikes копится и экспонента уходит в потолок 5 мин — пин-ожидание стенда
    // (MCP_HUB_FORCED_MODEL_WAIT_MS) истекало раньше, чем снималось удержание.
    // MCP_HUB_POOL_BUSY_MAX_BACKOFF_MS (>0) — свой потолок для этого случая;
    // по умолчанию не задан — прежнее поведение.
    const poolBusyCap = Number(process.env.MCP_HUB_POOL_BUSY_MAX_BACKOFF_MS ?? 0)
    const busyCapMs = MODEL_POOL_BUSY_RE.test(detail ?? "") && Number.isFinite(poolBusyCap) && poolBusyCap > 0
      ? Math.min(poolBusyCap, PROVIDER_BUSY_MAX_BACKOFF_MS)
      : PROVIDER_BUSY_MAX_BACKOFF_MS
    const backoffMs = Math.min(
      busyCapMs,
      PROVIDER_BUSY_BASE_BACKOFF_MS * 2 ** (s.providerBusyStrikes - 1),
    )
    s.breakerOpenUntil = now + Math.max(backoffMs, retryAfterMs ?? 0)
    breakerOpened = !wasOpen
    busyHeld = true
    // Д86 (dahl, ротация-тесты 2026-12-01): 429 model_concurrency — занятость
    // ГЛОБАЛЬНОГО пула слотов МОДЕЛИ, а не этого ключа. Замер: 2 ключа × 4
    // параллельных на одной модели ловят 429 все, при этом соседняя модель
    // одновременно отвечает; сам API советует «switch model». Значит держать
    // breaker только на триаде (провайдер, модель, ЭТОТ ключ) бессмысленно:
    // остальные ключи той же модели немедленно врежутся в тот же занятый пул
    // (замер v2: 2keys-DS-n4 — 0/8 успешных, все мгновенные 429), а ротатор
    // будет считать их «свежими» эндпоинтами. Распространяем удержание на ВСЕ
    // ключи этой же модели провайдера с тем же backoff-ом; фейловер на другую
    // модель происходит автоматически — selectAdaptive исключает open-точки и
    // берёт соседнюю модель из пула. Это и есть гибрид: мгновенное
    // переключение модели (1-я попытка) + экспонента 2с→4с→8с… на серии
    // (агрессивный фейловер без ожидания в полный шторм всех пулов сжигал
    // попытки: 312 ретраев против 91 у фикс-паузы — замер dual-limit-retry).
    if (MODEL_POOL_BUSY_RE.test(detail ?? "")) {
      const prefix = `${providerId}\u0000${model}\u0000`
      for (const [mk, ms] of svc.endpoints) {
        if (!mk.startsWith(prefix)) continue
        if (ms === s) continue
        ms.providerBusyStrikes = Math.max(ms.providerBusyStrikes ?? 0, s.providerBusyStrikes)
        if (ms.breakerOpenUntil < s.breakerOpenUntil) ms.breakerOpenUntil = s.breakerOpenUntil
        svc.dirty.add(mk)
      }
    }
  } else if (isPermanentFailureDetail(health, detail)) {
    // ТЗ-permanent-ban (VERIFY2 §5.2 P1 / §5.3 п.1): постоянный отказ (410 Gone/EOL,
    // 400 геоблок, 403 не-JSON/блок региона) — суточный бан СРАЗУ, на первом же отказе,
    // без накопления deadStrikes и без требования DEAD_BAN_STRIKES подтверждений.
    // breaker открывается как обычно (чтобы журнал/UI увидели переход в open), но
    // deadStrikes сознательно НЕ трогаем — ни инкремент, ни сброс: счётчик серии
    // относится только к старому 3-strikes пути, здесь он не участвует вовсе (что
    // само по себе и есть «счётчик серии не сбрасывать пробой другого ключа» — он
    // просто не используется для этого отказа).
    s.breakerOpenUntil = now + Math.max(HALF_OPEN_COOLDOWN_MS, retryAfterMs ?? 0)
    breakerOpened = !wasOpen
    s.bannedUntil = now + DEAD_BAN_MS
  } else if (wasHalfOpen || s.consecutiveFailures >= PAIR_BREAKER_THRESHOLD || health === "rate-limited") {
    s.breakerOpenUntil = now + Math.max(HALF_OPEN_COOLDOWN_MS, retryAfterMs ?? 0)
    // «Открытием» для журнала считаем переход в open из не-open (closed/half-open).
    breakerOpened = !wasOpen
    // Д78: подтверждение смерти — открытие breaker именно ЖЁСТКИМ сбоем
    // (health "error": 5xx/сеть/таймаут). rate-limited сюда не относится
    // (это лимит, а не смерть). Накопили DEAD_BAN_STRIKES подряд → суточный бан.
    if (breakerOpened && health === "error") {
      s.deadStrikes++
      if (s.deadStrikes >= DEAD_BAN_STRIKES) {
        s.bannedUntil = now + DEAD_BAN_MS
      }
    }
  }
  svc.dirty.add(endpointStateKey(providerId, model, keyId))
  return { breakerOpened, wasHalfOpen, quotaHeld, rateHeld, busyHeld, quotaDim }
}

/** Реализация DelegateService.setProbeResult (контракт описан у метода класса). */
export function setProbeResult(
  svc: PoolRotator,
  providerId: string,
  model: string,
  keyId: string,
  health: ProviderHealth,
  detail?: string,
  latencyMs?: number,
  speed?: { genMs?: number | null; ttftMs?: number | null; outputTokens?: number },
  opts?: { tokens?: number; retryAfterMs?: number | null },
): boolean {
  const s = svc.ensure(providerId, model, keyId)
  const now = Date.now()
  quotaPart.rollWindow(svc, s, now)
  s.lastHealth = health
  s.lastDetail = detail
  s.lastUsedAt = now // probe освежает замер (§2.6): confidence снова = 1
  s.trialInFlight = false // итог probe снимает half-open-пометку (§2.7)
  let quotaHeld = false
  if (health === "ok") {
    s.consecutiveFailures = 0
    s.breakerOpenUntil = 0
    // Д78: живой ответ пробы снимает подтверждения смерти и (истёкший) бан.
    s.deadStrikes = 0
    s.bannedUntil = 0
    // Успешная проба = провайдер ПРИНЯЛ запрос → снимаем квотный бан на сутки,
    // даже если он ещё не истёк по таймеру: кнопка «Проверить подключение»
    // мгновенно разблокирует пару, а фоновая проба самолечит её. Чистим и
    // квотное окно-удержание, и удержания размерностей (rpm/tpm/rpd/…), и флаг
    // замедления — раз пара ответила ok, старые удержания недействительны.
    s.quotaHeldUntil = 0
    s.heldUntilByDim = {}
    s.throttled = false
    if (typeof latencyMs === "number" && latencyMs > 0) {
      s.avgLatencyMs = s.avgLatencyMs === 0 ? latencyMs : Math.round(s.avgLatencyMs * (1 - EWMA_ALPHA) + latencyMs * EWMA_ALPHA)
    }
    const genMs = speed?.genMs ?? 0
    const out = speed?.outputTokens ?? 0
    if (genMs > 0 && out > 0) {
      if (s.tasksDone === 0 && s.avgTps === 0) {
        // «Холодный» seed (§1.5): первый замер задаёт базу без EWMA-сглаживания.
        seedColdSpeed(s, speed)
        trackSlowdown(svc, s, (out / genMs) * 1000)
      } else {
        // Рабочая EWMA (§пробы 4.4): probe-замер равноправен рабочему.
        const tps = (out / genMs) * 1000
        s.avgTps = s.avgTps === 0 ? tps : s.avgTps * (1 - EWMA_ALPHA) + tps * EWMA_ALPHA
        const ttft = speed?.ttftMs ?? 0
        if (ttft > 0) {
          s.avgTtftMs = s.avgTtftMs === 0 ? ttft : Math.round(s.avgTtftMs * (1 - EWMA_ALPHA) + ttft * EWMA_ALPHA)
        }
        trackSlowdown(svc, s, tps)
      }
    } else {
      seedColdSpeed(s, speed)
    }
  } else if (health === "quota") {
    // Квотный 429 в пробе (§пробы 4.4): поймали лимит без потери рабочей задачи.
    // Классифицируем размерность так же, как в рабочем провале (§2.1).
    const res = recordQuotaDim(svc, s, now, opts?.retryAfterMs, detail)
    quotaHeld = res.quotaHeld || res.rateHeld
  }
  // Токены пробы — реальное потребление квоты (§пробы 4.4).
  const tokens = opts?.tokens ?? 0
  if (tokens > 0) {
    s.windowTokens += tokens
    // Н3: токены пробы тоже учитываются в независимых окнах суток/недели.
    s.dayTokens += tokens
    s.weekTokens += tokens
    s.probeTokens += tokens
    quotaPart.noteTokens(svc, s, tokens, now) // минутное окно tpm (§3.2)
  }
  svc.dirty.add(endpointStateKey(providerId, model, keyId))
  return quotaHeld
}
