/**
 * ARCH7 7.8: квоты, лимиты и учёт DelegateService — здоровье и квоты моделей для UI,
 * брейкеры и счётчики эндпоинтов, классификация ошибок, RPM-окна, троттлинг клиента,
 * выученные окна контекста и сброс лимитов. Функции получают сервис первым аргументом
 * (часть класса, вынесенная без изменения поведения; тип — импорт только типа).
 */
import type { EndpointStatsPublic, LLMProvider, ModelHealth, PairRuntimeStats, ProviderHealth, ProviderKeyPublic, ProviderModel, ProviderPublic, ProviderRuntimeStats, RotationPool, TpsSample } from "./types"
import { isKeyPresent, buildProviderView, enabledModels, usableKeys, keyEntryPresent, isLocalBaseUrl, clampOutputToWindow } from "./providers-config"
import { createWorkerClient, ProviderError, type CompleteOptions, type WorkerLLMClient } from "./llm-client"
import { deriveRequestTimeoutMs } from "./types"
import { resolveEffective } from "./limits"
// S13 (контракт 7.8): endpointStateKey — значение; тянем значения и типы из
// нейтрального rotation-model.ts, а не из фасада ./rotation.
import { endpointStateKey } from "./rotation-model"
import type { ResolvedEndpoint } from "./rotation-model"
import { WorkerSession } from "./worker"
import { BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS, QUOTA_429_RE, QUOTA_RETRY_AFTER_MIN_MS, TPS_SERIES_CAP } from "./service-shared"
/**
 * P2 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2): переиспользуем тот же критерий JSON-vs-не-JSON
 * тела 403, что уже применяет isPermanentFailureDetail() в P1 — чтобы классификация
 * health и ban-критерий не расходились.
 */
import { isJsonLikeBody, HTTP_DETAIL_RE } from "./rotation-outcome"
import type { BreakerState, RuntimeCounters } from "./service-shared"
import type { DelegateService } from "./service"

/**
 * Приоритет здоровья при агрегации нескольких пар: хотя бы одна рабочая пара
 * делает модель/ключ пригодными («ok»), иначе показываем самую «мягкую» из
 * проблем в порядке rate-limited → error → no-key → unknown.
 */
function pickHealth(svc: DelegateService, healths: ProviderHealth[]): ProviderHealth {
  if (healths.length === 0) return "unknown"
  if (healths.includes("ok")) return "ok"
  // P5: overload — временная перегрузка провайдера, похожая срочность на rate-limited.
  if (healths.includes("provider-busy")) return "provider-busy"
  if (healths.includes("rate-limited")) return "rate-limited"
  if (healths.includes("quota")) return "quota"
  if (healths.includes("error")) return "error"
  if (healths.includes("no-key")) return "no-key"
  // P2: геоблок/Cloudflare — отдельно от "no-key", не маскируем под неё.
  if (healths.includes("blocked")) return "blocked"
  return "unknown"
}

/** Публичный пул ключей: имя env + флаг наличия секрета + агрегированное здоровье по парам ключа. */
function buildKeysPublic(svc: DelegateService, p: LLMProvider, pairStats: PairRuntimeStats[]): ProviderKeyPublic[] {
  return p.keys.map((k) => {
    const present = keyEntryPresent(p, k)
    const mine = pairStats.filter((s) => s.keyId === k.id)
    const detail = mine.find((s) => s.healthDetail)?.healthDetail
    const health = present ? pickHealth(svc, mine.map((s) => s.health)) : "no-key"
    return { ...k, keyPresent: present, health, healthDetail: present ? detail : undefined }
  })
}

/** Агрегированное здоровье и статистика по каждой модели (по всем её ключам). */
function aggregateModelHealth(svc: DelegateService, p: LLMProvider, pairStats: PairRuntimeStats[]): ModelHealth[] {
  // Пары, отложенные по лимиту/инфре (§3а) — читаем без ленивой инициализации
  // раннера, чтобы агрегация здоровья не поднимала бенч как побочный эффект.
  const pending = svc.benchRunner ? svc.benchRunner.pendingModelKeys() : new Set<string>()
  return p.models.map((m) => {
    const mine = pairStats.filter((s) => s.model === m.id)
    const tasksDone = mine.reduce((sum, s) => sum + s.tasksDone, 0)
    const tasksFailed = mine.reduce((sum, s) => sum + s.tasksFailed, 0)
    const measured = mine.filter((s) => s.tasksDone > 0 && s.avgLatencyMs > 0)
    const avgLatencyMs = measured.length
      ? Math.round(measured.reduce((sum, s) => sum + s.avgLatencyMs, 0) / measured.length)
      : 0
    const tpsMeasured = mine.filter((s) => s.avgTps > 0)
    const avgTps = tpsMeasured.length
      ? Math.round((tpsMeasured.reduce((sum, s) => sum + s.avgTps, 0) / tpsMeasured.length) * 10) / 10
      : 0
    // Медианная скорость модели — среднее устойчивых медиан по её ключам.
    const medMeasured = mine.filter((s) => s.medianTps > 0)
    const medianTps = medMeasured.length
      ? Math.round((medMeasured.reduce((sum, s) => sum + s.medianTps, 0) / medMeasured.length) * 10) / 10
      : 0
    // Тренд и время последнего замера — из журнала событий (тот же источник,
    // что и график), чтобы бейдж совпадал с линией «тренд (медиана 5)».
    const badge = svc.persistence.modelSpeedBadge(p.id, m.id)
    // Бейдж бенча пары одинаков по всем её ключам (setBadge проставляет всем),
    // поэтому берём с первой пары, у которой он есть. null → модель unrated.
    const rated = mine.find((s) => s.benchBadge != null)
    return {
      model: m.id,
      health: pickHealth(svc, mine.map((s) => s.health)),
      healthDetail: mine.find((s) => s.healthDetail)?.healthDetail,
      avgLatencyMs,
      avgTps,
      medianTps,
      trendTps: badge.trendTps,
      lastSampleAt: badge.lastSampleAt,
      tasksDone,
      tasksFailed,
      // Максимум по ключам: если хоть один ключ модели под открытым брейкером —
      // блокировка действует сейчас (UI отличает активный лимит от старой памяти).
      breakerOpenUntil: mine.reduce((mx, s) => Math.max(mx, s.breakerOpenUntil), 0),
      quota: aggregateQuota(svc, mine.map((s) => s.quota)),
      benchBadge: rated?.benchBadge ?? null,
      benchAxes: rated?.benchAxes ?? null,
      benchPending: pending.has(`${p.id}/${m.id}`),
    }
  })
}

/**
 * Агрегирует квотную телеметрию модели по её парам/ключам (§квоты, §6.1):
 * потребление и расходы на пробы суммируются; выученный лимит и удержание —
 * худший случай (max), сброс окна — ближайший; throttled — если замедлен
 * хотя бы один ключ (throttledTps — средний из замеренных).
 */
function aggregateQuota(svc: DelegateService, quotas: import("./types").QuotaStats[]): import("./types").QuotaStats {
  if (quotas.length === 0) {
    return { windowTokens: 0, learnedQuotaTokens: 0, quotaHits: 0, quotaHeldUntil: 0, windowResetAt: 0, throttled: false, throttledTps: 0, probeTokens: 0, dims: [] }
  }
  const held = quotas.map((q) => q.quotaHeldUntil).filter((v) => v > 0)
  const throttledTpsList = quotas.filter((q) => q.throttled && q.throttledTps > 0).map((q) => q.throttledTps)
  return {
    windowTokens: quotas.reduce((sum, q) => sum + q.windowTokens, 0),
    learnedQuotaTokens: Math.max(0, ...quotas.map((q) => q.learnedQuotaTokens)),
    quotaHits: quotas.reduce((sum, q) => sum + q.quotaHits, 0),
    // Модель «на квоте» только когда удерживаются ВСЕ её ключи (иначе есть живой путь).
    quotaHeldUntil: held.length === quotas.length ? Math.min(...held) : 0,
    windowResetAt: Math.min(...quotas.map((q) => q.windowResetAt)),
    throttled: quotas.some((q) => q.throttled),
    throttledTps: throttledTpsList.length
      ? Math.round((throttledTpsList.reduce((sum, v) => sum + v, 0) / throttledTpsList.length) * 10) / 10
      : 0,
    probeTokens: quotas.reduce((sum, q) => sum + q.probeTokens, 0),
    dims: aggregateDims(svc, quotas),
  }
}

/**
 * Сводит многомерные квоты модели по ключам (TZ-quota §4.1): лимит — общий на
 * пару (max по ключам), потребление used суммируется по всем ключам,
 * удержание heldUntil активно только если удержаны ВСЕ ключи (иначе есть живой
 * путь); resetAt — ближайший. Показываем только размерности с limit>0 или used>0.
 */
/** Д73: сливает per-source значения размерности по ключам (берём свежайшее). */
function mergeDimBySource(svc: DelegateService, list: import("./types").QuotaDimStatsPublic[]): import("./types").QuotaDimStatsPublic["bySource"] {
  const acc: NonNullable<import("./types").QuotaDimStatsPublic["bySource"]> = {}
  for (const d of list) {
    if (!d.bySource) continue
    for (const k of ["429", "headers", "declared"] as const) {
      const v = d.bySource[k]
      if (v && (!acc[k] || v.updatedAt > acc[k]!.updatedAt)) acc[k] = v
    }
  }
  return Object.keys(acc).length ? acc : undefined
}

function aggregateDims(svc: DelegateService, quotas: import("./types").QuotaStats[]): import("./types").QuotaDimStatsPublic[] {
  const byDim = new Map<string, import("./types").QuotaDimStatsPublic[]>()
  for (const q of quotas) {
    for (const d of q.dims ?? []) {
      const arr = byDim.get(d.dimension) ?? []
      arr.push(d)
      byDim.set(d.dimension, arr)
    }
  }
  // Н3 п.5: часовое (rph) и недельное (rpw) окна ведутся ротацией всегда, поэтому
  // они обязаны попадать в публичную проекцию — иначе UI их никогда не покажет.
  const order = ["rps", "rpm", "tpm", "rph", "rpd", "rpw", "tokens-day", "tokens-week"]
  const out: import("./types").QuotaDimStatsPublic[] = []
  for (const dim of order) {
    const list = byDim.get(dim)
    if (!list || list.length === 0) continue
    const held = list.map((d) => d.heldUntil).filter((v) => v > 0)
    const withLimit = list.filter((d) => d.limit > 0)
    const mergedBySource = mergeDimBySource(svc, list)
    // Единый резорв победителя (limits.ts): приоритет declared > headers > 429
    // живёт в ОДНОМ месте, здесь только применяем. Фолбэк — для легаси-строк
    // без bySource (старый профиль до Д73).
    const won = resolveEffective(mergedBySource)
    out.push({
      dimension: dim as import("./types").QuotaDimension,
      limit: won ? won.limit : Math.max(0, ...list.map((d) => d.limit)),
      hits: list.reduce((s, d) => s + d.hits, 0),
      source: won ? won.source : list.find((d) => d.source)?.source ?? "429",
      unlimited: won?.unlimited || undefined,
      used: list.reduce((s, d) => s + d.used, 0),
      heldUntil: held.length === list.length && held.length > 0 ? Math.min(...held) : 0,
      resetAt: withLimit.length ? Math.min(...list.map((d) => d.resetAt)) : Math.min(...list.map((d) => d.resetAt)),
      bySource: mergedBySource,
      accountWideHint: Math.max(0, ...list.map((d) => d.accountWideHint ?? 0)) || undefined,
    })

  }
  return out
}

/** Живые статы по включённым эндпоинтам пула (badges дерева + вкладка Статистика). */
export function endpointStatsFor(svc: DelegateService, pool: RotationPool): EndpointStatsPublic[] {
  const providerById = new Map(svc.config.providers.map((p) => [p.id, p]))
  // Пары, отложенные по лимиту/инфре и ждущие дотеста (§3а). Читаем без ленивой
  // инициализации раннера, чтобы построение стат не поднимало бенч как побочку.
  const pending = svc.benchRunner ? svc.benchRunner.pendingModelKeys() : new Set<string>()
  const snaps = pool.endpoints.map((ref) => svc.poolRotator.snapshot(ref.providerId, ref.model, ref.keyId))
  const totalDone = snaps.reduce((sum, s) => sum + (s?.tasksDone ?? 0), 0)
  return pool.endpoints.map((ref, i) => {
    const provider = providerById.get(ref.providerId)
    const model = provider?.models.find((m) => m.id === ref.model)
    const key = provider?.keys.find((k) => k.id === ref.keyId)
    const isLocalKey = ref.keyId === "local"
    const keyPresent = provider
      ? isLocalKey
        ? isLocalBaseUrl(provider.baseUrl)
        : key
          ? keyEntryPresent(provider, key)
          : false
      : false
    const snap = snaps[i]
    // Бейдж из архива — фолбэк, когда живого эндпоинта ещё нет (§4).
    const archived = snap?.badge ? null : svc.poolRotator.archivedBadge(ref.providerId, ref.model)
    const breakerOpenUntil = snap?.breakerOpenUntil ?? 0
    // Д78: суточный бан мёртвого эндпоинта. Живой (не истёкший) бан — это
    // "error" в статусе, даже если breaker уже закрылся по времени.
    const bannedUntil = snap && snap.bannedUntil > Date.now() ? snap.bannedUntil : 0
    let health: ProviderHealth = snap?.lastHealth ?? "unknown"
    if (!provider || !provider.enabled) health = "error"
    else if (!keyPresent) health = "no-key"
    else if (bannedUntil > 0) health = "error"
    else if (breakerOpenUntil > Date.now()) health = snap?.lastHealth === "rate-limited" ? "rate-limited" : "error"
    const contextTokens =
      model?.contextTokens && model.contextTokens > 0
        ? model.contextTokens
        : provider?.capabilities.maxContextTokens ?? 0
    const tasksDone = snap?.tasksDone ?? 0
    return {
      providerId: ref.providerId,
      model: ref.model,
      keyId: ref.keyId,
      keyPresent,
      health,
      healthDetail: snap?.lastDetail,
      avgTps: snap ? Math.round(snap.avgTps * 10) / 10 : 0,
      avgTtftMs: snap?.avgTtftMs ?? 0,
      avgLatencyMs: snap?.avgLatencyMs ?? 0,
      tasksDone,
      tasksFailed: snap?.tasksFailed ?? 0,
      breakerOpenUntil,
      bannedUntil,
      // ТЗ бенча §4: бейдж пары в публичной стате (рядом с bannedUntil Д78).
      // Живой снапшот эндпоинта или, если его ещё нет (модель добавлена/
      // переприслана, проба не проходила), — вердикт из архива бейджей (§4),
      // чтобы бейдж не «пропадал» до первой пробы.
      badge: snap?.badge ?? archived?.badge ?? null,
      badgeAxes: snap?.badgeAxes ?? archived?.axes ?? null,
      badgeAt: snap?.badgeAt ?? 0,
      benchPending: pending.has(`${ref.providerId}/${ref.model}`),
      lastUsedAt: snap?.lastUsedAt,
      contextTokens,
      trafficShare: totalDone > 0 ? tasksDone / totalDone : 0,
      // Квотная телеметрия эндпоинта (§квоты/§6): окно, автообученный лимит, замедление.
      quota: snap
        ? {
            windowTokens: snap.windowTokens,
            learnedQuotaTokens: snap.learnedQuotaTokens,
            quotaHits: snap.quotaHits,
            quotaHeldUntil: snap.quotaHeldUntil,
            windowResetAt: snap.windowResetAt,
            throttled: snap.throttled,
            throttledTps: snap.throttledTps,
            probeTokens: snap.probeTokens,
            dims: snap.dims,
          }
        : aggregateQuota(svc, []),
      // Момент следующей активной пробы (§пробы/§6.1) — для UI «свежести» замеров.
      nextProbeAt: nextProbeAtFor(svc, endpointStateKey(ref.providerId, ref.model, ref.keyId)),
    }
  })
}

/** Реализация DelegateService.hardResetLimits (контракт описан у метода класса). */
export function hardResetLimits(svc: DelegateService, id: string): { ok: boolean; cleared: number } {
  return resetLimitsBySource(svc, id, { sources: ["429", "headers", "declared"] })
}

/** Реализация DelegateService.resetLimitsBySource (контракт описан у метода класса). */
export function resetLimitsBySource(
  svc: DelegateService,
  id: string,
  opts: {
    sources: Array<"429" | "headers" | "declared">
    model?: string
    /**
     * Д73: уровень сброса. `provider` — только общий лимит провайдера (модели не
     * трогаем, рантайма у провайдера нет); `all-models` — все модели, но НЕ
     * провайдерский declared; не задан — прежнее поведение (model задан → одна
     * модель; model не задан → всё сразу, для hardReset).
     */
    scope?: "provider" | "all-models"
  },
): { ok: boolean; cleared: number } {
  const provider = svc.config.providers.find((p) => p.id === id)
  if (!provider) return { ok: false, cleared: 0 }
  let cleared = 0
  // Провайдерский declared трогаем на уровнях provider/everything; модели — на
  // уровнях all-models/model/everything.
  const touchProvider = opts.scope !== "all-models" && opts.model === undefined
  const touchModels = opts.scope !== "provider"
  // 1) declared — правка конфига (ручной ввод оператора).
  if (opts.sources.includes("declared")) {
    const next = structuredClone(provider) as typeof provider
    if (touchProvider && next.limits?.declaredLimits) {
      cleared += Object.keys(next.limits.declaredLimits).length
      delete next.limits.declaredLimits
    }
    if (touchModels) {
      for (const m of next.models ?? []) {
        if (opts.model !== undefined && m.id !== opts.model) continue
        if (m.declaredLimits) {
          cleared += Object.keys(m.declaredLimits).length
          delete m.declaredLimits
        }
      }
    }
    const res = svc.upsertProvider(next)
    if (!res.ok) return { ok: false, cleared: 0 }
  }
  // 2) headers/429 — рантайм-профиль (у провайдера рантайма нет — пропускаем).
  const runtime = opts.sources.filter((s): s is "429" | "headers" => s === "429" || s === "headers")
  const forgotten = runtime.length > 0 && opts.scope !== "provider" ? svc.poolRotator.resetLimitsBySource(id, runtime, opts.model) : []
  for (const f of forgotten) {
    svc.persistence.recordEvent({
      kind: "quota",
      stateKey: `${f.providerId}\u0000${f.model}`,
      providerId: f.providerId,
      model: f.model,
      reason: "reset",
      detail: `quota_reset dim=${f.dimension}`,
    })
  }
  const rows = svc.poolRotator.takeDirtyProfileRows()
  if (rows.length > 0) {
    try {
      svc.persistence.saveQuotaProfiles(rows)
    } catch (err) {
      svc.poolRotator.restoreDirtyProfiles(rows.map((r) => r.profileKey))
      svc.host.logger.warn(
        `delegate: запись профилей после сброса лимитов не удалась: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return { ok: true, cleared: cleared + forgotten.length }
}

export function markModelToolsUnsupported(svc: DelegateService, providerId: string, modelId: string): void {
  const provider = svc.config.providers.find((p) => p.id === providerId)
  const model = provider?.models.find((m) => m.id === modelId)
  // Уже помечена — не трогаем диск повторно (ошибка может прийти параллельно
  // от нескольких задач, а лишняя запись конфига провоцирует гонку).
  if (!provider || !model || model.supportsTools === false) return

  const providers = svc.config.providers.map((p) =>
    p.id !== providerId
      ? p
      : { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, supportsTools: false } : m)) },
  )
  svc.persist({ ...svc.config, providers })
  svc.host.logger.warn(
    `[delegate] «${providerId}/${modelId}» не обслуживает tool calling на этом эндпоинте ` +
      `(провайдер не поддерживает инструменты либо сервер недонастроен) — пара исключена из ротации; ` +
      `та же модель у других провайдеров не затрагивается`,
  )
}

/**
 * Д76: запоминает РЕАЛЬНЫЙ предел окна, названный эндпоинтом в теле 400.
 *
 * Зачем вообще: паспорт модели может быть завышен, и тогда зажим Д52 считает
 * бронь на выход от несуществующего окна. На nvidia/llama-3.1-nemotron-nano-vl-8b-v1
 * снимок models.dev обещал 32768 при реальных 16384 — бронь выходила равной
 * всему окну (min(16384, floor(32768×0.95) − 607 − 512) = 16384), и запрос падал
 * ДО генерации при любом непустом промпте. Без выучивания это повторялось на
 * каждой новой задаче: провайдер называл правду в теле ошибки, а хаб её
 * выбрасывал.
 *
 * Пишем в `verifiedContextTokens` (а не в `contextTokens`) намеренно: по Д46
 * реестр перекрывает `contextTokens` безусловно при каждой нормализации, и
 * запись туда была бы затёрта завышенным значением на первой же перезагрузке.
 * Зеркало markModelToolsUnsupported: тот же persist, та же защита от повторной
 * записи при параллельных задачах.
 *
 * Возвращает обновлённую модель (её нужно вживить в текущую пару) либо null,
 * если писать нечего.
 */
export function markModelContextLimit(svc: DelegateService, providerId: string, modelId: string, limit: number): ProviderModel | null {
  if (!Number.isFinite(limit) || limit < 256) return null
  const provider = svc.config.providers.find((p) => p.id === providerId)
  const model = provider?.models.find((m) => m.id === modelId)
  if (!provider || !model) return null
  // Уже выучен не больший предел — на диск не ходим (ошибка может прийти
  // параллельно от нескольких задач, а лишняя запись конфига провоцирует гонку).
  if (model.verifiedContextTokens !== undefined && model.verifiedContextTokens <= limit) return null
  const declared = model.contextTokens
  const updated: ProviderModel = {
    ...model,
    verifiedContextTokens: limit,
    contextTokens: Math.min(declared ?? limit, limit),
    // Потолок вывода зажимаем тем же инвариантом, что и нормализация: просто
    // min(out, limit) оставил бы out == окно, а это ровно та же неработоспособность —
    // бронь съедает окно целиком и пре-флайт К5 отбивает задачу до запроса.
    maxOutputTokens: clampOutputToWindow(Math.min(declared ?? limit, limit), model.maxOutputTokens),
  }
  const providers = svc.config.providers.map((p) =>
    p.id !== providerId ? p : { ...p, models: p.models.map((m) => (m.id === modelId ? updated : m)) },
  )
  svc.persist({ ...svc.config, providers })
  svc.host.logger.warn(
    `[delegate] «${providerId}/${modelId}»: эндпоинт назвал реальное окно ${limit} ` +
      `(в паспорте ${declared ?? "—"}) — предел выучен и записан в конфиг`,
  )
  return updated
}

/**
 * Д76: остаётся на ТОМ ЖЕ эндпоинте, но с исправленным окном и потолком вывода.
 * Хвост-зеркало switchToLargerContext: без setClient пороги К4 и резолвер брони
 * остались бы от завышенного паспорта, и повтор ушёл бы с тем же max_tokens —
 * то есть ровно в ту же ошибку. Историю setClient не трогает, прогресс задачи
 * сохраняется.
 */
export function applyLearnedWindow(svc: DelegateService, session: WorkerSession, pair: ResolvedEndpoint, model: ProviderModel): void {
  pair.model = model
  pair.contextTokens = model.contextTokens ?? pair.contextTokens
  pair.maxOutputTokens = Math.min(
    pair.maxOutputTokens,
    model.maxOutputTokens ?? pair.maxOutputTokens,
    pair.contextTokens,
  )
  const view = buildProviderView(pair.provider, model, pair.key)
  session.setClient(
    throttledClient(svc, view, createWorkerClient(view)),
    pair.contextTokens,
    pair.maxOutputTokens,
    (promptTokens: number) =>
      svc.poolRotator.effectiveMaxOutFor(
        pair.provider.id,
        model.id,
        pair.maxOutputTokens,
        promptTokens,
        pair.contextTokens,
        pair.key.id,
      ),
  )
}

// -------------------------------------------------------------------------
// Выбор провайдера + circuit breaker (§8, §9)
// -------------------------------------------------------------------------

export function ensureBreaker(svc: DelegateService, id: string): BreakerState {
  let b = svc.breakers.get(id)
  if (!b) {
    b = { consecutiveFailures: 0, openUntil: 0, lastHealth: "unknown" }
    svc.breakers.set(id, b)
  }
  return b
}

export function ensureCounters(svc: DelegateService, id: string): RuntimeCounters {
  let c = svc.counters.get(id)
  if (!c) {
    c = { tasksDone: 0, tasksFailed: 0, workerTokens: 0, savedTokens: 0, inFlight: 0 }
    svc.counters.set(id, c)
  }
  return c
}

export function isAvailable(svc: DelegateService, p: LLMProvider): boolean {
  if (!p.enabled) return false
  if (!isKeyPresent(p)) return false
  // Нужна хотя бы одна пара «enabled-модель × пригодный ключ».
  if (!providerHasUsablePair(svc, p)) return false
  const b = svc.breakers.get(p.id)
  if (b && b.openUntil > Date.now()) return false
  return true
}

/**
 * P2 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2): 403 с JSON-телом ({"error":{...}} от самого
 * API — auth-ошибка или тарифная, вида groq `{"error":{"message":"Forbidden"}}` или
 * mistral `tier_not_allowed`) остаётся "no-key". 403 с НЕ-JSON телом (HTML/страница
 * блокировки Cloudflare, живой пример cerebras `<!DOCTYPE html>...`) — это геоблок/
 * сетевая блокировка региона, а не проблема ключа: новый health "blocked". Критерий тот
 * же, что уже применяет isPermanentFailureDetail() в rotation-outcome.ts (JSON vs
 * не-JSON, не конкретные коды провайдеров — они не универсальны, см. REPORT-TZ-ARCH7-
 * ROTATION-P2-P5-P6.md). Неизвестный формат detail (не совпал с `HTTP ###: …`) —
 * консервативно остаётся "no-key", как было раньше.
 */
function isAuthLike403(message: string): boolean {
  const m = HTTP_DETAIL_RE.exec(message)
  if (!m) return true
  return isJsonLikeBody(m[2])
}

/**
 * P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5): z.ai "service overload" — providerCode "1305"
 * (не всегда доступен: Messages/Anthropic-путь кладёт его в responseDetails.providerCode,
 * а обычный OpenAI-совместимый путь в llm-client.ts — нет, см. REPORT-TZ-ARCH7-ROTATION-
 * P2-P5-P6.md) или текст "overload"/"temporarily overloaded" в теле (живой пример:
 * `{"error":{"code":"1305","message":"The service may be temporarily overloaded, please
 * try again later"}}`). Это НЕ лимит аккаунта — отдельная классификация "provider-busy".
 */
const PROVIDER_BUSY_CODE_RE = /"code"\s*:\s*"1305"/
const PROVIDER_BUSY_TEXT_RE = /overload/i
// Д85 (dahl): 429 model_concurrency — занятый слот конкурентности (чужая/наша
// параллельная нагрузка), не лимит аккаунта: честный Retry-After≈10 с, слот
// реально свободен через ~6 с (замер s21). Как и z.ai 1305 «service overload»,
// это временная занятость на стороне провайдера → экспоненциальный backoff
// provider-busy (2с → 5 мин), а НЕ rate-limited-ветка, которая жёстко
// открывает breaker на PAIR_BREAKER_COOLDOWN_MS=60 с и копит серию acquire=null.
const PROVIDER_BUSY_CONCURRENCY_RE = /model_concurrency|concurrency capacity|at concurrency/i
function isProviderBusy429(err: ProviderError): boolean {
  if (err.responseDetails?.providerCode === "1305") return true
  return PROVIDER_BUSY_CODE_RE.test(err.message) || PROVIDER_BUSY_TEXT_RE.test(err.message) || PROVIDER_BUSY_CONCURRENCY_RE.test(err.message)
}

export function classifyError(svc: DelegateService, err: unknown): ProviderHealth {
  if (err instanceof ProviderError) {
    if (["3007", "3012", "model-not-entitled"].includes(err.responseDetails?.providerCode ?? "")) return "error"
    if (err.responseDetails?.providerCode === "1005") return "quota"
    if (err.status === 429) {
      if (isProviderBusy429(err)) return "provider-busy"
      return isQuota429(svc, err) ? "quota" : "rate-limited"
    }
    // 2026-12-04 (klio, баланс $1 на ключ): 402 / «insufficient balance|credits|funds» —
    // исчерпан баланс КЛЮЧА. Это quota (ключ выводится из ротации надолго), а не
    // «error»: иначе ротация три раза подряд бьётся в пустой ключ и копит страйки.
    if (err.status === 402 || /insufficient[_ ](balance|credits?|funds|quota)/i.test(err.message)) return "quota"
    if (err.status === 401) return "no-key"
    if (err.status === 403) return isAuthLike403(err.message) ? "no-key" : "blocked"
    // Д85 (dahl, живой прогон s21): 503 «all hosts are at capacity» / «every host
    // refused» — вспышка перегрузки ПУЛА хостов провайдера длительностью секунды
    // (замер: 23/23 зондов OK уже через 5 с после вспышки). Раньше шло в «error»:
    // 3 вспышки подряд открывали минутный breaker, а следующие серии эскалировали
    // deadStrikes до СУТОЧНОГО бана (DEAD_BAN_MS) живого эндпоинта — 58,5 мин
    // потерянного wall-time в X0 из 144. Ветка provider-busy даёт честный
    // экспоненциальный backoff (2с → 4с → 8с … потолок 5 мин), который снимается
    // первым же успехом.
    if (err.status === 503 && /all hosts are at capacity|every host refused|host capacity|at capacity/i.test(err.message)) return "provider-busy"
    return "error"
  }
  return "error"
}

/**
 * Классификация 429 (§квоты 2.2): quota (дневной/недельный лимит) vs
 * rate-limit (минутный). Признаки quota — текст ошибки (`daily`, `per day`,
 * `quota`, `TPD`, `RPD`, `billing`…) либо Retry-After дольше ~10 минут.
 */
export function isQuota429(svc: DelegateService, err: ProviderError): boolean {
  if (QUOTA_429_RE.test(err.message)) return true
  return (err.retryAfterMs ?? 0) > QUOTA_RETRY_AFTER_MIN_MS
}

export function recordSuccess(svc: DelegateService, id: string): void {
  const b = ensureBreaker(svc, id)
  b.consecutiveFailures = 0
  b.openUntil = 0
  b.lastHealth = "ok"
  b.lastDetail = undefined
}

export function recordFailure(svc: DelegateService, id: string, err: unknown, opts?: { modelScoped?: boolean }): void {
  const b = ensureBreaker(svc, id)
  b.lastHealth = classifyError(svc, err)
  b.lastDetail = err instanceof Error ? err.message.slice(0, 200) : String(err)
  const retryAfter = err instanceof ProviderError ? err.retryAfterMs : null
  // МОДЕЛЬНО-СКОУПОВЫЙ сбой (ход агента: конкретная пара провайдер/модель)
  // не двигает счётчик ПРОВАЙДЕРСКОГО breaker'а вовсе — кроме auth-ошибок
  // (no-key), которые провайдерские по своей природе. Удержание упавшей
  // модели уже проставлено на её эндпоинте (poolRotator.recordFailure);
  // считать её сбой ещё и против всего провайдера — двойное наказание:
  // 3 сбоя РАЗНЫХ моделей (429 одной, HTTP 500 другой, таймаут третьей)
  // открывали breaker всего провайдера на минуту. В шторме ротации так
  // гасли и groq, и nvidia разом — resolveEndpoints давал пустой список,
  // и ход умирал с ложным «в пуле 0 эндпоинтов» при живом пуле безлимитных
  // nvidia-моделей (живой случай 12.08.2026).
  if (opts?.modelScoped && b.lastHealth !== "no-key") return
  b.consecutiveFailures++
  // Мгновенное открытие ПРОВАЙДЕРСКОГО breaker'а на rate-limited оправдано,
  // только когда 429 пережил внутрипровайдерную ротацию ПАР — то есть
  // действительно упёрся весь провайдер. При пине модели (бенч, явный
  // model в запросе) и в пробах ротации не было: 429 говорит об ОДНОЙ
  // модели, а её удержание уже проставлено на эндпоинте (poolRotator).
  // Без этой оговорки один занятый minimax-m3 выключал все ~30 моделей
  // nvidia на минуту, бенч хоронил очередь как «квоту», а авто-выбор пула
  // обходил живого провайдера (лавина 8–9.08.2026).
  const instantOpen = b.lastHealth === "rate-limited" && !opts?.modelScoped
  if (b.consecutiveFailures >= BREAKER_THRESHOLD || instantOpen) {
    b.openUntil = Date.now() + Math.max(BREAKER_COOLDOWN_MS, retryAfter ?? 0)
    svc.host.logger.warn(
      `delegate: circuit breaker OPEN для "${id}" на ${Math.round((b.openUntil - Date.now()) / 1000)}с (${b.lastDetail})`,
    )
  }
}

// -------------------------------------------------------------------------
// Троттлинг limits.rpm: скользящее окно 60с на пару «провайдер × модель» (§8)
// -------------------------------------------------------------------------

/**
 * Д34: удаляет ВСЕ минутные окна провайдера. Ключ окна стал составным
 * (`провайдер::модель`), поэтому точечный `delete(id)` больше ничего не находил
 * бы: окна пережили бы удаление провайдера, и созданный позже под тем же id
 * провайдер унаследовал бы чужие метки времени — то есть тормозился по rpm
 * из-за запросов, которых он не делал.
 */
export function dropRpmWindows(svc: DelegateService, providerId: string): void {
  const prefix = `${providerId}::`
  for (const key of svc.rpmWindows.keys()) {
    if (key === providerId || key.startsWith(prefix)) svc.rpmWindows.delete(key)
  }
}

/** Реализация DelegateService.acquireRpm (контракт описан у метода класса). */
export async function acquireRpm(svc: DelegateService, provider: LLMProvider, signal?: AbortSignal): Promise<void> {
  if (provider.limits.rpm <= 0) return
  // Д34: окно СВОЁ У КАЖДОЙ МОДЕЛИ. Провайдеры лимитируют per-model (у Groq на
  // одном ключе rpd = 1000/250/7000 у разных моделей), а окно ключевалось по
  // провайдеру — и все модели делили один лимит: 5 моделей Groq довольствовались
  // 30 запросами в минуту суммарно вместо 30 на каждую. Хуже при разных rpm —
  // окно применяло лимит той модели, чей запрос пришёл первым.
  const windowKey = `${provider.id}::${provider.model}`
  for (;;) {
    if (signal?.aborted) throw new Error("aborted")
    const now = Date.now()
    const window = (svc.rpmWindows.get(windowKey) ?? []).filter((t) => now - t < 60_000)
    if (window.length < provider.limits.rpm) {
      window.push(now)
      svc.rpmWindows.set(windowKey, window)
      return
    }
    svc.rpmWindows.set(windowKey, window)
    // Ждём, пока самый старый запрос выйдет из окна (или задачу отменят).
    const waitMs = Math.max(50, 60_000 - (now - window[0]) + 50)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }, waitMs)
      timer.unref?.()
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }
}

/** Оборачивает клиента: каждый LLM-запрос проходит через окно rpm провайдера. */
export function throttledClient(svc: DelegateService, provider: LLMProvider, client: WorkerLLMClient): WorkerLLMClient {
  // Д29: раньше при `rpm <= 0` клиент возвращался БЕЗ обёртки. Оборачиваем
  // всегда, иначе вывод таймаута молча выключался бы у провайдеров без rpm,
  // а сам rpm-гейт применяем только когда лимит задан.
  const rpmGated = provider.limits.rpm > 0
  return {
    provider: client.provider,
    previewBody: client.previewBody?.bind(client),
    complete: async (opts) => {
      if (rpmGated) await svc.acquireRpm(provider, opts.signal)
      return client.complete(withDerivedTimeout(svc, provider, opts))
    },
    probe: async (signal) => {
      if (rpmGated) await svc.acquireRpm(provider, signal)
      return client.probe(signal)
    },
  }
}

/**
 * Д29: сужает таймаут запроса по ВЫУЧЕННОЙ скорости эндпоинта.
 *
 * Настроенный таймаут остаётся потолком — автоматика только ужимает его, чтобы
 * зависший запрос не держал слот параллелизма все 60 с там, где модель реально
 * отвечает за секунды. Явный `opts.timeoutMs` (например, из теста) не трогаем,
 * как и случай «скорость ещё не измерена» — там остаётся настроенное значение.
 */
function withDerivedTimeout(svc: DelegateService, provider: LLMProvider, opts: CompleteOptions): CompleteOptions {
  if (opts.timeoutMs !== undefined) return opts
  const model = provider.model
  if (!model) return opts
  const tps = svc.poolRotator.learnedTpsFor(provider.id, model)
  if (tps <= 0) return opts
  const timeoutMs = deriveRequestTimeoutMs({
    configuredMs: provider.limits.requestTimeoutMs,
    tps,
    maxOutputTokens: opts.maxOutputTokens ?? provider.capabilities.maxOutputTokens,
  })
  return timeoutMs === provider.limits.requestTimeoutMs ? opts : { ...opts, timeoutMs }
}

/** Добавляет замер TPS завершённой задачи в кольцевой ряд (§6.3). */
export function recordTpsSample(svc: DelegateService, sample: TpsSample): void {
  if (sample.tps <= 0) return
  svc.tpsSeries.push(sample)
  if (svc.tpsSeries.length > TPS_SERIES_CAP) {
    svc.tpsSeries.splice(0, svc.tpsSeries.length - TPS_SERIES_CAP)
  }
}

export function toPublic(svc: DelegateService, p: LLMProvider): ProviderPublic {
  const breaker = svc.breakers.get(p.id)
  const counters = svc.counters.get(p.id)
  const keyPresent = isKeyPresent(p)
  let health: ProviderHealth = breaker?.lastHealth ?? "unknown"
  if (!keyPresent) health = "no-key"
  else if (breaker && breaker.openUntil > Date.now()) health = breaker.lastHealth === "rate-limited" ? "rate-limited" : "error"
  const stats: ProviderRuntimeStats = {
    tasksDone: counters?.tasksDone ?? 0,
    tasksFailed: counters?.tasksFailed ?? 0,
    workerTokens: counters?.workerTokens ?? 0,
    savedTokens: counters?.savedTokens ?? 0,
    inFlight: counters?.inFlight ?? 0,
    consecutiveFailures: breaker?.consecutiveFailures ?? 0,
  }
  const pairStats = svc.poolRotator.publicStatsForProvider(p)
  return {
    ...p,
    // Гарантируем probes даже для конфигов, загруженных до появления поля.
    probes: p.probes ?? { enabled: true, intervalMinutes: 60, preflightEnabled: false, preflightFreshnessMinutes: 60 },
    keyPresent,
    health,
    healthDetail: breaker?.lastDetail,
    stats,
    keys: buildKeysPublic(svc, p, pairStats),
    modelHealth: aggregateModelHealth(svc, p, pairStats),
    pairStats,
  }
}

/** Момент следующей активной пробы эндпоинта (0 = не запланирована), для UI (§пробы/§6.1). */
function nextProbeAtFor(svc: DelegateService, stateKey: string): number {
  if (!svc.config.probes.enabled) return 0
  return svc.probePlan.get(stateKey)?.nextAt ?? 0
}

/**
 * Есть ли у провайдера хотя бы одна пара «enabled-модель × пригодный ключ».
 *
 * Д35: модели, помеченные `supportsTools: false`, не считаются: воркер всегда
 * отправляет инструменты, поэтому провайдер, у которого остались ТОЛЬКО такие
 * модели, пригодных пар не имеет — иначе планировщик считал бы его живым и
 * бесконечно возвращал бы на него задачу, гарантированно получая 400.
 */
export function providerHasUsablePair(svc: DelegateService, p: LLMProvider): boolean {
  return usableKeys(p).length > 0 && enabledModels(p).some((m) => m.supportsTools !== false)
}
