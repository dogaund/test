import type { ChatMessage, ToolDef } from "../../protocol"
import { resolveTokenEconomy } from "../token-economy-settings"
import { ContextPolicy, compactionPaysOff, arrivalCap, toArrivalKind, type ContextPolicyResult, type StaleEconomics } from "../context-policy"
import type { BudgetSnapshot } from "../context-budget"
import { ContextBudget } from "../context-budget"
import { decideCompaction } from "./context-fsm"
import { compactPhysically, acceptPhysicalCompaction } from "../physical-compaction"
import { emergencyCompaction, emergencyTarget } from "../emergency-compaction"
import { refreshFileObservations, staleFileReads } from "../file-observations"
import { saveContextViewAsync } from "../context-archive"
import { retrofitArtifacts } from "../context-artifacts"
import { serverCompaction } from "../server-compaction"
import { attachWorkingSet } from "../working-set"
import { resultWindow } from "../context-result"
import { protectedContext } from "../protected-context"
import { estimateTextTokens } from "../token-estimate"
import { recordContextEvent } from "../context-journal"
import { THRESHOLD_CURVES, type ArrivalCaps, type ThresholdCurve } from "./policy/table"
import { sourceId } from "../summary-selection"
import { applyContextMethods, cheapSummaryCompaction } from "../context-methods"
import { iterationFacts, type PrepareIterationParams, type PrepareIterationResult } from "./iteration-context"
export type { PrepareIterationParams, PrepareIterationResult } from "./iteration-context"

/** Единый канал расчёта ContextPolicy для неитерационных контуров
 * (фоновая сводка, предпросмотр, подготовка сводки вручную, воркер,
 * аварийная лестница): гард R3 запрещает прямой вызов вне context-policy /
 * context-engine / request-preview / context-recall. */
export function computeContextPolicy(
  snapshot: BudgetSnapshot,
  capabilities: Parameters<typeof ContextPolicy>[1],
  curve: ThresholdCurve,
  stats: Parameters<typeof ContextPolicy>[3],
): ContextPolicyResult {
  return ContextPolicy(snapshot, capabilities, curve, stats)
}

/** Политика воркера: fixedTokens (system + state) + staleTokens защищённого
 * хвоста + живая экономика кэша провайдера (зеркало computeLiveStaleEcon
 * сессии; ТЗ-АРХ-2 §3.1: тело перенесено из delegate/worker.ts). */
export function workerContextPolicy(params: {
  messages: ChatMessage[]
  tools: ToolDef[]
  budget: ContextBudget
  historyTokens: number
  stateTokens: number
  /** Кривая порогов роли (строка таблицы политики). */
  curve: ThresholdCurve
  /** ТЗ-АРХ-4-АУДИТ (P1-08): ТОТ ЖЕ профиль настроек экономии, что и у
   * сессии (resolveTokenEconomy(readSettings().tokenEconomy)) — раньше
   * воркер считал пороги по дефолтам профиля, расходясь с основным путём. */
  settings?: ReturnType<typeof resolveTokenEconomy>
  /** Живая экономика кэша провайдера (rates/kRem); без паспорта провайдера —
   * документированный дефолт c13 (0.1/1.0, pHit=1). */
  staleEcon?: StaleEconomics
  /** ARCH7 §3.3 (7.6): история сразу после прошлого сжатия воркера (порог по росту). */
  retainedAfterCompaction?: number
}): ContextPolicyResult {
  const fixedTokens = params.budget.estimate(params.messages.filter(message => message.role === "system"), params.tools) + params.stateTokens
  // c21 (аудит, B8/P2): staleTokens — как в основном цикле session.ts: без
  // него причина stale-masking в воркере не возникала НИКОГДА. Защищённый
  // хвост в зачёт не идёт.
  let staleTokens = 0
  const staleIds = new Set(staleFileReads(params.messages).keys())
  if (staleIds.size) {
    const guarded = protectedContext(params.messages)
    params.messages.forEach((message, index) => {
      if (staleIds.has(sourceId(message)) && !guarded.has(index) && !message.economyOpaque) staleTokens += params.budget.countMessage(message)
    })
  }
  return computeContextPolicy(
    params.budget.snapshot(params.historyTokens),
    params.budget.capabilities,
    params.curve,
    { growths: params.budget.growth, fixedTokens, staleTokens, ...(params.settings ? { settings: params.settings } : {}), ...(params.staleEcon ? { staleEcon: params.staleEcon } : {}),
      ...(params.retainedAfterCompaction !== undefined ? { retainedAfterCompaction: params.retainedAfterCompaction } : {}) },
  )
}

/** Arrival-кап вставки результата инструмента (бывший insertionPolicy в
 * session.ts): политика + arrivalCap в одном канале. */
export function arrivalCapForInsertion(params: {
  budget: ContextBudget
  messages: ChatMessage[]
  tools: ToolDef[]
  /** Кривая и капы поступления — из ContextSpec хода. */
  context: { readonly curve: ThresholdCurve; readonly arrivalCaps: ArrivalCaps }
  settings: ReturnType<typeof resolveTokenEconomy>
  kind: ReturnType<typeof toArrivalKind>
  toolName: string
  resultText: string
}): number {
  const policy = computeContextPolicy(
    params.budget.snapshot(params.budget.estimate(params.messages, params.tools)),
    params.budget.capabilities,
    params.context.curve,
    { growths: params.budget.growth, settings: params.settings },
  )
  return arrivalCap(policy, params.kind, params.context.arrivalCaps, params.settings)
}

/** Лимит C для recall (бывший инлайн-ContextPolicy в session.ts). */
export function recallContextCap(params: {
  budget: ContextBudget | undefined
  messages: ChatMessage[]
  tools: ToolDef[]
  curve: ThresholdCurve
}): number {
  if (!params.budget) return 16000
  return computeContextPolicy(
    params.budget.snapshot(params.budget.estimate(params.messages, params.tools)),
    params.budget.capabilities,
    params.curve,
    {},
  ).C
}

/** Политика аварийной лестницы (quality, без экономных порогов). */
export function emergencyQualityPolicy(budget: ContextBudget, estimatedInput: number): ContextPolicyResult {
  return computeContextPolicy(budget.snapshot(estimatedInput), budget.capabilities, THRESHOLD_CURVES.quality, { growths: budget.growth })
}

/** Подготовка меняет историю только через transcript. Итоговый view проходит review один раз. */
export async function prepareIterationContext(params: PrepareIterationParams): Promise<PrepareIterationResult | null> {
  const tools = () => params.getTools()
  // --------------------------- Шаг 1: факты -------------------------------
  // ТЗ-АРХ-3 (P0-6): единственный владелец истории — transcript.messages.
  const messages = params.transcript.messages
  if (params.turnSystemMessage && !params.hasPreparedRequest) {
    if (messages[0]?.role === "system" && messages[0] !== params.turnSystemMessage) params.transcript.replaceAt(0, params.turnSystemMessage)
  }
  await refreshFileObservations(messages)
  const { stale, staleAllow, staleTokens, liveStale } = iterationFacts(params, messages)
  // P1-1: липкий флаг — реестр прочитанных файлов в <state> и на шагах ПОСЛЕ
  // компакции (прежде compactionOccurred жил ровно одну итерацию).
  let stateContent = params.buildState(params.turn.hasCompactedInTurn, { outgoing: messages, stale })
  let stateTokens = estimateTextTokens(stateContent)
  const countInput = (value: ChatMessage[]) => params.budget.estimate(value, tools()) + stateTokens
  // Эфемерные state-сообщения не входят в состав запроса (state идёт
  // отдельным ephemeralState). Это VIEW, а не второй владелец истории.
  const resyncOutgoing = (): ChatMessage[] => messages.filter(message => !message.economyState)
  let outgoing = resyncOutgoing()

  // ------------------- Шаг 2: РОВНО ОДИН расчёт политики -----------------
  let policy = computeContextPolicy(
    params.budget.snapshot(countInput(outgoing)),
    params.budget.capabilities,
    params.context.curve,
    {
      growths: params.budget.growth,
      fixedTokens: params.budget.estimate(outgoing.filter(message => message.role === "system"), tools()) + stateTokens,
      settings: params.settings,
      lastRequestAt: params.lastRequestAt,
      cacheTtlSeconds: params.cacheTtlSeconds,
      staleTokens,
      staleEcon: liveStale.staleEcon,
      // ARCH7 §3.3 (7.6): порог по росту после прошлой компакции.
      ...(params.retainedAfterCompaction !== undefined ? { retainedAfterCompaction: params.retainedAfterCompaction } : {}),
    },
  )
  if (params.countTokensExact && params.needsExactCount?.(countInput(outgoing), policy)) {
    try { params.budget.recordExact(outgoing, tools(), await params.countTokensExact(outgoing, tools(), params.signal)) }
    catch (error) { params.onCountError?.(error) }
  }
  const snapshotOf = () => params.budget.snapshot(countInput(outgoing), {
    growth: policy.S,
    body: params.compactionClient().previewBody?.({ messages: outgoing, tools: tools(), maxOutputTokens: params.budget.outputNeed, ephemeralState: stateContent }),
    images: outgoing.flatMap(message => message.images ?? []),
  })
  let snapshot = snapshotOf()
  const stages: string[] = []
  const beforeCompaction = countInput(outgoing)
  let providerCompactionCost: number | null = 0
  let providerCompactionCalled = false
  let economyChanged = false
  let economyRawCount = outgoing.length
  params.logger.info(`[context] event=decision owner=${policy.owner} reason=${policy.reason} estimate=${countInput(outgoing)} T=${policy.T} R=${policy.R} stale=${staleTokens}`)

  /** Пересчёт snapshot после изменения истории (BG_APPLY/компакция). */
  const refreshSnapshot = (): void => { snapshot = snapshotOf() }

  const decide = () => decideCompaction(policy, { fits: snapshot.fits, hardOverflow: !snapshot.fits })
  // ARCH7 7.1 (§3.1): фоновая LLM-сводка удалена — локальное сжатие даёт
  // −69,1 % входа без LLM (H9); решение о сжатии принимается синхронно.
  const decision = decide()
  switch (decision.action) {
    case "STALE_MASK_ONLY":
      await physical(true)
      break
    case "PROVIDER_COMPACT": {
      try {
        const server = await serverCompaction({
          client: params.compactionClient(),
          budget: params.budget,
          messages: outgoing,
          tools: tools(),
          signal: params.signal,
          target: policy.R,
          tailBudget: policy.tailBudget,
          inTurn: params.settings.inTurnServerCompaction === true,
          timeoutSeconds: params.settings.timeoutSeconds,
          onSkip: stopReason => params.logger.info(`[context] event=compaction-skipped ${JSON.stringify({ chatId: params.chatId, stopReason })}`),
          onUsage: completion => {
            providerCompactionCalled = true
            const amount = params.onProviderCompactionUsage(completion)
            providerCompactionCost = providerCompactionCost === null || amount === null ? null : providerCompactionCost + amount
          },
        })
        if (server) {
          const removed = outgoing.filter(message => message.role !== "system" && !server.includes(message))
          const images = removed.filter(message => message.images?.length)
          params.setCompactionState(`${removed.length} сообщений → сводка; изображения удалены: ${images.reduce((sum, message) => sum + (message.images?.length ?? 0), 0)} (recall: ${images.map(sourceId).join(", ")})`)
          const withWorkingSet = await attachWorkingSet(server, outgoing, params.projectDir, policy.R, params.budget.snapshot(countInput(server)).free)
          params.transcript.replaceAll(...withWorkingSet)
          outgoing = resyncOutgoing()
          stages.push("server-compaction")
          params.turn.hasCompactedInTurn = true
          refreshSnapshot()
          if (snapshot.fits) break
        }
      } catch (error) {
        providerCompactionCalled = true
        providerCompactionCost = null
        params.budget.capabilities.serverCompactionDegradedUntil = Date.now() + 600000
        policy = { ...policy, owner: "local" }
        params.logger.warn(`[context] event=provider-degraded error=${String(error)}`)
      }
      await localCompact()
      break
    }
    case "LOCAL_COMPACT":
      await localCompact()
      break
  }
  if (decision.action !== "STALE_MASK_ONLY") {
    for (let attempt = 0; attempt < 2 && !snapshotOf().fits; attempt++) {
      const evicted: ChatMessage[] = []
      const physicalLimit = params.budget.snapshot(0).inputLimit
      const reduced = emergencyCompaction(outgoing, params.currentUserMessage, emergencyTarget(policy.R, physicalLimit, attempt), countInput, message => { evicted.push(message) })
      if (!reduced || countInput(reduced) >= countInput(outgoing)) break
      await Promise.all(evicted.map(message => params.archive(message)))
      params.transcript.replaceAll(...reduced)
      outgoing = resyncOutgoing()
      stages.push("structural-digest")
      params.turn.hasCompactedInTurn = true
    }
  }

  if (stages.length) {
    params.turn.hasCompactedInTurn = true
    if (!stages.includes("server-compaction")) {
      params.setCompactionState(`${economyRawCount} сообщений → ${outgoing.length}; ступени: ${stages.join(", ")}`)
    }
    // ARCH7 §2.6 (7.6): SessionStart:compact — ключевой контекст после компакции (мягко: сбой хука не роняет ход).
    const compactionContext = decision.action !== "STALE_MASK_ONLY" ? await params.afterCompaction?.().catch(() => null) : null
    stateContent = params.buildState(true, { outgoing, stale: staleFileReads(outgoing), ...(compactionContext ? { compactionContext } : {}) })
    stateTokens = estimateTextTokens(stateContent)
    refreshSnapshot()
    if (!snapshot.fits) throw new Error(`Недостаточно места для защищённого контекста. Нажмите «Сжать контекст» или сократите выбранные вложения. Лимит ввода: ${snapshot.inputLimit}.`)
    await saveContextViewAsync(params.chatId, outgoing, { automatic: params.context.automaticViews && !stages.includes("server-compaction") })
    // ARCH7 §3.3 (7.6): сохранённый префикс — база порога следующей компакции.
    if (decision.action !== "STALE_MASK_ONLY") params.noteRetained?.(countInput(outgoing))
    const integrity = params.transcript.assertProtocolIntegrity()
    if (!integrity.ok) params.logger.warn(`[transcript] protocol integrity after compaction: ${integrity.problems.join("; ")}`)
  }
  params.logger.info(`[context] event=budget ${JSON.stringify({ ...snapshot, stages })}`)
  if (stages.length || providerCompactionCalled) {
    await recordContextEvent(params.chatId, {
      reason: policy.reason,
      engine: stages.includes("server-compaction") ? "Anthropic" : "локально",
      before: beforeCompaction,
      after: countInput(outgoing),
      cost: providerCompactionCost,
      stages,
    }).catch(error => params.logger.warn(`[context] event=journal-unavailable error=${String(error)}`))
  }
  // X13/X15: вид запроса (транскрипт не меняется, recall находит оригиналы).
  const methods = applyContextMethods(outgoing, params.context)
  if (methods.stages.length) {
    params.logger.info(`[context] event=context-methods ${JSON.stringify({ stages: methods.stages, before: countInput(outgoing), after: countInput(methods.messages) })}`)
    outgoing = methods.messages
    refreshSnapshot()
  }
  const reviewed = params.reviewStep ? await params.reviewStep(economyChanged, outgoing, tools()) : { outgoing, maxOutputTokens: undefined }
  if (!reviewed) return null
  // ТЗ-АРХ-4-АУДИТ (P1-03): финальная форма запроса неизменяема ПОСЛЕ review.
  // Раньше review возвращал изменённое тело/схемы/лимит, а отправка шла со
  // snapshot ДО review (его maxOutputTokens/оценка описывали другое тело).
  // Теперь snapshot пересчитывается по ФАКТИЧЕСКОМУ отправляемому телу;
  // если проверенный состав не помещается в окно — безопасная остановка ДО
  // транспорта, а не молчаливая отправка непроверенного тела.
  if (reviewed.outgoing !== outgoing) {
    outgoing = reviewed.outgoing
    refreshSnapshot()
    if (!snapshot.fits) {
      params.logger.warn(`[context] event=review-body-overflow estimate=${countInput(outgoing)} limit=${snapshot.inputLimit}`)
      throw new Error(`Проверенный состав запроса (${countInput(outgoing)} входных токенов) не помещается в окно модели (${snapshot.inputLimit}). Запрос не отправлен: уменьшите состав в редакторе запроса.`)
    }
  }
  return {
    outgoing: reviewed.outgoing,
    tools: tools(),
    maxOutputTokens: reviewed.maxOutputTokens,
    policy,
    snapshot,
    stateContent,
    stateTokens,
    countInput,
    stages,
    compactionOccurred: stages.length > 0,
    providerCompactionCost,
    providerCompactionCalled,
    beforeCompaction,
  }

  async function physical(maskOnly: boolean) {
    const originals: ChatMessage[] = []
    const compacted = compactPhysically(outgoing, {
      replaceStale: true,
      losslessOnly: maskOnly,
      ...(maskOnly ? { staleAllow } : {}),
      limit: snapshot.inputLimit,
      target: Math.max(0, policy.R - stateTokens),
      count: countInput,
      messageCount: message => params.budget.countMessage(message),
      archive: message => { originals.push(message) },
      ...(params.codeOutline ? { codeOutline: params.codeOutline } : {}),
      fits: value => params.budget.snapshot(countInput(value), {
        body: params.compactionClient().previewBody?.({ messages: value, tools: tools(), maxOutputTokens: params.budget.outputNeed, ephemeralState: stateContent }),
        images: value.flatMap(message => message.images ?? []),
      }).fits,
    })
    const prefixRewritten = stages.some(stage => stage !== "oversized-user")
    const suffixTokens = compacted.firstChangedIndex === undefined ? 0 : outgoing.slice(compacted.firstChangedIndex + 1).reduce((sum, message) => sum + params.budget.countMessage(message), 0)
    const accept = acceptPhysicalCompaction({
      paysOff: compactionPaysOff(policy, countInput(outgoing), countInput(compacted.messages), suffixTokens),
      fits: params.budget.snapshot(countInput(outgoing)).fits,
      prefixRewritten,
      stages: compacted.stages,
    })
    if (accept && compacted.stages.length) {
      await Promise.all(originals.map(message => params.archive(message)))
      params.transcript.replaceAll(...compacted.messages)
      outgoing = resyncOutgoing()
      stages.push(...compacted.stages)
      params.turn.hasCompactedInTurn = true
      refreshSnapshot()
    }
  }

  async function localCompact() {
    if (await retrofitArtifactsChanged()) stages.push("retrofit-artifacts")
    await applyOversizedUser()
    // X14: хвост хода — сводка дешёвой моделью до маскирования; сбой/нечего сжимать — прежний путь.
    if (params.context.cheapModelSummary && params.cheapSummary && countInput(outgoing) > policy.R) {
      const summarized = await cheapSummaryCompaction(outgoing, params.cheapSummary, { signal: params.signal, contextTokens: snapshot.inputLimit, onError: error => params.logger.warn(`[context] event=cheap-summary-failed error=${String(error)}`) })
      if (summarized && countInput(summarized) < countInput(outgoing)) {
        params.transcript.replaceAll(...summarized)
        outgoing = resyncOutgoing()
        stages.push("cheap-summary")
        refreshSnapshot()
        if (countInput(outgoing) <= policy.R) return
      }
    }
    await physical(false)
    if (params.context.economyStage && countInput(outgoing) > policy.R) {
      const optimized = await params.prepareEconomy(messages, policy)
      economyRawCount = optimized.rawCount
      economyChanged = optimized.changed
      if (optimized.changed) {
        params.transcript.replaceAll(...optimized.messages)
        outgoing = resyncOutgoing()
        // Сводка — тоже компакция: липкий флаг хода (P1-1).
        stages.push("summary")
      }
    }
  }

  /** retrofitArtifacts с переносом результата в транскрипт (sync-обновление). */
  async function retrofitArtifactsChanged(): Promise<boolean> {
    const capped = await retrofitArtifacts(params.chatId, messages, policy.C, Math.min((params.budget.capabilities.maxRequestBytes ?? 16 * 1024 ** 2) / 8, 2 * 1024 ** 2), (params.settings.artifactQuotaMb ?? 500) * 1024 ** 2)
    if (capped === messages) return false
    params.transcript.replaceAll(...capped)
    outgoing = resyncOutgoing()
    return true
  }

  /** oversizedUser: сообщение задания физически больше окна — в источник. */
  async function applyOversizedUser(): Promise<void> {
    const currentUser = params.currentUserMessage
    const oversizedUser = currentUser
      ? outgoing.findIndex(message => message.role === "user" && !message.economyState && !message.economySummary && sourceId(message) === sourceId(currentUser))
      : -1
    if (oversizedUser < 0 || params.budget.snapshot(countInput(outgoing)).fits) return
    const message = outgoing[oversizedUser]!
    const remaining = outgoing.filter((_, index) => index !== oversizedUser)
    const free = snapshot.inputLimit - countInput(remaining)
    if (free <= 0 || countInput([message]) <= free) return
    await params.archive(message)
    const shown = resultWindow(message.content, free, sourceId(message), "file", content => countInput([...remaining, { ...message, content }]) - countInput(remaining))
    outgoing[oversizedUser] = { ...message, content: shown.text, economySource: sourceId(message), economyOriginals: [message] }
    params.transcript.replaceAll(...outgoing)
    outgoing = resyncOutgoing()
    params.emitNote("Сообщение пользователя физически не помещается в окно: полный текст сохранён в источник, доступный через recall.")
    stages.push("oversized-user")
  }
}

/** Дефолтная эконом-политика для вызовов optimizeMessages вне итерации
 * (тесты, подготовка сводки вручную): единственный канал расчёта —
 * context-engine (R3-policy). */
export function defaultEconomyPolicy(contextTokens: number, maxOutputTokens: number, messages: ChatMessage[], tools: ToolDef[]): ContextPolicyResult {
  const budget = new ContextBudget({ maxContextTokens: contextTokens, maxOutputTokens, vision: "none", toolCalling: "native" })
  return computeContextPolicy(budget.snapshot(budget.estimate(messages, tools)), budget.capabilities, THRESHOLD_CURVES.economy, { growths: budget.growth, fixedTokens: budget.estimate(messages.filter(message => message.role === "system"), tools) })
}
