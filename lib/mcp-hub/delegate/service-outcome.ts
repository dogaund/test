/**
 * ARCH7 7.8: сессия и исход задачи DelegateService — сборка WorkerSession, синхронизация
 * состояния, проверка (verify), откат правок, отчёты о правках, завершение и метрики,
 * ответ DelegateResponse. Функции получают сервис первым аргументом.
 */
import { estimateTextTokens } from "../agent/token-estimate"
import { completionCost } from "./pricing"
import { browserPanelContext } from "../agent/browser-panel-context"
import type { DelegateResponse, DelegateTask, FailureReason, LLMProvider, StepResult, TaskStatus } from "./types"
import { journalPaths, pushJournalEntry, rollbackHint, type FileEditReport, type RestoreResult, type RollbackOutcome } from "./file-edits"
import { createWorkerClient, ProviderError } from "./llm-client"
// S13 (контракт 7.8): type-only, но строка не начиналась с "import type" — тест
// delegate-split.test.ts не узнаёт инлайн `{ type X }` как type-import; берём из
// нейтрального rotation-model.ts явным import type.
import type { ResolvedEndpoint } from "./rotation-model"
import { WorkerSession, type WorkerAttempt } from "./worker"
import { verifyStep, type VerifyContext } from "./verify"
import { charsToTokens } from "../cache-dir"
import { ROUTER_MAX_WORKER_CALLS, ROUTER_MAX_SUBTASKS_PER_CALL, sleepAbortable, TERMINAL_TASK_STATUSES, trimTaskLogImages } from "./service-shared"
import type { DelegateService } from "./service"
import * as poolPart from "./service-pool"
import * as quotasPart from "./service-quotas"

/** Копирует накопленное состояние сессии в задачу (токены/итерации/артефакты). */
export function syncSessionState(svc: DelegateService, task: DelegateTask, session: WorkerSession): void {
  task.iterations = session.iterations
  task.workerTokensIn = session.tokensIn
  task.workerTokensOut = session.tokensOut
  task.cacheReadInputTokens = session.cacheReadInputTokens
  task.cacheCreationInputTokens = session.cacheCreationInputTokens
  task.reasoningTokens = session.reasoningTokens
  task.cacheSavings = session.cacheSavings
  task.workerCost = session.cost
  task.workerGenMs = session.genMs
  task.workerTtftMs = session.ttftMs
  task.artifacts = { ...session.artifacts }
  task.toolResultChars = session.toolResultChars
  task.toolResultTokens = session.toolResultTokens
  // К3: живой размер истории — вход для `fits()` при следующем выборе
  // эндпоинта. Синхронизируется здесь, потому что sync вызывается на каждой
  // ротации, паузе и после каждого шага лестницы контекста.
  task.historyChars = session.historyChars()
  task.historyTokens = session.historyTokens()
  // К1: метрики деградации контекста — наблюдаемость сжатия.
  const m = session.contextMetrics
  const runs = m.compressionRuns
  task.contextMetrics = {
    compressions: runs.length,
    hardThresholdHits: m.hardThresholdHits,
    summaryValidationFailures: m.summaryValidationFailures,
    repeatToolCallAfterCompact: m.repeatToolCallAfterCompact,
    recallCount: m.recallCount,
    internalCalls: m.internalCalls,
    toolResultsTruncated: m.toolResultsTruncated,
    avgCompressionRatio: runs.length > 0 ? runs.reduce((s, r) => s + r.ratio, 0) / runs.length : 0,
  }
  svc.store.touch(task.id)
}

/**
 * c14 (аудит c13, дефект 1): запуск воркера в ЯВНОМ контексте задачи.
 * Раньше session.run() наследовал стор AsyncLocalStorage того, кто случайно
 * разбудил планировщик: вызов из чата агента протекал в воркер (менеджер
 * отдавал сырой результат без чистки), а пробуждение чужим таймером —
 * наоборот терял projectDir/allowedServers проекта. Обёртка ниже ставит
 * детерминированный стор {caller:'worker', projectDir, allowedServers,
 * dedupScope=taskId} независимо от того, кто запустил задачу.
 */
export function runSessionInPanelContext(svc: DelegateService, task: DelegateTask, session: WorkerSession): Promise<WorkerAttempt> {
  // c15 (аудит c14, C14-3, дыра 2): изоляция AsyncLocalStorage — ВСЕГДА, а не
  // только при наличии panelContext. В c14 ветка !panel возвращалась к
  // session.run() без обёртки: дочерние задачи дыры 1 и внешние задачи без
  // projectDir, разбуженные таймером ИЗ хода чата, наследовали стор
  // { chatId, caller: 'agent' } — менеджер отдавал воркеру сырые результаты и
  // резал их чужим read_result-указателем. Явный стор воркера закрывает гонку
  // независимо от происхождения задачи.
  const panel = task.panelContext ?? { caller: "worker" as const, dedupScope: task.id }
  return browserPanelContext.run(panel, () => session.run())
}

/** Пишет строку в task.log в едином формате (§I.4). */
export function pushTaskLog(svc: DelegateService, task: DelegateTask, text: string): void {
  task.log.push({ role: "system", text, at: Date.now() })
  if (task.log.length > 200) task.log.splice(0, task.log.length - 200)
  svc.store.touch(task.id)
}

/** Общий путь успешного завершения: обновляет breaker/rotator и финиширует. */
export function finishSuccess(
  svc: DelegateService,
  task: DelegateTask,
  provider: LLMProvider,
  pair: ResolvedEndpoint,
  summary?: string,
): void {
  finish(svc, task, "done", null, summary ?? task.summary)
  quotasPart.recordSuccess(svc, provider.id)
  const sample = {
    latencyMs: Date.now() - (task.startedAt ?? Date.now()),
    genMs: task.workerGenMs ?? 0,
    ttftMs: task.workerTtftMs ?? 0,
    outputTokens: task.workerTokensOut,
    workerTokens: task.workerTokensIn + task.workerTokensOut,
  }
  // Единый стор эндпоинтов пула (§12): фиксируем успех и обновляем EWMA/score (§1.6/§6).
  svc.poolRotator.recordSuccess(provider.id, pair.model.id, pair.key.id, sample)
  // Замер в ряд TPS для графика вкладки «Статистика» (§6.3).
  const tps = sample.genMs > 0 && sample.outputTokens > 0 ? (sample.outputTokens / sample.genMs) * 1000 : 0
  quotasPart.recordTpsSample(svc, {
    at: Date.now(),
    providerId: provider.id,
    model: pair.model.id,
    keyId: pair.key.id,
    tps: Math.round(tps * 10) / 10,
    ttftMs: sample.ttftMs ?? 0,
  })
  // Персистентное событие task ok=1 + инкремент роллапов (§4.1).
  svc.persistTaskEvent(task, { providerId: provider.id, model: pair.model.id, keyId: pair.key.id }, true)
}

export async function verifyAll(
  svc: DelegateService,
  task: DelegateTask,
  report: Record<string, unknown>,
  summary: string,
): Promise<StepResult[]> {
  const steps = task.request.steps ?? []
  if (steps.length === 0) {
    // Задача без этапов: успех, если есть непустое summary (§7 — нечего верифицировать).
    return [{ id: "task", status: summary.trim() ? "unverified" : "failed", evidence: summary.trim() ? "нет этапов для верификации" : "пустой отчёт" }]
  }
  const ctx: VerifyContext = {
    summary,
    report,
    artifacts: task.artifacts,
    readArtifact: (id) => svc.host.readArtifact(id),
    runTool: async (name, args) => {
      const res = await svc.host.runTool(name, args)
      return res.content
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n")
    },
  }
  const results: StepResult[] = []
  for (const step of steps) {
    results.push(await verifyStep(step, ctx))
  }
  return results
}

/** Реализация DelegateService.rollbackTaskEdits (контракт описан у метода класса). */
export function rollbackTaskEdits(svc: DelegateService, task: DelegateTask): RollbackOutcome {
  const journal = task.fileJournal ?? []
  const paths = journalPaths(journal)
  if (paths.length === 0) {
    return { taskId: task.id, files: [], restored: 0, alreadyRolledBack: false, note: "правок файлов не было" }
  }
  // Уже откачено целиком — повторная запись baseline затёрла бы правки,
  // которые оператор мог сделать руками ПОСЛЕ отката.
  const live = paths.filter((p) => !journal.some((e) => e.path === p && e.rolledBack))
  if (live.length === 0) {
    return { taskId: task.id, files: [], restored: 0, alreadyRolledBack: true, note: "правки уже откачены" }
  }
  const files: RollbackOutcome["files"] = []
  let restored = 0
  for (const filePath of live) {
    let result: RestoreResult = "unavailable"
    try {
      result = svc.host.restoreBaseline?.(task.id, filePath) ?? "unavailable"
    } catch (err) {
      result = "error"
      svc.host.logger.warn(
        `delegate: откат ${filePath} не удался: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (result === "restored") restored++
    files.push({ path: filePath, result })
    // Помечаем ВСЕ записи журнала по файлу: он мог правиться много раз, а
    // точка возврата у них общая.
    for (const entry of journal) {
      if (entry.path !== filePath) continue
      entry.restore = result
      if (result === "restored") entry.rolledBack = true
    }
  }
  svc.store.touch(task.id)
  return { taskId: task.id, files, restored, alreadyRolledBack: false }
}

/**
 * ДЕ25: построчный отчёт по каждому тронутому файлу. Диффы считаются на
 * момент вызова (baseline ↔ текущее содержимое), поэтому отчёт честен и для
 * успеха, и для отката.
 */
function buildFileEditReports(svc: DelegateService, task: DelegateTask): FileEditReport[] {
  const journal = task.fileJournal ?? []
  const reports: FileEditReport[] = []
  for (const filePath of journalPaths(journal)) {
    const entries = journal.filter((e) => e.path === filePath)
    const rolledBack = entries.some((e) => e.rolledBack)
    // Откат недоступен, когда ни одно касание файла не смогло снять baseline:
    // заказчик должен видеть, что эту правку кнопкой уже не отменить.
    const restorable = entries.some((e) => e.snapshot === "captured")
    const diff = (() => {
      try {
        return svc.host.currentDiff?.(task.id, filePath) ?? null
      } catch {
        return null
      }
    })()
    reports.push({
      path: filePath,
      status: rolledBack ? "rolled_back" : restorable ? "applied" : "rollback_unavailable",
      hunks: diff?.hunks ?? [],
      bytesBaseline: diff?.bytesBaseline ?? 0,
      bytesFinal: diff?.bytesFinal ?? 0,
      ...(diff?.truncated ? { truncated: true } : {}),
    })
  }
  return reports
}

export function finish(svc: DelegateService, task: DelegateTask, status: TaskStatus, reason: FailureReason | null, summary: string): void {
  // Идемпотентность: задача уже в терминальном статусе — выходим. Гонок с
  // двойным финишем в коде несколько (например, abort по жёсткому потолку
  // отрабатывают ОДНОВРЕМЕННО обработчик в runOnProvider и hardGuard в
  // runTask), а второй вызов не просто перезаписывал статус и причину, но и
  // ВТОРОЙ РАЗ прогонял recordMetrics — токены, стоимость и счётчики задач
  // удваивались, то есть портилась та самая аналитика расхода, на которой
  // строится вся ротация.
  if (TERMINAL_TASK_STATUSES.has(task.status)) return
  // Закрываем замер ОЗУ здесь же, под защитой той же проверки идемпотентности:
  // двойной finish иначе списал бы задачу из активных дважды и испортил признак
  // «была единственной», от которого зависит годность замера.
  svc.taskMemory.onTaskFinish(task.id)
  task.status = status
  task.finishedAt = Date.now()
  if (reason) task.reason = reason
  if (summary) task.summary = summary
  // Разложение savedTokens (§E): считаем ПОСЛЕ фиксации терминального статуса,
  // т.к. размер ответа берётся от финального toResponse(task).
  const responseJson = JSON.stringify(toResponse(svc, task))
  const responseChars = responseJson.length
  const savedTokens = status === "done"
    ? Math.max(0, task.toolResultTokens !== undefined ? task.toolResultTokens - estimateTextTokens(responseJson) : charsToTokens(Math.max(0, task.toolResultChars - responseChars)))
    : 0
  task.savedBreakdown = { toolResultChars: task.toolResultChars, responseChars, savedTokens }
  svc.store.touch(task.id)
  recordMetrics(svc, task, savedTokens)
  // Освобождаем служебные записи задачи: они привязаны к ЖИВОЙ задаче и
  // потребляются только при следующем выборе эндпоинта / броске reassign.
  // У задачи, упавшей раньше (no_provider, жёсткий потолок), потребителя уже
  // не будет, и записи оставались в памяти хаба навсегда.
  svc.pendingSwitch.delete(task.id)
  svc.reassigning.delete(task.id)
  // Будим sync-ожидающих: задача достигла терминального статуса.
  const pending = svc.waiters.get(task.id)
  if (pending) {
    svc.waiters.delete(task.id)
    for (const resolve of pending) resolve()
  }
}

function recordMetrics(svc: DelegateService, task: DelegateTask, savedTokens: number): void {
  if (!task.provider) return
  const counters = quotasPart.ensureCounters(svc, task.provider)
  const provider = svc.config.providers.find((p) => p.id === task.provider)
  const workerTokens = task.workerTokensIn + task.workerTokensOut
  counters.workerTokens += workerTokens
  const cost = task.workerCost ?? (provider ? completionCost({ inputTokens: task.workerTokensIn, outputTokens: task.workerTokensOut, cacheReadInputTokens: task.cacheReadInputTokens, cacheCreationInputTokens: task.cacheCreationInputTokens }, { ...provider, model: task.model ?? provider.model }) : 0)

  let outcome: "done" | "failed" | "escalated"
  if (task.status === "done") {
    outcome = "done"
    counters.tasksDone++
    counters.savedTokens += savedTokens
  } else if (task.status === "escalated") {
    outcome = "escalated"
    counters.tasksFailed++
  } else {
    outcome = "failed"
    counters.tasksFailed++
  }
  const classKey = poolPart.classKeyOf(svc, task.request)
  // Success rate по классам задач для планировщика (§B.2.3): "done" — успех,
  // остальные терминальные исходы (failed/escalated) — неуспех.
  svc.classStats.record(task.provider, classKey, outcome === "done" ? "done" : "failed")
  svc.usage.recordDelegate({
    providerId: task.provider,
    outcome,
    workerTokensIn: task.workerTokensIn,
    workerTokensOut: task.workerTokensOut,
    cost,
    iterations: task.iterations,
    savedChars: outcome === "done" ? savedTokens : 0,
    classKey,
  })
}

export function toResponse(svc: DelegateService, task: DelegateTask): DelegateResponse {
  const lastLog = task.log.slice(-12).map((e) => `[${e.role}${e.tool ? `:${e.tool}` : ""}] ${e.text}`).join("\n")
  const res: DelegateResponse = {
    task_id: task.id,
    status: task.status,
    provider: task.provider,
    model: task.model,
    steps: task.steps,
    summary: task.summary,
    usage: {
      iterations: task.iterations,
      workerTokens: task.workerTokensIn + task.workerTokensOut,
      cacheReadInputTokens: task.cacheReadInputTokens,
      cacheCreationInputTokens: task.cacheCreationInputTokens,
      reasoningTokens: task.reasoningTokens,
      cacheSavings: task.cacheSavings,
      cost: task.workerCost,
      free: task.free,
      ...(task.bruteAttempts ? { bruteAttempts: task.bruteAttempts } : {}),
      ...(task.bruteWinner ? { winner: task.bruteWinner } : {}),
    },
  }
  if (Object.keys(task.artifacts).length > 0) res.artifacts = task.artifacts
  if (task.visionDowngraded) res.visionDowngraded = true
  if (task.bruteIgnored) res.bruteIgnored = true
  if (task.reason) res.reason = task.reason
  // Единый машиночитаемый признак ретрая: клиент не должен реконструировать
  // его из строкового reason. Считаем только для терминальных провалов;
  // у done/незавершённых поле отсутствует. true — транзиентная помеха
  // (лимит/таймаут/сбой провайдера/нет свободного эндпоинта/перезапуск),
  // повтор позже осмыслен; false — повтор ТОГО ЖЕ запроса бесполезен
  // (контекст не влез, эскалация по бюджету/верификации, отмена).
  if (task.status === "failed" || task.status === "escalated" || task.status === "cancelled") {
    switch (task.reason) {
      case "quota_exhausted":
      case "timeout":
      case "provider_error":
      case "low_memory":
      case "hub_restarted":
      case "no_provider":
        res.retryable = true
        break
      case "context_overflow":
      case "verification_failed":
      case "budget_exhausted":
      case "cancelled":
        res.retryable = false
        break
      default:
        // reason не проставлен у терминального провала — не гадаем.
        break
    }
  }
  if ((task.status === "failed" || task.status === "escalated") && lastLog) res.lastAttemptLog = lastLog
  // ДЕ25: правки файлов прикладываются при ЛЮБОМ завершении, включая полный
  // успех. Молча изменённые файлы — главная опасность делегата: заказчик
  // видит «done» и не догадывается проверить рабочее дерево.
  const fileEdits = buildFileEditReports(svc, task)
  if (fileEdits.length > 0) {
    res.fileEdits = fileEdits
    // Подсказку про откат даём, только пока задача жива в пуле и есть что
    // откатывать: у полностью откаченной задачи кнопка уже бессмысленна.
    if (fileEdits.some((f) => f.status === "applied")) res.rollback = rollbackHint(task.id)
  }
  return res
}

/** Собирает WorkerSession для провайдера/пары с общим onLog в task.log. */

export function buildSession(
  svc: DelegateService,
  task: DelegateTask,
  view: LLMProvider,
  maxIterations: number,
  signal: AbortSignal,
  /**
   * К4/К5: окно КОНКРЕТНОГО эндпоинта. Без него сессия не знает границ и
   * пороги лестницы посчитать нечем — пре-флайт вырождается в no-op, а
   * переполнение снова ловится только по 400 от провайдера.
   */
  contextTokens?: number,
  /**
   * Д58: id КОНКРЕТНОЙ модели выбранной пары. Берётся не из `task.model`
   * (там `string | null` — у задачи модель может быть ещё не зафиксирована),
   * а из выбранного эндпоинта: по нему ищется профиль с выученными лимитами.
   */
  modelId = "",
  /**
   * Д75: id ключа выбранной пары. Нужен, чтобы бронь вывода считалась от
   * ОСТАТКА окон именно этого ключа, а не от полного лимита: расход ведётся
   * на тройке провайдер×модель×ключ, и без keyId вычитать было бы нечего.
   */
  keyId = "",
): WorkerSession {
  const pool = poolPart.resolvePool(svc, task.poolId)
  const client = quotasPart.throttledClient(svc, view, createWorkerClient(view))
  return new WorkerSession(client, svc.host, {
    request: task.request,
    // ТЗ V39-06: остаток резерва родителя с учётом входа прошлых попыток задачи.
    ...(task.request.maxInputTokens !== undefined ? { maxInputTokens: Math.max(0, task.request.maxInputTokens - (task.workerTokensIn ?? 0)) } : {}),
    visionMode: view.capabilities.vision,
    toolCalling: view.capabilities.toolCalling,
    onFirstStreamEvent: () => svc.warmReleases.get(task.id)?.(),
    maxIterations,
    // Д58: потолок вывода урезаем по ВЫУЧЕННЫМ токеновым лимитам ключа — так же,
    // как это делает ротация в setClient (Д45). Прежде здесь стоял сырой
    // `view.capabilities.maxOutputTokens`, и урезание применялось ТОЛЬКО после
    // первой переротации: ПЕРВЫЙ запрос каждой задачи всегда уходил с полным
    // паспортным резервом. Для groq (TPM 6000 при потолке вывода 8192) это
    // означало гарантированный 413 «Requested 8645 > Limit 6000» на любой,
    // даже односложной задаче — то есть все 9 моделей провайдера были
    // недоступны в принципе, а не «по исчерпании квоты».
    maxOutputTokens: svc.poolRotator.effectiveMaxOutFor(
      view.id,
      modelId,
      view.capabilities.maxOutputTokens,
      0,
      contextTokens ?? view.capabilities.maxContextTokens,
      keyId,
    ),
    // Д74: промпт выше ноль НЕ случайно — это ПЛАНОВАЯ бронь для лестницы К1,
    // сознательно завышенная (истории ещё нет). В запрос же уходит бронь,
    // пересчитанная резолвером от фактической истории: без этого результат
    // tool-call раздувал промпт, бронь оставалась паспортной, и groq отвечал
    // 413 «Requested 8390 > Limit 8000» на второй итерации задачи, стоившей
    // 1837 токенов. Живой профиль лимитов читается на каждом запросе, в
    // конфиг ничего не пишется.
    resolveMaxOutputTokens: (promptTokens: number) =>
      svc.poolRotator.effectiveMaxOutFor(
        view.id,
        modelId,
        view.capabilities.maxOutputTokens,
        promptTokens,
        contextTokens ?? view.capabilities.maxContextTokens,
        // Д75: бронь пересчитывается от остатка окон ключа на каждом запросе.
        keyId,
      ),
    // Д76: живой остаток токенового окна — от него сессия считает пороги сжатия.
    // Читаем ТЕКУЩУЮ пару задачи (task.*), а не захваченную при создании сессии:
    // при ротации пара меняется, и остаток надо брать у той, что работает сейчас.
    // Резолвер брони выше так не умеет — его приходится подменять через setClient.
    resolveTokenBudget: () =>
      task.provider && task.model && task.keyId
        ? svc.poolRotator.remainingTokenBudget(task.provider, task.model, task.keyId).tokens
        : Number.POSITIVE_INFINITY,
    // c14 (аудит c13, дефект 2): агентский флаг экономики больше НЕ отключает
    // лестницу сжатия воркера. Раньше `task.request.tokenEconomy ?? pool.…`
    // превращал обычный (Quality) чат в жёсткое autoCompressHistory=false для
    // ВСЕХ его подзадач — вместе с вырожденным расчётом порогов это раздувало
    // кап одного чтения файла в delegate_explore до 48k токенов. Сжатие окна
    // — гигиена СОБСТВЕННОГО окна воркера, а не режим экономии чата: пул
    // распоряжается ею сам, а чат в режиме Economy может лишь включить её
    // принудительно (tokenEconomy=true ⇒ сжимать всегда).
    autoCompressHistory: task.request.tokenEconomy === true ? true : pool.autoCompressHistory,
    // Окно эндпоинта; числа сжатия — профиль worker CONTEXT_TABLE (ARCH7 7.3).
    contextTokens: contextTokens ?? view.capabilities.maxContextTokens,
    sessionId: task.id,
    // ДЕ25: baseline снимается под ключом ЗАДАЧИ, а не сессии модели: точка
    // возврата общая для всех попыток, иначе retry снимал бы её повторно с
    // уже испорченного файла.
    taskId: task.id,
    onFileEdit: (entry) => {
      if (!task.fileJournal) task.fileJournal = []
      pushJournalEntry(task.fileJournal, entry)
      svc.store.touch(task.id)
    },
    // Роутер: сессия получает call_worker только если задача помечена как
    // оркестраторская (routed). Роль пула тут недостаточна: на пуле ROUTER
    // исполняются и ПРЯМЫЕ задачи — подзадачи агента-роутера и внешние
    // запросы при выключенном пуле воркеров. Им раздавать подзадачи некому
    // (или нельзя — вложенность ограничена одним уровнем), поэтому
    // call_worker им не выдаётся.
    router:
      task.routed === true && pool.role === "router"
        ? {
            maxWorkerCalls: ROUTER_MAX_WORKER_CALLS,
            maxSubtasksPerCall: ROUTER_MAX_SUBTASKS_PER_CALL,
            runWorkers: (subtasks) => svc.runRouterSubtasks(task, subtasks, signal),
          }
        : undefined,
    signal,
    onLog: (entry) => {
      task.log.push(entry)
      if (task.log.length > 200) task.log.splice(0, task.log.length - 200)
      // Д69: кадры vision живут в памяти хаба, и одного лимита на запись мало —
      // 200 записей с кадрами дали бы гигабайты и новый OOM-kill next-server.
      trimTaskLogImages(task.log)
    },
    // §3.2 TZ-quota: перед каждым реальным запросом учитываем потребление
    // ТЕКУЩЕЙ пары ключ×модели задачи (task.model/keyId меняются при ротации).
    onRequestStart: async (estimate) => {
      if (!task.provider || !task.model || !task.keyId) return
      // Н9 п.2/п.3: sticky-эндпоинт держится всю задачу, поэтому между итерациями
      // select() (а с ним предиктивная проверка) не вызывается. Выдерживаем
      // минутный пейсер и tpm-паузу здесь, ДО взятия резерва in-flight, иначе
      // длинная задача уходила бы залпом и ловила 429 на малом rpm/tpm.
      const wait = svc.poolRotator.nextRequestDelay(task.provider, task.model, task.keyId, estimate)
      // Д76: пауза по лимиту ОГРАНИЧЕНА порогом ожидания пула.
      //
      // Раньше здесь спали столько, сколько скажет пейсер, без всякого предела.
      // Лестница Н4 со своим порогом сюда не достаёт: sticky-эндпоинт держится всю
      // задачу, select() между итерациями не вызывается — то есть порог ожидания
      // проверялся ровно один раз, при старте. Заказчик видел «выполняется» и не
      // знал, что задача просто спит на исчерпанном окне.
      //
      // Отказ отдаём как 429 с retryAfterMs: дальше срабатывает штатный путь
      // failEndpoint -> удержание пары -> ротация на другой эндпоинт пула. Если
      // свободных нет, задача честно падает уже на выборе, с названием лимита и
      // сроком сброса. Модель при этом НЕ вызывается — запрос не отправлен.
      if (wait > pool.maxHoldWaitMs) {
        const rest = svc.poolRotator.remainingTokenBudget(task.provider, task.model, task.keyId)
        throw new ProviderError(
          `Лимит «${rest.dim ?? "rpm/tpm"}» пары ${task.provider}/${task.model} исчерпан: ближайший запрос ` +
            `возможен через ~${Math.ceil(wait / 1000)}с, это больше порога ожидания пула ` +
            `(${Math.round(pool.maxHoldWaitMs / 1000)}с). Модель не вызвана, запрос не отправлен.`,
          429,
          wait,
        )
      }
      if (wait > 0) {
        task.log.push({
          at: Date.now(),
          role: "system",
          text: `pace: ожидание ${Math.ceil(wait / 1000)}с перед запросом (минутные лимиты ${task.model})`,
        })
        await sleepAbortable(wait, signal)
      }
      // Пауза прервана отменой/таймаутом: HTTP-запрос уже не полетит (signal
      // аборчен, fetch упадёт сразу), поэтому НЕ отмечаем старт — иначе в
      // минутное/суточное окно попадал бы фантомный запрос, завышая
      // потребление и без нужды сдвигая пейсер (тот же класс ошибки, что Н1).
      // `onRequestEnd` клампится в 0, поэтому пропуск старта безопасен.
      if (signal.aborted) return
      svc.poolRotator.noteRequestStart(task.provider, task.model, task.keyId)
    },
    // Н9: по завершении запроса освобождаем резерв in-flight ТЕКУЩЕЙ пары.
    // Ротация пары происходит между итерациями (в catch внешнего цикла), а не
    // внутри complete(), поэтому здесь та же пара, что и в onRequestStart.
    onRequestEnd: () => {
      if (task.provider && task.model && task.keyId) {
        svc.poolRotator.noteRequestEnd(task.provider, task.model, task.keyId)
      }
    },
    // Н2: учитываем токены ТЕКУЩЕЙ пары ключ×модель по факту каждой итерации.
    onUsage: (inputTokens, outputTokens) => {
      if (task.provider && task.model && task.keyId) {
        svc.poolRotator.noteUsage(task.provider, task.model, task.keyId, inputTokens + outputTokens)
      }
    },
  })
}
