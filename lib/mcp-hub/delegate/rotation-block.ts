/**
 * ARCH7 7.8: блокировки по квотам PoolRotator — эффективный hold, предиктивная
 * блокировка и ровный бюджет (steady), моменты освобождения и сброса окон, запас квоты.
 * Функции получают ротатор первым аргументом.
 */
import type { QuotaDimension } from "./types"
import { QUOTA_DIMENSIONS, MINUTE_DIMS, HOUR_DIMS, TOKEN_DIMS, MINUTE_MS, SECOND_MS, SECOND_JITTER_MS, HOUR_MS, MINUTE_JITTER_MS, HOUR_JITTER_MS, PREDICT_SAFETY_CALENDAR, PREDICT_SAFETY_MINUTE, PREDICT_SAFETY_TPM, STEADY_BUDGET_OVERSHOOT, QUOTA_HEADROOM_FLOOR, DAY_MS, dayWindowStart, weekWindowStart } from "./rotation-model"
import type { ResolvedEndpoint, PoolSelectOptions, EndpointState } from "./rotation-model"
import type { PoolRotator } from "./rotation"
import * as quotaPart from "./rotation-quota"

/** Агрегат удержания эндпоинта по всем размерностям + легаси quotaHeldUntil (§1.3). */
export function effectiveHeldUntil(svc: PoolRotator, s: EndpointState): number {
  let m = s.quotaHeldUntil
  for (const d of Object.keys(s.heldUntilByDim) as QuotaDimension[]) {
    const v = s.heldUntilByDim[d]
    if (v !== undefined && v > m) m = v
  }
  return m
}

/**
 * Предиктивное удержание (§3.3): первая блокирующая размерность — используется
 * как ПРИЧИНА (минутная приоритетнее для UI/health) и как флаг «не выбирать».
 * Для расчёта момента пробуждения нужен `predictiveBlockedDims` (см. Н3).
 */
export function predictiveBlock(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  neededPromptTokens: number | undefined,
  now: number,
  /** Д30: точный бюджет вывода (для фоновой пробы — PROBE_MAX_TOKENS). */
  expectedOutputTokens?: number,
): QuotaDimension | null {
  return predictiveBlockedDims(svc, c, s, neededPromptTokens, now, expectedOutputTokens)[0] ?? null
}

/**
 * Н3: ВСЕ размерности, которые сейчас блокируют запрос (минута/час/сутки/неделя
 * одновременно), в порядке QUOTA_DIMENSIONS.
 *
 * Возвращать одну лишь первую блокирующую размерность недостаточно: Н4 считает
 * по ней момент пробуждения, и при «rpm исчерпан И rpd исчерпан» задача ждала
 * бы минуту (release rpm), просыпалась, снова получала блокировку по rpd — и
 * так по кругу часами вместо одного honest-ожидания до сброса суток.
 */
function predictiveBlockedDims(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  neededPromptTokens: number | undefined,
  now: number,
  /** Д30: точный бюджет вывода. undefined → консервативный `c.maxOutputTokens`. */
  expectedOutputTokens?: number,
): QuotaDimension[] {
  // Д72: НЕ выходим рано при отсутствии профиля пары — провайдерский
  // declaredLimits (второй проход ниже) действует и без per-model профиля.
  const p = quotaPart.profileOf(svc, c.ref.providerId, c.ref.model)
  const blocked: QuotaDimension[] = []
  // Порядок обхода: минутные раньше (короткая пауза приоритетна для причины).
  for (const dim of QUOTA_DIMENSIONS) {
    const lim = p?.limits[dim]
    if (!lim || lim.limit <= 0) continue
    if (lim.source === "429" && lim.hits < 1) continue
    const used = quotaPart.consumptionOf(svc, s, dim, now)
    // Д30: бюджет вывода берём из `expectedOutputTokens`, если вызывающий знает
    // его точно, и только иначе — из `c.maxOutputTokens`.
    //
    // Для рабочей задачи резерв по максимуму верен: она вправе сгенерировать
    // весь бюджет. Но фоновая проба просит фиксированные PROBE_MAX_TOKENS (48),
    // а резервировала весь максимум модели — завышение до ~680×. Итог:
    // `0 + 32769 > tpm 12000` у llama и `0 + 16385 > tpm 8000` у qwen, то есть
    // предиктивный блок держал пробу ВЕЧНО на пустом окне (в отличие от квотного
    // удержания он не снимается временем), и модели не обновлялись 8 дней.
    // Д45: консервативный дефолт — УРЕЗАННЫЙ потолок, не паспортный. С полным
    // потолком блок не снимался временем вовсе: estimate=1000+65536 > tpm=8000
    // на каждом выборе — эндпоинт выпадал из пула навсегда (класс Д30/Д38).
    const outBudget = expectedOutputTokens ?? svc.effectiveMaxOut(c, neededPromptTokens ?? 0, now)
    const estimate = TOKEN_DIMS.has(dim) ? (neededPromptTokens ?? 0) + outBudget : 1
    // Н9: для счётчиков запросов (rpm/rpd) резервируем ещё и in-flight —
    // параллельные выборы не пробивают лимит хором. Для токеновых окон точный
    // резерв невозможен (токены наперёд неизвестны), поэтому только estimate.
    const inflight = TOKEN_DIMS.has(dim) ? (s.reservedTokens ?? 0) : s.inFlightRequests
    const safety = dim === "tpm" ? PREDICT_SAFETY_TPM : MINUTE_DIMS.has(dim) ? PREDICT_SAFETY_MINUTE : PREDICT_SAFETY_CALENDAR
    // Блокируем, только если запрос РЕАЛЬНО перельёт лимит (строгое «>»), а не
    // когда он последний разрешённый. С «≥» каждый window терял один слот, а
    // при limit=1 (реальный лимит бесплатных тарифов, и прямо упомянут в Н1)
    // условие `0 + 0 + 1 ≥ 1` держало эндпоинт непригодным ВСЕГДА — ключ
    // простаивал целиком. Та же строгая семантика уже используется в
    // `steadyBudgetBlock` (2.1), теперь обе проверки согласованы.
    if (used + inflight + estimate > lim.limit * safety) blocked.push(dim)
  }
  // Д72: второй проход — ЕДИНЫЙ провайдерский лимит (provider.limits.declaredLimits),
  // общий на все модели ключа. Потребление суммируется по всем моделям одного
  // provider×keyId (account-wide), иначе N моделей тратили бы по N× лимита. Идёт
  // отдельно от per-model прохода: провайдерский лимит может существовать по
  // размерности, у которой per-model профиля нет вовсе.
  const provDecl = c.provider.limits?.declaredLimits
  if (provDecl) {
    for (const dim of QUOTA_DIMENSIONS) {
      if (blocked.includes(dim)) continue
      const provLim = provDecl[dim]
      if (typeof provLim !== "number" || !(provLim > 0)) continue
      const outBudget = expectedOutputTokens ?? svc.effectiveMaxOut(c, neededPromptTokens ?? 0, now)
      const estimate = TOKEN_DIMS.has(dim) ? (neededPromptTokens ?? 0) + outBudget : 1
      const inflight = TOKEN_DIMS.has(dim) ? quotaPart.accountReservedTokens(svc, c.ref.providerId, c.ref.keyId) : quotaPart.accountInflightOf(svc, c.ref.providerId, c.ref.keyId)
      const safety = dim === "tpm" ? PREDICT_SAFETY_TPM : MINUTE_DIMS.has(dim) ? PREDICT_SAFETY_MINUTE : PREDICT_SAFETY_CALENDAR
      const used = quotaPart.accountConsumptionOf(svc, c.ref.providerId, c.ref.keyId, dim, now)
      if (used + inflight + estimate > provLim * safety) blocked.push(dim)
    }
  }
  return blocked
}

/**
 * Н3+Н4: момент, когда снимется ПОСЛЕДНЕЕ предиктивное ограничение эндпоинта.
 * Максимум по всем блокирующим размерностям — эндпоинт пригоден лишь когда
 * освободились все окна сразу, а не самое короткое из них.
 */
function predictiveReleaseAt(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  neededPromptTokens: number | undefined,
  now: number,
): number {
  let at = 0
  for (const dim of predictiveBlockedDims(svc, c, s, neededPromptTokens, now)) {
    const rel = dimReleaseAt(svc, s, dim, now)
    if (rel > at) at = rel
  }
  return at
}

/**
 * 2.1 (budget pacing, режим `steady`): границы КАЛЕНДАРНОГО окна размерности —
 * [начало, длительность] в мс. Минутные/часовые (скользящие) размерности
 * пейсингом окна не управляются: их и без того сдерживает минутный пейсер Н9 и
 * предиктивное удержание, а «доживать до конца минуты» бессмысленно.
 */
function calendarWindowOf(svc: PoolRotator, s: EndpointState, dim: QuotaDimension, now: number): { start: number; span: number } | null {
  const cfg = svc.quotaCfg(s.providerId)
  if (dim === "rpd" || dim === "tokens-day") return { start: dayWindowStart(cfg, now), span: DAY_MS }
  if (dim === "rpw" || dim === "tokens-week") return { start: weekWindowStart(cfg, now), span: 7 * DAY_MS }
  return null
}

/**
 * 2.1: проверка целевого темпа расходования календарного окна (режим `steady`).
 *
 * Идея: к моменту `now` внутри окна допустимо израсходовать не больше
 * `limit × прошедшая_доля_окна × STEADY_BUDGET_OVERSHOOT`. Если следующий
 * запрос/итерация вылезает за эту квоту — эндпоинт временно не выбирается, а
 * задача ЖДЁТ (Н4 считает момент освобождения через `endpointReadyAt`), то есть
 * дневная квота не выгорает за первый час.
 *
 * Возвращает блокирующую размерность или null (режим `burst`, нет выученного
 * календарного лимита, темп в норме). Пол `1/span` защищает старт окна: в
 * первые миллисекунды доля прошедшего времени ≈ 0 и без пола любой первый
 * запрос считался бы «обгоном темпа», что заблокировало бы пул целиком.
 */
export function steadyBudgetBlock(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  opts: PoolSelectOptions,
  now: number,
): QuotaDimension | null {
  return steadyBudgetBlockedDims(svc, c, s, opts, now)[0] ?? null
}

/**
 * Н3: ВСЕ календарные размерности, обгоняющие целевой темп (сутки и неделя
 * одновременно). Как и в предиктиве, момент пробуждения обязан считаться по
 * максимуму: если темп нарушен и по rpd, и по rpw, ожидание до «догона» суток
 * оставило бы недельный бюджет всё ещё перерасходованным.
 */
function steadyBudgetBlockedDims(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  opts: PoolSelectOptions,
  now: number,
): QuotaDimension[] {
  if (opts.budgetMode !== "steady") return []
  const p = quotaPart.profileOf(svc, c.ref.providerId, c.ref.model)
  if (!p) return []
  const blocked: QuotaDimension[] = []
  for (const dim of QUOTA_DIMENSIONS) {
    const lim = p.limits[dim]
    if (!lim || lim.limit <= 0) continue
    if (lim.source === "429" && lim.hits < 1) continue
    const win = calendarWindowOf(svc, s, dim, now)
    if (!win) continue
    const allowed = steadyAllowance(svc, lim.limit, win, now, steadyUnitFloor(svc, c, dim, opts))
    if (steadyNeedOf(svc, c, s, dim, opts) > allowed) blocked.push(dim)
  }
  return blocked
}

/**
 * 2.1: сколько единиц размерности потребует следующий запрос ВМЕСТЕ с уже
 * израсходованным и зарезервированным (in-flight). Единая формула для проверки
 * темпа (`steadyBudgetBlockedDims`) и для расчёта момента освобождения
 * (`steadyReleaseAt`): если они расходятся, задача просыпается раньше, чем темп
 * действительно догонит её запрос, снова получает блокировку и крутится в
 * холостом цикле requeue (та же природа, что дефект Н3+Н4).
 */
function steadyNeedOf(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  dim: QuotaDimension,
  opts: PoolSelectOptions,
  now = Date.now(),
): number {
  const tokens = TOKEN_DIMS.has(dim)
  const estimate = tokens
    ? (opts.neededPromptTokens ?? 0) + svc.effectiveMaxOut(c, opts.neededPromptTokens ?? 0)
    : 1
  const inflight = tokens ? (s.reservedTokens ?? 0) : s.inFlightRequests
  return quotaPart.consumptionOf(svc, s, dim, now) + inflight + estimate
}

/**
 * Д41: неделимая единица работы размерности — то, что физически нельзя
 * израсходовать частично. Для окон ЗАПРОСОВ это 1 запрос, для ТОКЕНОВЫХ —
 * полная стоимость одного запроса (промпт + запас под ответ). Разница
 * принципиальна: пол допуска должен пропускать ровно одну такую единицу.
 */
function steadyUnitFloor(svc: PoolRotator, c: ResolvedEndpoint, dim: QuotaDimension, opts: PoolSelectOptions): number {
  if (!TOKEN_DIMS.has(dim)) return 1
  return (opts.neededPromptTokens ?? 0) + svc.effectiveMaxOut(c, opts.neededPromptTokens ?? 0)
}

/**
 * 2.1: сколько единиц размерности допустимо израсходовать к моменту `now`
 * (равномерный темп × допустимый обгон).
 *
 * Д41: пол допуска — ОДНА неделимая единица работы (`steadyUnitFloor`), а не
 * «1» безразмерно. Прежний пол в единицу измерялся в токенах для токеновых
 * окон: на границе суточного окна допуск был «1 токен», потребность запроса —
 * тысячи, поэтому НИ ОДИН запрос не проходил и пул простаивал ~23 минуты с
 * НУЛЕВЫМ расходом квоты. Пол ограничен самим лимитом окна: если один запрос
 * дороже всей суточной квоты, пропускать его пейсеру нельзя — это работа
 * жёсткого предиктивного удержания (§3.3), а не выравнивания темпа.
 */
function steadyAllowance(
  svc: PoolRotator,
  limit: number,
  win: { start: number; span: number },
  now: number,
  unitFloor = 1,
): number {
  const elapsed = Math.max(1, Math.min(win.span, now - win.start))
  const paced = (limit * elapsed * STEADY_BUDGET_OVERSHOOT) / win.span
  return Math.max(Math.min(limit, unitFloor), paced)
}

/**
 * 2.1: момент, когда целевой темп окна «догонит» уже израсходованное и
 * эндпоинт снова станет пригоден (обратная функция steadyAllowance). Никогда
 * не выходит за конец окна: там счётчик обнулит `rollWindow`.
 */
function steadyReleaseAt(
  svc: PoolRotator,
  c: ResolvedEndpoint,
  s: EndpointState,
  dim: QuotaDimension,
  limit: number,
  opts: PoolSelectOptions,
  now: number,
): number {
  const win = calendarWindowOf(svc, s, dim, now)
  if (!win) return now
  // Ровно та же потребность, что проверял steadyBudgetBlockedDims: для
  // токеновых окон это prompt + maxOutput, а не «одна единица».
  const need = steadyNeedOf(svc, c, s, dim, opts, now)
  // Д41: та же поправка на пол, что в steadyAllowance. Без неё функции
  // расходятся: пейсер запрос уже пропускает, а release всё ещё называет
  // будущий момент — ровно та природа холостого requeue, о которой
  // предупреждает комментарий к steadyNeedOf.
  if (need <= Math.min(limit, steadyUnitFloor(svc, c, dim, opts))) return now
  const needElapsed = (need * win.span) / (limit * STEADY_BUDGET_OVERSHOOT)
  const at = win.start + Math.ceil(needElapsed)
  const windowEnd = win.start + win.span
  return Math.min(Math.max(at, now), windowEnd)
}

/**
 * Н4: момент (epoch ms), когда конкретный эндпоинт снова станет пригоден.
 * Берётся максимум из всех активных ограничений (breaker, удержания,
 * предиктивное окно, пейсер) — эндпоинт свободен, лишь когда сняты ВСЕ.
 */
export function endpointReadyAt(svc: PoolRotator, c: ResolvedEndpoint, s: EndpointState, opts: PoolSelectOptions, now: number): number {
  let at = now
  const phase = svc.breakerPhase(s, now)
  if (phase === "open" && s.breakerOpenUntil > at) at = s.breakerOpenUntil
  // Д78: забаненный эндпоинт освободится только по истечении суточного бана.
  // Без этого phase="open" брал бы уже истёкший breakerOpenUntil и расчёт
  // возвращал бы «свободен почти сейчас» → задача крутилась бы в холостом
  // цикле «ждать 0 мс → снова null». С bannedUntil (далёкое будущее) момент
  // выходит за порог ожидания, и задача честно не ждёт мёртвый эндпоинт.
  if (s.bannedUntil > at) at = s.bannedUntil
  if (phase === "half-open" && s.trialInFlight && now + MINUTE_JITTER_MS > at) at = now + MINUTE_JITTER_MS
  const held = effectiveHeldUntil(svc, s)
  if (held > at) at = held
  // Н3: максимум по ВСЕМ блокирующим окнам, а не по первому (минутному).
  const pred = predictiveReleaseAt(svc, c, s, opts.neededPromptTokens, now)
  if (pred > at) at = pred
  const interval = quotaPart.paceInterval(svc, s)
  if (interval > 0 && s.lastRequestStartAt) {
    const paced = s.lastRequestStartAt + interval
    if (paced > at) at = paced
  }
  // 2.1: пейсинг календарного окна (`steady`) — ждём, пока равномерный темп
  // догонит израсходованное; ожидание внутри окна, за его конец не выходит.
  for (const steady of steadyBudgetBlockedDims(svc, c, s, opts, now)) {
    const lim = quotaPart.profileOf(svc, c.ref.providerId, c.ref.model)?.limits[steady]
    if (lim && lim.limit > 0) {
      const rel = steadyReleaseAt(svc, c, s, steady, lim.limit, opts, now)
      if (rel > at) at = rel
    }
  }
  return at
}

/**
 * Н3: момент (epoch ms) сброса окна КОНКРЕТНОЙ размерности — БЕЗ джиттера.
 *
 * Каждое окно живёт по своему расписанию (`rollWindow` раскатывает их
 * независимо от настройки провайдера), поэтому и сброс обязан считаться по
 * своей шкале: скользящая минута (rpm/tpm), скользящий час (rph), календарные
 * сутки (rpd/tokens-day) и календарная неделя (rpw/tokens-week). Раньше здесь
 * стоял единый `quotaWindowReset` окна провайдера — из-за этого недельный
 * лимит при настройке `day` «освобождался» на сутки раньше реального сброса
 * счётчика (задача просыпалась в холостую и снова получала блокировку), а
 * суточный при настройке `week` ждал лишние дни.
 */
export function dimWindowResetAt(svc: PoolRotator, s: EndpointState, dim: QuotaDimension, now: number): number {
  const cfg = svc.quotaCfg(s.providerId)
  switch (dim) {
    case "rps": {
      // Секунда освобождается, когда из неё выпадет самая старая отметка.
      quotaPart.cleanMinute(svc, s, now)
      const oldestInSecond = s.minuteRequests.find((t) => t > now - SECOND_MS)
      return (oldestInSecond ?? now) + SECOND_MS
    }
    case "rpm":
      quotaPart.cleanMinute(svc, s, now)
      return (s.minuteRequests[0] ?? now) + MINUTE_MS
    case "tpm":
      quotaPart.cleanMinute(svc, s, now)
      return (s.minuteTokens[0]?.t ?? now) + MINUTE_MS
    case "rph":
      quotaPart.cleanHour(svc, s, now)
      return (s.hourRequests[0] ?? now) + HOUR_MS
    case "rpd":
    case "tokens-day":
      return dayWindowStart(cfg, now) + DAY_MS
    case "rpw":
    case "tokens-week":
      return weekWindowStart(cfg, now) + 7 * DAY_MS
  }
}

/**
 * Н4: момент (epoch ms) освобождения окна размерности D — сброс её окна плюс
 * джиттер по шкале окна (минутный/часовой), чтобы параллельные задачи не
 * ринулись в один и тот же миллисекунд.
 */
export function dimReleaseAt(svc: PoolRotator, s: EndpointState, dim: QuotaDimension, now: number): number {
  const reset = dimWindowResetAt(svc, s, dim, now)
  // rps: джиттер секундной шкалы — минутный (2 с) держал бы эндпоинт
  // дольше самого окна.
  if (dim === "rps") return reset + SECOND_JITTER_MS
  if (MINUTE_DIMS.has(dim)) return reset + MINUTE_JITTER_MS
  if (HOUR_DIMS.has(dim)) return reset + HOUR_JITTER_MS
  return reset
}

/**
 * 2.2: множитель «запаса квоты» к score внутри exploit-группы. Для КАЖДОЙ
 * размерности с выученным КАЛЕНДАРНЫМ лимитом (rpd/tokens-day|week) считает
 * `remaining/limit` и берёт минимум (самое узкое окно), кламп в
 * [QUOTA_HEADROOM_FLOOR, 1]. Без выученного календарного лимита → 1 (не влияет).
 */
export function quotaHeadroom(svc: PoolRotator, s: EndpointState, now: number): number {
  const p = quotaPart.profileOf(svc, s.providerId, s.model)
  if (!p) return 1
  let headroom = 1
  for (const dim of QUOTA_DIMENSIONS) {
    // 2.2: только КАЛЕНДАРНЫЕ окна (rpd/rpw/tokens-day|week). Скользящие
    // окна (минута, час) сами восстанавливаются и уже сдерживаются пейсером
    // Н9 — учитывать их «запас» в скоринге значило бы наказывать эндпоинт за
    // то, что он только что работал, и раскачивать выбор с периодом минуты.
    if (MINUTE_DIMS.has(dim) || HOUR_DIMS.has(dim)) continue
    const lim = p.limits[dim]
    if (!lim || lim.limit <= 0) continue
    const remaining = Math.max(0, lim.limit - quotaPart.consumptionOf(svc, s, dim, now))
    const ratio = remaining / lim.limit
    if (ratio < headroom) headroom = ratio
  }
  return Math.min(1, Math.max(QUOTA_HEADROOM_FLOOR, headroom))
}
