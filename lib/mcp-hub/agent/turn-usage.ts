import type { WorkerCompletion } from "../protocol"
import { emptyRequestComposition, type RequestComposition } from "./request-metrics"
export interface TurnTokenUsage {
  inputTokens: number; outputTokens: number; requests: number
  networkRequests?: number; firstRequestCacheShare?: number; apiErrors?: Record<string, number>; autoRetries?: Record<string, number>
  auxiliaryRequests?: number; auxiliaryCost?: number; auxiliaryCostIncomplete?: boolean; contextOverflowErrors?: number
  weightedWorkingInputTokens?: number; weightedWorkingInputIncomplete?: boolean
  cacheReadInputTokens?: number; cacheCreationInputTokens?: number; reasoningTokens?: number; cacheSavings?: number; cost?: number
  /** ТЗ-c22 (E-07): счётчики срабатывания механик экономии + паразитные
   *  перечитывания — данные A/B-бенчмарка §8.3 (жёсткие ворота приёмки). */
  economyCounters?: {
    deltaReadsApplied?: number
    deltaReadTokensSaved?: number
    skeletonGuardHits?: number
    scoutCalls?: number
    phaseCheckpointsTriggered?: number
    phaseCheckpointTokensReclaimed?: number
    reReadsAfterEdit?: number
    reReadsAfterScout?: number
  }
  /** ТЗ-c22 (E-07): эффективные оплачиваемые входные токены с учётом тарифа
   *  кэша (= weightedWorkingInputTokens, экспортирован под именем ТЗ) и
   *  cacheHitRate хода. */
  inputEstimated: boolean; outputEstimated: boolean; inputIncomplete: boolean; outputIncomplete: boolean
  /** ТЗ(13) H0: суммарный состав основных запросов хода (оценка по блокам). */
  requestComposition?: RequestComposition
}
export class TurnUsageMeter {
  private value: TurnTokenUsage = { inputTokens: 0, outputTokens: 0, requests: 0, inputEstimated: false, outputEstimated: false, inputIncomplete: false, outputIncomplete: false }
  private pending = 0
  private requestInputs: number[] = []
  /** Вход каждого завершённого неслужебного запроса: нужен для медианы в бюджете хода. */
  getRequestInputs(): number[] { return [...this.requestInputs] }
  /** S21, Д3: число уже учтённых неслужебных запросов хода — без копирования
   * массива; точка испускания request-usage определяет по нему, «first» это
   * запрос или последующий («tool-round»/«auto-continuation»). */
  countedMainRequests(): number { return this.requestInputs.length }
  /** ТЗ(13) H0: накопить состав одного основного запроса хода. */
  observeComposition(composition: RequestComposition) {
    const totals = this.value.requestComposition ??= emptyRequestComposition()
    totals.requests += composition.requests
    for (const key of ["systemTokens", "toolSchemaTokens", "toolCount", "historyTokens", "toolResultTokens", "taskTokens", "imageTokens"] as const) totals[key] += composition[key]
  }
  /** ТЗ-c22 (E-07): инкремент счётчика механики экономии (или суммы, как у
   *  deltaReadTokensSaved) — вызывается контуром сессии по факту срабатывания. */
  observeEconomyCounter(name: keyof NonNullable<TurnTokenUsage['economyCounters']>, amount = 1) {
    const counters = this.value.economyCounters ??= {}
    counters[name] = (counters[name] ?? 0) + amount
  }
  /** ТЗ-c22 (E-07): cacheHitRate хода — доля кэшированных входных токенов. */
  cacheHitRate(): number | undefined {
    const input = this.value.inputTokens
    const read = this.value.cacheReadInputTokens
    if (!input || read === undefined) return undefined
    return read / input
  }
  /** ТЗ-c22 (E-07): эффективные оплачиваемые входные токены (тариф кэша
   *  учтён; undefined, когда провайдер не отчитал кэш-поля). */
  effectiveBillableInputTokens(): number | undefined {
    return this.value.weightedWorkingInputIncomplete ? undefined : this.value.weightedWorkingInputTokens
  }
  begin(auxiliary = false) {
    this.pending++; this.value.requests++
    if(auxiliary)this.value.auxiliaryRequests=(this.value.auxiliaryRequests??0)+1
  }
  /** Local admission rejected this attempt before transport. */
  notSent(auxiliary = false) {
    this.pending = Math.max(0, this.pending - 1)
    this.value.requests = Math.max(0, this.value.requests - 1)
    if(auxiliary)this.value.auxiliaryRequests=Math.max(0,(this.value.auxiliaryRequests??0)-1)
  }
  /** ТЗ-АРХ-4-АУДИТ (P1-01): эквивалентные платные входные токены считает
   * ЕДИНЫЙ нормализатор pricing.equivalentInputTokens по реальному тарифу
   * АРЕНДЫ (провайдер×модель, TTL-бакеты кэша) — раньше здесь были жёсткие
   * коэффициенты 0,1/1,25/2 (тарифы Anthropic) для всех провайдеров.
   * equivalentInput === undefined → тариф неизвестен: метрика становится
   * incomplete (unknown ≠ 0), бюджет честно уходит на сырой вход. */
  complete(completion: WorkerCompletion, auxiliary = false, equivalentInput?: number) {
    this.pending = Math.max(0, this.pending - 1)
    if(auxiliary) {
      if(typeof completion.cost==='number' && Number.isFinite(completion.cost) && completion.cost>=0)this.value.auxiliaryCost=(this.value.auxiliaryCost??0)+completion.cost
      else this.value.auxiliaryCostIncomplete=true
    } else {
      if (Number.isFinite(completion.usage.inputTokens) && completion.usage.inputTokens > 0) this.requestInputs.push(completion.usage.inputTokens)
      const input=completion.usage.inputTokens,read=completion.usage.cacheReadInputTokens,write=completion.usage.cacheCreationInputTokens,hour=completion.usage.cacheCreation1hInputTokens??0
      if(completion.usageReported?.input===false || ![input,read,write,hour].every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0) || read!+write!>input || hour>write!)this.value.weightedWorkingInputIncomplete=true
      else if (typeof equivalentInput !== "number" || !Number.isFinite(equivalentInput) || equivalentInput < 0) this.value.weightedWorkingInputIncomplete=true
      else this.value.weightedWorkingInputTokens=(this.value.weightedWorkingInputTokens??0)+equivalentInput
    }
    if (this.value.firstRequestCacheShare === undefined && completion.usage.inputTokens > 0) this.value.firstRequestCacheShare = (completion.usage.cacheReadInputTokens ?? 0) / completion.usage.inputTokens
    this.value.networkRequests = (this.value.networkRequests ?? 0) + (completion.requestAttempts ?? 1)
    for (const [target, source] of [["apiErrors", completion.apiErrors], ["autoRetries", completion.compatibilityRetries]] as const) {
      const totals = this.value[target] ??= {}
      for (const [key, count] of Object.entries(source ?? {})) totals[key] = (totals[key] ?? 0) + count
    }
    if (typeof completion.cacheSavings === "number" && Number.isFinite(completion.cacheSavings)) this.value.cacheSavings = (this.value.cacheSavings ?? 0) + completion.cacheSavings
    if (typeof completion.cost === "number" && Number.isFinite(completion.cost)) this.value.cost = (this.value.cost ?? 0) + completion.cost
    for (const key of ["cacheReadInputTokens", "cacheCreationInputTokens", "reasoningTokens"] as const) {
      const amount = completion.usage[key]
      if (typeof amount === "number" && Number.isFinite(amount) && amount >= 0) this.value[key] = (this.value[key] ?? 0) + amount
    }
    for (const side of ["input", "output"] as const) {
      const key = `${side}Tokens` as const, amount = completion.usage[key]
      if (!Number.isFinite(amount) || amount < 0) { this.value[`${side}Incomplete`] = true; continue }
      this.value[key] += amount
      const reported = completion.usageReported?.[side] ?? amount > 0
      if (!reported) {
        if (amount > 0) this.value[`${side}Estimated`] = true
        else this.value[`${side}Incomplete`] = true
      }
    }
  }
  fail(auxiliary=false) { this.pending = Math.max(0, this.pending - 1); this.value.inputIncomplete = true; this.value.outputIncomplete = true; if(auxiliary)this.value.auxiliaryCostIncomplete=true;else this.value.weightedWorkingInputIncomplete=true }
  contextOverflow() { this.value.contextOverflowErrors=(this.value.contextOverflowErrors??0)+1 }
  snapshot(): TurnTokenUsage {
    return { ...this.value, inputIncomplete: this.value.inputIncomplete || this.pending > 0, outputIncomplete: this.value.outputIncomplete || this.pending > 0 }
  }
}
export function aggregateTurnUsage(usages: TurnTokenUsage[]): TurnTokenUsage {
  const result: TurnTokenUsage = { inputTokens: 0, outputTokens: 0, requests: 0, inputEstimated: false, outputEstimated: false, inputIncomplete: false, outputIncomplete: false }
  for (const usage of usages) {
    result.inputTokens += usage.inputTokens; result.outputTokens += usage.outputTokens; result.requests += usage.requests
    result.networkRequests = (result.networkRequests ?? 0) + (usage.networkRequests ?? usage.requests)
    if (result.firstRequestCacheShare === undefined) result.firstRequestCacheShare = usage.firstRequestCacheShare
    for (const key of ["apiErrors", "autoRetries"] as const) for (const [reason, count] of Object.entries(usage[key] ?? {})) { const target = result[key] ??= {}; target[reason] = (target[reason] ?? 0) + count }
    for (const key of ["cacheReadInputTokens", "cacheCreationInputTokens", "reasoningTokens", "cacheSavings", "cost", "auxiliaryRequests", "auxiliaryCost", "weightedWorkingInputTokens", "contextOverflowErrors"] as const) if (usage[key] !== undefined) result[key] = (result[key] ?? 0) + usage[key]!
    if (usage.requestComposition) {
      const totals = result.requestComposition ??= emptyRequestComposition()
      totals.requests += usage.requestComposition.requests
      for (const key of ["systemTokens", "toolSchemaTokens", "toolCount", "historyTokens", "toolResultTokens", "taskTokens", "imageTokens"] as const) totals[key] += usage.requestComposition[key]
    }
    for (const key of ["inputEstimated", "outputEstimated", "inputIncomplete", "outputIncomplete", "auxiliaryCostIncomplete", "weightedWorkingInputIncomplete"] as const) result[key] ||= usage[key] === true
  }
  return result
}
export function formatTurnTokenUsage(usage: TurnTokenUsage | undefined): string {
  if (!usage || !usage.requests) return "токены: нет данных"
  const count = (value: number, estimated: boolean, incomplete: boolean) => incomplete && value === 0 ? "нет данных" : `${incomplete ? "≥" : estimated ? "≈" : ""}${value.toLocaleString("ru-RU")}`
  const total = usage.inputTokens + usage.outputTokens
  const cache = usage.cacheReadInputTokens ? ` · из кеша: ${usage.cacheReadInputTokens.toLocaleString("ru-RU")} токенов${usage.cacheSavings !== undefined ? ` (экономия ≈ $${usage.cacheSavings.toFixed(4)})` : ""}` : ""
  return `Вход ${count(usage.inputTokens, usage.inputEstimated, usage.inputIncomplete)} · Выход ${count(usage.outputTokens, usage.outputEstimated, usage.outputIncomplete)} · Итого ${count(total, usage.inputEstimated || usage.outputEstimated, usage.inputIncomplete || usage.outputIncomplete)} ток.${cache}`
}
