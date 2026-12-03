/**
 * ARCH7 7.8: эскалация DelegateService — ротация пары внутри провайдера, отказ эндпоинта,
 * журнал переключений, hold-wait и переназначение задач, повторы 429/5xx с бэкоффом,
 * переход на модель с большим контекстом и перебор (brute). Сервис — первый аргумент.
 */
import type { DelegateResponse, DelegateTask, EndpointRef, LLMProvider, ProviderHealth, StepResult, SwitchEntry, SwitchReason } from "./types"
import { buildProviderView, DEFAULT_MAX_HOLD_WAIT_TOTAL_MS } from "./providers-config"
import { createWorkerClient, ProviderError } from "./llm-client"
// S13 (контракт 7.8): endpointStateKey — значение, а части делятся только type-import'ами
// между собой; тянем его из нейтрального rotation-model.ts, а не из фасада ./rotation.
import { endpointStateKey } from "./rotation-model"
import type { ResolvedEndpoint } from "./rotation-model"
import { WorkerSession, type WorkerAttempt } from "./worker"
import { ContextOverflowError } from "../agent/core/context-engine-worker"
import { RETRY_429_MAX, BACKOFF_BASE_MS, BACKOFF_CAP_MS, BACKOFF_JITTER, RETRY_5XX_MAX, RETRY_5XX_ROTATE_MAX, RETRY_CONTEXT_MAX, RETRY_5XX_DELAY_MS, BRUTE_MAX_ATTEMPTS, SWITCH_JOURNAL_CAP } from "./service-shared"
import type { DelegateService } from "./service"
import * as poolPart from "./service-pool"
import * as quotasPart from "./service-quotas"
import * as outcomePart from "./service-outcome"

/**
 * Единая точка фиксации провала эндпоинта (§4.1): обновляет статистику ротатора
 * и пишет в БД событие task ok=0, а при открытии circuit breaker — событие
 * breaker (detail='open' либо 'half-open-fail').
 */
/**
 * Д39: переводит задачу на ДРУГОЙ эндпоинт того же провайдера (ротация пары
 * ключ×модель) и перенастраивает сессию под новое окно/резерв ответа. Вынесено
 * из 429-ветки, чтобы 5xx/таймаут шли тем же отлаженным путём, а не дублировали
 * логику. Возвращает false, если замены нет (тогда вызывающий решает: ждать,
 * повторять на той же паре или отдавать failover).
 *
 * ВАЖНО: клеймить неудачу через failEndpoint должен ВЫЗЫВАЮЩИЙ — только он знает
 * health ("rate-limited" против "error") и заголовки лимитов.
 */
function rotatePairWithinProvider(
  svc: DelegateService,
  task: DelegateTask,
  session: WorkerSession,
  pair: ResolvedEndpoint,
  switchReason: SwitchReason,
  note: string,
  /**
   * Модель, которой лучше избегать: при empty-response дефектна МОДЕЛЬ, а не
   * ключ, и ротация «та же модель, другой ключ» дала бы ту же пустоту. Если
   * других моделей у провайдера нет — берём что есть (лучше повтор, чем отказ).
   */
  avoidModelId?: string,
): boolean {
  // Провайдер — ФАКТИЧЕСКИЙ (pair.provider): лестница К2 могла увести пару на
  // другого провайдера, и тогда task.provider устарел, а кандидаты считались бы
  // по чужому провайдеру.
  const active = pair.provider
  const pool = poolPart.resolvePool(svc, task.poolId)
  const candidates = poolPart.resolveEndpoints(svc, pool, active, task.request.model)
  const preferred = avoidModelId ? candidates.filter((c) => c.model.id !== avoidModelId) : candidates
  const next =
    (preferred.length > 0 ? svc.poolRotator.select(pool.id, preferred, poolPart.poolSelectOptions(svc, pool, task)) : null) ??
    svc.poolRotator.select(pool.id, candidates, poolPart.poolSelectOptions(svc, pool, task))
  if (!next || (next.model.id === pair.model.id && next.key.id === pair.key.id)) return false
  recordSwitch(svc, 
    task,
    switchReason,
    { providerId: active.id, model: pair.model.id, keyId: pair.key.id },
    { providerId: active.id, model: next.model.id, keyId: next.key.id },
    note,
  )
  pair.model = next.model
  pair.key = next.key
  // К4: у новой пары ДРУГОЕ контекстное окно и другой резерв на ответ. Без их
  // прокидывания пороги лестницы остались бы от прежней модели: ротация 128k → 8k
  // не запускала бы пре-флайт (гарантия context-400), а 8k → 1M сжимала бы впустую.
  pair.contextTokens = next.contextTokens
  pair.maxOutputTokens = next.maxOutputTokens
  const nextView = buildProviderView(active, next.model, next.key)
  // Д45: в запрос уходит потолок, урезанный по живым выученным лимитам ключа.
  session.setClient(
    quotasPart.throttledClient(svc, nextView, createWorkerClient(nextView)),
    next.contextTokens,
    svc.poolRotator.effectiveMaxOutFor(
      active.id,
      next.model.id,
      next.maxOutputTokens,
      0,
      next.contextTokens,
      next.key.id,
    ),
    // Д74: новая пара — новые лимиты, поэтому резолвер брони переносим вместе
    // с клиентом (иначе считали бы по лимитам покинутого эндпоинта).
    (promptTokens: number) =>
      svc.poolRotator.effectiveMaxOutFor(
        active.id,
        next.model.id,
        next.maxOutputTokens,
        promptTokens,
        next.contextTokens,
        // Д75: ключ известен — бронь считается от ОСТАТКА его окон.
        next.key.id,
      ),
  )
  task.model = next.model.id
  task.keyId = next.key.id
  return true
}

export function failEndpoint(
  svc: DelegateService,
  task: DelegateTask,
  providerId: string,
  model: string,
  keyId: string,
  health: ProviderHealth,
  detail: string,
  retryAfterMs?: number | null,
  /** Лимиты из заголовков x-ratelimit-* ответа-ошибки (§2.5 п.3), если провайдер их отдал. */
  rateLimits?: import("./llm-client").ProviderError["rateLimits"],
): import("./rotation").FailureOutcome {
  // §2.5 п.2/п.3: заголовки ответа-ошибки авторитетны — пишем лимиты в профиль
  // пары (source="headers", приоритет над обучением по 429) и синхронизируем
  // потребление ключа ДО фиксации провала, чтобы размерность 429 выбралась по ним.
  if (rateLimits) {
    svc.poolRotator.applyRateLimitHeaders(providerId, model, keyId, rateLimits)
  }
  const outcome = svc.poolRotator.recordFailure(providerId, model, keyId, health, detail, retryAfterMs, rateLimits)
  const ref: EndpointRef = { providerId, model, keyId }
  persistTaskEvent(svc, task, ref, false, detail)
  if (outcome.breakerOpened) {
    svc.persistence.recordEvent({
      kind: "breaker",
      poolId: task.poolId,
      taskId: task.id,
      stateKey: endpointStateKey(providerId, model, keyId),
      providerId,
      model,
      keyId,
      reason: health,
      detail: outcome.wasHalfOpen ? "half-open-fail" : "open",
    })
  }
  // Событие quota (§4.4): пишем при НОВОМ квотном/минутном удержании, с
  // указанием пойманной размерности (TZ-quota §4.2).
  if (outcome.quotaHeld || outcome.rateHeld || outcome.busyHeld) {
    svc.persistence.recordEvent({
      kind: "quota",
      poolId: task.poolId,
      taskId: task.id,
      stateKey: endpointStateKey(providerId, model, keyId),
      providerId,
      model,
      keyId,
      // P5: provider-busy (429 service overload) — отдельный reason, не путать с
      // обычным rate/quota (это не лимит аккаунта, см. REPORT-TZ-ARCH7-ROTATION-P2-P5-P6.md).
      reason: outcome.busyHeld ? "provider-busy" : outcome.rateHeld ? "rate" : "quota",
      detail: outcome.quotaDim && outcome.quotaDim !== "unknown" ? `dim=${outcome.quotaDim}` : detail,
    })
  }
  return outcome
}

/** Текущий эндпоинт задачи (провайдер×модель×ключ) или null, если ещё не выбран. */
export function taskEndpoint(svc: DelegateService, task: DelegateTask): EndpointRef | null {
  if (!task.provider || !task.model || !task.keyId) return null
  return { providerId: task.provider, model: task.model, keyId: task.keyId }
}

// -------------------------------------------------------------------------
// Журнал свитчей + ряд TPS (§3.3/§6.3) — вкладка Статистика
// -------------------------------------------------------------------------

/**
 * Фиксирует смену эндпоинта задачи в кольцевом журнале свитчей (§3.3).
 * `from` = null для первичного выбора (reason "initial"). Ничего не пишет,
 * если эндпоинт фактически не изменился (from === to).
 *
 * Смена МОДЕЛИ (не только ключа) середины задачи логируется как событие
 * `model-switch` (§3.3) — для отладки деградаций качества; исходная причина
 * (rate-limit / context-overflow / explore / …) сохраняется в `cause`.
 */
export function recordSwitch(svc: DelegateService, task: DelegateTask, reason: SwitchReason, from: EndpointRef | null, to: EndpointRef, detail: string): void {
  if (from && from.providerId === to.providerId && from.model === to.model && from.keyId === to.keyId) return
  const modelChanged = from !== null && from.model !== to.model
  const entry: SwitchEntry =
    modelChanged && reason !== "initial"
      ? {
          at: Date.now(),
          taskId: task.id,
          poolId: task.poolId,
          reason: "model-switch",
          cause: reason,
          detail: `смена модели «${from.model}» → «${to.model}»: ${detail}`,
          from,
          to,
        }
      : { at: Date.now(), taskId: task.id, poolId: task.poolId, reason, detail, from, to }
  svc.switchJournal.push(entry)
  if (svc.switchJournal.length > SWITCH_JOURNAL_CAP) {
    svc.switchJournal.splice(0, svc.switchJournal.length - SWITCH_JOURNAL_CAP)
  }
  // Персистентный журнал (§4.1): источник правды глубже SWITCH_JOURNAL_CAP.
  // extra={from,to} — только идентификаторы, без секретов/промптов.
  svc.persistence.recordEvent({
    kind: "switch",
    at: entry.at,
    poolId: entry.poolId,
    taskId: entry.taskId,
    stateKey: endpointStateKey(to.providerId, to.model, to.keyId),
    providerId: to.providerId,
    model: to.model,
    keyId: to.keyId,
    reason: entry.reason,
    cause: entry.cause ?? null,
    detail: entry.detail,
    extra: { from: entry.from, to: entry.to },
  })
}

/** Реализация DelegateService.persistTaskEvent (контракт описан у метода класса). */
export function persistTaskEvent(svc: DelegateService, task: DelegateTask, ref: EndpointRef, ok: boolean, detail?: string): void {
  svc.persistence.recordEvent({
    kind: "task",
    poolId: task.poolId,
    taskId: task.id,
    stateKey: endpointStateKey(ref.providerId, ref.model, ref.keyId),
    providerId: ref.providerId,
    model: ref.model,
    keyId: ref.keyId,
    ok,
    ttftMs: task.workerTtftMs ?? 0,
    genMs: task.workerGenMs ?? 0,
    tokensIn: task.workerTokensIn ?? 0,
    tokensOut: task.workerTokensOut ?? 0,
    detail: detail ?? null,
  })
}

/**
 * Н4: возвращает задачу в очередь с отложенным стартом, пока ближайший
 * удержанный эндпоинт не освободится. Пишет событие `hold_wait` в журнал и лог
 * задачи, ставит `scheduledAt` (планировщик пропускает задачу до него) и заводит
 * таймер пробуждения. Авто-выбранного провайдера освобождаем — на пробуждении
 * планировщик заново выберет лучший из освободившихся (чередование сохраняется).
 */
export function holdWaitRequeue(
  svc: DelegateService,
  task: DelegateTask,
  provider: LLMProvider,
  earliest: number,
  now: number,
  maxWaitMs: number,
): void {
  const jitter = Math.floor(Math.random() * 2_000)
  const at = Math.max(now, earliest) + jitter
  const waitS = Math.max(1, Math.round((at - now) / 1000))
  // Д38: копим СУММАРНОЕ ожидание. `maxHoldWaitMs` ограничивает ОДИН шаг, поэтому
  // шаги складывались без предела: замер по журналу — dt_e89f7d4f набрала 23 шага
  // по ~63 с (656 с) и умерла рестартом, dt_a6b79c07 — 9 шагов и «квота исчерпана».
  const waited = (task.holdWaitedMs ?? 0) + Math.max(0, at - now)
  task.holdWaitedMs = waited
  const totalCap = Math.max(maxWaitMs, DEFAULT_MAX_HOLD_WAIT_TOTAL_MS)
  // Эндпоинт, на котором задача стояла: и в событие, и в текст отказа. Без модели
  // в журнале оставалось «groq/null», и было не видно, ЧТО именно держит задачу.
  const heldModel = task.model
  const heldEndpoint = heldModel ? `${provider.id}/${heldModel}` : provider.id
  if (waited > totalCap) {
    svc.persistence.recordEvent({
      kind: "hold_wait",
      taskId: task.id,
      poolId: task.poolId,
      providerId: provider.id,
      model: heldModel,
      reason: "hold_wait_deadline",
      detail: `дедлайн ожидания: суммарно ${Math.round(waited / 1000)}s > ${Math.round(totalCap / 1000)}s`,
    })
    outcomePart.finish(svc, 
      task,
      "failed",
      "no_provider",
      `Лимиты провайдера "${provider.id}" не освободились за ${Math.round(waited / 1000)}s ` +
        `(дедлайн ${Math.round(totalCap / 1000)}s). Последний эндпоинт: ${heldEndpoint}. ` +
        `Оценка освобождения была ~${waitS}s, но ожидание не сходилось.`,
    )
    return
  }
  task.status = "queued"
  task.startedAt = null
  task.attempt = 0
  task.scheduledAt = at
  if (task.requestedProvider == null) task.provider = null
  // Д38: снимаем sticky-привязку к УДЕРЖАННОМУ эндпоинту. `pool.sticky` включён по
  // умолчанию, и `stickyTo` указывал на ту же модель, которая задачу и держит,
  // поэтому задача с явно запрошенным провайдером возвращалась на неё же и не
  // пробовала соседние модели того же провайдера: у groq рядом были годные
  // llama-3.3-70b-versatile и qwen3.6-27b, куда запрос на ~18000 токенов прошёл
  // бы (compound-mini не в счёт: supportsTools=false). Провайдера при этом не
  // подменяем — контракт `requestedProvider` сохранён, меняется только модель.
  task.model = null
  task.log.push({
    role: "system",
    text: `hold_wait: ${heldEndpoint} удержан лимитом, ожидание освобождения (~${waitS}s, суммарно ${Math.round(waited / 1000)}s из ${Math.round(totalCap / 1000)}s)`,
    at: now,
  })
  if (task.log.length > 200) task.log.splice(0, task.log.length - 200)
  svc.persistence.recordEvent({
    kind: "hold_wait",
    taskId: task.id,
    poolId: task.poolId,
    providerId: provider.id,
    model: heldModel,
    reason: "hold_wait",
    detail: `ожидание освобождения лимита ~${waitS}s (суммарно ${Math.round(waited / 1000)}s из ${Math.round(totalCap / 1000)}s)`,
  })
  svc.store.touch(task.id)
  wakeAt(svc, at)
}

/**
 * Будит планировщик в указанный момент. `unref` обязателен: таймер ожидания не
 * имеет права держать процесс живым, иначе хаб не завершался бы, пока в очереди
 * есть отложенная задача.
 */
export function wakeAt(svc: DelegateService, at: number): void {
  const timer = setTimeout(() => svc.scheduleSoon(), Math.max(0, at - Date.now()))
  timer.unref?.()
}

/** Пишет запись переназначения в лог задачи в едином формате (§B.2.5/§I.4). */
export function logReassign(svc: DelegateService, task: DelegateTask, from: string | null, to: string | null, reason: string): void {
  task.log.push({
    role: "system",
    text: `reassigned: ${from ?? "—"} → ${to ?? "(пул)"} (причина: ${reason})`,
    at: Date.now(),
  })
  if (task.log.length > 200) task.log.splice(0, task.log.length - 200)
  svc.store.touch(task.id)
}

/**
 * Переназначение задач упавшего/удалённого/выключенного провайдера (§B.2.5).
 * `queued` — возвращаются в общий пул (кроме явно запросивших этого провайдера:
 * их переназначить нельзя, они упадёт no_provider на schedule()). `running`
 * прерываются и переназначаются с чистым контекстом ТОЛЬКО при `abortRunning`
 * (delete/breaker); при disable — довершаются (§2.2). После — schedule().
 */
export function reassignTasksFrom(svc: DelegateService, providerId: string, reason: string, opts: { abortRunning: boolean }): void {
  let touched = false
  for (const task of svc.store.list()) {
    if (task.provider !== providerId) continue
    if (task.requestedProvider === providerId) continue // явный выбор — не подменяем молча
    if (task.status === "queued") {
      logReassign(svc, task, providerId, null, reason)
      svc.pendingSwitch.set(task.id, { reason: "reassign", detail: `переназначение (${reason})`, from: taskEndpoint(svc, task) })
      task.provider = null
      touched = true
    } else if (task.status === "running" && opts.abortRunning) {
      svc.reassigning.add(task.id)
      logReassign(svc, task, providerId, null, reason)
      svc.pendingSwitch.set(task.id, { reason: "reassign", detail: `переназначение (${reason})`, from: taskEndpoint(svc, task) })
      task.provider = null
      svc.store.touch(task.id)
      svc.running.get(task.id)?.abort(new Error("reassign"))
      touched = true
    }
  }
  if (touched) svc.scheduleSoon()
}

/** Экспоненциальный backoff с джиттером для 429 (§A.2.1). attempt: 0-based. */
function backoffDelay(svc: DelegateService, attempt: number): number {
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt)
  const jitter = base * BACKOFF_JITTER * (Math.random() * 2 - 1)
  return Math.round(Math.max(0, base + jitter))
}

// -------------------------------------------------------------------------
// исполнение одной задачи: провайдеры (failover) → попытки → верификация
// -------------------------------------------------------------------------

/** Прерываемая пауза (backoff/rpm). Разрешается досрочно при abort сигнала. */
function interruptibleSleep(svc: DelegateService, ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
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

/**
 * Один прогон session.run() с обработкой ProviderError по матрице §A.2.1:
 *  - 429: сперва ротация пар (первая линия), затем backoff (вторая), до RETRY_429_MAX;
 *  - 5xx/сеть: RETRY_5XX_MAX повтор(ов) на 1с, затем сигнал "failover";
 *  - context-overflow (400 провайдера или пре-флайт К5): сжатие → повтор →
 *    свитч окна; исчерпано — `{ contextOverflow }` (задача падает с понятной
 *    диагностикой, а не «внутренней ошибкой»);
 *  - прочие 4xx: проброс (провал без повтора).
 * Все ретраи НЕ расходуют budget.maxRetries.
 */
export async function runAttemptWithProviderRetries(
  svc: DelegateService,
  session: WorkerSession,
  task: DelegateTask,
  provider: LLMProvider,
  pair: ResolvedEndpoint,
  view: LLMProvider,
  signal: AbortSignal,
): Promise<
  WorkerAttempt | "failover" | "failover-tools" | { quotaFailover: ProviderError } | { contextOverflow: string }
> {
  let retries429 = 0
  let retries5xx = 0
  /** Д39: сколько раз на 5xx/таймауте сменили эндпоинт внутри провайдера. */
  let rotations5xx = 0
  // К2: счётчик попыток восстановления после context-400.
  let retriesCtx = 0
  for (;;) {
    try {
      return await outcomePart.runSessionInPanelContext(svc, task, session)
    } catch (err) {
      if (signal.aborted) throw err
      // К5 → К2(б): пре-флайт бросил внутренний ContextOverflowError ДО
      // HTTP-запроса — лестница К1 уже отработала (или выключена), сжимать
      // больше нечего. Это НЕ «внутренняя ошибка»: задача обязана переехать на
      // эндпоинт с подходящим окном, а провалиться — только если такого нет.
      if (err instanceof ContextOverflowError) {
        if (retriesCtx >= RETRY_CONTEXT_MAX) return { contextOverflow: err.message }
        retriesCtx++
        outcomePart.syncSessionState(svc, task, session)
        const pool = poolPart.resolvePool(svc, task.poolId)
        // Окно должно быть СТРОГО больше текущего: равное провалит пре-флайт
        // тем же расчётом. Приоритет — кандидатам, куда `neededTokens` реально
        // влезают, иначе любое бóльшее (лестницы повторится уже на нём).
        const switched = await switchToLargerContext(svc, 
          task,
          session,
          // «Откуда» — фактический провайдер пары, а не тот, с которого задача
          // стартовала: свитч окна мог уже увести её на другого провайдера.
          pair.provider,
          pair,
          err.message,
          err.neededTokens,
        )
        if (switched) continue
        const maxWindow = Math.max(0, ...poolPart.resolveEndpoints(svc, pool).map((e) => e.contextTokens))
        return {
          contextOverflow:
            `Контекст не вмещается: требуется ~${err.neededTokens} токенов, ` +
            `максимальное окно в пуле «${pool.name}» — ${maxWindow}.`,
        }
      }
      if (!(err instanceof ProviderError)) throw err
      const status = err.status
      if (status === 429) {
        if (retries429 >= RETRY_429_MAX) throw err
        retries429++
        // Первая линия обороны — ротация эндпоинта пула внутри провайдера (§A.2.2).
        // §2.5: заголовки ответа-429 (если есть) → авторитетны лимиты профиля.
        // Провайдер — ФАКТИЧЕСКИЙ (pair.provider): лестница К2 могла увести пару
        // на другого провайдера, и тогда `provider` устарел — клейм 429 и набор
        // кандидатов для ротации считались бы по чужому провайдеру.
        const active = pair.provider
        failEndpoint(svc, task, active.id, pair.model.id, pair.key.id, "rate-limited", err.message.slice(0, 200), err.retryAfterMs, err.rateLimits)
        const prevModel = pair.model.id
        if (rotatePairWithinProvider(svc, task, session, pair, "rate-limit", `429 на «${prevModel}»: ротация пары ключ×модель`)) {
          outcomePart.pushTaskLog(svc, task, `provider_retry: 429, ротация пары, попытка ${retries429}/${RETRY_429_MAX}`)
          continue
        }
        // Пар нет. КВОТНЫЙ 429 (дневной/недельный лимит, Retry-After часами)
        // ждать здесь нельзя: `Retry-After: 21600` усыплял бы задачу на 6 часов
        // внутри воркера — и так RETRY_429_MAX раз — при живом провайдере в том
        // же пуле. Это прямое нарушение «не останавливаться, пока жив хоть один
        // API». Отдаём failover: верхний уровень исключит провайдера и
        // переназначит задачу, а клейм на эндпоинт уже проставлен failEndpoint
        // выше, так что лимит учтён и провайдер не будет опрошен повторно.
        if (quotasPart.isQuota429(svc, err)) {
          outcomePart.pushTaskLog(svc, task, `provider_retry: квотный 429 — смена провайдера без ожидания (${Math.round((err.retryAfterMs ?? 0) / 1000)}с удержания)`)
          return { quotaFailover: err }
        }
        // Минутный rate-limit — ждём: окно короткое, эндпоинт скоро освободится.
        const delay = err.retryAfterMs ?? backoffDelay(svc, retries429 - 1)
        outcomePart.pushTaskLog(svc, task, `provider_retry: 429, попытка ${retries429}/${RETRY_429_MAX}, ожидание ${delay} мс`)
        await interruptibleSleep(svc, delay, signal)
        if (signal.aborted) throw err
        continue
      }
      if (status === 0 || status >= 500) {
        // Д39: ПЕРВАЯ линия обороны — другой эндпоинт того же провайдера, как уже
        // делается для 429. Прежде здесь был только повтор на той же паре, и один
        // сбойный/медленный эндпоинт валил задачу целиком: при явно запрошенном
        // провайдере уйти на другого нельзя, а сменить модель внутри провайдера
        // код не умел — хотя рядом стояли живые модели и бюджет не был исчерпан.
        if (rotations5xx < RETRY_5XX_ROTATE_MAX) {
          const active = pair.provider
          const prevModel = pair.model.id
          failEndpoint(svc, task, active.id, prevModel, pair.key.id, "error", err.message.slice(0, 200))
          if (
            rotatePairWithinProvider(svc, 
              task,
              session,
              pair,
              "failover-5xx",
              `${status || "сеть"} на «${prevModel}»: ротация пары внутри провайдера`,
              // Пустые ответы — дефект модели: «тот же model, другой ключ»
              // ответил бы той же пустотой, поэтому просим ДРУГУЮ модель.
              err.kind === "empty-response" ? prevModel : undefined,
            )
          ) {
            rotations5xx++
            outcomePart.pushTaskLog(svc, 
              task,
              `provider_retry: ${status || "network"}, ротация пары, смена ${rotations5xx}/${RETRY_5XX_ROTATE_MAX}`,
            )
            continue
          }
        }
        if (retries5xx >= RETRY_5XX_MAX) {
          // повтор исчерпан — сигнал верхнему уровню о смене провайдера.
          void view
          return "failover"
        }
        retries5xx++
        outcomePart.pushTaskLog(svc, task, `provider_retry: ${status || "network"}, попытка ${retries5xx}/${RETRY_5XX_MAX}, ожидание ${RETRY_5XX_DELAY_MS} мс`)
        await interruptibleSleep(svc, RETRY_5XX_DELAY_MS, signal)
        if (signal.aborted) throw err
        continue
      }
      // К2 шаг 2: 400 «промпт не влез в окно» — НЕ провал. Прежде эта ошибка
      // падала в ветку «прочие 4xx» ниже и убивала задачу без единой попытки
      // восстановления. Лестница: сжать → повторить здесь же → свитч на
      // СТРОГО бóльшее окно → только потом провал.
      if (err.kind === "context-overflow") {
        // Д76 (ступень 0, ДО сжатия): провайдер назвал ИСТИННОЕ окно, и оно
        // меньше паспортного — значит промпт тут ни при чём, врал паспорт.
        // Оба обычных лечения при этом вредны: сжимать нечего (переполнял сам
        // max_tokens, посчитанный от завышенного окна), а свитч на СТРОГО
        // бóльшее окно уводит в противоположную сторону — туда, где паспорт
        // завышен ещё сильнее. Правильное лечение — исправить потолок и
        // повторить здесь же, попутно выучив предел навсегда.
        const revealed = err.contextLimitTokens
        if (revealed !== null && revealed < pair.contextTokens && retriesCtx < RETRY_CONTEXT_MAX) {
          const declaredWindow = pair.contextTokens
          const updated = quotasPart.markModelContextLimit(svc, pair.provider.id, pair.model.id, revealed)
          if (updated) {
            retriesCtx++
            quotasPart.applyLearnedWindow(svc, session, pair, updated)
            outcomePart.syncSessionState(svc, task, session)
            outcomePart.pushTaskLog(svc, 
              task,
              `context_overflow: эндпоинт назвал реальное окно ${revealed} вместо паспортных ` +
                `${declaredWindow} — потолок исправлен и выучен, повтор ${retriesCtx}/${RETRY_CONTEXT_MAX} ` +
                `на том же эндпоинте`,
            )
            continue
          }
        }
        if (retriesCtx >= RETRY_CONTEXT_MAX) {
          return { contextOverflow: `Контекст не вмещается в окно эндпоинта: ${err.message.slice(0, 200)}` }
        }
        retriesCtx++
        // (а) Сжать историю и повторить на том же эндпоинте — дешевле свитча
        // (сохраняется прогретый эндпоинт и прогресс задачи).
        const compressed = await session.compressForOverflow()
        outcomePart.syncSessionState(svc, task, session)
        if (compressed) {
          outcomePart.pushTaskLog(svc, 
            task,
            `context_overflow: 400 от провайдера, история сжата, попытка ${retriesCtx}/${RETRY_CONTEXT_MAX}`,
          )
          continue
        }
        // (б) Сжимать больше нечего — свитч на эндпоинт со СТРОГО бóльшим
        // окном. Требование «строго больше» обязательно: переезд на равное
        // окно повторит ту же ошибку, и лестница закрутится впустую.
        const switched = await switchToLargerContext(svc, task, session, pair.provider, pair, err.message)
        if (switched) continue
        // Бóльшего окна в пуле нет — честный провал с понятной причиной
        // (`no_provider` + диагностика), а не «внутренняя ошибка» 400.
        const maxWindow = Math.max(0, ...poolPart.resolveEndpoints(svc, poolPart.resolvePool(svc, task.poolId)).map((e) => e.contextTokens))
        return {
          contextOverflow:
            `Контекст не вмещается: окно ${pair.contextTokens} исчерпано, ` +
            `максимальное окно в пуле — ${maxWindow} (${err.message.slice(0, 160)}).`,
        }
      }
      // Д35: 400 «модель не умеет tool calling» — НЕ провал задачи. Воркер
      // всегда отправляет инструменты, поэтому дело не в этой задаче: модель
      // непригодна как воркер в принципе. Прежде ошибка падала в ветку «прочие
      // 4xx» ниже и убивала задачу целиком, хотя рядом в пуле стояли способные
      // модели. Помечаем модель в конфиге (чтобы больше её не выбирать) и
      // отдаём failover — верхний уровень переназначит задачу.
      if (err.kind === "tools-unsupported") {
        quotasPart.markModelToolsUnsupported(svc, pair.provider.id, pair.model.id)
        outcomePart.pushTaskLog(svc, 
          task,
          `tools_unsupported: «${pair.model.id}» не поддерживает tool calling — исключена из ротации, смена эндпоинта`,
        )
        return "failover-tools"
      }
      // 4xx кроме 429 — провал без повтора.
      throw err
    }
  }
}

/**
 * К2 шаг 2(б): переводит задачу на эндпоинт со СТРОГО бóльшим контекстным
 * окном, чем у текущего. Ищем по всему пулу (кросс-провайдерно): упереться в
 * окно 8k, имея в пуле 128k у другого провайдера, и провалить задачу — ровно
 * тот сценарий, который лестница обязана предотвращать.
 */
async function switchToLargerContext(
  svc: DelegateService,
  task: DelegateTask,
  session: WorkerSession,
  provider: LLMProvider,
  pair: ResolvedEndpoint,
  reason: string,
  neededTokens?: number,
): Promise<boolean> {
  const pool = poolPart.resolvePool(svc, task.poolId)
  const currentWindow = pair.contextTokens
  // Пин модели важнее лестницы окна: смысл лестницы — уйти на ДРУГУЮ модель с
  // бóльшим окном, а это ровно то, что пин запрещает. Молча подменить модель —
  // значит приписать её результат запиненной. Честно отказываемся: задача упадёт
  // по контексту, и это правдивый результат для этой модели.
  if (task.request.model) return false
  // Кандидаты — только строго бóльшее окно; ротатору отдаём отфильтрованный
  // список, чтобы он ранжировал их по своей обычной score-функции, а не
  // выбирал просто «самое большое окно» в обход скорости и надёжности.
  const larger = poolPart.resolveEndpoints(svc, pool).filter((e) => e.contextTokens > currentWindow)
  if (larger.length === 0) return false
  // Если пре-флайт назвал требуемый объём — сначала берём только те окна, куда
  // он реально влезает: иначе лестница сожжёт попытку на «чуть большем» окне.
  const fitting = neededTokens ? larger.filter((e) => e.contextTokens >= neededTokens) : []
  const candidates = fitting.length > 0 ? fitting : larger
  const next = svc.poolRotator.select(pool.id, candidates, poolPart.poolSelectOptions(svc, pool, task))
  if (!next) return false

  recordSwitch(svc, 
    task,
    "context-overflow",
    { providerId: provider.id, model: pair.model.id, keyId: pair.key.id },
    { providerId: next.provider.id, model: next.model.id, keyId: next.key.id },
    `контекст не влез в окно ${currentWindow} → окно ${next.contextTokens}`,
  )
  pair.provider = next.provider
  pair.model = next.model
  pair.key = next.key
  pair.contextTokens = next.contextTokens
  pair.maxOutputTokens = next.maxOutputTokens
  const nextView = buildProviderView(next.provider, next.model, next.key)
  // Прокидываем НОВОЕ окно в сессию вместе с клиентов: иначе пороги К4
  // остались бы от старого маленького окна и пре-флайт продолжил бы сжимать
  // историю на эндпоинте, где места уже достаточно.
  session.setClient(
    quotasPart.throttledClient(svc, nextView, createWorkerClient(nextView)),
    next.contextTokens,
    next.maxOutputTokens,
    // Д74: на ступени 4 (свитч окна) паспортный потолок уходил в запрос СЫРЫМ,
    // даже без урезания по выученным лимитам новой пары. Резолвер закрывает
    // и этот путь.
    (promptTokens: number) =>
      svc.poolRotator.effectiveMaxOutFor(
        next.provider.id,
        next.model.id,
        next.maxOutputTokens,
        promptTokens,
        next.contextTokens,
        // Д75: бронь считается от остатка окон ключа новой пары.
        next.key.id,
      ),
  )
  task.provider = next.provider.id
  task.model = next.model.id
  task.keyId = next.key.id
  outcomePart.pushTaskLog(svc, 
    task,
    `context_overflow: окна ${currentWindow} недостаточно (${reason.slice(0, 120)}) → ` +
      `свитч на «${next.model.id}» с окном ${next.contextTokens}`,
  )
  return true
}

/**
 * Режим brute (§C.2.2): N параллельных независимых попыток на freeTokens.
 * Побеждает первая прошедшая полную верификацию; остальные абортятся, их
 * токены суммируются (честный учёт), стоимость 0.
 */
export async function runBrute(
  svc: DelegateService,
  task: DelegateTask,
  provider: LLMProvider,
  pair: ResolvedEndpoint,
  view: LLMProvider,
  controller: AbortController,
  maxIterations: number,
): Promise<{ kind: "finished" }> {
  const n = Math.min(BRUTE_MAX_ATTEMPTS, provider.limits.maxConcurrent > 0 ? provider.limits.maxConcurrent : BRUTE_MAX_ATTEMPTS)
  task.bruteAttempts = n
  const attemptControllers = Array.from({ length: n }, () => new AbortController())
  // Абортим все под-попытки, если абортнули задачу целиком.
  const onParentAbort = () => attemptControllers.forEach((c) => c.abort())
  controller.signal.addEventListener("abort", onParentAbort, { once: true })

  let tokensIn = 0
  let tokensOut = 0
  let cacheReadInputTokens = 0, cacheCreationInputTokens = 0, cacheSavings = 0, workerCost = 0, reasoningTokens = 0
  let iterations = 0
  let bestSummary = ""
  let bestArtifacts: Record<string, string> = {}
  let bestToolChars = 0
  let bestToolTokens = 0

  const runOne = async (index: number): Promise<{ index: number; ok: boolean; steps: StepResult[]; summary: string; session: WorkerSession } | null> => {
    const sig = attemptControllers[index].signal
    const session = outcomePart.buildSession(svc, task, view, maxIterations, sig, pair.contextTokens, pair.model.id, pair.key.id)
    if (index === 0) task.visionDowngraded = session.visionDowngraded
    try {
      const attempt = await outcomePart.runSessionInPanelContext(svc, task, session)
      tokensIn += session.tokensIn
      tokensOut += session.tokensOut
      cacheReadInputTokens += session.cacheReadInputTokens
      cacheCreationInputTokens += session.cacheCreationInputTokens
      cacheSavings += session.cacheSavings
      workerCost += session.cost
      reasoningTokens += session.reasoningTokens
      iterations += session.iterations
      if (session.toolResultChars > bestToolChars) {
        bestToolChars = session.toolResultChars
        bestToolTokens = session.toolResultTokens
        bestArtifacts = { ...session.artifacts }
      }
      if (!attempt.report) return { index, ok: false, steps: [], summary: attempt.summary, session }
      const stepResults = await outcomePart.verifyAll(svc, task, attempt.report, attempt.summary)
      const ok = stepResults.filter((s) => s.status === "failed").length === 0
      if (attempt.summary) bestSummary = attempt.summary
      return { index, ok, steps: stepResults, summary: attempt.summary, session }
    } catch {
      return null
    }
  }

  const pending = new Set(Array.from({ length: n }, (_, i) => i))
  const promises = Array.from({ length: n }, (_, i) => runOne(i).then((r) => ({ i, r })))
  let winner: number | null = null
  let winnerSteps: StepResult[] = []
  let winnerSummary = ""

  // Ждём первую верифицированную; продолжаем, пока есть незавершённые.
  const racers = promises.map((p) => p)
  while (pending.size > 0) {
    const { i, r } = await Promise.race(racers.filter((_, idx) => pending.has(idx)))
    pending.delete(i)
    if (r && r.ok && winner === null) {
      winner = r.index + 1
      winnerSteps = r.steps
      winnerSummary = r.summary
      attemptControllers.forEach((c, idx) => { if (idx !== r.index) c.abort() })
      break
    }
  }
  // Дожидаемся оседания остальных (учёт токенов), но не блокируемся навечно.
  await Promise.allSettled(promises)
  controller.signal.removeEventListener("abort", onParentAbort)

  task.workerTokensIn = tokensIn
  task.workerTokensOut = tokensOut
  task.cacheReadInputTokens = cacheReadInputTokens
  task.cacheCreationInputTokens = cacheCreationInputTokens
  task.reasoningTokens = reasoningTokens
  task.cacheSavings = cacheSavings
  task.workerCost = workerCost
  task.iterations = iterations
  task.artifacts = bestArtifacts
  task.toolResultChars = bestToolChars
  task.toolResultTokens = bestToolTokens

  if (winner !== null) {
    task.bruteWinner = winner
    task.steps = winnerSteps
    outcomePart.finishSuccess(svc, task, provider, pair, winnerSummary)
    return { kind: "finished" }
  }
  // Все попытки провалились — эскалация с лучшим summary (§C.2.2).
  outcomePart.finish(svc, task, "escalated", "verification_failed", bestSummary || "brute: ни одна попытка не прошла верификацию.")
  return { kind: "finished" }
}

export function noProviderResponse(svc: DelegateService, detail: string): DelegateResponse {
  return {
    task_id: "",
    status: "failed",
    provider: null,
    steps: [],
    summary: `Делегирование невозможно: ${detail}.`,
    usage: { iterations: 0, workerTokens: 0, free: false },
    reason: "no_provider",
  }
}
