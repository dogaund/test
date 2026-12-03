import type { CompleteOptions } from "../delegate/llm-client"
import type { ChatMessage, ToolDef, WorkerCompletion } from "../protocol"
import type { ActiveRun, EndpointLease, AgentEvent } from "./session-types"
import type { AgentChat } from "./types"
import type { ContextBudget } from "./context-budget"
import type { ContextPolicyResult } from "./context-policy"
import type { EconomyOptions } from "./token-economy"
import { getChat, getChatMetadata, getProject } from "./store"
import { readTokenEconomyProfile } from "./core/policy/settings-snapshot"
import { completionSpecOf } from "./core/policy/build"
import { modeOf } from "./core/policy/mode"
import { CONTEXT_TABLE } from "./core/policy/table"
import { applyManualCompaction, compactionScope } from "./manual-compaction"
import { restoreContextViewAsync, saveContextViewAsync } from "./context-archive"
import { attachWorkingSet } from "./working-set"
import { sourceId, restoreEconomyMessages } from "./summary-selection"
import { optimizeMessages, newEconomyBudget, messagesTokens } from "./token-economy"
import { readEconomyMetrics, saveEconomyMetrics, readManualCompaction, saveManualCompaction, economyHash } from "./token-economy-store"
import { recordContextEvent } from "./context-journal"
import { recordRequest } from "./request-journal"
import { budgetForProvider } from "./context-budget"
import { forkSummaryRequest, preferCachedSummary } from "./summary-fork"
import { resolvedPricing, completionCost } from "../delegate/pricing"
import { effectiveCacheTtlSeconds } from "../delegate/capabilities/cache-policy"
import { REASON_LABEL } from "./context-policy"

export interface EconomyApplyDeps {
  acquire: (pool: "worker" | "router" | "summary" | "vision", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean; maxOutputTokens?: number; exclude?: string | string[] }) => EndpointLease | null
  /** Ауксилиарный вызов с ревью (run задан) — reviewedAuxiliaryCompletion сессии. */
  auxiliaryCompletion: (run: ActiveRun, lease: EndpointLease, options: CompleteOptions) => Promise<WorkerCompletion>
  /** Экономные опции (economyOptionsFor — core/context-helpers). */
  economyOptions: (chatId: string, messages: ChatMessage[], tools: ToolDef[], contextTokens: number, maxOutputTokens: number, policy: ContextPolicyResult) => EconomyOptions
  /** Стабильные sourceId рендера истории чата (для приёмки сводок). */
  renderSourceIds: (chat: AgentChat) => Set<string>
  emit: (run: ActiveRun, event: AgentEvent) => void
  logger: { info?: (message: string) => void; warn: (message: string) => void }
  /** Регуляторы кэша форка сводки и последних запросов (модульные Map сессии). */
  forkCacheHit: Map<string, number>
  lastContextRequests: Map<string, number>
}

/**
 * ТЗ-АРХ-3 (§3.2.2): applyEconomySummary — экономная подготовка контекста
 * (кэш сводок + LLM-суммаризация из token-economy), вынесена из session.ts
 * (бюджет строк KPI §3.0). Вызывается ИСКЛЮЧИТЕЛЬНО из ветки LOCAL_COMPACT
 * ContextEngine при mode === "economy" && countInput > R (§3.1.6) — при
 * NOOP / STALE_MASK_ONLY экономный контур не запускается вовсе.
 */
export async function applyEconomySummary(deps: EconomyApplyDeps, chatId: string, messages: ChatMessage[], tools: ToolDef[], contextTokens: number, maxOutputTokens: number, signal: AbortSignal, run: ActiveRun | undefined, regenerateId: string | undefined, preserveThinking: boolean | undefined, contextBudget: ContextBudget | undefined, policy: ContextPolicyResult, skipGenerate = false, forceSummary = false, mainLease: EndpointLease | undefined, inTurnCompaction = false) {
    const initial = getChat(chatId)

    messages = messages.filter(m => !m.economyState).map(m => !m.economyPinned && (m.economyManual || initial?.economyPins?.includes(sourceId(m))) ? { ...m, economyPinned: true, economySource: sourceId(m) } : m)
    if (!inTurnCompaction) {
      if (initial) messages = applyManualCompaction(initial, messages)
      messages = await restoreContextViewAsync(chatId, messages)
    }
    // ARCH6 §4.2: стадия экономии — поле контекстной оси режима чата.
    if (!initial || !CONTEXT_TABLE[modeOf(initial).context].economyStage) return {messages, changed:false, rawCount: messages.length, summaryIds:[] as string[]}
    const opts = {...deps.economyOptions(chatId,messages,tools,contextTokens,maxOutputTokens,policy),regenerateId,contextBudget,forceSummary,
      /** ТЗ-АРХ-2 (§3.1): основной цикл итерации УЖЕ выполнил свой проход
       * compactPhysically — повторный запуск внутри previewEconomy (третий
       * проход на итерацию) отключён; previewEconomy с полным конвейером
       * остаётся только UI-инспектору request-preview.ts. */
      ...(inTurnCompaction ? {skipPhysicalCompaction: true} : {}),
      }
    const stamp = economyHash({messages:initial.messages.filter(m=>m.role!=="system-note"),pins:initial.economyPins,profile:opts.profile})
    const valid = () => {
      const chat = getChat(chatId)
      return !!chat && CONTEXT_TABLE[modeOf(chat).context].automaticViews && economyHash({messages:chat.messages.filter(m=>m.role!=="system-note"),pins:chat.economyPins,profile:readTokenEconomyProfile()}) === stamp
    }
    const abort = new AbortController()
    if (run) run.economyAbort = abort
    const budget = run ? (run.economyBudget ??= newEconomyBudget()) : newEconomyBudget()
    const started = Date.now()
    const previous = {...budget}
    let failedSummaryEndpoint: string | undefined
    const result = await optimizeMessages({...opts, budget, signal:AbortSignal.any([signal,abort.signal]),valid,
      generate:skipGenerate ? undefined : async (input,output,summarySignal,sources) => {
        let lease = deps.acquire('summary',messagesTokens(input),null,{requireTools:false,maxOutputTokens:output,exclude:failedSummaryEndpoint})
        let summaryTools:ToolDef[]=[]
        const forkPrefix=run?.lastOutgoing ?? messages
        const fork=mainLease && forkSummaryRequest(forkPrefix,input[0].content,sources??[])
        const mainKey=mainLease ? `${mainLease.providerId}/${mainLease.model}` : ''
        const forkBudget=mainLease && budgetForProvider(mainLease.client.provider,mainLease.contextTokens,Math.min(output,mainLease.maxOutputTokens))
        const warm=!policy?.coldCache && Date.now()-(deps.lastContextRequests.get(chatId+':'+mainKey)??0)<(contextBudget?.capabilities.cacheTtlSeconds??(mainLease ? effectiveCacheTtlSeconds(mainLease.client.provider,chatId) : 300))*1000
        const same=mainLease && lease?.providerId===mainLease.providerId && lease.model===mainLease.model
        const cheaper=mainLease && lease && mainLease.client.provider.pricing && lease.client.provider.pricing && preferCachedSummary(resolvedPricing(mainLease.client.provider),resolvedPricing(lease.client.provider),messagesTokens(forkPrefix),fork ? messagesTokens(fork.slice(-1)):0,messagesTokens(input),output,warm && (deps.forkCacheHit.get(chatId+':'+mainKey) ?? 1) >= .5)
        if(mainLease && fork && forkBudget?.snapshot(forkBudget.estimate(fork,tools)).fits && failedSummaryEndpoint!==mainKey && (same || cheaper || !lease)) {
          const cachedLease=same ? lease : deps.acquire(completionSpecOf(modeOf(initial)).planTurn?'worker':getProject(initial.projectId)?.settings.poolMode==='router'?'router':'worker',forkBudget.estimate(fork,tools),mainKey,{requireTools:tools.length>0,maxOutputTokens:output})
          if(cachedLease){lease=cachedLease;input=fork;summaryTools=tools}
        }
        if (!lease) throw new Error('Рабочая модель сводки недоступна или ожидает квоту')
        const selectedBudget=budgetForProvider(lease.client.provider,lease.contextTokens,Math.min(output,lease.maxOutputTokens))
        if (selectedBudget.snapshot(selectedBudget.estimate(input,summaryTools)).deficit>0) throw new Error('Часть истории не помещается в окно модели сводки')
        const begin = Date.now()
        let summarySent=false
        const isFork=!!fork && input===fork
        try {
          // fork обязан совпасть с основным запросом по tool_choice и thinking, иначе кэш сообщений инвалидируется
          const options:CompleteOptions={messages:input,tools:summaryTools,cacheKey:isFork?chatId:undefined,...(isFork ? {reasoningEffort:run?.lastReasoningEffort} : {allowedToolNames:[]}),maxOutputTokens:Math.min(output,lease.maxOutputTokens),signal:summarySignal,timeoutMs:Math.min(lease.requestTimeoutMs,opts.profile.timeoutSeconds*1000),
            onRequestBody:body=>{summarySent=true;try {recordRequest(chatId,lease.providerId,lease.model,body,{runId:run?.runId,revision:stamp,reason:"Структурированная сводка"})} catch(error) {deps.logger.warn(String(error))}}}
          const completion = run ? await deps.auxiliaryCompletion(run,lease,options) : await lease.client.complete(options)
          failedSummaryEndpoint = undefined
          if(isFork){
            const prefixTokens=messagesTokens(forkPrefix),cacheRead=completion.usage.cacheReadInputTokens??0,ratio=prefixTokens>0?Math.min(1,cacheRead/prefixTokens):0,key=chatId+':'+mainKey
            deps.forkCacheHit.set(key,.7*(deps.forkCacheHit.get(key)??ratio)+.3*ratio)
            if(deps.forkCacheHit.size>1000)deps.forkCacheHit.delete(deps.forkCacheHit.keys().next().value!)
            deps.logger.info?.(`[context] event=summary-fork cacheRead=${cacheRead} prefix=${prefixTokens}`)
          }
          lease.success({latencyMs:Date.now()-begin,outputTokens:completion.usage.outputTokens,genMs:completion.timing.genMs,ttftMs:completion.timing.ttftMs})
          return {completion,model:`${lease.providerId}/${lease.model}`,cost:completion.cost ?? completionCost(completion.usage,lease.client.provider)}
        } catch(error) {if(!summarySignal.aborted) {lease.failure(error);failedSummaryEndpoint=`${lease.providerId}/${lease.model}`}if(error && typeof error==="object")Object.assign(error,{summarySent});throw error}
      }})
    if (budget.requests > previous.requests) await recordContextEvent(chatId,{reason:policy?.reason?REASON_LABEL[policy.reason]:'вручную',engine:'локальная сводка',before:result.before,after:result.afterSummary,cost:budget.unknownCostRequests>previous.unknownCostRequests?null:budget.cost-previous.cost,stages:['summary']}).catch(error=>deps.logger.warn(`[context] event=journal-unavailable error=${String(error)}`))
    if(run) {run.economyAbort = undefined;run.economySummaries=result.summaries}
    const old=readEconomyMetrics(chatId)
    try {if(getChatMetadata(chatId))saveEconomyMetrics(chatId,{...old,configuredSummaryCost:(old?.configuredSummaryCost??0)+budget.cost-previous.cost,unknownCostRequests:(old?.unknownCostRequests??0)+budget.unknownCostRequests-previous.unknownCostRequests,before:result.before,afterRules:result.afterRules,afterSummary:result.afterSummary,
      requests:(old?.requests??0)+budget.requests-previous.requests,inputTokens:(old?.inputTokens??0)+budget.inputTokens-previous.inputTokens,
      outputTokens:(old?.outputTokens??0)+budget.outputTokens-previous.outputTokens,estimatedFailedInputTokens:(old?.estimatedFailedInputTokens??0)+budget.failedInputTokens-previous.failedInputTokens,
      failures:(old?.failures??0)+budget.failures-previous.failures,cacheHits:(old?.cacheHits??0)+result.cacheHits,
      preparationMs:(old?.preparationMs??0)+Date.now()-started,status:result.status,updatedAt:Date.now()})} catch(error) {deps.logger.warn(`Не удалось сохранить статистику экономии: ${String(error)}`)}
    signal.throwIfAborted()
    if (!valid()) return {messages,changed:false,rawCount:messages.length}
    if(result.summaries.length) {
      const project=getProject(initial.projectId)
      if(project)result.messages=await attachWorkingSet(result.messages,messages,project.dir,policy?.R??contextTokens,contextBudget?.snapshot(contextBudget.estimate(result.messages,tools)).free)
      result.afterSummary=contextBudget?.estimate(result.messages,tools)??messagesTokens(result.messages)
      {
        if (!inTurnCompaction) await saveContextViewAsync(chatId,result.messages,{automatic:true})
        if(project) {
          const stable=deps.renderSourceIds(initial)
          const accepted=result.summaries.flatMap(summary=>{
            const view=result.messages.find(message=>message.economySummary===summary.id)
            const sourceIds=restoreEconomyMessages(view?.economyOriginals??[]).map(sourceId)
            return sourceIds.length && sourceIds.every(id=>stable.has(id)) ? [{...summary,automatic:true,sourceIds,workingSetText:view?.economyWorkingSetText}] : []
          })
          if(accepted.length) {
            const scope=compactionScope(initial),current=readManualCompaction(chatId),covered=new Set(accepted.flatMap(summary=>summary.sourceIds))
            const previous=current?.scope===scope?current.summaries:[]
            saveManualCompaction(chatId,{scope,summaries:[...previous.filter(summary=>!summary.sourceIds.some(id=>covered.has(id))),...accepted],restoredSourceIds:current?.scope===scope?current.restoredSourceIds:undefined,historyRevision:current?.scope===scope?current.historyRevision:undefined})
          }
        }
      }
    }
    void preserveThinking
    if(run && (result.before!==result.afterSummary || result.needsSummary)) deps.emit(run,{type:"note",text:`Экономия: ≈${result.before} → ${result.afterSummary} токенов. ${result.status}`})
    return {messages:result.messages,rawCount:result.messages.length,changed:economyHash(result.messages.map(({role,content,toolCalls,toolCallId,images})=>({role,content,toolCalls,toolCallId,images})))!==economyHash(messages.map(({role,content,toolCalls,toolCallId,images})=>({role,content,toolCalls,toolCallId,images}))),status:result.status,needsSummary:result.needsSummary,summaryIds:result.summaries.map(s=>s.id)}
}
