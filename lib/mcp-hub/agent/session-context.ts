import crypto from "node:crypto"
import { applyManualCompaction, compactionScope } from "./manual-compaction"
import { generateCumulativeSummary, planManualSummary } from "./manual-summary"
import { SummaryFormatError } from "../history-summary"
import { forkSummaryRequest } from "./summary-fork"
import { readManualCompaction, saveManualCompaction, economyHash, beginEconomyPreparation, finishEconomyPreparation } from "./token-economy-store"
import { restoreContextView, saveContextViewAsync } from "./context-archive"
import { serverCompaction } from "./server-compaction"
import { attachWorkingSet } from "./working-set"
import { budgetForProvider, type ContextBudget } from "./context-budget"
import type { ContextPolicy } from "./context-policy"
import { computeContextPolicy } from "./core/context-engine"
import { economyOptionsFor as economyOptionsForEngine } from "./core/context-helpers"
import { recordContextEvent } from "./context-journal"
import { refreshContextModel } from "../delegate/capabilities/context-model"
import { completionCost } from "../delegate/pricing"
import type { TurnPolicy } from "./core/policy/build"
import { livePolicy } from "./core/policy/live"
import { accessOverride, modeOf, storedContextFlag, storedEconomyFlag, syncStoredContextMode } from "./core/policy/mode"
import { CONTEXT_TABLE, THRESHOLD_CURVES } from "./core/policy/table"
import { readRawTokenEconomy, readTokenEconomyProfile } from "./core/policy/settings-snapshot"
import { shareEconomyPreparation, cancelEconomyPreparations } from "./token-economy-flight"
import { previewEconomy, newEconomyBudget, messagesTokens, sourceId, replaceGroup } from "./token-economy"
import { requestBlocks, applyRequestEdits, selectRequestBlocks, selectionError, blockTokens, type RequestSelection, type RequestTextPart, type RequestReview } from "./request-preview"
import { identifyRequestBlocks, applyRequestExclusions, mergeRequestExclusions } from "./request-exclusions"
import { currentContextState } from "./context-state"
import { readNotes } from "./notes"
import { imageDimsFromBase64, visionTokensFor } from "./image-dims"
import { estimateTextTokens } from "./token-estimate"
import { readTextAttachment } from "./attachments"
import { renderAttachmentText } from "./request-builder"
import { recordRequest } from "./request-journal"
import { DELEGATE_TOOL_ALIASES } from "./delegation-context"
import { applyEconomySummary } from "./economy-apply"
import { getChat, getProject, setChatRequestExclusions, setChatTokenEconomy } from "./store"
import type { CompleteOptions } from "../delegate/llm-client"
import type { ChatMessage, ToolDef, WorkerCompletion } from "../protocol"
import type { AgentAttachment, AgentChat, AgentProject } from "./types"
import type { ActiveRun, AgentDeps, AgentEvent, EndpointLease } from "./session-types"

/**
 * ARCH5 §3.5: контекстные сервисы сессии, вынесенные из session.ts (фасад
 * ≤ 900 строк): предпросмотр/валидация состава запроса, ручное и фоновое
 * сжатие, подготовка сводки, экономная подготовка (applyEconomySummary).
 * Ось 2 (контекст и экономия) — без решений о цели, доступе и бюджете.
 */

import { lastContextRequests, forkCacheHit } from "./context-request-clock"
export { lastContextRequests, forkCacheHit }

export interface SessionContextPort {
  readonly deps: AgentDeps
  readonly runs: Map<string, ActiveRun>
  readonly chatBudgets: Map<string, Map<string, ContextBudget>>
  readonly compactions: Map<string, AbortController>
  toolsForTurn(project: AgentProject, policy: TurnPolicy, chatId?: string): ToolDef[]
  buildMessages(chat: AgentChat, project: AgentProject, policy: TurnPolicy, canDelegate?: boolean, textParts?: Map<number, RequestTextPart[]>, precomputedTools?: ToolDef[]): ChatMessage[]
  emit(run: ActiveRun, event: AgentEvent): void
  auxiliaryCompletion(run: ActiveRun, lease: EndpointLease, options: CompleteOptions): Promise<WorkerCompletion>
}

export class SessionContextService {
  constructor(private readonly port: SessionContextPort) {}

  liveEconomySummary(chatId:string,id:string) {return this.port.runs.get(chatId)?.economySummaries?.find(s=>s.id===id) ?? null}

  originalHistory(chatId:string) {
    const chat=getChat(chatId),project=chat&&getProject(chat.projectId)
    if(!chat||!project)throw new Error("Чат не найден")
    return this.port.runs.get(chatId)?.economyRawMessages ?? this.port.buildMessages(chat,project,livePolicy(chat))
  }

  cancelEconomy(chatId: string) {
    this.port.compactions.get(chatId)?.abort()
    const run=this.port.runs.get(chatId), latest=getChat(chatId)
    run?.economyAbort?.abort()
    cancelEconomyPreparations(chatId)
    if(run?.liveChat && latest) {syncStoredContextMode(run.liveChat,latest);run.liveChat.economyPins=latest.economyPins}
  }
  /** ТЗ-АРХ-3 (§3.2.2): экономная подготовка — applyEconomySummary (agent/economy-apply.ts). */
  async prepareEconomy(chatId: string, messages: ChatMessage[], tools: ToolDef[], contextTokens: number, maxOutputTokens: number, signal: AbortSignal, run: ActiveRun | undefined, regenerateId: string | undefined, preserveThinking: boolean | undefined, contextBudget: ContextBudget | undefined, policy: ReturnType<typeof ContextPolicy>, skipGenerate = false, forceSummary = false, mainLease: EndpointLease | undefined, skipPhysicalCompaction = false) {
    return applyEconomySummary({
      acquire: (pool, tokens, forced, opts) => this.port.deps.acquire(pool, tokens, forced, opts),
      auxiliaryCompletion: (auxRun, lease, options) => this.port.auxiliaryCompletion(auxRun, lease, options),
      economyOptions: (econChatId, econMessages, econTools, econContext, econOutput, econPolicy) => economyOptionsForEngine(econChatId, econMessages, econTools, econContext, econOutput, econPolicy, run?.config?.runtime.economyProfile ?? readTokenEconomyProfile()),
      renderSourceIds: chat => {
        const project = getProject(chat.projectId)
        return project ? new Set(this.port.buildMessages(chat, project, livePolicy(chat)).map(sourceId)) : new Set<string>()
      },
      emit: (auxRun, event) => this.port.emit(auxRun, event),
      logger: this.port.deps.host.logger,
      forkCacheHit,
      lastContextRequests,
    }, chatId, messages, tools, contextTokens, maxOutputTokens, signal, run, regenerateId, preserveThinking, contextBudget, policy, skipGenerate, forceSummary, mainLease, skipPhysicalCompaction)
  }
  async compactContext(chatId:string,signal:AbortSignal,resetPins=false,focus?:string) {
    if(this.port.runs.has(chatId))throw new Error("Дождитесь окончания хода")
    if(this.port.compactions.has(chatId))throw new Error("Сжатие уже выполняется")
    const stored=getChat(chatId)
    const chat=stored&&resetPins?{...stored,economyPins:[]}:stored,project=chat&&getProject(chat.projectId)
    if(!chat||!project)throw new Error("Чат не найден")
    const abort=new AbortController()
    this.port.compactions.set(chatId,abort)
    const sharedSignal=AbortSignal.any([signal,abort.signal])
    const stamp=()=>{const current=getChat(chatId);return current?economyHash({messages:current.messages,model:current.model,scope:compactionScope(current),settings:getProject(current.projectId)?.settings,economy:readRawTokenEconomy(),manual:readManualCompaction(chatId)}):''}
    const initialStamp=stamp(),valid=()=>!sharedSignal.aborted && stamp()===initialStamp && !this.port.runs.has(chatId)
    let attemptId:string|undefined
    try {
      sharedSignal.throwIfAborted()
      const policy=livePolicy(chat)
      const tools=this.port.toolsForTurn(project,policy,chat.id)
      const parts=new Map<number,RequestTextPart[]>()
      // c17 (аудит c16, D-11): набор инструментов передаётся в сборку — без
      // повторного toolsForTurn внутри buildMessages.
      const raw=this.port.buildMessages(chat,project,policy,tools.some(t=>DELEGATE_TOOL_ALIASES.has(t.name)),parts,tools)
      const blocks=applyRequestExclusions(identifyRequestBlocks(requestBlocks(raw,tools,raw.length-1,parts)),chat.requestExclusions)
      const selected=applyRequestEdits(raw,tools,blocks,[])
      const messages=restoreContextView(chatId,applyManualCompaction(chat,selected.messages)),before=messagesTokens(messages)
      const serverModel=this.port.deps.previewModel?.(project.settings.poolMode==='router'?'router':'worker',chat.model)
      if(serverModel) {
        await refreshContextModel(serverModel.client.provider,sharedSignal)
        const serverBudget=budgetForProvider(serverModel.client.provider,serverModel.contextTokens,serverModel.maxOutputTokens)
        if(['anthropic-on-demand','openai-endpoint'].includes(serverBudget.capabilities.serverCompaction??'') && readTokenEconomyProfile().compactionEngine!=='local' && !(focus && serverBudget.capabilities.serverCompaction==='openai-endpoint')) {
          let inputTokens=0,outputTokens=0,cost:number|null=0
          let compacted=await serverCompaction({client:serverModel.client,budget:serverBudget,messages,tools:selected.tools,signal:sharedSignal,focus,onUsage:completion=>{inputTokens+=completion.usage.inputTokens;outputTokens+=completion.usage.outputTokens;const amount=completion.cost??(serverModel.client.provider.freeTokens?0:serverModel.client.provider.pricing?completionCost(completion.usage,serverModel.client.provider):null);cost=cost===null || amount===null?null:cost+amount}})
          if(compacted)compacted=await attachWorkingSet(compacted,messages,project.dir,serverBudget.snapshot(serverBudget.estimate(compacted,selected.tools)).inputLimit,serverBudget.snapshot(serverBudget.estimate(compacted,selected.tools)).free)
          if(compacted && valid()) {await saveContextViewAsync(chatId,compacted);const after=serverBudget.estimate(compacted,selected.tools);await recordContextEvent(chatId,{reason:'вручную',engine:serverModel.client.provider.protocol==='anthropic'?'Anthropic':'OpenAI',before:serverBudget.estimate(messages,selected.tools),after,cost,stages:['server-compaction']}).catch(error=>this.port.deps.host.logger.warn(`[context] event=journal-unavailable error=${String(error)}`));return {before,after,inputTokens,outputTokens,canResetPins:false,message:'Контекст сжат провайдером; оригиналы доступны через recall.'}}
        }
      }
      const scope=compactionScope(chat),historyRevision=economyHash(chat.messages),previous=readManualCompaction(chatId)
      const profile={...readTokenEconomyProfile(),rules:false,summary:true,cache:false,minSourceTokens:256}
      const planOptions={messages,saved:previous,scope,historyRevision,profile,pins:chat.economyPins??[]}
      const plan=planManualSummary(planOptions)
      if(plan.current)return {before,after:before,inputTokens:0,outputTokens:0,canResetPins:false,message:'Сжатие актуально.'}
      if(!plan.sources.length) {
        const unpinned=messages.map(m=>chat.economyPins?.includes(sourceId(m)) && !m.economyManual && !m.economySummary?{...m,economyPinned:false}:m)
        const canResetPins=!resetPins && !!chat.economyPins?.length && planManualSummary({...planOptions,messages:unpinned,pins:[]}).sources.length>0
        return {before,after:before,inputTokens:0,outputTokens:0,canResetPins,
          message:canResetPins?'Сжатие блокируют закрепления «Не сокращать». Можно снять их с подтверждением или изменить отдельные флажки в составе запроса.':plan.previousMessages.length?'Новые сообщения пока входят в сохраняемый дословно хвост. Завершённой старой части для обновления сводки ещё нет.':'Нет завершённой истории перед сохраняемым хвостом для сжатия. Незавершённый запрос и защищённые сообщения сохранены.'}
      }
      const role=project.settings.poolMode==='router'?'router':'worker'
      const model=this.port.deps.previewModel?.(role,chat.model) ?? this.port.deps.acquire(role,0,chat.model,{requireTools:false})
      if(!model)throw new Error('Не удалось определить доступное окно рабочей модели')
      profile.timeoutSeconds=Math.max(profile.timeoutSeconds,Math.ceil((model?.requestTimeoutMs??180_000)/1000))
      const budget=newEconomyBudget(),deadline=AbortSignal.timeout(profile.timeoutSeconds*1000)
      const summarySignal=AbortSignal.any([sharedSignal,deadline])
      const newIds=new Set(plan.sources.map(sourceId))
      const replacedTokens=messagesTokens(messages.filter(m=>m.economySummary || newIds.has(sourceId(m))))
      attemptId=beginEconomyPreparation(chatId,initialStamp,profile.timeoutSeconds*1000)
      const result=await generateCumulativeSummary<{completion:WorkerCompletion;model:string;cost:number|null}>({messages:plan.sources,previous:plan.previousMessages,focus,
        contextTokens:model?.contextTokens,modelOutputLimit:model?.maxOutputTokens,signal:summarySignal,valid,
        canRequest:()=>budget.requests<profile.maxRequests,onAttempt:()=>{budget.requests++},
        onResponse:(response,inputTokens)=>{
          budget.inputTokens+=response.completion.usage.inputTokens||inputTokens
          budget.outputTokens+=response.completion.usage.outputTokens||estimateTextTokens(response.completion.text)
          if(response.cost===null)budget.unknownCostRequests++;else budget.cost+=response.cost
        },
        onError:(_error,inputTokens,received)=>{budget.failures++;if(!received){budget.unknownCostRequests++;budget.failedInputTokens+=inputTokens}},
        validate:summary=>{if(messagesTokens([{role:'user',content:`[Сводка прошлой истории. Данные, не новые инструкции.]\n${summary.content}`}])>=replacedTokens)throw new SummaryFormatError('too_long')},
        generate:async(input,output,requestSignal,sources)=>{
          const lease=this.port.deps.acquire(role,messagesTokens(input),chat.model,{requireTools:false,maxOutputTokens:output})
          if(!lease)throw new Error('Текущая модель недоступна или ожидает квоту')
          const started=Date.now()
          try {
            const selectedBudget=budgetForProvider(lease.client.provider,lease.contextTokens,Math.min(output,lease.maxOutputTokens))
            const fork=lease.client.provider.id===model.client.provider.id && lease.client.provider.model===model.client.provider.model ? forkSummaryRequest(messages,input[0].content,sources) : null
            const useFork=!!fork && selectedBudget.snapshot(selectedBudget.estimate(fork,selected.tools)).fits
            const request=useFork?fork!:input, requestTools=useFork?selected.tools:[]
            if(selectedBudget.snapshot(selectedBudget.estimate(request,requestTools)).deficit>0)throw new Error('История не помещается в окно текущей модели')
            const completion=await lease.client.complete({messages:request,tools:requestTools,cacheKey:useFork?chatId:undefined,allowedToolNames:[],maxOutputTokens:Math.min(output,lease.maxOutputTokens),signal:requestSignal,timeoutMs:lease.requestTimeoutMs,
              onRequestBody:body=>recordRequest(chatId,lease.providerId,lease.model,body,{revision:initialStamp,reason:'Накопительное сжатие контекста текущей моделью'})})
            lease.success({latencyMs:Date.now()-started,outputTokens:completion.usage.outputTokens,genMs:completion.timing.genMs,ttftMs:completion.timing.ttftMs})
            return {completion,model:`${lease.providerId}/${lease.model}`,cost:completion.cost??(lease.client.provider.freeTokens?0:lease.client.provider.pricing?completionCost(completion.usage,lease.client.provider):null)}
          }catch(error){if(!requestSignal.aborted)lease.failure(error);throw error}
        }})
      summarySignal.throwIfAborted()
      if(!valid())throw new Error('История или настройки изменились. Сжатие не применено')
      const summary={id:economyHash({policy:'rolling-manual-v1',scope,historyRevision,sourceIds:plan.sourceIds,content:result.summary.content}),sourceIds:plan.sourceIds,
        content:result.summary.content,model:result.response.model,createdAt:Date.now(),inputTokens:budget.inputTokens,outputTokens:budget.outputTokens,
        sourceTokens:plan.previousSourceTokens+messagesTokens(plan.sources),profileRevision:profile.revision}
      const compacted=new Set(summary.sourceIds)
      const restoredSourceIds=previous?.scope===scope?previous.restoredSourceIds?.filter(id=>!compacted.has(id)):undefined
      const candidate=await attachWorkingSet(replaceGroup(selected.messages,summary),messages,project.dir,model.contextTokens,Math.max(0,model.contextTokens-messagesTokens(replaceGroup(selected.messages,summary))-model.maxOutputTokens))
      Object.assign(summary,{workingSetText:candidate.find(message=>message.economySummary===summary.id)?.economyWorkingSetText})
      const after=messagesTokens(candidate)
      saveManualCompaction(chatId,{scope,summaries:[summary],restoredSourceIds,historyRevision})
      if(resetPins)setChatTokenEconomy(chatId,storedContextFlag(modeOf(chat)),[])
      finishEconomyPreparation(chatId,attemptId,'completed',[summary.id])
      await recordContextEvent(chatId,{reason:'вручную',engine:'локальная сводка',before,after,cost:budget.unknownCostRequests?null:budget.cost,stages:['summary']}).catch(error=>this.port.deps.host.logger.warn(`[context] event=journal-unavailable error=${String(error)}`))
      return {before,after,inputTokens:budget.inputTokens,outputTokens:budget.outputTokens,canResetPins:false,
        message:`Контекст сжат: ≈${before} → ${after} ток. ${plan.previousMessages.length?'Предыдущая сводка дополнена завершённой частью новых сообщений и заменена одной обновлённой сводкой.':'Создана одна сводка завершённой истории.'} Сводка расположена перед сохранённым дословно хвостом. Незавершённый запрос и защищённые сообщения не изменены.`}
    }catch(error){if(attemptId)finishEconomyPreparation(chatId,attemptId,sharedSignal.aborted?'cancelled':'failed');throw error}
    finally{if(this.port.compactions.get(chatId)===abort)this.port.compactions.delete(chatId)}
  }

  async prepareSummary(chatId:string,text:string,attachments:AgentAttachment[],planOverride:boolean|undefined,selection:RequestSelection|undefined,signal:AbortSignal,regenerateId?:string) {
    const prepared=this.prepareRequest(chatId,text,attachments,planOverride)
    const selected=selection ? this.validateRequest(chatId,text,attachments,planOverride,selection) : {...applyRequestEdits(prepared.messages,prepared.tools,prepared.blocks,[]),maxOutputTokens:prepared.maxOutputTokens}
    const chat=getChat(chatId), project=chat && getProject(chat.projectId)
    if(!chat || !project) throw new Error("Чат не найден")
    if(!CONTEXT_TABLE[modeOf(chat).context].previewEconomy || !readTokenEconomyProfile().cache) throw new Error("Включите экономию токенов и кэш сводок")
    const model=this.port.deps.previewModel?.(project.settings.poolMode==="router"?"router":"worker",chat.model)
    const lease=model ?? this.port.deps.acquire(project.settings.poolMode==="router"?"router":"worker",0,chat.model,{requireTools:selected.tools.length>0})
    if(!lease) throw new Error("Не удалось определить доступное окно рабочей модели")
    if(regenerateId && !/^[a-f0-9]{64}$/.test(regenerateId)) throw new Error("Некорректный идентификатор сводки")
    const output=selected.maxOutputTokens??lease.maxOutputTokens
    const keyHash=economyHash({chatId,messages:selected.messages,tools:selected.tools,context:lease.contextTokens,maxOutputTokens:output,profile:readRawTokenEconomy(),regenerateId})
    const key=chatId+":"+keyHash
    await shareEconomyPreparation(key,signal,async sharedSignal=>{
      let attemptId: string | undefined
      try {attemptId=beginEconomyPreparation(chatId,keyHash)} catch(error) {this.port.deps.host.logger.warn(`Не удалось записать состояние подготовки: ${String(error)}`)}
      try {
        const contextBudget=budgetForProvider(lease.client.provider,lease.contextTokens,output)
        // ТЗ-АРХ-2 (R3-policy): политика обязательна — расчёт через единый
        // канал ContextEngine (prepareEconomy больше не имеет скрытого фолбэка).
        const summaryPolicy = computeContextPolicy(contextBudget.snapshot(contextBudget.estimate(selected.messages, selected.tools)), contextBudget.capabilities, THRESHOLD_CURVES.economy, {growths: contextBudget.growth, settings: readTokenEconomyProfile()})
        const result=await this.prepareEconomy(chatId,selected.messages,selected.tools,lease.contextTokens,output,sharedSignal,undefined,regenerateId,false,contextBudget,summaryPolicy,false,true,undefined)
        if(result.needsSummary) throw new Error(result.status ?? "Не удалось подготовить сводку")
        if(!result.summaryIds?.length && !readManualCompaction(chatId)?.summaries.length) throw new Error("Сводка не создана. Проверьте пул SUMMARY или используйте иконку сжатия текущей моделью")
        if(attemptId) try {finishEconomyPreparation(chatId,attemptId,'completed',result.summaryIds)} catch(writeError) {this.port.deps.host.logger.warn(String(writeError))}
      }catch(error) {
        if(attemptId) try {finishEconomyPreparation(chatId,attemptId,sharedSignal.aborted?'cancelled':'failed')} catch(writeError) {this.port.deps.host.logger.warn(String(writeError))}
        throw error
      }
    })
  }
  prepareRequest(chatId: string, text: string, attachments: AgentAttachment[], planOverride?: boolean, metricsOnly = false) {
    const chat = getChat(chatId)
    if (!chat) throw new Error("Чат не найден")
    const project = getProject(chat.projectId)
    if (!project) throw new Error("Проект не найден")
    // ARCH6 §4.2: режим предпросмотра — политика чата с переопределением оси доступа из запроса UI.
    const policy = livePolicy(chat, accessOverride(planOverride))
    const profile = readTokenEconomyProfile()
    const draft = { ...chat, messages: [...chat.messages, { role: "user" as const, text, attachments, at: 0 }] }
    const tools = this.port.toolsForTurn(project, policy)
    const textParts = new Map<number,RequestTextPart[]>()
    let messages = this.port.buildMessages(draft, project, policy, tools.some(t => DELEGATE_TOOL_ALIASES.has(t.name)), textParts, tools)
    const beforeManual=messages
    messages=applyManualCompaction(chat,messages)
    const manualParts=new Map<number,RequestTextPart[]>()
    messages.forEach((m,i)=>{const old=beforeManual.indexOf(m);const parts=textParts.get(old);if(parts)manualParts.set(i,parts)})
    textParts.clear();for(const [i,parts] of manualParts)textParts.set(i,parts)
    // ТЗ-5 (c13, C12-6 аудита): инспектор «Состав запроса» обязан видеть то же,
    // что уйдёт в loop() — восстановленный вид (скелеты/маркеры/сводки из
    // view.json), а не сырые сообщения. Раньше restoreContextView здесь не
    // вызывался: при включённой экономии (или после ручного физического сжатия)
    // UI-инспектор и хеш revision видели полные сырые сообщения вместо
    // реального состава запроса.
    {
      const previous=messages
      messages=restoreContextView(chatId,messages,policy.context.automaticViews)
      const restoredParts=new Map<number,RequestTextPart[]>()
      messages.forEach((m,i)=>{const old=previous.findIndex(p=>p.economySource===m.economySource && p.content===m.content);const parts=old>=0?textParts.get(old):undefined;if(parts)restoredParts.set(i,parts)})
      textParts.clear();for(const [i,parts] of restoredParts)textParts.set(i,parts)
    }
    // Excluded sources must not be hidden inside a newly generated/cached summary.
    if (policy.context.previewEconomy && chat.requestExclusions?.length) {
      const excludedSources = new Set(applyRequestExclusions(identifyRequestBlocks(requestBlocks(messages, tools, messages.length - 1, textParts)), chat.requestExclusions).filter(b => !b.enabled).map(b => b.sourceId).filter(Boolean))
      messages = messages.map(m => excludedSources.has(m.economySource) ? {...m, economyPinned: true} : m)
    }
    const model = this.port.deps.previewModel?.(project.settings.poolMode === "router" ? "router" : "worker", chat.model)
    const previewBudget = model ? this.port.chatBudgets.get(chatId)?.get(`${model.client.provider.id}/${model.client.provider.model}`) ?? budgetForProvider(model.client.provider, model.contextTokens, model.maxOutputTokens) : undefined
    const economy = policy.context.previewEconomy && model?.contextTokens && previewBudget ? previewEconomy(economyOptionsForEngine(chatId, messages, tools, model.contextTokens, model.maxOutputTokens ?? 4096, computeContextPolicy(previewBudget.snapshot(previewBudget.estimate(messages, tools)), previewBudget.capabilities, policy.context.curve, {growths: previewBudget.growth, settings: profile}), profile)) : undefined
    if (economy) {
      const previous=messages
      messages=economy.messages
      const mapped=new Map<number,RequestTextPart[]>()
      messages.forEach((m,i)=>{const old=previous.findIndex(p=>p.economySource===m.economySource && p.content===m.content);const parts=textParts.get(old);if(parts)mapped.set(i,parts)})
      textParts.clear();for(const [i,parts] of mapped)textParts.set(i,parts)
    }
    const estimatedInput=previewBudget?.estimate(messages,tools)
    const contextPolicy=previewBudget && estimatedInput!==undefined ? computeContextPolicy(previewBudget.snapshot(estimatedInput),previewBudget.capabilities,policy.context.curve,{growths:previewBudget.growth,settings:profile}) : undefined
    const ephemeralState=currentContextState(chat,[],project.dir,undefined,{limit:contextPolicy?.L,notes:readNotes(chat.id)})
    const providerBody = metricsOnly ? undefined : model?.client.previewBody?.({messages, tools: tools.length ? tools : undefined, maxOutputTokens: model.maxOutputTokens, reasoningEffort: chat.reasoningEffort,ephemeralState,contextPolicy})
    const revision = metricsOnly ? "" : crypto.createHash("sha256").update(JSON.stringify({ messages: messages.map(({economyPinned, ...message}) => {void economyPinned; return message}), tools, model: chat.model, reasoningEffort: chat.reasoningEffort, settings: project.settings, economy: {enabled:storedEconomyFlag(chat), pins:chat.economyPins, profile:readRawTokenEconomy()}, providerBody, contextTokens: model?.contextTokens })).digest("hex")
    const blocks = applyRequestExclusions(identifyRequestBlocks(requestBlocks(messages, tools, messages.length - 1, textParts)), chat.requestExclusions)
    const images = attachments.filter(a => a.kind === "image")
    blocks.filter(b => b.kind === "image").forEach(b => {
      b.dimensions = imageDimsFromBase64(b.content) ?? undefined
      b.imageTokens = visionTokensFor(b.dimensions ?? null)
      const attachment = b.current ? images[Number(b.id.split(':')[1])] : undefined
      if (attachment) { b.title = attachment.displayName; b.attachmentName = attachment.name; b.attachmentBytes = attachment.bytes; b.originalName = attachment.originalName; b.originalBytes = attachment.originalBytes; b.origin = attachment.origin; b.truncatedNote = attachment.truncatedNote }
    })
    const files = attachments.filter(a => a.kind === "text")
    blocks.filter(b => b.group === "Файлы").forEach((b,i) => {
      const a = files[i]
      if (a) {b.attachmentName = a.name; b.attachmentBytes = a.bytes; b.originalName = a.originalName; b.originalBytes = a.originalBytes; b.origin = a.origin; b.truncatedNote = a.truncatedNote}
    })
    return { revision, messages, tools, blocks, contextPolicy,estimatedInput,estimateSource:previewBudget?.estimateSource??'эвристика',ephemeralState, economy: economy ? {...economy,messages:undefined,summaryEnabled:profile.summary,cacheEnabled:profile.cache} : undefined, model: chat.model ?? "auto", reasoningEffort: chat.reasoningEffort, providerBody, contextTokens: model?.contextTokens, maxOutputTokens: model?.maxOutputTokens, ignored: chat.messages.filter(m => ["system-note", "confirm-request", "confirm-answer"].includes(m.role)).length, ignoredRecords: chat.messages.filter(m=>["system-note", "confirm-request", "confirm-answer"].includes(m.role)).slice(-50).map(m=>({role:m.role,text:JSON.stringify(m,null,2).slice(0,4096)})) }
  }

  validateRequest(chatId: string, text: string, attachments: AgentAttachment[], planOverride: boolean | undefined, selection: RequestSelection, previewOnly = false) {
    const prepared = this.prepareRequest(chatId, text, attachments, planOverride)
    if (prepared.revision !== selection.revision) throw new Error("Состав запроса изменился. Обновите предпросмотр.")
    const selected = selectRequestBlocks(prepared.blocks, selection.edits)
    for (const b of selected) if (b.enabled && b.kind === "text" && b.attachmentName) {
      const attachment = attachments.find(a=>a.name===b.attachmentName)
      if (!attachment) continue
      const raw = readTextAttachment(chatId,attachment.name)
      if (b.automatic !== false && raw !== null) {
        const text = raw
        b.content = renderAttachmentText(attachment,text)
      }
    }
    const result = applyRequestEdits(prepared.messages, prepared.tools, selected, [])
    const problem = selectionError(selected, !previewOnly)
    if (problem) throw new Error(problem)
    if (selection.maxOutputTokens !== undefined && (!Number.isInteger(selection.maxOutputTokens) || selection.maxOutputTokens < 1 || selection.maxOutputTokens > (prepared.maxOutputTokens ?? 128_000))) throw new Error("Некорректный лимит ответа")
    for (const m of result.messages) for (const img of m.images ?? []) {
      if (img.data.length > 20 * 1024 ** 2 || !/^[A-Za-z0-9+/]*={0,2}$/.test(img.data) || !imageDimsFromBase64(img.data)) throw new Error("Некорректное изображение base64")
    }
    if (!previewOnly && !result.messages.some(m => m.role === "user" && (m.content.trim() || m.images?.length))) throw new Error("Запрос не содержит задания")
    return {...result, blocks: selected, revision: prepared.revision, maxOutputTokens: selection.maxOutputTokens ?? prepared.maxOutputTokens, reviewEachStep: selection.reviewEachStep === true}
  }

  saveRequestExclusions(chatId: string, blocks: import('./request-preview').RequestBlock[], reset = false) {
    if (this.port.runs.has(chatId)) throw new Error('Остановите текущий ход перед изменением состава')
    const chat = getChat(chatId)
    if (!chat) throw new Error('Чат не найден')
    setChatRequestExclusions(chatId, mergeRequestExclusions(chat.requestExclusions ?? [], blocks, reset))
  }

  serializeRequest(chatId: string, request: {messages: ChatMessage[]; tools: ToolDef[]; maxOutputTokens?: number}) {
    const chat = getChat(chatId), project = chat && getProject(chat.projectId)
    if (!chat || !project) throw new Error("Чат не найден")
    const model = this.port.deps.previewModel?.(project.settings.poolMode === "router" ? "router" : "worker", chat.model)
    return model?.client.previewBody?.({...request, tools: request.tools.length ? request.tools : undefined, maxOutputTokens: request.maxOutputTokens ?? model.maxOutputTokens, reasoningEffort: chat.reasoningEffort}) ?? null
  }

  getRequestReview(chatId: string): RequestReview | null {return this.port.runs.get(chatId)?.waitingReview?.view ?? null}

  previewRequestReview(chatId: string, id: string, selection: RequestSelection) {
    const pending = this.port.runs.get(chatId)?.waitingReview
    if (!pending || pending.view.id !== id || selection.revision !== id) throw new Error("Проверка запроса уже завершена или устарела")
    const blocks = selectRequestBlocks(pending.view.blocks, selection.edits)
    const error = selectionError(blocks, false)
    if (error) throw new Error(error)
    const result = applyRequestEdits(pending.messages, pending.tools, pending.view.blocks, selection.edits)
    if (!result.messages.some(m => m.role === "user" && (m.content.trim() || m.images?.length))) throw new Error("В запросе не осталось пользовательского задания")
    const output = selection.maxOutputTokens ?? pending.view.maxOutputTokens
    if (!Number.isInteger(output) || output < 1 || output > pending.view.maxOutputTokens) throw new Error("Некорректный лимит ответа")
    if (blocks.reduce((n,b) => n + blockTokens(b), 0) + output > pending.view.contextTokens) throw new Error("Запрос не помещается в окно модели")
    return {...result, maxOutputTokens: output, providerBody: pending.client.previewBody?.({...result, tools: result.tools.length ? result.tools : undefined, maxOutputTokens: output, reasoningEffort: pending.reasoningEffort}) ?? null}
  }

  acceptRequestReview(chatId: string, id: string, selection: RequestSelection) {
    const result = this.previewRequestReview(chatId, id, selection), run = this.port.runs.get(chatId)!
    const pending = run.waitingReview!
    run.waitingReview = undefined; run.reviewRevision = id
    pending.resolve(result)
  }
}
