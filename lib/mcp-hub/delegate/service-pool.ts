/**
 * ARCH7 7.8: пулы DelegateService — разрешение эндпоинтов пулов (воркеры, роутер, vision,
 * агент), опции выбора ротатора, выдача эндпоинта Coding Agent и выбор провайдера задачи.
 * Функции получают сервис первым аргументом; поведение не менялось.
 */
import { estimateTextTokens } from "../agent/token-estimate"
import { resolvedPricing } from "./pricing"
import { imageDimsFromBase64, visionTokensFor } from "../agent/image-dims"
import { accountAgentClient, LocalQuotaWaitError } from "./request-accounting"
import type { AgentModelOption, DelegateRequest, DelegateTask, EndpointCatalogEntry, EndpointRef, LLMProvider, ProviderKey, RotationPool, RotationPoolPublic } from "./types"
import { isKeyPresent, buildProviderView, enabledModels, usableKeys, keyEntryPresent, normalizePool, normalizePools, enumerateEndpoints, endpointRefKey, isLocalBaseUrl } from "./providers-config"
import { createWorkerClient, ProviderError, type WorkerLLMClient } from "./llm-client"
// S13 (контракт 7.8): endpointStateKey/endpointVision — значения, а части делятся
// только type-import'ами между собой; тянем значения и типы из нейтрального
// rotation-model.ts, а не из фасада ./rotation.
import { endpointStateKey, endpointVision } from "./rotation-model"
import type { ResolvedEndpoint, PoolSelectOptions } from "./rotation-model"
import { charsToTokens } from "../cache-dir"
import { makeEmptyDefaultPool } from "./service-shared"
import type { SelectContext } from "./service-shared"
import type { DelegateService } from "./service"
import * as quotasPart from "./service-quotas"

/**
 * Эндпоинты, входящие хотя бы в один пул (enabled-провайдер × enabled-модель ×
 * пригодный ключ). Область действия активных проб (§пробы 4.2): отключённые
 * и не входящие в пулы эндпоинты не пробуются никогда.
 */
export function pooledEndpoints(svc: DelegateService): Array<{ providerId: string; model: string; keyId: string; stateKey: string }> {
  const providerById = new Map(svc.config.providers.map((p) => [p.id, p]))
  const seen = new Set<string>()
  const out: Array<{ providerId: string; model: string; keyId: string; stateKey: string }> = []
  for (const pool of svc.config.pools) {
    // Д25: выключенный пул пропускаем. `resolvePool` подменяет его дефолтным,
    // то есть НИ ОДНА задача на нём не исполнится — а значит фоновая проба его
    // эндпоинтов жгла бы дневной лимит (RPD) ради замера, который никому не
    // понадобится. Пробы существуют, чтобы знать скорость ДО переключения; без
    // потребителя замера трата бессмысленна.
    if (pool.enabled === false) continue
    for (const ref of pool.endpoints) {
      const stateKey = endpointStateKey(ref.providerId, ref.model, ref.keyId)
      if (seen.has(stateKey)) continue
      seen.add(stateKey)
      const p = providerById.get(ref.providerId)
      if (!p || !p.enabled || !isKeyPresent(p)) continue
      if (!enabledModels(p).some((m) => m.id === ref.model)) continue
      if (ref.keyId !== "local" && !usableKeys(p).some((k) => k.id === ref.keyId)) continue
      out.push({ providerId: ref.providerId, model: ref.model, keyId: ref.keyId, stateKey })
    }
  }
  return out
}

/**
 * Разрешает эндпоинты пула в `ResolvedEndpoint[]` для PoolRotator: enabled-модель
 * × пригодный ключ × членство в пуле. `onlyProvider` ограничивает одним
 * провайдером (выбор эндпоинта внутри уже выбранного провайдера); без него —
 * все доступные провайдеры пула (кросс-провайдерное ранжирование, §2).
 */
export function resolveEndpoints(svc: DelegateService, pool: RotationPool, onlyProvider?: LLMProvider, onlyModel?: string): ResolvedEndpoint[] {
  const membership = poolMembershipSet(svc, pool)
  const providers = onlyProvider ? [onlyProvider] : svc.config.providers
  const out: ResolvedEndpoint[] = []
  for (const p of providers) {
    if (!quotasPart.isAvailable(svc, p) || pool.role === "summary" && pool.freeOnly && !p.freeTokens) continue
    const keys = usableKeys(p)
    for (const m of enabledModels(p)) {
      // Пин модели (request.model): сужаем кандидатов до неё одной. Фильтр стоит
      // здесь, в ЕДИНОЙ точке сборки кандидатов, поэтому его соблюдают и обычный
      // выбор, и ротация внутри провайдера, и лестница расширения окна — иначе
      // задача уехала бы на другую модель и прогон перестал быть per-model.
      if (onlyModel && m.id !== onlyModel) continue
      // Д35: модель, про которую провайдер уже ответил «tool calling is not
      // supported», как воркер бесполезна — воркер всегда отправляет
      // инструменты. Раньше такой эндпоинт оставался в ротации и при каждом
      // выборе гарантированно отдавал 400, съедая попытку задачи.
      if (m.supportsTools === false && pool.role !== "summary" && pool.role !== "vision") continue
      const contextTokens = m.contextTokens && m.contextTokens > 0 ? m.contextTokens : p.capabilities.maxContextTokens
      const maxOutputTokens = m.maxOutputTokens ?? p.capabilities.maxOutputTokens
      for (const k of keys) {
        if (!membership.has(endpointRefKey({ providerId: p.id, model: m.id, keyId: k.id }))) continue
        out.push({
          ref: { providerId: p.id, model: m.id, keyId: k.id },
          provider: p,
          model: m,
          key: k,
          stateKey: endpointStateKey(p.id, m.id, k.id),
          contextTokens,
          maxOutputTokens,
        })
      }
    }
  }
  if(pool.role === "summary") {
    const order=new Map(pool.endpoints.map((ref,index)=>[endpointRefKey(ref),index]))
    out.sort((a,b)=>(order.get(endpointRefKey(a.ref))??0)-(order.get(endpointRefKey(b.ref))??0))
  }
  return out
}

/**
 * Размер исходной постановки запроса в символах (задача + контекст + шаги +
 * имена тулов). Общий для оценки промпта задачи и для кросс-провайдерной
 * проверки вместимости — чтобы обе считали одно и то же.
 */
function requestTokens(svc: DelegateService, req: DelegateRequest): number {
  return (
    estimateTextTokens(req.task ?? "") +
    estimateTextTokens(req.context ?? "") +
    (req.steps ?? []).reduce((sum, s) => sum + estimateTextTokens(s.id) + estimateTextTokens(s.description), 0) +
    estimateTextTokens((req.tools ?? []).join(","))
  )
}

/**
 * Оценка ТОЛЬКО промпта задачи в токенах (без резерва на ответ и оверхеда):
 * PoolRotator.fits сам добавляет `maxOutputTokens` эндпоинта + служебный оверхед.
 */
function estimatePromptTokens(svc: DelegateService, task: DelegateTask): number {
  // К3: оценка обязана считать ЖИВУЮ историю, а не только исходный запрос.
  //
  // `historyChars` — фактический размер диалога, синхронизируемый воркером на
  // каждой итерации. Он уже включает в себя tool-результаты (после усечения по
  // входному бюджету и после сжатия лестницей), поэтому `toolResultChars`
  // здесь НЕ прибавляется — иначе один и тот же объём считался бы дважды и
  // оценка распухала бы, отсекая пригодные эндпоинты.
  //
  // Пока история не синхронизирована (задача ещё не стартовала), падаем на
  // `toolResultChars` — прежнее поведение для первой попытки.
  //
  // ВАЖНО: живая история УЖЕ содержит system-промпт и исходную постановку
  // задачи (task/context/steps), поэтому `promptChars` к ней не прибавляется —
  // иначе постановка считалась бы дважды и оценка отсекала бы пригодные
  // эндпоинты (ровно та ошибка занижения/завышения, которую лечит К3).
  if (task.historyTokens !== undefined) return task.historyTokens
  if (task.historyChars !== undefined) return charsToTokens(task.historyChars)
  return requestTokens(svc, task.request) + (task.toolResultTokens ?? charsToTokens(task.toolResultChars))
}

/** Опции выбора эндпоинта пула для PoolRotator из настроек пула + оценки промпта. */
export function poolSelectOptions(svc: DelegateService, pool: RotationPool, task: DelegateTask, stickyTo?: string): PoolSelectOptions {
  return {
    strategy: pool.strategy,
    exploreRatio: pool.exploreRatio,
    warmupSuccesses: pool.warmupSuccesses,
    neededPromptTokens: estimatePromptTokens(svc, task),
    stickyTo,
    scoreWeights: pool.scoreWeights,
    // 2.1: режим расходования календарного бюджета окна (burst/steady).
    budgetMode: pool.budgetMode,
    // Бенч (§3 ТЗ бенча): задачи прогона проходят к паре под benching.
    allowBenching: task.request.benchTicket === true,
  }
}

// -------------------------------------------------------------------------
// Пулы ротации (§5, §6): CRUD, каталог эндпоинтов, живые агрегаты
// -------------------------------------------------------------------------

/** Пул «LLM воркеры» — исполнители. Всегда существует (инвариант нормализации). */
export function workersPool(svc: DelegateService): RotationPool {
  return (
    svc.config.pools.find((p) => p.role === "workers") ??
    makeEmptyDefaultPool()
  )
}

/** Пул «ROUTER» — оркестраторы. null, если записи почему-то нет. */
export function routerPool(svc: DelegateService): RotationPool | null {
  return svc.config.pools.find((p) => p.role === "router") ?? null
}

/** Пул «VISION» — «глаза» vision-делегаций. null, если записи почему-то нет. */
function visionPool(svc: DelegateService): RotationPool | null {
  return svc.config.pools.find((p) => p.role === "vision") ?? null
}

/**
 * Пул-исполнитель для подзадачи, которую поставил агент-роутер (§5).
 *
 * Пул воркеров — исполнители: агент уже оркестратор, и раздавать работу
 * обратно в ROUTER значит отдавать её той же модели.
 *
 * «Воркеров нет» проверяется по РЕАЛЬНОЙ пригодности, а не только по тумблеру:
 * пул бывает выключен, пуст или целиком недоступен (провайдер выключен, нет
 * ключа, breaker, исчерпана квота). Тогда ROUTER — единственное место, где
 * задачу есть кому выполнить, и подзадача честно идёт туда.
 */
export function agentDelegatePoolId(svc: DelegateService, req: DelegateRequest): string | null {
  const workers = workersPool(svc)
  if (workers.enabled && selectProvider(svc, undefined, { request: req, poolId: workers.id })) {
    return workers.id
  }
  return routerPool(svc)?.id ?? null
}

/** Реализация DelegateService.acquireAgentEndpoint (контракт описан у метода класса). */
export function acquireAgentEndpoint(
  svc: DelegateService,
  role: "worker" | "router" | "vision" | "summary",
  neededPromptTokens = 0,
  /** Пин «providerId/modelId» из селектора чата: сузить ротацию до одной модели. */
  forcedModel?: string | null,
  /**
   * requireVision: в сообщении есть картинки. Модели без полноценного vision
   * исключаются ДО ротации — иначе ход уйдёт на модель, которая картинку
   * просто не увидит и ответит на один текст.
   *
   * exclude: пара «providerId/model» (или массив пар — c16, аудит c15,
   * P1-5: серия ходов без продвижения исключает ВСЕ модели серии), которую
   * НЕ выдавать в этой аренде. Сессия агента передаёт только что упавшие
   * эндпоинты: одиночный сбой не открывает breaker (тот открывается серией
   * сбоев, BREAKER_THRESHOLD), и скоринг тут же выбирал ту же топовую модель
   * — ход бился об неё подряд («эндпоинт сменён» на ту же самую, живой случай
   * с diffusiongemma), не спрашивая остальной пул. Фильтр мягкий: если после
   * исключения кандидатов не осталось, оно снимается — единственная модель
   * пула лучше no_provider.
   */
  opts?: { requireVision?: boolean; requireTools?: boolean; exclude?: string | string[]; excludePairs?: string[]; excludeProviders?: string[]; maxOutputTokens?: number },
): {
  client: WorkerLLMClient
  providerId: string
  model: string
  keyId: string
  contextTokens: number
  maxOutputTokens: number
  /**
   * Таймаут запроса к этому эндпоинту, мс. Сессия агента показывает по нему
   * обратный отсчёт «сколько модели позволено думать до смены эндпоинта»:
   * это ровно тот дедлайн, по которому complete() упадёт с request-timeout
   * и цикл хода возьмёт следующую модель из пула.
   */
  requestTimeoutMs: number
  /** Vision-способность выбранной модели — для vision-делегаций сессии агента. */
  vision?: "none" | "weak" | "full"
  noteStart: () => void
  success: (sample: { latencyMs: number; genMs?: number | null; ttftMs?: number | null; outputTokens?: number }) => void
  failure: (err: unknown) => void
} | null {
  // СТРОГОЕ разрешение пула по роли, без отката на соседний пул: режим
  // агента — явный выбор оператора, и выключенный пул должен дать понятную
  // ошибку (agentPoolDisabledMessage), а не тихую работу на другом пуле.
  // Откат между пулами остаётся только у делегирования (resolvePool).
  const pool = agentPool(svc, role)
  if (!pool) return null
  // Пин модели: фильтр ПОСЛЕ сборки кандидатов, чтобы ключи/лимиты/breaker
  // работали как обычно — ротация продолжается между ключами одной модели.
  // Пин, не совпавший ни с одним кандидатом пула, даёт null (честный
  // no_provider), а не тихий откат на другую модель.
  let candidates = filterForcedModel(svc, resolveEndpoints(svc, pool), forcedModel)
  if (role === "summary" && pool.freeOnly) candidates = candidates.filter((c) => c.provider.freeTokens)
  if (opts?.maxOutputTokens && opts.maxOutputTokens > 0) {
    candidates = candidates.map((c) => ({ ...c, maxOutputTokens: Math.min(c.maxOutputTokens, opts.maxOutputTokens!) }))
  }
  // Фильтр рядом с пином и до ротатора: ключи, лимиты и breaker'ы продолжают
  // работать как обычно, просто набор моделей уже. Требуем именно "full":
  // на "weak" модель картинку принимает, но читает её ненадёжно.
  // Для роли vision фильтр обязателен независимо от opts: оператор мог
  // отметить в пуле VISION модель без зрения — слать ей скриншот бессмысленно.
  if (opts?.requireVision || role === "vision") candidates = candidates.filter((c) => endpointVision(c) === "full")
  // Сессия агента ВСЕГДА отправляет инструменты (ролям worker/router), поэтому
  // модель с выученным supportsTools:false ей выдавать нельзя: провайдер ответит
  // 400 «tool calling is not supported», ход сожжёт переключение и после отката
  // ротации снова получит ту же модель (живой случай: ход умер с этим 400,
  // исчерпав MAX_ENDPOINT_SWITCHES). Vision-делегации инструментов не шлют —
  // для них capability безразлична, фильтр только сузил бы «глаза» зря.
  if (role !== "vision" && role !== "summary" && opts?.requireTools !== false) candidates = candidates.filter((c) => c.model.supportsTools !== false)
  // Исключение только что упавшей пары (см. док к opts.exclude): применяется
  // ПОСЛЕДНИМ и только если есть из чего выбирать без неё.
  // Quota holds are strict; the preference below remains soft.
  const heldPairs = new Set(opts?.excludePairs)
  const heldProviders = new Set(opts?.excludeProviders)
  candidates = candidates.filter(({ref}) =>
    !heldPairs.has(ref.providerId + "/" + ref.model) && !heldProviders.has(ref.providerId))
  if (opts?.exclude) {
    // c16 (аудит c15, P1-5): массив исключается ЦЕЛИКОМ (серия стагнации),
    // семантика остаётся мягкой — снимается, когда без исключённых кандидатов
    // не осталось ни одного.
    const excluded = new Set(Array.isArray(opts.exclude) ? opts.exclude : [opts.exclude])
    const rest = candidates.filter((c) => !excluded.has(`${c.ref.providerId}/${c.ref.model}`))
    if (rest.length > 0) candidates = rest
  }
  const next = svc.poolRotator.select(pool.id, candidates, {
    strategy: pool.strategy,
    exploreRatio: pool.exploreRatio,
    warmupSuccesses: pool.warmupSuccesses,
    neededPromptTokens,
    scoreWeights: pool.scoreWeights,
    budgetMode: pool.budgetMode,
  })
  if (!next) return null
  const providerId = next.provider.id
  const view = buildProviderView(next.provider, next.model, next.key)
  const client = accountAgentClient(quotasPart.throttledClient(svc, view, createWorkerClient(view)), {
    admit: (opts) => {
      const counters = quotasPart.ensureCounters(svc, providerId)
      if (role === "summary" && counters.inFlight > 0) throw new LocalQuotaWaitError("SUMMARY уступает активным запросам провайдера", 429, 1000, "provider")
      if (view.limits.maxConcurrent > 0 && counters.inFlight >= view.limits.maxConcurrent) {
        throw new LocalQuotaWaitError("Провайдер занят: достигнут предел параллельных запросов", 429, 1000, "provider")
      }
      // c14 (аудит c13, дефект 6): сначала КАЛИБРОВАННАЯ оценка полного запроса
      // (история + схемы инструментов, выученная по реальному usage провайдера
      // через recordToolTokens) и лишь при её отсутствии — сырая эвристика с
      // нуля. Раньше admit() всегда пересчитывал estimateTextTokens(
      // JSON.stringify(tools)) по классам символов (0.7 ток/знак пунктуации) —
      // на JSON-схемах это завышение в 2–2.4×, и провайдеры с узким TPM
      // (Groq 6–12k) ловили ложные LocalQuotaWaitError/429-ожидания.
      const calibrated = opts.contextBudget?.estimatedInput
      const prompt = typeof calibrated === "number" && calibrated > 0
        ? calibrated
        : opts.messages.reduce((n,m)=>n+estimateTextTokens(m.content)+estimateTextTokens(JSON.stringify(m.toolCalls??[]))+(m.images?.reduce((sum,img)=>sum+visionTokensFor(imageDimsFromBase64(img.data)),0)??0)+4,0) + estimateTextTokens(JSON.stringify(opts.tools ?? []))
      const output = opts.maxOutputTokens ?? next.maxOutputTokens
      const delay = svc.poolRotator.nextRequestDelay(providerId, next.model.id, next.key.id,
        { neededPromptTokens: prompt, maxOutputTokens: output })
      if (delay > 0 || !svc.poolRotator.backgroundSpendAllowed(next, prompt, Date.now(), output)) {
        throw new LocalQuotaWaitError("Эндпоинт ожидает освобождения квоты", 429, Math.max(1000, delay))
      }
      const release = svc.poolRotator.reserveTokens(providerId, next.model.id, next.key.id, prompt + output)
      svc.poolRotator.noteRequestStart(providerId, next.model.id, next.key.id)
      counters.inFlight++
      return () => {
        release()
        svc.poolRotator.noteRequestEnd(providerId, next.model.id, next.key.id)
        counters.inFlight = Math.max(0, counters.inFlight - 1)
      }
    },
    usage: (completion, opts) => {
      const input = completion.usage.inputTokens || opts.messages.reduce((n,m)=>n+estimateTextTokens(m.content)+estimateTextTokens(JSON.stringify(m.toolCalls??[]))+(m.images?.reduce((sum,img)=>sum+visionTokensFor(imageDimsFromBase64(img.data)),0)??0)+4,0) + estimateTextTokens(JSON.stringify(opts.tools ?? []))
      svc.poolRotator.noteUsage(providerId, next.model.id, next.key.id, input + completion.usage.outputTokens)
      if (completion.rateLimits) svc.poolRotator.applyRateLimitHeaders(providerId, next.model.id, next.key.id, completion.rateLimits)
    },
  })
  return {
    client,
    providerId,
    model: next.model.id,
    keyId: next.key.id,
    vision: endpointVision(next),
    // Из view, а не provider: buildProviderView мог переопределить лимиты
    // на уровне модели — клиент внутри работает именно по view.
    requestTimeoutMs: view.limits.requestTimeoutMs,
    contextTokens: next.contextTokens,
    maxOutputTokens: svc.poolRotator.effectiveMaxOutFor(
      providerId,
      next.model.id,
      next.maxOutputTokens,
      neededPromptTokens,
      next.contextTokens,
      next.key.id,
    ),
    noteStart: () => {}, // complete() owns accounting, also for vision and supervisor.
    success: (sample) => {
      quotasPart.recordSuccess(svc, providerId)
      svc.poolRotator.recordSuccess(providerId, next.model.id, next.key.id, {
        latencyMs: sample.latencyMs,
        genMs: sample.genMs ?? undefined,
        ttftMs: sample.ttftMs ?? undefined,
        outputTokens: sample.outputTokens,
      })
    },
    failure: (err) => {
      if (err instanceof LocalQuotaWaitError) return
      // modelScoped: сбой одной модели не должен открывать breaker провайдера.
      quotasPart.recordFailure(svc, providerId, err, { modelScoped: true })
      const health = quotasPart.classifyError(svc, err)
      const detail = err instanceof Error ? err.message.slice(0, 200) : String(err)
      const retryAfterMs = err instanceof ProviderError ? err.retryAfterMs : null
      svc.poolRotator.recordFailure(providerId, next.model.id, next.key.id, health, detail, retryAfterMs, err instanceof ProviderError ? err.rateLimits : undefined)
    },
  }
}

/** Реализация DelegateService.explainAgentAcquire (контракт описан у метода класса). */
export function explainAgentAcquire(
  svc: DelegateService,
  role: "worker" | "router" | "vision" | "summary",
  neededPromptTokens = 0,
  forcedModel?: string | null,
  opts?: { requireVision?: boolean; requireTools?: boolean },
): {
  /** Кандидатов в пуле всего (после пина, если задан). */
  total: number
  /** Из них умеют tool calling (после vision-фильтра, если требовался). */
  toolCapable: number
  /** Ближайший момент освобождения хотя бы одного пригодного (epoch ms) или null. */
  earliestReadyAt: number | null
} {
  const pool = agentPool(svc, role)
  if (!pool) return { total: 0, toolCapable: 0, earliestReadyAt: null }
  let candidates = filterForcedModel(svc, resolveEndpoints(svc, pool), forcedModel)
  if (role === "summary" && pool.freeOnly) candidates = candidates.filter((c) => c.provider.freeTokens)
  const total = candidates.length
  if (opts?.requireVision || role === "vision") candidates = candidates.filter((c) => endpointVision(c) === "full")
  if (role !== "vision" && role !== "summary" && opts?.requireTools !== false) candidates = candidates.filter((c) => c.model.supportsTools !== false)
  const earliestReadyAt =
    candidates.length > 0
      ? svc.poolRotator.earliestAvailability(candidates, {
          strategy: pool.strategy,
          exploreRatio: pool.exploreRatio,
          warmupSuccesses: pool.warmupSuccesses,
          neededPromptTokens,
          scoreWeights: pool.scoreWeights,
          budgetMode: pool.budgetMode,
        })
      : null
  return { total, toolCapable: candidates.length, earliestReadyAt }
}

/** Пин «providerId/modelId»: сузить кандидатов до одной модели (все её ключи). */
export function filterForcedModel(svc: DelegateService, candidates: ResolvedEndpoint[], forcedModel?: string | null): ResolvedEndpoint[] {
  if (!forcedModel || forcedModel === "auto") return candidates
  // modelId может содержать «/» (например nvidia/openai/gpt-oss-20b),
  // поэтому режем только по ПЕРВОМУ разделителю: до него providerId.
  const sep = forcedModel.indexOf("/")
  if (sep <= 0) return candidates
  const providerId = forcedModel.slice(0, sep)
  const modelId = forcedModel.slice(sep + 1)
  return candidates.filter((c) => c.ref.providerId === providerId && c.ref.model === modelId)
}

/** Реализация DelegateService.listAgentModels (контракт описан у метода класса). */
export function listAgentModels(svc: DelegateService, role: "worker" | "router"): AgentModelOption[] {
  const pool = agentPool(svc, role)
  if (!pool) return []
  // Membership is a catalogue, not a list of runnable endpoints. In particular,
  // disabled models, missing keys and provider breakers must not hide rows.
  const groups = new Map<string, EndpointRef[]>()
  for (const ref of pool.endpoints) {
    const id = `${ref.providerId}/${ref.model}`
    const refs = groups.get(id) ?? []
    refs.push(ref)
    groups.set(id, refs)
  }
  const candidates = resolveEndpoints(svc, pool)
  const byModel = new Map<string, ResolvedEndpoint[]>()
  for (const candidate of candidates) {
    const id = `${candidate.ref.providerId}/${candidate.ref.model}`
    const entries = byModel.get(id) ?? []
    entries.push(candidate)
    byModel.set(id, entries)
  }
  const opts: PoolSelectOptions = {
    strategy: pool.strategy,
    exploreRatio: pool.exploreRatio,
    warmupSuccesses: pool.warmupSuccesses,
    scoreWeights: pool.scoreWeights,
    budgetMode: pool.budgetMode,
    neededPromptTokens: 0,
  }
  const reasons = {
    context: "Размер контекста модели не позволяет начать ход",
    breaker: "Временно отключена после ошибок",
    banned: "Модель заблокирована после серии ошибок",
    quota: "Ожидание квоты или выравнивания расхода",
    rate: "Ожидание лимита частоты запросов",
    throttled: "Снижена скорость модели",
    absent: "Нет доступного подключения",
    ok: "Временно недоступна",
  }
  return [...groups.entries()].map(([id, refs]): AgentModelOption => {
    const ref = refs[0]
    const provider = svc.config.providers.find((p) => p.id === ref.providerId)
    const model = provider?.models.find((m) => m.id === ref.model)
    const row: AgentModelOption = {
      id, vision: model?.vision ?? provider?.capabilities.vision ?? "none",
      available: false, reason: null, readyAt: null,
      reasoningOptions: model?.reasoningOptions,
      reasoningEffort: model?.reasoningEffort,
      maxOutputTokens: model?.maxOutputTokens ?? provider?.capabilities.maxOutputTokens,
    }
    if (!provider || !model) return { ...row, reason: "Провайдер или модель удалены" }
    if (!provider.enabled) return { ...row, reason: "Провайдер выключен" }
    if (!model.enabled) return { ...row, reason: "Модель выключена" }
    if (model.supportsTools === false) return { ...row, reason: "Модель не поддерживает инструменты" }
    const keys = usableKeys(provider)
    if (!refs.some((r) => keys.some((key) => key.id === r.keyId))) {
      return { ...row, reason: "Нет включённого ключа с авторизацией в этом пуле" }
    }
    const breaker = svc.breakers.get(provider.id)
    if (breaker && breaker.openUntil > Date.now()) {
      return { ...row, reason: breaker.lastHealth === "no-key" ? "Ошибка авторизации провайдера" :
        breaker.lastHealth === "rate-limited" ? "Провайдер ограничен по частоте запросов" :
        "Провайдер временно отключён после ошибок", readyAt: breaker.openUntil }
    }
    const endpoints = byModel.get(id) ?? []
    if (!endpoints.length) return { ...row, reason: "Нет доступного подключения в пуле" }
    if (svc.poolRotator.isBenching(provider.id, model.id)) return { ...row, reason: "Модель проходит тестирование" }
    // This is a read-only availability check: never select() here, since it
    // advances round-robin and can consume a half-open breaker trial.
    if (svc.poolRotator.hasUsable(endpoints, opts)) return { ...row, available: true }
    const endpointReasons = endpoints.map((endpoint) => {
      const state = svc.poolRotator.usabilityOf(endpoints, endpoint.stateKey, opts)
      const snapshot = svc.poolRotator.snapshot(provider.id, model.id, endpoint.key.id)
      return state === "breaker" && snapshot?.lastHealth === "rate-limited" ? reasons.rate : reasons[state]
    })
    const reason = [...new Set(endpointReasons)].join("; ")
    const readyAt = svc.poolRotator.earliestAvailability(endpoints, opts)
    return { ...row, reason, readyAt: readyAt !== null && readyAt > Date.now() ? readyAt : null }
  }).sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * СТРОГИЙ пул для Coding Agent по роли режима, без отката на соседний пул:
 * режим — явный выбор оператора, и выключенный пул должен дать понятную
 * ошибку, а не тихую работу «не на том» пуле (наблюдалось вживую: режим
 * ROUTER при выключенном ROUTER молча работал на воркерах, а при их сбоях
 * ход выглядел зависшим). null — пул режима выключен или отсутствует.
 *
 * Для роли router возвращается гибрид (routerHybrid): состав свой, настройки
 * ротации — из пула воркеров («настройки общие»); тумблер воркеров на
 * настройки не влияет.
 */
export function agentPool(svc: DelegateService, role: "worker" | "router" | "vision" | "summary"): RotationPool | null {
  if (role === "summary") {
    const pool = svc.config.pools.find(p => p.role === "summary")
    return pool?.enabled && pool.endpoints.length ? pool : null
  }
  const workers = workersPool(svc)
  if (role === "worker") return workers.enabled ? workers : null
  // VISION: пул отдаётся, только если он включён И непуст — иначе null,
  // и вызывающий (vision-делегация сессии) мягко откатывается на
  // vision-модели пула воркеров (поведение до появления пула).
  if (role === "vision") {
    const vision = visionPool(svc)
    return vision && vision.enabled && vision.endpoints.length > 0 ? vision : null
  }
  const router = routerPool(svc)
  if (!router || !router.enabled) return null
  return routerHybrid(svc, router, workers)
}

/**
 * Разрешает пул задачи по id. Неизвестный/пустой id → пул воркеров.
 * Выключенный пул (enabled=false) тоже подменяется пулом воркеров — задачи не
 * должны исполняться на явно отключённом оператором пуле.
 *
 * Подмена работает в обе стороны: выключенные воркеры при включённом ROUTER
 * подменяются пулом ROUTER — тумблер направляет работу на единственный
 * включённый пул, а не роняет её. Подмена НЕ обходит случай «выключены оба»:
 * тогда возвращаются выключенные воркеры, их членство пусто
 * (poolMembershipSet), и задача получает честный no_provider, а не тихое
 * исполнение на пуле, который оператор отключил.
 *
 * Для пула ROUTER возвращается гибрид: СОСТАВ (endpoints) его собственный, а
 * все настройки ротации — из пула воркеров. Так реализовано требование
 * «настройки общие»: ROUTER не имеет своих стратегии, sticky и лестницы
 * контекста, и вся нижележащая механика видит единый набор настроек.
 */
export function resolvePool(svc: DelegateService, poolId?: string | null): RotationPool {
  const workers = workersPool(svc)
  if (poolId) {
    const found = svc.config.pools.find((p) => p.id === poolId)
    // Пул VISION — «глаза» vision-делегаций, задачи на нём НЕ исполняются:
    // ссылка на него падает в обычный откат (воркеры).
    if (found && found.enabled && (found.role === "workers" || found.role === "router")) {
      if (found.role !== "router") return found
      return routerHybrid(svc, found, workers)
    }
  }
  // Откат в обратную сторону: воркеры выключены, а ROUTER включён — работа
  // идёт на единственный включённый пул. Симметрия с подменой выключенного
  // ROUTER воркерами: тумблер направляет работу, а не роняет её, пока в
  // системе остаётся хоть один включённый пул. «Выключены оба» по-прежнему
  // возвращает выключенных воркеров с пустым членством — честный no_provider.
  if (workers.enabled === false) {
    const router = routerPool(svc)
    if (router && router.enabled) return routerHybrid(svc, router, workers)
  }
  return workers
}

/**
 * Гибрид пула ROUTER: СОСТАВ (endpoints) его собственный, а все настройки
 * ротации — из пула воркеров («настройки общие», см. resolvePool).
 */
function routerHybrid(svc: DelegateService, router: RotationPool, workers: RotationPool): RotationPool {
  return {
    ...workers,
    id: router.id,
    name: router.name,
    role: "router",
    enabled: true,
    isDefault: false,
    endpoints: router.endpoints,
    excludedEndpoints: router.excludedEndpoints,
  }
}

/**
 * Активен ли пул ROUTER для новой задачи. Требуется ВСЁ:
 *
 *  1. тумблер включён;
 *  2. в пуле есть хотя бы один эндпоинт (пустой ROUTER = прямой режим);
 *  3. хотя бы один эндпоинт РЕАЛЬНО пригоден сейчас — провайдер включён, ключ
 *     на месте, breaker закрыт, квота не исчерпана, модель отмечена галочкой.
 *
 * Третий пункт отделяет «в пуле есть модели» от «модели доступны»: суточная
 * квота или открытый breaker делают непустой пул непригодным, и в этом случае
 * задача обязана уйти на воркеров, а не упасть.
 *
 * Возвращает причину отказа для журнала задачи (в ответ заказчику не идёт).
 */
export function routerActivation(svc: DelegateService, req: DelegateRequest): { active: boolean; reason?: string } {
  // Закреплённый вызов оркестрации не подлежит: заказчик назвал конкретный
  // адрес и ждёт ответ именно оттуда. Так работает бенч — он замеряет пару
  // провайдер+модель, и подмена исполнителя обесценила бы замер. Вдобавок
  // закреплённой модели может не быть в пуле ROUTER, и тогда включённый
  // тумблер ронял бы такие вызовы отказом «нет провайдера».
  if (req.benchTicket === true || req.provider !== undefined || req.model !== undefined) {
    return { active: false, reason: "вызов закреплён за конкретным провайдером или моделью" }
  }
  const router = routerPool(svc)
  if (!router) return { active: false, reason: "пул ROUTER отсутствует" }
  if (!router.enabled) return { active: false }
  if (router.endpoints.length === 0) return { active: false, reason: "пул ROUTER пуст" }
  // Оркестратор раздаёт подзадачи пулу воркеров. Когда тот выключен
  // тумблером, раздавать некому: подзадачи вернулись бы в тот же ROUTER, к
  // той же модели. Поэтому запрос идёт напрямую в пул ROUTER без оркестрации
  // (resolvePool подменяет выключенных воркеров пулом ROUTER).
  if (workersPool(svc).enabled === false) {
    return { active: false, reason: "пул «LLM воркеры» выключен — запрос идёт напрямую в пул ROUTER без оркестрации" }
  }
  const candidate = selectProvider(svc, undefined, { request: req, poolId: router.id })
  if (!candidate) {
    return { active: false, reason: "в пуле ROUTER нет доступных моделей (ключ, квота или circuit breaker)" }
  }
  return { active: true }
}

/** Множество ключей `endpointRefKey` эндпоинтов пула (для фильтра членства). */
function poolMembershipSet(svc: DelegateService, pool: RotationPool): Set<string> {
  // Выключенный пул не даёт НИ ОДНОГО кандидата. Это единственная точка сборки
  // членства, поэтому запрет соблюдают сразу все потребители: авто-выбор
  // провайдера, аренда для Coding Agent и фоновые пробы. Иначе выключенный
  // пул продолжал бы исполнять задачи, то есть тумблер ничего не выключал.
  if (pool.enabled === false) return new Set()
  return new Set(pool.endpoints.map(endpointRefKey))
}

/** Реализация DelegateService.workerPoolEconomics (контракт описан у метода класса). */
export function workerPoolEconomics(svc: DelegateService): { usable: number; cheapestInputPer1M: number } | null {
  let usable = 0
  let cheapest = Number.POSITIVE_INFINITY
  for (const pool of svc.config.pools) {
    if (pool.role !== "workers" || pool.enabled === false) continue
    for (const endpoint of resolveEndpoints(svc, pool)) {
      if (!quotasPart.isAvailable(svc, endpoint.provider)) continue
      // c15 (аудит c14, C14-5): считаем только ЖИВЫЕ пары. В c14 мёртвый по
      // дневной квоте бесплатный ключ продолжал считаться «дешёвым воркером» и
      // сжимал бюджет роутера до 5k/4, хотя делегировать реально было некому.
      // (1) квотное/минутное удержание пары (heldUntilByDim/quotaHeldUntil);
      // (2) бейдж weak/dead — бенч признал пару нерабочей. Минутные удержания
      // (rpm/tpm) честны: секунды простоя не должны перестраивать бюджет.
      if (svc.poolRotator.isPairHeld(endpoint.ref.providerId, endpoint.ref.model, endpoint.ref.keyId)) continue
      const badge = svc.poolRotator.snapshot(endpoint.ref.providerId, endpoint.ref.model, endpoint.ref.keyId)?.badge
      if (badge === "weak" || badge === "dead") continue
      usable++
      // Цену берём через view конкретной пары провайдер×модель: у
      // resolvedPricing цена может жить в pricing самой модели.
      const view = buildProviderView(endpoint.provider, endpoint.model, endpoint.key)
      const price = view.freeTokens ? 0 : resolvedPricing(view).inputPer1M
      cheapest = Math.min(cheapest, price)
    }
  }
  return usable > 0 ? { usable, cheapestInputPer1M: cheapest } : null
}

/** Есть ли у провайдера хотя бы один пригодный эндпоинт в пуле (для авто-выбора). */
function providerInPool(svc: DelegateService, provider: LLMProvider, membership: Set<string>): boolean {
  const keys = usableKeys(provider)
  return enabledModels(provider).some((m) =>
    keys.some((k) => membership.has(endpointRefKey({ providerId: provider.id, model: m.id, keyId: k.id }))),
  )
}

/** Реализация DelegateService.getEndpointCatalog (контракт описан у метода класса). */
export function getEndpointCatalog(svc: DelegateService): EndpointCatalogEntry[] {
  const out: EndpointCatalogEntry[] = []
  for (const p of svc.config.providers) {
    const keyList: ProviderKey[] =
      p.keys.length > 0 ? p.keys : isLocalBaseUrl(p.baseUrl) ? [{ id: "local", apiKeyEnv: "", enabled: true }] : []
    for (const m of p.models) {
      const contextTokens = m.contextTokens && m.contextTokens > 0 ? m.contextTokens : p.capabilities.maxContextTokens
      for (const k of keyList) {
        out.push({
          providerId: p.id,
          providerLabel: p.label,
          providerEnabled: p.enabled,
          providerFreeTokens: p.freeTokens,
          model: m.id,
          modelLabel: m.label ?? m.id,
          modelEnabled: m.enabled,
          keyId: k.id,
          keyLabel: k.label ?? (k.id === "local" ? "local (без ключа)" : k.apiKeyEnv || k.id),
          keyPresent: k.id === "local" ? isLocalBaseUrl(p.baseUrl) : keyEntryPresent(p, k),
          contextTokens,
          // Эффективный vision модели (для дерева пула VISION): поле модели —
          // переопределение, иначе значение из capabilities провайдера.
          vision: m.vision ?? p.capabilities?.vision ?? "none",
        })
      }
    }
  }
  return out
}

/** Реализация DelegateService.listPoolsPublic (контракт описан у метода класса). */
export function listPoolsPublic(svc: DelegateService): RotationPoolPublic[] {
  return svc.config.pools.map((pool) => {
    const endpointStats = quotasPart.endpointStatsFor(svc, pool)
    const usableCount = endpointStats.filter(
      (e) => e.keyPresent && e.health !== "no-key" && e.breakerOpenUntil <= Date.now(),
    ).length
    const minContextTokens = endpointStats.length ? Math.min(...endpointStats.map((e) => e.contextTokens)) : 0
    return {
      ...pool,
      endpointCount: pool.endpoints.length,
      usableCount,
      minContextTokens,
      endpointStats,
    }
  })
}

/** Реализация DelegateService.updatePool (контракт описан у метода класса). */
export function updatePool(svc: DelegateService, id: string, patch: Record<string, unknown>): { ok: true; pool: RotationPoolPublic } | { ok: false; error: string } {
  const existing = svc.config.pools.find((p) => p.id === id)
  if (!existing) return { ok: false, error: `пул "${id}" не найден` }
  const warnings: string[] = []
  // Сливаем патч поверх текущей записи; id и isDefault фиксируем.
  const merged = normalizePool({ ...existing, ...patch, id, isDefault: existing.isDefault }, (m) => warnings.push(m))
  if (!merged) return { ok: false, error: warnings[0] ?? "невалидный патч пула" }
  merged.isDefault = existing.isDefault
  // Роль системная и патчем не меняется: пул воркеров не может стать роутером
  // и наоборот, иначе исполнение осталось бы вообще без исполнителей.
  merged.role = existing.role
  // Дефолт-пул: при явном изменении состава эндпоинтов фиксируем исключения —
  // все существующие сейчас эндпоинты, НЕ вошедшие в выбор, помечаются
  // excluded, чтобы нормализация не вернула их обратно. Появившиеся позже
  // новые эндпоинты в excluded не попадут и будут добавлены автоматически.
  if (existing.isDefault && Object.prototype.hasOwnProperty.call(patch, "endpoints")) {
    const selected = new Set(merged.endpoints.map(endpointRefKey))
    merged.excludedEndpoints = enumerateEndpoints(svc.config.providers, false).filter(
      (e) => !selected.has(endpointRefKey(e)),
    )
  }
  const pools = svc.config.pools.map((p) => (p.id === id ? merged : p))
  persistPools(svc, pools)
  const pub = listPoolsPublic(svc).find((p) => p.id === id)!
  return { ok: true, pool: pub }
}

/** Пересобирает и персистит пулы через normalizePools (инварианты §5.9). */
function persistPools(svc: DelegateService, pools: RotationPool[]): void {
  const normalized = normalizePools(pools, svc.config.providers, (m) => svc.host.logger.warn(m))
  svc.persist({ ...svc.config, pools: normalized })
}

/** Ключ класса задачи = отсортированный whitelist инструментов (как в recordMetrics). */
export function classKeyOf(svc: DelegateService, req: DelegateRequest): string {
  return [...(req.tools ?? [])].sort().join(",") || "(no-tools)"
}

/** Штраф vision-совместимости для image-critical сортировки: full=0, weak=1, none=2. */
function visionPenalty(svc: DelegateService, p: LLMProvider): number {
  return p.capabilities.vision === "full" ? 0 : p.capabilities.vision === "weak" ? 1 : 2
}

/**
 * Нужна ли предполётная проба провайдера перед взятием задачи в работу
 * (§пробы preflight). Условие: галочка включена И последний замер/использование
 * старше порога актуальности. Свежий замер (в т.ч. только что сделанный фоновой
 * пробой или рабочей задачей) — пробу пропускаем, RPD не тратим.
 */
export function preflightNeeded(svc: DelegateService, provider: LLMProvider): boolean {
  const probes = provider.probes
  if (!probes?.preflightEnabled) return false
  const freshnessMs = Math.max(1, provider.probes.preflightFreshnessMinutes) * 60_000
  const lastAt = svc.poolRotator.providerLastActivityAt(provider.id)
  return Date.now() - lastAt > freshnessMs
}

/**
 * Выбор провайдера (§B.2.2/§B.2.3). Явный `requested` — без сортировки (не
 * подменяем молча). Иначе фильтруем доступных (за вычетом `task.excludedProviders`)
 * и сортируем стабильно: freeTokens → success rate → цена → vision-штраф
 * (для image-critical) → порядок в конфиге.
 */
export function selectProvider(svc: DelegateService, requested?: string, ctx?: SelectContext): LLMProvider | null {
  if (requested) {
    const p = svc.config.providers.find((x) => x.id === requested)
    if (p && quotasPart.isAvailable(svc, p)) return p
    // Явно запрошенный, но недоступный провайдер — не подменяем молча.
    return p && p.enabled && isKeyPresent(p) ? p : null
  }
  const excluded = new Set(ctx?.excludedProviders ?? [])
  // Членство в пуле (§5): в авто-выборе участвуют только провайдеры с хотя бы
  // одним пригодным эндпоинтом пула задачи.
  const poolId = ctx?.poolId ?? ctx?.request.pool ?? null
  const pool = resolvePool(svc, poolId)
  const membership = poolMembershipSet(svc, pool)
  const allInPool = svc.config.providers.filter(
    (p) => quotasPart.isAvailable(svc, p) && !excluded.has(p.id) && providerInPool(svc, p, membership),
  )
  // Мягкое избегание эндпоинта раздающего (avoidEndpoint) на уровне
  // ПРОВАЙДЕРА: провайдер, у которого в пуле не осталось ничего, кроме модели
  // раздающего, уступает соседям. Без этого выбор провайдера мог указать на
  // него, а модельный фильтр внутри уже не имел бы куда отступать — и
  // подзадача исполнялась бы на той же модели, которая её раздала. Пин
  // модели/провайдера сюда не доходит (ветка requested выше), а при пустом
  // остатке фильтр отступает: последний живой провайдер лучше отказа.
  const avoid = ctx?.request.avoidEndpoint
  const preferredProviders = avoid
    ? allInPool.filter(
        (p) =>
          p.id !== avoid.providerId ||
          resolveEndpoints(svc, pool, p).some((e) => e.model.id !== avoid.model),
      )
    : allInPool
  const candidates = preferredProviders.length > 0 ? preferredProviders : allInPool
  if (candidates.length === 0) return null

  // Кросс-провайдерная ротация (§2): для скоростных стратегий провайдеров
  // упорядочивает score лучшего эндпоинта КАЖДОГО провайдера, посчитанный
  // единым PoolRotator по всем эндпоинтам пула (adaptive-speed сравнивает
  // эндпоинты РАЗНЫХ провайдеров между собой). Экономика (free/цена/vision)
  // остаётся тай-брейком при близких score. Для failover/round-robin порядок
  // определяет только экономика — как раньше.
  const speedStrategy =
    pool.strategy === "adaptive-speed" || pool.strategy === "fastest-tokens" || pool.strategy === "least-latency"
  const ranking = speedStrategy
    ? svc.poolRotator.providerRanking(resolveEndpoints(svc, pool), {
        strategy: pool.strategy,
        exploreRatio: pool.exploreRatio,
        warmupSuccesses: pool.warmupSuccesses,
        // 2.1: ранжирование провайдеров учитывает тот же режим бюджета, иначе
        // провайдер, уже обогнавший целевой темп окна, попадал бы в ranking и
        // выигрывал выбор, а select() внутри него тут же возвращал null.
        budgetMode: pool.budgetMode,
      })
    : null
  const SCORE_TIE_EPS = 0.02 // близкие score считаем равными — решает экономика

  const imageCritical = ctx?.request.imageCritical === true
  const classKey = ctx ? classKeyOf(svc, ctx.request) : "(no-tools)"

  // §2/Н4: «не останавливаться, пока жив хоть один API». Провайдер, у которого
  // ВСЕ эндпоинты сейчас недоступны (квотное удержание, открытый breaker,
  // предиктивный блок, steady-пейсинг), обязан уступить полностью свободному
  // соседу. Раньше сортировка этого не учитывала: победитель по score/цене
  // возвращался наверх, `select()` внутри него отдавал null — и задача уходило
  // в hold_wait (или падала no_provider) при живом провайдере в том же пуле.
  //
  // Проверка чистая (не двигает round-robin и не помечает trial) и считает
  // вместимость контекста теми же опциями, что и последующий select().
  const usableOpts: PoolSelectOptions = {
    strategy: pool.strategy,
    exploreRatio: pool.exploreRatio,
    warmupSuccesses: pool.warmupSuccesses,
    neededPromptTokens:
      ctx?.historyTokens !== undefined
        ? ctx.historyTokens
        : ctx?.historyChars !== undefined
        ? charsToTokens(ctx.historyChars)
        : ctx
          ? requestTokens(svc, ctx.request) + (ctx.toolResultTokens ?? charsToTokens(ctx.toolResultChars ?? 0))
          : undefined,
    scoreWeights: pool.scoreWeights,
    budgetMode: pool.budgetMode,
  }

  const scored = candidates.map((p, idx) => ({
    p,
    idx,
    free: p.freeTokens,
    successRate: svc.classStats.successRate(p.id, classKey),
    price: p.freeTokens ? 0 : p.pricing.inputPer1M + p.pricing.outputPer1M,
    visionPenalty: visionPenalty(svc, p),
    score: ranking?.get(p.id) ?? Number.NEGATIVE_INFINITY, // +Infinity — не откалиброван (вперёд)
    usableNow: svc.poolRotator.hasUsable(resolveEndpoints(svc, pool, p), usableOpts),
  }))
  scored.sort((a, b) => {
    // 0) НЕПРЕРЫВНОСТЬ: провайдер с пригодным прямо сейчас эндпоинтом строго
    // вперёд. Это главнее скорости и цены — «медленный, но работающий» лучше
    // «быстрого, но заблокированного квотой». Если свободных нет ни у кого,
    // критерий нейтрален и порядок определяют прежние правила (задача уйдёт в
    // hold_wait по лестнице деградации).
    if (a.usableNow !== b.usableNow) return a.usableNow ? -1 : 1
    // 0) скорость эндпоинта (только для скоростных стратегий): неоткалиброванный
    // (score = +Infinity) идёт первым для докалибровки, иначе больший score вперёд.
    if (ranking && a.score !== b.score) {
      if (a.score === Number.POSITIVE_INFINITY) return -1
      if (b.score === Number.POSITIVE_INFINITY) return 1
      if (Math.abs(a.score - b.score) > SCORE_TIE_EPS) return b.score - a.score
    }
    if (a.free !== b.free) return a.free ? -1 : 1 // 1) freeTokens первыми
    if (a.successRate !== b.successRate) return b.successRate - a.successRate // 2) success rate ↓
    if (a.price !== b.price) return a.price - b.price // 3) цена ↑
    if (imageCritical && a.visionPenalty !== b.visionPenalty) return a.visionPenalty - b.visionPenalty // 4) vision-штраф
    return a.idx - b.idx // 5) порядок в конфиге
  })
  return scored[0].p
}
