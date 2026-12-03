/**
 * ARCH7 7.8: учёт квот PoolRotator — окна (минута/час/календарь), профили квот
 * (выученные и заявленные лимиты), потребление пары и аккаунта, темп запросов,
 * разбор заголовков rate-limit. Функции получают ротатор первым аргументом.
 */
import type { QuotaDimension } from "./types"
import { resolveEffective } from "./limits"
import { QUOTA_DIMENSIONS, TOKEN_DIMS, DIM_WINDOW_MS, sameKind, LIMIT_OBSERVATIONS_MAX, profileKey, MINUTE_MS, SECOND_MS, HOUR_MS, PACE_FACTOR, quotaWindowStart, dayWindowStart, weekWindowStart, QUOTA_LEARN_ALPHA, endpointStateKey } from "./rotation-model"
import type { LearnedLimit, QuotaProfile, ResolvedEndpoint, EndpointState } from "./rotation-model"
import type { PoolRotator } from "./rotation"

/**
 * Ленивая ротация окна квоты (§квоты): если началось новое окно (по настройкам
 * сброса провайдера) — обнуляем счётчик потребления, базу скорости и флаг
 * throttled; истёкшее quota-удержание снимается. Вызывается при каждом касании
 * состояния (выбор/успех/провал/снапшот), отдельного таймера не нужно.
 */
export function rollWindow(svc: PoolRotator, s: EndpointState, now = Date.now()): void {
  const cfg = svc.quotaCfg(s.providerId)
  const start = quotaWindowStart(cfg, now)
  if (s.windowStartedAt < start) {
    s.windowStartedAt = start
    s.windowTokens = 0
    s.windowBestTps = 0
    s.windowSamples = 0
    s.recentTps = [] // медианный буфер живёт в пределах окна квоты
    s.slowStreak = 0
    s.throttled = false
    s.windowRequests = 0 // календарные запросы (rpd) сбрасываются вместе с окном (§3.2)
    svc.dirty.add(endpointStateKey(s.providerId, s.model, s.keyId))
  }
  // Н3: суточное и недельное окна раскатываются НЕЗАВИСИМО от окна провайдера —
  // каждое по своему расписанию, чтобы одновременно вести минута/час/день/неделя.
  const dayStart = dayWindowStart(cfg, now)
  if (s.dayStartedAt < dayStart) {
    s.dayStartedAt = dayStart
    s.dayRequests = 0
    s.dayTokens = 0
    svc.dirty.add(endpointStateKey(s.providerId, s.model, s.keyId))
  }
  const weekStart = weekWindowStart(cfg, now)
  if (s.weekStartedAt < weekStart) {
    s.weekStartedAt = weekStart
    s.weekRequests = 0
    s.weekTokens = 0
    svc.dirty.add(endpointStateKey(s.providerId, s.model, s.keyId))
  }
  if (s.quotaHeldUntil > 0 && s.quotaHeldUntil <= now) {
    s.quotaHeldUntil = 0
    if (s.lastHealth === "quota") s.lastHealth = "unknown"
    svc.dirty.add(endpointStateKey(s.providerId, s.model, s.keyId))
  }
  // Снимаем истёкшие раздельные удержания размерностей (§3.1).
  for (const d of Object.keys(s.heldUntilByDim) as QuotaDimension[]) {
    const until = s.heldUntilByDim[d]
    if (until !== undefined && until <= now) {
      delete s.heldUntilByDim[d]
      svc.dirty.add(endpointStateKey(s.providerId, s.model, s.keyId))
    }
  }
}

// ---------------------------------------------------------------------------
// Многомерные квоты: профили, потребление, предиктивное удержание (TZ-quota §2,§3)
// ---------------------------------------------------------------------------

/** Токеновая размерность длинного окна провайдера (§2.4): day или week. */
export function tokensDimOf(svc: PoolRotator, providerId: string): QuotaDimension {
  return svc.quotaCfg(providerId).window === "week" ? "tokens-week" : "tokens-day"
}

/** Профиль пары (создаёт пустой при первом обращении). */
export function ensureProfile(svc: PoolRotator, providerId: string, model: string): QuotaProfile {
  const k = profileKey(providerId, model)
  let p = svc.profiles.get(k)
  if (!p) {
    p = { providerId, model, limits: {} }
    svc.profiles.set(k, p)
  }
  return p
}

/** Профиль пары (без создания). */
export function profileOf(svc: PoolRotator, providerId: string, model: string): QuotaProfile | undefined {
  return svc.profiles.get(profileKey(providerId, model))
}

/**
 * Обучает лимит размерности D профиля пары (§3.1). source="429" — EWMA α=0.5
 * (первый раз — observed как есть); source="headers" — авторитетно, без EWMA
 * (§2.5, приоритет над 429, hits не растёт). заголовочный лимит не затирается
 * последующими 429.
 */
export function learnProfileLimit(
  svc: PoolRotator,
  providerId: string,
  model: string,
  dim: QuotaDimension,
  observed: number,
  source: "429" | "headers" | "declared",
  now: number,
  sourceKeyId?: string,
  opts?: { fillOnly?: boolean },
): void {
  const p = ensureProfile(svc, providerId, model)
  const cur = p.limits[dim]
  // Кнопка «Обновить лимиты»: заполняем только ПУСТОЕ. Уже выученное (429),
  // объявленное или заголовочное значение не перетираем — иначе header-проба
  // кнопки затёрла бы эмпирический 429, а он приоритетен по требованию оператора.
  if (opts?.fillOnly && cur && (cur.limit > 0 || cur.source === "declared")) return
  const before = cur ? { limit: cur.limit, source: cur.source } : null
  // Значение ЭТОГО источника (кладём в bySource; победитель ниже — единый
  // resolveEffective из limits.ts, приоритет declared > headers > 429 живёт ТАМ).
  let entryLimit: number
  if (source === "429") {
    if (observed <= 0) return
    // 429 сглаживаем EWMA против ПРЕЖНЕГО значения 429 (не победителя): если
    // выиграл declared/headers, победитель не должен искажать обучение 429.
    const prev429 = cur?.bySource?.["429"]
    entryLimit =
      !prev429 || prev429.limit === 0
        ? observed
        : Math.round(prev429.limit * (1 - QUOTA_LEARN_ALPHA) + observed * QUOTA_LEARN_ALPHA)
  } else if (source === "declared") {
    // observed === 0 — оператор ЯВНО снял лимит: ось безлимитна (resolveEffective
    // вернёт unlimited), обучение по ней ниже уже не победит. observed<0 — игнор.
    if (observed < 0) return
    entryLimit = observed
  } else {
    if (observed <= 0) return
    entryLimit = observed
  }
  // Д39, барьер 2: запрет ПОНИЖЕНИЯ ТОЧНОСТИ ИЗМЕРЕНИЯ. Если ровно это число уже
  // выучено в БОЛЕЕ ДЛИННОМ окне того же рода — наблюдение в коротком окне почти
  // наверняка тот же лимит, неверно классифицированный (Д39: суточные 1000 у groq
  // приходят с reset=86.4 с и выглядят минутными). Для declared барьер не нужен.
  if (source !== "declared" && wouldDowngradePrecision(svc, p, dim, observed)) return
  // Идемпотентность: то же значение того же источника, уже записанное, — no-op
  // (declared засевается из конфига при каждом select, журнал не должен тонуть).
  const prevEntry = cur?.bySource?.[source]
  const sameEntry = !!prevEntry && prevEntry.limit === entryLimit
  const nextBySource = { ...(cur?.bySource ?? {}), [source]: { limit: entryLimit, updatedAt: now } }
  // ЕДИНЫЙ резолв победителя по приоритету (limits.ts). Не null: entry только что добавлен.
  const won = resolveEffective(nextBySource)!
  const hits = source === "429" && !sameEntry ? (cur?.hits ?? 0) + 1 : cur?.hits ?? 0
  const next: LearnedLimit = {
    limit: won.limit,
    source: won.source,
    hits,
    updatedAt: now,
    overshoots: 0,
    unlimited: won.unlimited || undefined,
    bySource: nextBySource,
  }
  if (
    sameEntry &&
    cur &&
    cur.limit === next.limit &&
    cur.source === next.source &&
    !!cur.unlimited === !!next.unlimited
  ) {
    return
  }
  p.limits[dim] = next

  svc.profilesDirty.add(profileKey(providerId, model))
  // 2.3 (наблюдаемость): каждое РЕАЛЬНОЕ изменение профиля кладём в очередь
  // наблюдений — сервис сливает её в журнал событием `limit_observed`
  // (источник, размерность, старое→новое). Повторное подтверждение того же
  // значения тем же источником событием не считается: иначе журнал утонул бы
  // в шуме от идемпотентного засева declared при каждом select().
  const after = p.limits[dim]
  if (after && (before?.limit !== after.limit || before?.source !== after.source)) {
    svc.limitObservations.push({
      providerId,
      model,
      dimension: dim,
      source: after.source,
      keyId: sourceKeyId,
      from: before?.limit ?? 0,
      to: after.limit,
      at: now,
    })
    // Очередь ограничена: если сервис почему-то не сливает её (нет
    // персистентности в тестах), память не растёт бесконечно.
    if (svc.limitObservations.length > LIMIT_OBSERVATIONS_MAX) {
      svc.limitObservations.splice(0, svc.limitObservations.length - LIMIT_OBSERVATIONS_MAX)
    }
  }
}

/**
 * Д39, барьер 2: не переносить уже выученное число из более ДЛИННОГО окна в
 * более короткое (в пределах одного рода — запросы или токены).
 *
 * Возвращает true, если запись следует отклонить. Значение в длинном окне
 * остаётся нетронутым, короткое остаётся пустым (или сохраняет прежнее) —
 * лучше не знать минутный лимит и опираться на клиентский троттлинг, чем
 * считать минутным суточное число и разогнать темп в 33 раза.
 */
function wouldDowngradePrecision(svc: PoolRotator, p: QuotaProfile, dim: QuotaDimension, observed: number): boolean {
  if (!(observed > 0)) return false
  const span = DIM_WINDOW_MS[dim]
  for (const other of QUOTA_DIMENSIONS) {
    if (other === dim || !sameKind(other, dim)) continue
    if (DIM_WINDOW_MS[other] <= span) continue
    const lim = p.limits[other]
    if (lim && lim.limit === observed) return true
  }
  return false
}

export function seedDeclaredLimits(svc: PoolRotator, c: ResolvedEndpoint, now: number): void {
  // Д72: приоритет model.declaredLimits > provider.limits.declaredLimits.
  // Провайдерское поле — ЕДИНЫЙ дефолт на все ключи; модельное переопределяет
  // отдельные размерности. Засев идёт в per-key профиль (learnProfileLimit
  // ключуется по паре провайдер×модель×ключ выше по стеку), поэтому одно и то же
  // объявленное число применяется к каждому ключу ОТДЕЛЬНЫМ счётчиком.
  // ВАЖНО: легаси `limits.rpm` сюда НЕ складывается — он питает отдельный
  // §8-троттлинг скользящего окна (service.ts), и дублирующий засев в профиль
  // приводил бы к двойному учёту rpm. Провайдерский rpm для профиля задаётся
  // явно через declaredLimits.rpm.
  // Д72: в per-model профиль засеваем ТОЛЬКО модельные declaredLimits — они
  // относятся к конкретной модели, и их потребление считается по паре
  // модель×ключ. Провайдерский declaredLimits СЮДА НЕ идёт: он единый на все
  // модели ключа и проверяется account-wide (см. predictiveBlockedDims,
  // второй проход) — иначе N моделей блокировались бы каждая по N× лимита.
  // Д73: запоминаем ручной провайдерский лимит для атрибуции 429 (recordQuotaDim).
  const provDecl = c.provider.limits?.declaredLimits
  if (provDecl) svc.provDeclared.set(c.ref.providerId, provDecl)
  const perModel = c.model.declaredLimits
  // ДЕ25: seed — это РЕКОНСИЛЯЦИЯ конфига в профиль, а не add-only. Для каждой оси:
  //   • конфиг задаёт значение (>=0) — засеваем declared (v=0 → безлимит по оси);
  //   • конфиг молчит (undefined) — оператор СНЯЛ ручной лимит: чистим stale
  //     declared из профиля и пересчитываем победителя из оставшихся источников.
  // Без этого снятое вручную значение залипало бы в bySource.declared навсегда
  // и продолжало «побеждать» (ось показывала бы «вручную» после стирания поля).
  for (const dim of QUOTA_DIMENSIONS) {
    const v = perModel?.[dim]
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      learnProfileLimit(svc, c.ref.providerId, c.ref.model, dim, v, "declared", now)
    } else {
      clearProfileSource(svc, c.ref.providerId, c.ref.model, dim, "declared", now)
    }
  }
}

/**
 * ДЕ25: снимает из профиля пары ОДИН источник (declared/headers/429) по одной
 * оси и пересчитывает победителя из оставшихся (resolveEffective, приоритет
 * declared > headers > 429). Если снятый источник не был победившим — просто
 * выкидываем его из bySource; если был — переустанавливаем limit/source, а при
 * опустевшем bySource удаляем ось целиком. Идемпотентно: если такого источника
 * в bySource нет — ничего не делаем.
 */
function clearProfileSource(
  svc: PoolRotator,
  providerId: string,
  model: string,
  dim: QuotaDimension,
  source: "429" | "headers" | "declared",
  now: number,
): void {
  const p = profileOf(svc, providerId, model)
  const lim = p?.limits[dim]
  if (!p || !lim) return
  const bs = lim.bySource ?? {}
  if (!bs[source]) return
  delete bs[source]
  if (lim.source === source) {
    const won = resolveEffective(bs)
    if (won) {
      p.limits[dim] = { limit: won.limit, hits: lim.hits, source: won.source, updatedAt: now, overshoots: 0, unlimited: won.unlimited || undefined, bySource: { ...bs } }
    } else {
      delete p.limits[dim]
    }
  } else {
    p.limits[dim] = { ...lim, bySource: { ...bs } }
  }
  svc.profilesDirty.add(profileKey(providerId, model))
}

/** Отбрасывает записи скользящей минуты старше 60 с (ленивая очистка §3.2). */
export function cleanMinute(svc: PoolRotator, s: EndpointState, now: number): void {
  const from = now - MINUTE_MS
  if (s.minuteRequests.length && s.minuteRequests[0] < from) {
    s.minuteRequests = s.minuteRequests.filter((t) => t >= from)
  }
  if (s.minuteTokens.length && s.minuteTokens[0].t < from) {
    s.minuteTokens = s.minuteTokens.filter((x) => x.t >= from)
  }
}

/** Н3: отбрасывает записи скользящего часа старше 3600 с (ленивая очистка rph). */
export function cleanHour(svc: PoolRotator, s: EndpointState, now: number): void {
  const from = now - HOUR_MS
  if (s.hourRequests.length && s.hourRequests[0] < from) {
    s.hourRequests = s.hourRequests.filter((t) => t >= from)
  }
}

/** Текущее потребление ключа по размерности D (§3.1/§3.3; Н3 — час/неделя). */
export function consumptionOf(svc: PoolRotator, s: EndpointState, dim: QuotaDimension, now: number): number {
  switch (dim) {
    case "rps":
      // Скользящая секунда — под-окно скользящей минуты: отдельный счётчик не
      // нужен, отметки последней секунды уже лежат в minuteRequests.
      cleanMinute(svc, s, now)
      return s.minuteRequests.reduce((n, t) => (t > now - SECOND_MS ? n + 1 : n), 0)
    case "rpm":
      cleanMinute(svc, s, now)
      return s.minuteRequests.length
    case "tpm":
      cleanMinute(svc, s, now)
      return s.minuteTokens.reduce((sum, x) => sum + x.n, 0)
    case "rph":
      cleanHour(svc, s, now)
      return s.hourRequests.length
    case "rpd":
      // Н3: суточные запросы ведутся в независимом дневном счётчике.
      return s.dayRequests
    case "rpw":
      // Н3: недельные запросы ведутся в независимом недельном счётчике.
      return s.weekRequests
    case "tokens-day":
      // Н3: токены суток — независимый дневной счётчик.
      return s.dayTokens
    case "tokens-week":
      // Н3: токены недели — независимый недельный счётчик.
      return s.weekTokens
  }
}

/**
 * Д72: суммарное потребление размерности по ВСЕМ моделям одного provider×keyId.
 * Профиль лимита ведётся на пару (provider×model), но провайдерский
 * declaredLimits — ЕДИНЫЙ на весь ключ, поэтому его enforcement считает расход
 * account-wide: сумму consumptionOf по всем состояниям с тем же (providerId,
 * keyId). Без этого N моделей одного ключа тратили бы по N× общего лимита.
 */
export function accountConsumptionOf(svc: PoolRotator, providerId: string, keyId: string, dim: QuotaDimension, now: number): number {
  let sum = 0
  for (const st of svc.endpoints.values()) {
    if (st.providerId === providerId && st.keyId === keyId) sum += consumptionOf(svc, st, dim, now)
  }
  return sum
}

/** Д72: суммарные in-flight запросы по всем моделям одного provider×keyId. */
export function accountInflightOf(svc: PoolRotator, providerId: string, keyId: string): number {
  let sum = 0
  for (const st of svc.endpoints.values()) {
    if (st.providerId === providerId && st.keyId === keyId) sum += st.inFlightRequests
  }
  return sum
}

export function accountReservedTokens(svc: PoolRotator, providerId: string, keyId: string): number {
  let total = 0
  for (const s of svc.endpoints.values()) {
    if (s.providerId === providerId && s.keyId === keyId) total += s.reservedTokens ?? 0
  }
  return total
}

/**
 * Н9: интервал минутного пейсера для эндпоинта (мс), 0 — пейсинг не активен
 * (нет выученного rpm-лимита). Интервал = 60000/rpm × PACE_FACTOR.
 */
export function paceInterval(svc: PoolRotator, s: EndpointState): number {
  const p = profileOf(svc, s.providerId, s.model)
  let interval = 0
  // Минутный пейсер: 60000/rpm.
  const rpm = p?.limits["rpm"]
  if (rpm && rpm.limit > 0 && !(rpm.source === "429" && rpm.hits < 1)) {
    interval = Math.ceil((MINUTE_MS / rpm.limit) * PACE_FACTOR)
  }
  // Секундный пейсер по той же формуле в секундной шкале: 1000/rps. Из двух
  // ограничений действует более строгое (больший интервал).
  const rps = p?.limits["rps"]
  if (rps && rps.limit > 0 && !(rps.source === "429" && rps.hits < 1)) {
    interval = Math.max(interval, Math.ceil((SECOND_MS / rps.limit) * PACE_FACTOR))
  }
  return interval
}

/** Учитывает потреблённые токены завершённого запроса в минутном/дневном окне (§3.2). */
export function noteTokens(svc: PoolRotator, s: EndpointState, tokens: number, now: number): void {
  if (tokens <= 0) return
  cleanMinute(svc, s, now)
  s.minuteTokens.push({ t: now, n: tokens })
}

/**
 * §2.5 п.3: выбирает размерность 429 по заголовкам — семейство, где
 * remaining == 0 (исчерпано именно оно); при нескольких таких берём с
 * минимальным resetMs. Возвращает null, если заголовков нет или ни одна
 * размерность не исчерпана (тогда работает текстовый классификатор §2.1).
 */
export function dimFromRateLimit(
  svc: PoolRotator,
  rl?: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
): QuotaDimension | null {
  if (!rl) return null
  let pick: QuotaDimension | null = null
  let pickReset = Number.POSITIVE_INFINITY
  for (const dim of Object.keys(rl) as QuotaDimension[]) {
    const h = rl[dim]
    if (!h || h.remaining !== 0) continue
    const reset = h.resetMs ?? Number.POSITIVE_INFINITY
    if (pick === null || reset < pickReset) {
      pick = dim
      pickReset = reset
    }
  }
  return pick
}

/** Реализация DelegateService.applyRateLimitHeaders (контракт описан у метода класса). */
export function applyRateLimitHeaders(
  svc: PoolRotator,
  providerId: string,
  model: string,
  keyId: string,
  parsed: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
  now = Date.now(),
  opts?: { fillOnly?: boolean },
): void {
  const s = svc.ensure(providerId, model, keyId)
  rollWindow(svc, s, now)
  for (const dim of Object.keys(parsed) as QuotaDimension[]) {
    const h = parsed[dim]
    if (!h || !(h.limit > 0)) continue
    learnProfileLimit(svc, providerId, model, dim, h.limit, "headers", now, undefined, opts)
    if (h.remaining === undefined) continue
    const used = Math.max(0, h.limit - h.remaining)
    // Н10: свежие заголовки — единственный (кроме rollWindow) источник СНЯТИЯ
    // календарного удержания. Провайдер прямо сообщил, что по этой размерности
    // ещё есть остаток (remaining > 0), значит держать ключ незачем: иначе
    // ключ простаивал бы до конца суток после уже сброшенного окна.
    if (h.remaining > 0 && (s.heldUntilByDim[dim] ?? 0) > now) {
      delete s.heldUntilByDim[dim]
      // Легаси-поле дублирует только токеновые календарные удержания.
      if (TOKEN_DIMS.has(dim)) s.quotaHeldUntil = 0
    }
    // Синхронизируем потребление ключа под значение remaining (§2.5 п.2).
    switch (dim) {
      case "rps": {
        // Синхронизируем под-окно секунды: отметки старше секунды оставляем
        // (они законно живут в минутном счётчике), свежие заменяем на used.
        cleanMinute(svc, s, now)
        const older = s.minuteRequests.filter((t) => t <= now - SECOND_MS)
        s.minuteRequests = older.concat(Array.from({ length: Math.min(used, h.limit) }, () => now))
        break
      }
      case "rpm":
        cleanMinute(svc, s, now)
        s.minuteRequests = Array.from({ length: Math.min(used, h.limit) }, () => now)
        break
      case "tpm":
        cleanMinute(svc, s, now)
        s.minuteTokens = used > 0 ? [{ t: now, n: used }] : []
        break
      case "rph":
        // Н3: синхронизируем скользящий час под remaining.
        cleanHour(svc, s, now)
        s.hourRequests = Array.from({ length: Math.min(used, h.limit) }, () => now)
        break
      case "rpd":
        s.windowRequests = used
        s.dayRequests = used // Н3: независимый дневной счётчик
        break
      case "rpw":
        s.weekRequests = used // Н3: независимый недельный счётчик
        break
      case "tokens-day":
        // Легаси-окно (day ИЛИ week по настройке провайдера) синхронизируем
        // ТОЛЬКО из своей размерности: иначе дневной и недельный заголовки
        // перетирали бы windowTokens друг другом, и «~N ток/окно» в UI и
        // learnedQuotaTokens считались бы по чужой шкале.
        if (tokensDimOf(svc, s.providerId) === "tokens-day") s.windowTokens = used
        s.dayTokens = used // Н3
        break
      case "tokens-week":
        if (tokensDimOf(svc, s.providerId) === "tokens-week") s.windowTokens = used
        s.weekTokens = used // Н3
        break
    }
  }
  svc.dirty.add(endpointStateKey(providerId, model, keyId))
}
