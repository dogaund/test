/**
 * ARCH7 7.8: активные пробы и обнаружение DelegateService — фоновый тик проб, ручная
 * проба провайдера, обнаружение моделей и лимитов. Функции получают сервис первым аргументом.
 */
import { estimateTextTokens } from "../agent/token-estimate"
import type { LLMProvider, LLMProvidersConfig, ModelDiscoveryResult, ProviderHealth, ProviderKey, ProviderProtocol } from "./types"
import { buildProviderView, enabledModels, usableKeys, keyEntryPresent, isLocalBaseUrl } from "./providers-config"
import { createWorkerClient, discoverModels, PROBE_MAX_TOKENS, ProviderError } from "./llm-client"
import type { HeaderLimit, QuotaDimension } from "../protocol"
import { fetchDeclaredLimits } from "./limit-discovery"
// S13 (контракт 7.8): endpointStateKey — значение; тянем его из нейтрального
// rotation-model.ts, а не из фасада ./rotation.
import { endpointStateKey } from "./rotation-model"
import { backupBusy } from "../backup-lock"
import { INITIAL_PROBE_MAX_MODELS, INITIAL_PROBE_PAUSE_MS, sleep, ACTIVE_PROBE_CONCURRENCY, PROBE_STARTUP_SPREAD_MS, PROBE_RECHECK_AFTER_HOLD_MS } from "./service-shared"
import type { DelegateService } from "./service"
import * as poolPart from "./service-pool"
import * as quotasPart from "./service-quotas"

/**
 * Один тик планировщика активных проб (§пробы 4.1–4.4): фоново «щупаем»
 * эндпоинты пулов коротким тестовым промптом, чтобы свежая скорость была
 * известна ДО переключения. Правила:
 *  - пробуются только эндпоинты, включённые в пул (§4.2);
 *  - quota-held эндпоинт не пробуется вообще до сброса окна (§4.2);
 *  - открытый breaker — не пробуется до half-open (§4.2);
 *  - занятый провайдер (inFlight>0) — пропуск: свежий рабочий замер лучше;
 *  - недавний рабочий/пробный замер (< интервала) сбрасывает таймер (§4.2);
 *  - адаптивный интервал (§4.3): стабильный TPS → интервал ×2 до потолка,
 *    отклонение выше probeStabilityPct → сброс к базовому;
 *  - низкий параллелизм (§4.4): не больше ACTIVE_PROBE_CONCURRENCY проб разом.
 */
export async function runActiveProbes(svc: DelegateService): Promise<void> {
  if (backupBusy() || svc.disposed) return
  // Real work supplies fresher timings; do not compete with it for memory,
  // connections or provider quota with synthetic background requests.
  if (svc.store.countActive() > 0 || [...svc.counters.values()].some((entry) => entry.inFlight > 0) || svc.benchRunner?.status()?.status === "running") return
  const memory = svc.host.memoryUsage?.()
  if (memory && memory.availableMb < Math.max(256, svc.host.memoryGuard?.().reserveMb ?? 256)) return
  const cfg = svc.config.probes
  if (!cfg.enabled) return
  if (svc.disposed) return
  if (svc.probeTickBusy) return
  svc.probeTickBusy = true
  try {
    await runActiveProbesTick(svc, cfg)
  } finally {
    svc.probeTickBusy = false
  }
}

/** Тело одного тика проб; вызывается только из runActiveProbes под флагом. */
async function runActiveProbesTick(svc: DelegateService, cfg: LLMProvidersConfig["probes"]): Promise<void> {
  const now = Date.now()
  const providerById = new Map(svc.config.providers.map((p) => [p.id, p]))
  // §пробы (per-provider): пробуем только эндпоинты провайдеров с включёнными
  // пробами. Так оператор может беречь дневной лимит (RPD) отдельного провайдера.
  const endpoints = poolPart.pooledEndpoints(svc).filter((e) => providerById.get(e.providerId)?.probes?.enabled !== false)
  // Чистим план от эндпоинтов, выбывших из пулов/конфига/выключивших пробы.
  const validKeys = new Set(endpoints.map((e) => e.stateKey))
  for (const k of svc.probePlan.keys()) if (!validKeys.has(k)) svc.probePlan.delete(k)

  // Н1/§4.3: проба — РЕАЛЬНЫЙ запрос, и она тратит ту же квоту, что рабочая
  // задача, поэтому спрашиваем у ротатора разрешение на фоновую трату.
  // Проверок `quotaHeldUntil`/`breakerOpenUntil` ниже недостаточно: первое —
  // ЛЕГАСИ-поле, современные удержания живут в `heldUntilByDim` (rpd/rph/
  // tokens-*), и мимо них проба била по эндпоинту, уже удержанному по дневной
  // размерности. Хуже того, обе проверки реактивны (ставятся ПОСЛЕ 429),
  // поэтому предиктивный блок «следующий запрос перелил бы объявленный лимит»
  // не работал вообще: при rpd=50 и 50 израсходованных проба отправляла
  // 51-й запрос и сама зарабатывала 429 на лимите, известном заранее.
  const probePromptTokens = estimateTextTokens(cfg.prompt)
  const spendAllowed = new Map<string, boolean>()
  for (const pool of svc.config.pools) {
    for (const c of poolPart.resolveEndpoints(svc, pool)) {
      // Эндпоинт может входить в несколько пулов: разрешения хотя бы по одному
      // достаточно (жёсткие лимиты у пары одни и те же, но состав пулов и
      // засев объявленных лимитов могут отличаться).
      if (spendAllowed.get(c.stateKey)) continue
      // Д30: резерв считаем по РЕАЛЬНОМУ бюджету пробы (PROBE_MAX_TOKENS), а не
      // по `maxOutputTokens` модели — иначе гейт блокировал пробу навсегда.
      spendAllowed.set(
        c.stateKey,
        svc.poolRotator.backgroundSpendAllowed(c, probePromptTokens, now, PROBE_MAX_TOKENS),
      )
    }
  }

  const total = endpoints.length
  const due: Array<{ providerId: string; model: string; keyId: string; stateKey: string }> = []
  endpoints.forEach((e, index) => {
    // Базовый интервал берём из настроек ПРОВАЙДЕРА (минуты → мс), а не из
    // глобального дефолта: 1 проба в час на эндпоинт по умолчанию. Потолок
    // адаптации не может быть ниже базового интервала.
    const provider = providerById.get(e.providerId)
    const floorMs = Math.max(60_000, (provider?.probes?.intervalMinutes ?? 60) * 60_000)
    const ceilMs = Math.max(cfg.maxIntervalMs, floorMs)
    let plan = svc.probePlan.get(e.stateKey)
    if (!plan) {
      // Разносим первую пробу во времени, чтобы не бить все модели и ключи разом
      // (§пробы: stagger). Смещение стабильно зависит от позиции эндпоинта.
      //
      // Д31: разнос идёт по КОРОТКОМУ окну, а не по всему часовому интервалу, и
      // отсчёт ведётся от ПЕРСИСТЕНТНОГО lastUsedAt, а не «с нуля».
      //
      // План проб живёт только в памяти, поэтому каждый рестарт (в том числе
      // hot-reload при правке llm-providers.json) заново раздавал смещения на
      // весь интервал: 0, 12, 24, 36, 48 мин для пяти эндпоинтов. Правки конфига
      // случались чаще, чем истекало смещение, и эндпоинты из хвоста списка не
      // пробовались НИКОГДА — наблюдалось 7.6 суток без замера при исправном
      // планировщике. Именно поэтому добавление модели в пул симптом не лечило:
      // само это действие перезапускало отсчёт.
      const stagger = total > 0 ? Math.floor((index / total) * Math.min(floorMs, PROBE_STARTUP_SPREAD_MS)) : 0
      // Замер переживает рестарт, значит и срок следующий пробы восстановим:
      // свежий замер честно ждёт свой интервал, просроченный — идёт почти сразу.
      const lastUsed = svc.poolRotator.snapshot(e.providerId, e.model, e.keyId)?.lastUsedAt ?? 0
      const dueAt = lastUsed > 0 ? lastUsed + floorMs : now
      plan = { intervalMs: floorMs, nextAt: Math.max(dueAt, now + stagger), lastTps: 0 }
      svc.probePlan.set(e.stateKey, plan)
    }
    // База/потолок могли поменяться в настройках — зажимаем интервал.
    plan.intervalMs = Math.min(Math.max(plan.intervalMs, floorMs), ceilMs)
    const snap = svc.poolRotator.snapshot(e.providerId, e.model, e.keyId)
    // Квотное удержание (§4.2): не пробуем вообще до сброса окна.
    if (snap && snap.quotaHeldUntil > now) {
      plan.nextAt = snap.quotaHeldUntil
      return
    }
    // Открытый breaker (§4.2): не пробуем до half-open.
    if (snap && snap.breakerOpenUntil > now) {
      plan.nextAt = Math.max(plan.nextAt, snap.breakerOpenUntil)
      return
    }
    // Гейт расхода (см. комментарий к spendAllowed выше). Отсутствие записи не
    // блокирует: эндпоинт есть в плане проб, но мог выпасть из
    // resolveEndpoints (недоступный провайдер) — это отсеивают проверки выше.
    if (spendAllowed.get(e.stateKey) === false) {
      // Перепроверяем чаще базового часового интервала: удержание по минутной
      // размерности или предиктивный блок снимаются сами, как только окно
      // прокрутится, и проба не должна ждать до следующего часа.
      plan.nextAt = Math.max(now + Math.min(plan.intervalMs, PROBE_RECHECK_AFTER_HOLD_MS), now)
      return
    }
    // Недавний замер — рабочий или пробный — сбрасывает таймер пробы (§4.2).
    const lastUsed = snap?.lastUsedAt ?? 0
    if (lastUsed > 0 && now - lastUsed < plan.intervalMs) {
      plan.nextAt = Math.max(plan.nextAt, lastUsed + plan.intervalMs)
      return
    }
    // Провайдер занят реальной задачей — свежий рабочий замер лучше пробного.
    if (quotasPart.ensureCounters(svc, e.providerId).inFlight > 0) return
    if (plan.nextAt > now) return
    due.push(e)
  })
  if (due.length === 0) return

  for (const e of due) {
    // Сервис утилизировали, пока тик был в await: состояние уже отфлашено,
    // а БД закрывается — новые пробы писали бы в пустоту (или в закрытую БД).
    if (svc.disposed) break
    if (svc.probesInFlight >= ACTIVE_PROBE_CONCURRENCY) break
    // Не «!»: пока предыдущая проба этого тика была в await, эндпоинт мог
    // выйти из пула (CRUD/hot-reload), и следующий тик уже вычистил его план.
    // Обращение к undefined.nextAt тут летело ВНЕ try ниже — то есть валило
    // весь тик планировщика.
    const plan = svc.probePlan.get(e.stateKey)
    if (!plan) continue
    // Базовый интервал провайдера (минуты → мс), не ниже 1 мин: к нему
    // возвращаемся при нестабильном/ошибочном замере вместо глобального дефолта.
    const floorMs = Math.max(60_000, (providerById.get(e.providerId)?.probes?.intervalMinutes ?? 60) * 60_000)
    const ceilMs = Math.max(cfg.maxIntervalMs, floorMs)
    // Резервируем слот сразу: следующий тик не должен запустить дубль.
    // Часы берём свежие, а не `now` начала тика: предыдущие пробы этого же
    // тика могли выполняться дольше периода планировщика.
    plan.nextAt = Date.now() + plan.intervalMs
    svc.probesInFlight++
    try {
      const res = await svc.probeProvider(e.providerId, { model: e.model, keyId: e.keyId, activeProbe: true })
      // Адаптивный интервал (§4.3): стабильный замер → реже, отклонение → базовый.
      const tps = res.tps ?? 0
      if (res.health === "ok" && tps > 0) {
        const prev = plan.lastTps
        const stable = prev > 0 && Math.abs(tps - prev) / prev <= cfg.stabilityPct / 100
        plan.intervalMs = stable ? Math.min(plan.intervalMs * 2, ceilMs) : floorMs
        plan.lastTps = tps
      } else if (res.health !== "ok") {
        // Ошибка пробы: мониторим по базовому интервалу провайдера.
        plan.intervalMs = floorMs
      }
      plan.nextAt = Date.now() + plan.intervalMs
      // Проба сама могла поймать удержание (квотный 429 — §4.4) или открыть
      // breaker: тогда ждать надо до конца удержания, а не базовый интервал.
      // Иначе следующий тик всё равно пропустил бы эндпоинт, но UI до этого
      // показывал бы ложное «проба через минуту» у удержанной модели (§6.1).
      const after = svc.poolRotator.snapshot(e.providerId, e.model, e.keyId)
      if (after) {
        plan.nextAt = Math.max(plan.nextAt, after.quotaHeldUntil, after.breakerOpenUntil)
      }
    } catch (err) {
      svc.host.logger.warn(
        `delegate: активная проба "${e.providerId}/${e.model}" упала: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      svc.probesInFlight--
    }
  }
}

/** Пишет в БД сырое событие probe-замера (§4.1): в роллапы не входит. */
function persistProbeEvent(
  svc: DelegateService,
  providerId: string,
  model: string,
  keyId: string,
  ok: boolean,
  metrics: { ttftMs?: number | null; genMs?: number | null; latencyMs?: number | null; outputTokens?: number | null },
  detail?: string,
): void {
  svc.persistence.recordEvent({
    kind: "probe",
    stateKey: endpointStateKey(providerId, model, keyId),
    providerId,
    model,
    keyId,
    ok,
    ttftMs: metrics.ttftMs ?? null,
    genMs: metrics.genMs ?? null,
    latencyMs: metrics.latencyMs ?? null,
    // tokens_out нужен, чтобы построить временный ряд TPS проб (§график скорости).
    tokensOut: metrics.outputTokens ?? null,
    detail: detail ?? null,
  })
}

/** Реализация DelegateService.probeProvider (контракт описан у метода класса). */
export async function probeProvider(
  svc: DelegateService,
  id: string,
  opts?: { model?: string; keyId?: string; activeProbe?: boolean; fillOnly?: boolean },
): Promise<{
  health: ProviderHealth
  detail?: string
  model?: string
  keyId?: string
  tps?: number
  /** §2.5: лимиты, распознанные из заголовков ответа пробы (каскад автозаполнения UI). */
  headerLimits?: Partial<Record<QuotaDimension, HeaderLimit>>
}> {
  const provider = svc.config.providers.find((p) => p.id === id)
  if (!provider) return { health: "unknown", detail: "провайдер не найден" }

  const models = enabledModels(provider)
  const keys = usableKeys(provider)
  const model = opts?.model ? provider.models.find((m) => m.id === opts.model) : models[0]
  if (!model) return { health: "unknown", detail: "модель не найдена или отключена" }
  // Ключ: явно запрошенный (из полного пула) → первый пригодный → первый
  // enabled (даже без секрета, чтобы зафиксировать «нет ключа» в статистике).
  //
  // Для локального провайдера БЕЗ объявленных ключей (LM Studio / Ollama /
  // vLLM) пул ссылаются на синтетический ключ "local", которого нет в
  // provider.keys — его отдаёт только usableKeys(). Без поиска по ним
  // явно запрошенный "local" не находился, и probe тихо возвращал "no-key",
  // то есть активные пробы (§пробы 4.1) для локальных моделей не работали.
  const key: ProviderKey | undefined = opts?.keyId
    ? (provider.keys.find((k) => k.id === opts.keyId) ?? keys.find((k) => k.id === opts.keyId))
    : (keys[0] ?? provider.keys.find((k) => k.enabled) ?? provider.keys[0])
  if (!key) return { health: "no-key", detail: "нет доступного ключа", model: model.id }
  if (!keyEntryPresent(provider, key)) {
    const detail = key.apiKeyEnv ? `env ${key.apiKeyEnv} не задана` : "ключ не задан"
    svc.poolRotator.setProbeResult(id, model.id, key.id, "no-key", detail)
    return { health: "no-key", detail, model: model.id, keyId: key.id }
  }

  const view = buildProviderView(provider, model, key)
  // Троттлинг/таймаут — по view (учитывает per-model переопределения rpm/таймаута).
  const client = quotasPart.throttledClient(svc, view, createWorkerClient(view))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), view.limits.requestTimeoutMs)
  const started = Date.now()
  const probePrompt = svc.config.probes.prompt
  // Д34: засеваем объявленные лимиты и на пути пробы. Пробы идут мимо
  // select()/usable(), где живёт засев, поэтому declared-лимиты в профиль не
  // попадали. Для Groq это ломало пейсинг: RPM не приходит ни в одном заголовке
  // (проверено живьём на всех пяти моделях), и профиль оставался без rpm, хотя
  // в конфиге он задан. Идемпотентно — повторный засев профиль не меняет.
  svc.poolRotator.seedDeclaredFor(
    {
      ref: { providerId: id, model: model.id, keyId: key.id },
      provider: view,
      model,
      key,
      stateKey: endpointStateKey(id, model.id, key.id),
      contextTokens: view.capabilities.maxContextTokens,
      maxOutputTokens: view.capabilities.maxOutputTokens,
    },
    started,
  )
  // Н1: probe — реальный HTTP-запрос, тратит rpm/rpd провайдера. Учёт запроса
  // ведётся ТОЛЬКО через noteRequestStart (recordSuccess больше не инкрементирует).
  svc.poolRotator.noteRequestStart(id, model.id, key.id)
  try {
    const probe = await client.probe(controller.signal, probePrompt)
    quotasPart.recordSuccess(svc, id)
    const latencyMs = Date.now() - started
    const speed = { genMs: probe.genMs, ttftMs: probe.ttftMs, outputTokens: probe.outputTokens }
    // Токены пробы — реальное потребление квоты (§пробы 4.4): вход ≈ промпт, выход из usage.
    const probeTokens = estimateTextTokens(probePrompt) + probe.outputTokens
    svc.poolRotator.setProbeResult(id, model.id, key.id, "ok", undefined, latencyMs, speed, { tokens: probeTokens })
    // §2.5/§2.6: заголовки x-ratelimit-* пробы заполняют профиль пары ещё до
    // первой рабочей задачи (карточка сразу показывает RPM/дневную квоту).
    if (probe.rateLimits) {
      // fillOnly: путь кнопки «Обновить лимиты» заполняет только пустое —
      // выученный 429 не перетираем. Обычные пробы (fillOnly не задан) пишут как раньше.
      svc.poolRotator.applyRateLimitHeaders(id, model.id, key.id, probe.rateLimits, Date.now(), { fillOnly: opts?.fillOnly })
    }
    const b = quotasPart.ensureBreaker(svc, id)
    b.lastHealth = "ok"
    b.lastDetail = undefined
    // Сырое событие probe (§4.1): в роллапы не идёт, только журнал замеров.
    persistProbeEvent(svc, id, model.id, key.id, true, { ttftMs: probe.ttftMs, genMs: probe.genMs, latencyMs, outputTokens: probe.outputTokens })
    const tps = probe.genMs && probe.genMs > 0 && probe.outputTokens > 0 ? (probe.outputTokens / probe.genMs) * 1000 : 0
    return { health: "ok", model: model.id, keyId: key.id, tps, headerLimits: probe.rateLimits }
  } catch (err) {
    const health = quotasPart.classifyError(svc, err)
    const detail = err instanceof Error ? err.message.slice(0, 1200) : String(err)
    // Проба бьёт в ОДНУ модель — её 429 не должен выключать провайдера целиком.
    quotasPart.recordFailure(svc, id, err, { modelScoped: true })
    const retryAfterMs = err instanceof ProviderError ? err.retryAfterMs : null
    const quotaHeld = svc.poolRotator.setProbeResult(id, model.id, key.id, health, detail, undefined, undefined, { retryAfterMs })
    persistProbeEvent(svc, id, model.id, key.id, false, {}, detail)
    // Квотный 429 в пробе (§пробы 4.4): лимит пойман пробой, а не рабочим
    // запросом — фиксируем событие quota в персистентном журнале.
    if (quotaHeld) {
      svc.persistence.recordEvent({
        kind: "quota",
        stateKey: endpointStateKey(id, model.id, key.id),
        providerId: id,
        model: model.id,
        keyId: key.id,
        reason: "probe",
        detail: detail.slice(0, 200),
      })
    }
    return { health, detail, model: model.id, keyId: key.id }
  } finally {
    clearTimeout(timer)
    // Н9: проба — одиночный HTTP-запрос, освобождаем резерв in-flight парно к
    // noteRequestStart (иначе слот пробы «залипнет» в предиктивной проверке).
    svc.poolRotator.noteRequestEnd(id, model.id, key.id)
  }
}

/** Реализация DelegateService.discoverProviderModels (контракт описан у метода класса). */
export async function discoverProviderModels(svc: DelegateService, id: string, keyId?: string): Promise<ModelDiscoveryResult> {
  const provider = svc.config.providers.find((p) => p.id === id)
  if (!provider) return { ok: false, models: [], known: [], error: "провайдер не найден" }
  const known = provider.models.map((m) => m.id)
  const keys = usableKeys(provider)
  // Синтетический ключ "local" локального провайдера без объявленных ключей
  // живёт только в usableKeys() — ищем и там, иначе дискавери по эндпоинту
  // LM Studio / Ollama падало бы с «нет доступного ключа».
  const key: ProviderKey | undefined = keyId
    ? (provider.keys.find((k) => k.id === keyId) ?? keys.find((k) => k.id === keyId))
    : keys[0]
  if (!key) return { ok: false, models: [], known, error: "нет доступного ключа для запроса списка моделей" }
  if (!keyEntryPresent(provider, key)) {
    return { ok: false, models: [], known, error: key.apiKeyEnv ? `env ${key.apiKeyEnv} не задана` : "ключ не задан" }
  }
  // Модель для view не важна (эндпоинт /models её не использует), берём первую.
  const view = buildProviderView(provider, provider.models[0] ?? { id: "", enabled: true }, key)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), provider.limits.requestTimeoutMs)
  try {
    const models = await discoverModels(view, controller.signal)
    return { ok: true, models, known }
  } catch (err) {
    return { ok: false, models: [], known, error: err instanceof Error ? err.message.slice(0, 200) : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

/** Реализация DelegateService.discoverModelsFromDraft (контракт описан у метода класса). */
export async function discoverModelsFromDraft(svc: DelegateService, draft: {
  protocol?: unknown
  baseUrl?: unknown
  apiKey?: unknown
  apiKeyEnv?: unknown
  known?: unknown
}): Promise<ModelDiscoveryResult> {
  const known = Array.isArray(draft.known) ? draft.known.filter((x): x is string => typeof x === "string") : []
  const protocol: ProviderProtocol = draft.protocol === "anthropic" ? "anthropic" : "openai"
  const baseUrl = typeof draft.baseUrl === "string" ? draft.baseUrl.trim().replace(/\/+$/, "") : ""
  if (!/^https?:\/\//.test(baseUrl)) {
    return { ok: false, models: [], known, error: "baseUrl должен быть http(s)-URL" }
  }
  const apiKey = typeof draft.apiKey === "string" && draft.apiKey.trim() ? draft.apiKey.trim() : undefined
  const apiKeyEnv = typeof draft.apiKeyEnv === "string" ? draft.apiKeyEnv.trim() : ""
  // Локальные эндпоинты (LM Studio/Ollama/vLLM) ключа не требуют.
  if (!apiKey && !apiKeyEnv && !isLocalBaseUrl(baseUrl)) {
    return { ok: false, models: [], known, error: "нужен API-ключ для запроса списка моделей" }
  }
  // Дискавери-запрос сам по себе быстрый; берём щедрый таймаут, не крошечный
  // per-model requestTimeoutMs из формы (тот применяется к рабочим запросам).
  const timeoutMs = 60_000
  // Минимальный view: discoverModels читает лишь protocol/baseUrl/limits/ключ.
  const view: Partial<Omit<LLMProvider, "limits">> & { limits: Partial<LLMProvider["limits"]> } = { protocol, baseUrl, apiKey, apiKeyEnv, limits: { requestTimeoutMs: timeoutMs } }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const models = await discoverModels(view as LLMProvider, controller.signal)
    return { ok: true, models, known }
  } catch (err) {
    return { ok: false, models: [], known, error: err instanceof Error ? err.message.slice(0, 200) : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

/** Реализация DelegateService.initialLimitProbe (контракт описан у метода класса). */
export async function initialLimitProbe(svc: DelegateService, id: string, opts?: { keyId?: string; maxModels?: number }): Promise<{ probed: string[] }> {
  const provider = svc.config.providers.find((p) => p.id === id)
  if (!provider) return { probed: [] }
  const models = enabledModels(provider).slice(0, Math.max(1, opts?.maxModels ?? INITIAL_PROBE_MAX_MODELS))
  const probed: string[] = []
  for (let i = 0; i < models.length; i++) {
    const m = models[i]
    try {
      await svc.probeProvider(id, { model: m.id, keyId: opts?.keyId })
      probed.push(m.id)
    } catch {
      // Пробы best-effort: сбой одной модели не мешает остальным (§2.6).
    }
    // Пауза перед следующей моделью (не после последней) — беречь RPM ключа.
    if (i < models.length - 1) await sleep(INITIAL_PROBE_PAUSE_MS)
  }
  return { probed }
}

/** Реализация DelegateService.discoverProviderLimits (контракт описан у метода класса). */
export async function discoverProviderLimits(
  svc: DelegateService,
  id: string,
  opts?: { keyId?: string; probeHeaders?: boolean; models?: string[] },
): Promise<{
  ok: boolean
  /** Из выделенного limits-API (per-model). Пусто, если API/ключа нет. */
  apiPerModel?: Record<string, Partial<Record<QuotaDimension, number>>>
  /** Из заголовков проб по каждой опрошенной модели. */
  headerPerModel?: Record<string, Partial<Record<QuotaDimension, HeaderLimit>>>
}> {
  const provider = svc.config.providers.find((p) => p.id === id)
  if (!provider) return { ok: false }
  const key =
    (opts?.keyId ? provider.keys.find((k) => k.id === opts.keyId) : undefined) ??
    provider.keys.find((k) => k.enabled) ??
    provider.keys[0]
  if (!key) return { ok: false }

  // Уровень 1: выделенный limits-API (точный, без траты квоты).
  let apiPerModel: Record<string, Partial<Record<QuotaDimension, number>>> | undefined
  const api = await fetchDeclaredLimits(provider, key)
  if (api?.perModel && Object.keys(api.perModel).length > 0) apiPerModel = api.perModel

  // Уровень 2: заголовки — пробуем модели, затем читаем их из свежих проб.
  const headerPerModel: Record<string, Partial<Record<QuotaDimension, HeaderLimit>>> = {}
  if (opts?.probeHeaders !== false) {
    let models = enabledModels(provider).slice(0, INITIAL_PROBE_MAX_MODELS)
    // Д73: per-model «Обновить» — пробуем только указанные модели, а не всех.
    if (opts?.models && opts.models.length > 0) {
      const want = new Set(opts.models)
      models = models.filter((m) => want.has(m.id))
    }
    for (let i = 0; i < models.length; i++) {
      const m = models[i]
      try {
        const r = await svc.probeProvider(id, { model: m.id, keyId: key.id, fillOnly: true })
        if (r.headerLimits && Object.keys(r.headerLimits).length > 0) headerPerModel[m.id] = r.headerLimits
      } catch {
        // best-effort: одна модель не мешает остальным.
      }
      if (i < models.length - 1) await sleep(INITIAL_PROBE_PAUSE_MS)
    }
  }

  return {
    ok: true,
    apiPerModel,
    headerPerModel: Object.keys(headerPerModel).length > 0 ? headerPerModel : undefined,
  }
}
