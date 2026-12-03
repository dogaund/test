/**
 * ARCH7 7.8: персистентность и публичный вид PoolRotator — строки состояния и
 * профилей для БД, восстановление и миграция, значки (badges), статистика для UI.
 * Функции получают ротатор первым аргументом.
 */
import type { LLMProvider, PairRuntimeStats, ProviderHealth, QuotaDimension, QuotaDimStatsPublic } from "./types"
import { keyEntryPresent } from "./providers-config"
import type { EndpointStateRow, QuotaProfileRow } from "./persistence"
import { resolveEffective } from "./limits"
import { QUOTA_DIMENSIONS, profileKey, serializeHeldByDim, parseHeldByDim, serializeHourRequests, parseHourRequests, parseProfileLimits, ACCOUNT_WIDE_HINT_TTL_MS, modelContext, quotaWindowReset, medianOf, endpointStateKey, parseBadgeAxes } from "./rotation-model"
import type { QuotaProfile, BenchBadge, BadgeExport, EndpointState } from "./rotation-model"
import type { PoolRotator } from "./rotation"
import * as quotaPart from "./rotation-quota"
import * as blockPart from "./rotation-block"

/** Строка персиста из состояния эндпоинта. */
export function toRow(svc: PoolRotator, k: string, s: EndpointState, now: number): EndpointStateRow {
  return {
    stateKey: k,
    providerId: s.providerId,
    model: s.model,
    keyId: s.keyId,
    avgTps: s.avgTps,
    avgTtftMs: s.avgTtftMs,
    avgLatencyMs: s.avgLatencyMs,
    tasksDone: s.tasksDone,
    tasksFailed: s.tasksFailed,
    workerTokens: s.workerTokens,
    consecutiveFailures: s.consecutiveFailures,
    breakerOpenUntil: s.breakerOpenUntil,
    deadStrikes: s.deadStrikes,
    bannedUntil: s.bannedUntil,
    badge: s.badge ?? null,
    badgeAxes: s.badgeAxes ? JSON.stringify(s.badgeAxes) : null,
    badgeAt: s.badgeAt ?? 0,
    lastHealth: s.lastHealth ?? null,
    lastDetail: s.lastDetail ?? null,
    lastUsedAt: s.lastUsedAt ?? null,
    windowStartedAt: s.windowStartedAt,
    windowTokens: s.windowTokens,
    windowBestTps: s.windowBestTps,
    throttled: s.throttled ? 1 : 0,
    throttledTps: s.throttledTps,
    quotaHeldUntil: s.quotaHeldUntil,
    learnedQuotaTokens: s.learnedQuotaTokens,
    quotaHits: s.quotaHits,
    probeTokens: s.probeTokens,
    windowRequests: s.windowRequests,
    // Н3: недельная/дневная аналитика персистится (миграция схемы БД).
    dayStartedAt: s.dayStartedAt,
    dayRequests: s.dayRequests,
    dayTokens: s.dayTokens,
    weekStartedAt: s.weekStartedAt,
    weekRequests: s.weekRequests,
    weekTokens: s.weekTokens,
    heldUntilByDim: serializeHeldByDim(s.heldUntilByDim, now),
    // v5: скользящий час (rph). Пишем только метки внутри окна — иначе строка
    // росла бы неограниченно, а при загрузке всё равно отсекались бы старые.
    hourRequests: serializeHourRequests(s.hourRequests, now),
    updatedAt: now,
  }
}

/** Реализация DelegateService.restore (контракт описан у метода класса). */
export function restore(svc: PoolRotator, rows: EndpointStateRow[], now = Date.now()): void {
  for (const r of rows) {
    const k = endpointStateKey(r.providerId, r.model, r.keyId)
    svc.endpoints.set(k, {
      providerId: r.providerId,
      model: r.model,
      keyId: r.keyId,
      avgLatencyMs: r.avgLatencyMs,
      avgTps: r.avgTps,
      avgTtftMs: r.avgTtftMs,
      tasksDone: r.tasksDone,
      tasksFailed: r.tasksFailed,
      workerTokens: r.workerTokens,
      consecutiveFailures: r.consecutiveFailures,
      // Открытый на момент сохранения breaker → half-open (§3.2.2).
      breakerOpenUntil: r.breakerOpenUntil > now ? now : r.breakerOpenUntil,
      // Д78: бан переживает рестарт 1:1 (НЕ понижается до half-open, в отличие
      // от breaker) — иначе рестарт/HMR снимал бы сутки бана и хаб снова жёг бы
      // время на мёртвый API. Истёкший бан лениво снимет первый recordFailure.
      deadStrikes: r.deadStrikes ?? 0,
      bannedUntil: r.bannedUntil ?? 0,
      // ТЗ бенча §4: бейдж переживает рестарт 1:1 — пересдача только явным
      // прогоном бенча или разбаном Д78, а не рестартом процесса.
      badge: (r.badge as BenchBadge | null) ?? null,
      badgeAxes: parseBadgeAxes(r.badgeAxes),
      badgeAt: r.badgeAt ?? 0,
      lastHealth: (r.lastHealth as ProviderHealth) ?? "unknown",
      lastDetail: r.lastDetail ?? undefined,
      lastUsedAt: r.lastUsedAt ?? undefined,
      // Квоты (§квоты): выученный лимит и удержание переживают рестарт 1:1;
      // ленивый rollWindow сам сбросит окно/удержание, если срок уже прошёл.
      windowStartedAt: r.windowStartedAt ?? 0,
      windowTokens: r.windowTokens ?? 0,
      // Детект замедления работает по скользящей медиане (recentTps), а этот
      // буфер транзиентный — после рестарта пуст. Выведенные из него вердикты
      // (пик окна, флаг throttled, обученная «скорость на лимите») без буфера
      // непроверяемы, поэтому НЕ восстанавливаются: пик и флаг переучиваются
      // заново за несколько проб. Это же одноразово вычищает пики, заражённые
      // шумовыми выбросами сырого TPS, персистнутые старыми версиями.
      windowBestTps: 0,
      windowSamples: 0,
      slowStreak: 0,
      throttled: false,
      throttledTps: 0,
      quotaHeldUntil: r.quotaHeldUntil ?? 0,
      learnedQuotaTokens: r.learnedQuotaTokens ?? 0,
      quotaHits: r.quotaHits ?? 0,
      probeTokens: r.probeTokens ?? 0,
      // Многомерные квоты (TZ-quota §4.3). Минутные окна (rpm/tpm) не
      // персистятся: минута короче любого рестарта, к моменту загрузки метки
      // уже вне окна — начинаем с нуля.
      minuteRequests: [],
      minuteTokens: [],
      // v5: скользящий ЧАС (rph) — наоборот, обязан переживать рестарт. Час
      // сильно длиннее перезапуска/HMR, и обнуление счётчика заставляло хаб
      // считать часовой лимит свободным, перерасходуя квоту. Метки старше часа
      // отсекаем прямо здесь: окно скользящее, а не календарное.
      hourRequests: parseHourRequests(r.hourRequests, now),
      windowRequests: r.windowRequests ?? 0,
      // Н3: недельная/дневная аналитика переживает рестарт (миграция схемы БД).
      // Битые/старые строки (поля отсутствуют) → окно откроется заново лениво.
      dayStartedAt: r.dayStartedAt ?? 0,
      dayRequests: r.dayRequests ?? 0,
      dayTokens: r.dayTokens ?? 0,
      weekStartedAt: r.weekStartedAt ?? 0,
      weekRequests: r.weekRequests ?? 0,
      weekTokens: r.weekTokens ?? 0,
      heldUntilByDim: parseHeldByDim(r.heldUntilByDim),
      // Н9: in-flight — транзиентный счётчик, после рестарта полётов нет.
      inFlightRequests: 0,
    })
    // Наполняем архив бейджей, чтобы вердикт о способностях пережил последующий
    // prune/dropProvider (напр. правку провайдера в конфиге) — §4.
    const restoredBadge = (r.badge as BenchBadge | null) ?? null
    if (restoredBadge) {
      svc.badgeArchive.set(`${r.providerId}\u0000${r.model}`, {
        badge: restoredBadge,
        axes: parseBadgeAxes(r.badgeAxes),
        at: r.badgeAt ?? 0,
      })
    }
  }
}

/** Реализация DelegateService.migrateLegacyQuotaLimits (контракт описан у метода класса). */
export function migrateLegacyQuotaLimits(svc: PoolRotator, now = Date.now()): number {
  // Собираем максимум легаси-лимита и hits по каждой паре.
  const best = new Map<string, { providerId: string; model: string; limit: number; hits: number }>()
  for (const s of svc.endpoints.values()) {
    if (!(s.learnedQuotaTokens > 0)) continue
    const k = profileKey(s.providerId, s.model)
    const cur = best.get(k)
    if (!cur || s.learnedQuotaTokens > cur.limit) {
      best.set(k, { providerId: s.providerId, model: s.model, limit: s.learnedQuotaTokens, hits: Math.max(cur?.hits ?? 0, s.quotaHits) })
    } else {
      cur.hits = Math.max(cur.hits, s.quotaHits)
    }
  }
  let created = 0
  for (const { providerId, model, limit, hits } of best.values()) {
    const dim = quotaPart.tokensDimOf(svc, providerId)
    const p = quotaPart.ensureProfile(svc, providerId, model)
    // Не перетираем уже восстановленный/заголовочный лимит этой размерности.
    if (p.limits[dim] && (p.limits[dim]!.limit > 0 || p.limits[dim]!.source === "declared")) continue
    // ДЕ25: даём bySource, чтобы легаси-миграция была не спец-случаем, а обычной
    // 429-осью — тогда resolveEffective на restore/переучивании применится к ней штатно.
    p.limits[dim] = { limit, hits: Math.max(1, hits), source: "429", updatedAt: now, overshoots: 0, bySource: { "429": { limit, updatedAt: now } } }
    svc.profilesDirty.add(profileKey(providerId, model))
    created++
  }
  return created
}

/** Реализация DelegateService.restoreProfiles (контракт описан у метода класса). */
export function restoreProfiles(svc: PoolRotator, rows: QuotaProfileRow[]): void {
  for (const r of rows) {
    const limits = parseProfileLimits(r.limits)
    // Персистентные строки хранят победителя по приоритету на МОМЕНТ записи.
    // Приоритет мог измениться — пере-резолвим из bySource единым
    // resolveEffective, чтобы старые записи сразу отражали текущий порядок
    // (declared > headers > 429). Легаси-строки без bySource оставляем как есть.
    for (const dim of Object.keys(limits) as QuotaDimension[]) {
      const lim = limits[dim]
      if (!lim?.bySource) continue
      const won = resolveEffective(lim.bySource)
      if (won) limits[dim] = { ...lim, limit: won.limit, source: won.source, unlimited: won.unlimited || undefined }
    }
    svc.profiles.set(profileKey(r.providerId, r.model), { providerId: r.providerId, model: r.model, limits })
  }
}

/** Реализация DelegateService.takeDirtyProfileRows (контракт описан у метода класса). */
export function takeDirtyProfileRows(svc: PoolRotator, now = Date.now()): QuotaProfileRow[] {
  if (svc.profilesDirty.size === 0) return []
  const out: QuotaProfileRow[] = []
  for (const k of svc.profilesDirty) {
    const p = svc.profiles.get(k)
    if (p) out.push({ profileKey: k, providerId: p.providerId, model: p.model, limits: JSON.stringify(p.limits), updatedAt: now })
  }
  svc.profilesDirty.clear()
  return out
}

/** Реализация DelegateService.exportBadges (контракт описан у метода класса). */
export function exportBadges(svc: PoolRotator): BadgeExport[] {
  const out: BadgeExport[] = []
  for (const [key, a] of svc.badgeArchive) {
    const sep = key.indexOf("\u0000")
    if (sep <= 0) continue
    out.push({
      providerId: key.slice(0, sep),
      model: key.slice(sep + 1),
      badge: a.badge,
      axes: a.axes ? { ...a.axes } : null,
      at: a.at,
    })
  }
  return out
}

/** Реализация DelegateService.importBadges (контракт описан у метода класса). */
export function importBadges(svc: PoolRotator, entries: BadgeExport[]): BadgeExport[] {
  for (const e of entries) {
    if (!e.badge || !e.providerId || !e.model) continue
    const key = `${e.providerId}\u0000${e.model}`
    const mine = svc.badgeArchive.get(key)
    if (mine && mine.at > e.at) continue // БД новее — запись файла проиграла
    svc.badgeArchive.set(key, { badge: e.badge, axes: e.axes ? { ...e.axes } : null, at: e.at })
    for (const [k, s] of svc.endpoints) {
      if (s.providerId !== e.providerId || s.model !== e.model) continue
      s.badge = e.badge
      s.badgeAxes = e.axes ? { ...e.axes } : null
      s.badgeAt = e.at
      svc.dirty.add(k)
    }
  }
  const fromFile = new Map(entries.map((e) => [`${e.providerId}\u0000${e.model}`, e]))
  const stale: BadgeExport[] = []
  for (const e of exportBadges(svc)) {
    const f = fromFile.get(`${e.providerId}\u0000${e.model}`)
    if (!f || f.at < e.at) stale.push(e)
  }
  return stale
}

/** Реализация DelegateService.publicStatsForProvider (контракт описан у метода класса). */
export function publicStatsForProvider(svc: PoolRotator, provider: LLMProvider): PairRuntimeStats[] {
  const keyById = new Map(provider.keys.map((k) => [k.id, k]))
  const modelById = new Map(provider.models.map((m) => [m.id, m]))
  const out: PairRuntimeStats[] = []
  const now = Date.now()
  for (const s of svc.endpoints.values()) {
    if (s.providerId !== provider.id) continue
    quotaPart.rollWindow(svc, s, now)
    const key = keyById.get(s.keyId)
    const keyPresent = key ? keyEntryPresent(provider, key) : s.keyId === "local"
    let health = s.lastHealth
    if (!keyPresent) health = "no-key"
    else if (s.quotaHeldUntil > now) health = "quota"
    else if (svc.breakerPhase(s, now) === "open") {
      // P2/P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2/P5): во время "open" (включая банный
      // период — breakerPhase даёт "open", пока bannedUntil > now) не маскируем
      // "blocked"/"provider-busy" под общий "error" — иначе их не увидеть ни на UI, ни в
      // её дампе именно тогда, когда это важнее всего. rate-limited сохранялась и раньше.
      const preserve = s.lastHealth === "rate-limited" || s.lastHealth === "blocked" || s.lastHealth === "provider-busy"
      health = preserve ? s.lastHealth : "error"
    }
    const model = modelById.get(s.model)
    out.push({
      model: s.model,
      keyId: s.keyId,
      keyPresent,
      health,
      healthDetail: s.lastDetail,
      avgLatencyMs: s.avgLatencyMs,
      avgTps: Math.round(s.avgTps * 10) / 10,
      // Медиана недавних замеров окна — устойчива к выбросам. Пока буфер пуст
      // (свежее окно/рестарт), откатываемся на EWMA avgTps, чтобы бейдж не гас.
      medianTps: Math.round((medianOf(s.recentTps ?? []) || s.avgTps) * 10) / 10,
      avgTtftMs: Math.round(s.avgTtftMs),
      tasksDone: s.tasksDone,
      tasksFailed: s.tasksFailed,
      workerTokens: s.workerTokens,
      consecutiveFailures: s.consecutiveFailures,
      breakerOpenUntil: s.breakerOpenUntil,
      lastUsedAt: s.lastUsedAt,
      contextTokens: model ? modelContext(provider, model) : undefined,
      quota: quotaStatsOf(svc, s, now),
      // Бейдж бенча пары (одинаков по ключам) — для чипа в списке воркеров.
      benchBadge: s.badge ?? null,
      benchAxes: s.badgeAxes ?? null,
    })
  }
  return out
}

/** Публичная квотная телеметрия эндпоинта (§квоты) для UI/API. */
function quotaStatsOf(svc: PoolRotator, s: EndpointState, now: number) {
  return {
    windowTokens: s.windowTokens,
    learnedQuotaTokens: s.learnedQuotaTokens,
    quotaHits: s.quotaHits,
    quotaHeldUntil: s.quotaHeldUntil > now ? s.quotaHeldUntil : 0,
    windowResetAt: quotaWindowReset(svc.quotaCfg(s.providerId), now),
    throttled: s.throttled,
    throttledTps: Math.round(s.throttledTps * 10) / 10,
    probeTokens: s.probeTokens,
    dims: buildDims(svc, s, now),
  }
}

/** Строит публичную многомерную телеметрию эндпоинта (§4.1): limit из профиля, used — ключа. */
export function buildDims(svc: PoolRotator, s: EndpointState, now: number): QuotaDimStatsPublic[] {
  const p = quotaPart.profileOf(svc, s.providerId, s.model)
  const out: QuotaDimStatsPublic[] = []
  for (const dim of QUOTA_DIMENSIONS) {
    const lim = p?.limits[dim]
    const used = quotaPart.consumptionOf(svc, s, dim, now)
    if ((!lim || (lim.limit <= 0 && !lim.unlimited)) && used <= 0) continue // §4.1: только с limit>0, безлимит или used>0
    // Н3 п.5: у каждой размерности показываем сброс ЕЁ окна (минута/час/сутки/
    // неделя), а не единый сброс окна провайдера.
    const resetAt = blockPart.dimWindowResetAt(svc, s, dim, now)
    const hint = svc.accountWideHints.get(`${s.providerId}::${s.keyId}::${dim}`)
    const hintFresh = hint && now - hint.at < ACCOUNT_WIDE_HINT_TTL_MS && hint.observed > 0
    out.push({
      dimension: dim,
      limit: lim?.limit ?? 0,
      hits: lim?.hits ?? 0,
      source: lim?.source ?? "429",
      used,
      heldUntil: s.heldUntilByDim[dim] && s.heldUntilByDim[dim]! > now ? s.heldUntilByDim[dim]! : 0,
      resetAt,
      bySource: lim?.bySource,
      unlimited: lim?.unlimited,
      accountWideHint: hintFresh ? hint!.observed : undefined,
    })
  }
  return out
}

/** Реализация DelegateService.profileSnapshot (контракт описан у метода класса). */
export function profileSnapshot(svc: PoolRotator, providerId: string, model: string): QuotaProfile | null {
  const p = quotaPart.profileOf(svc, providerId, model)
  if (!p) return null
  return { providerId, model, limits: { ...p.limits } }
}
