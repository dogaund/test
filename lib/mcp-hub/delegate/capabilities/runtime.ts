import { createHash } from "node:crypto"
import type { CompleteOptions } from "../llm-client"
import type { ChatMessage, WorkerCompletion } from "../../protocol"
import { estimateTextTokens } from "../../agent/token-estimate"
import type { LLMProvider } from "../types"
import { resolvedPricing, cacheSavings } from "../pricing"
import { applyCacheMarkers, containsField, removeField, observeCache, cacheTtl } from "./cache-policy"
import { compactionErrorCode, enforceOnDemandInvariants, stripTaskBudgetRemaining } from "./anthropic-betas"
import { capabilityKey, contextEditRejected, learn, learnedEntry, recordRetry, rejectContextEdit, rejectedFields, rejectField, updateCache } from "./learned-store"
import { capabilityProfile } from "./profile"
import { attachReasoning } from "./round-trip"
import { normalizeUsage, detectUsageDialect } from "./usage-normalizer"
import { scheduleRegistryRefresh } from "../models-registry"
import { MODELS_DEV_HOSTS } from "./models-dev"
import { paidOpenAICache, nativeClaude, openAIModelVersion, extendedCacheRetention } from "./model-policy"
import { budgetForProvider } from '../../agent/context-budget'
import { appendEphemeralState } from '../../agent/context-state'
import { TASK_TOOL_PREFIX, NOTES_TOOL_PREFIX } from '../../agent/context-policy'
import { SUMMARY_INSTRUCTION } from '../../history-summary'
import { persistContextModel } from './context-model'
import { protectedContext, protectedToolUses } from '../../agent/protected-context'
import { prepareMessageEffort, messageEffortState, supportsMessageEffort } from './anthropic-effort'
import { applyToolSearch } from './tool-search'
import { isRecallToolName } from '../../defaults/core-tools'
import { isWorkerCacheScope } from "../../defaults/cache-scope"
const requestScopes = new WeakMap<object,string>()
const requestStarts = new WeakMap<object,number>()
const responsesModes = new Map<string,{mode:string;compactions:number}>()
const previousResponsesInputs = new Map<string,{count:number;hash:string}>()
const inputDigest = (items: unknown[]) => createHash("sha256").update(JSON.stringify(items,(field,value)=>field==="prompt_cache_breakpoint" ? undefined : value)).digest("hex")
const forceOnDemandBeta = new WeakSet<object>()
const movedInstructions = new WeakSet<object>()
export const isOnDemandBetaForced = (body: object) => forceOnDemandBeta.has(body)
let compactionRetryDelayMs = 1500
export function setCompactionRetryDelayMs(value: number) { compactionRetryDelayMs = value }
const safeJson = (text: string): unknown => { try { return JSON.parse(text) } catch { return undefined } }
const configurationUpdates = new WeakMap<object,Record<string,unknown>>()
const chatReasoning = new Map<string,Record<string,unknown>>()
const FIELDS = ["tool_choice", "block_binding", "context_management", "prompt_cache_breakpoint", "prompt_cache_options", "prompt_cache_retention", "cache_control", "thinking", "reasoning_effort", "reasoning", "chat_template_kwargs", "prompt_cache_key", "reasoning_content", "reasoning_details", "thought_signature", "thoughtSignature", "extra_content", "output_config"]
// Sonnet/Haiku 5.5 принимают block_binding только с adaptive thinking; с enabled старое мышление после compaction убираем из тела
const ADAPTIVE_ONLY_BINDING=/claude-(?:sonnet|haiku)-5[.-]5(?:\b|-)/i
const isToolResultTurn=(message:Record<string,unknown>)=>message.role==='user' && Array.isArray(message.content) && (message.content as Array<{type?:string}>).length>0 && (message.content as Array<{type?:string}>).every(block=>block.type==='tool_result')

/** Текущий tool-цикл (после последнего настоящего user-хода) не трогаем: подпись thinking нужна для продолжения. */
function stripThinkingAfterCompaction(body:Record<string,unknown>) {
  if(!Array.isArray(body.messages))return
  const messages=body.messages as Array<Record<string,unknown>>
  const first=messages.findIndex(message=>Array.isArray(message.content) && (message.content as Array<{type?:string}>).some(block=>block.type==='compaction'))
  if(first<0)return
  const loopStart=messages.findLastIndex(message=>message.role==='user' && !isToolResultTurn(message))
  for(let index=first;index<messages.length && (loopStart<0 || index<loopStart);index++) {
    const message=messages[index]
    if(message.role!=='assistant' || !Array.isArray(message.content))continue
    const kept=(message.content as Array<{type?:string}>).filter(block=>block.type!=='thinking' && block.type!=='redacted_thinking')
    if(kept.length===(message.content as unknown[]).length)continue
    messages[index]={...message,content:kept.length?kept:[{type:'text',text:'(прошлое мышление опущено после сжатия)'}]}
  }
}

function stripCapabilityField(body: Record<string, unknown>, field: string): boolean {
  if (["thinking", "reasoning_effort", "reasoning", "chat_template_kwargs", "prompt_cache_key", "output_config", "tool_choice", "context_management", "prompt_cache_options", "prompt_cache_retention"].includes(field)) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) return false
    delete body[field]
    return true
  }
  return removeField(body, field)
}
const disabledCycles = new WeakMap<ChatMessage, Set<string>>()
const reasoningCycles = new WeakMap<ChatMessage, Map<string, Record<string, unknown>>>()
const responseTraces = new WeakMap<Response, { requestAttempts: number; compatibilityRetries: Record<string, number>; apiErrors: Record<string, number> }>()
const REASONING_REQUEST_FIELDS = ["thinking", "reasoning", "reasoning_effort", "chat_template_kwargs", "output_config"]
const turnAnchor = (opts: CompleteOptions) => [...opts.messages].reverse().find(message => message.role === "user" && !message.toolName && !message.economySummary && !message.economyAutoKick)
function cycleDisabled(provider: LLMProvider, opts: CompleteOptions) { const anchor = turnAnchor(opts); return !!anchor && (disabledCycles.get(anchor)?.has(capabilityKey(provider)) ?? false) }
function disableCycle(provider: LLMProvider, opts: CompleteOptions) { const anchor = turnAnchor(opts); if (anchor) { const set = disabledCycles.get(anchor) ?? new Set<string>(); set.add(capabilityKey(provider)); disabledCycles.set(anchor, set) } }
export function prepareCapabilityBody(body: Record<string, unknown>, provider: LLMProvider, opts: CompleteOptions): void {
  const profile = capabilityProfile(provider)
  if(opts.cacheKey)requestScopes.set(body,opts.cacheKey)
  if (provider.protocol === "openai") {
    const value = opts.reasoningEffort ?? provider.models.find(model => model.id === provider.model)?.reasoningEffort
    if (profile.reasoning.request === "none") { delete body.reasoning_effort; delete body.chat_template_kwargs }
    else if (profile.reasoning.request === "openai-effort") delete body.chat_template_kwargs
    else if (profile.reasoning.request === "chat-template-kwargs") delete body.reasoning_effort
    else if (profile.reasoning.request === "openrouter-reasoning") {
      delete body.reasoning_effort; delete body.chat_template_kwargs
      if (typeof value === "number") body.reasoning = { max_tokens: value }
      else if (value === "on" || value === "off") body.reasoning = { enabled: value === "on" }
      else if (typeof value === "string" && value !== "default") body.reasoning = { effort: value }
    }
  } else if (profile.reasoning.request === "none") { delete body.thinking; delete body.output_config }
  const chatKey = opts.cacheKey ? capabilityKey(provider)+":"+opts.cacheKey : undefined
  if(chatKey && (provider.protocol === "anthropic" && !supportsMessageEffort(provider) || provider.accountAuth === "chatgpt" && (openAIModelVersion(provider.model)?.major ?? 0)>=6)) {
    const saved=opts.messages.find(message=>message.reasoningState?.responsesInitialReasoning)?.reasoningState?.responsesInitialReasoning
    const previous=chatReasoning.get(chatKey) ?? (provider.accountAuth==='chatgpt' && saved ? {reasoning:saved} : undefined)
    if(previous) {
      chatReasoning.set(chatKey,previous)
      const requested=body.reasoning as {effort?:string}|undefined
      const initial=previous.reasoning as {effort?:string}|undefined
      if(provider.accountAuth === "chatgpt" && requested?.effort && Array.isArray(body.input)) {
        const last=[...body.input].reverse().find(item=>item?.type==="configuration_update")
        const current=last?.reasoning?.effort ?? initial?.effort
        if(requested.effort!==current) {
          const update={type:"configuration_update",reasoning:{effort:requested.effort}}
          body.input.push(update);configurationUpdates.set(body,update)
        }
      }
      for(const field of REASONING_REQUEST_FIELDS)delete body[field]
      Object.assign(body,structuredClone(previous))
    } else {
      chatReasoning.set(chatKey,Object.fromEntries(REASONING_REQUEST_FIELDS.filter(field=>body[field]!==undefined).map(field=>[field,structuredClone(body[field])])))
      if(chatReasoning.size>1000)chatReasoning.delete(chatReasoning.keys().next().value!)
    }
  }
  prepareMessageEffort(body, provider, opts)
  const requestedThinking = body.thinking as { type?: string; budget_tokens?: number } | undefined
  if (requestedThinking?.type === "enabled") requestedThinking.budget_tokens = Math.max(1024, profile.reasoning.minBudgetTokens ?? 1024, requestedThinking.budget_tokens ?? 1024)
  const anchor = turnAnchor(opts)
  if (anchor && !(opts.compaction && supportsMessageEffort(provider))) {
    const key = capabilityKey(provider), cycles = reasoningCycles.get(anchor) ?? new Map<string, Record<string, unknown>>()
    const previous = cycles.get(key)
    const toolContinuation = opts.messages.slice(opts.messages.indexOf(anchor) + 1).some(message => message.role === "assistant" && !!message.toolCalls?.length)
    if (!toolContinuation) disabledCycles.get(anchor)?.delete(key)
    if (previous && toolContinuation) {
      for (const field of REASONING_REQUEST_FIELDS) delete body[field]
      Object.assign(body, structuredClone(previous))
    } else {
      cycles.set(key, Object.fromEntries(REASONING_REQUEST_FIELDS.filter(field => body[field] !== undefined).map(field => [field, structuredClone(body[field])])))
      reasoningCycles.set(anchor, cycles)
    }
  }
  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined
  if (thinking?.type === "enabled" && typeof body.max_tokens === "number" && body.max_tokens <= (thinking.budget_tokens ?? 1024)) {
    // 7.6b: у воркера ключ кэша есть (область задачи), но «конфигурации чата» нет — поведение прежнее.
    if((!chatKey || isWorkerCacheScope(opts.cacheKey)) && body.max_tokens<=1024) { delete body.thinking;disableCycle(provider,opts) }
    else throw new Error(`max_tokens должен быть больше фиксированного бюджета thinking (${thinking.budget_tokens}); увеличьте лимит вывода, конфигурация чата не изменена`)
  }
  if (cycleDisabled(provider, opts)) for (const field of REASONING_REQUEST_FIELDS) delete body[field]
  if (profile.promptCache.cacheKeyParam === "prompt_cache_key" && opts.cacheKey) body.prompt_cache_key = opts.cacheKey
  if(provider.accountAuth === "chatgpt" || new URL(provider.baseUrl).hostname === "api.openai.com") {
    if(paidOpenAICache(provider) && Array.isArray(body.input)) {
      const compactions=(body.input as Array<Record<string,unknown>>).filter(item=>item.type==="compaction").length
      const configured=provider.promptCaching===false ? "explicit" : profile.promptCache.responsesMode ?? "implicit"
      // Режим не меняется внутри чата: explicit-запрос не переиспользует префикс, закэшированный в implicit. Смена допустима после сжатия.
      const sticky=opts.cacheKey ? responsesModes.get(opts.cacheKey) : undefined
      const mode=sticky && sticky.compactions===compactions ? sticky.mode : configured
      if(opts.cacheKey) {responsesModes.delete(opts.cacheKey);responsesModes.set(opts.cacheKey,{mode,compactions});if(responsesModes.size>1000)responsesModes.delete(responsesModes.keys().next().value!)}
      body.prompt_cache_options={mode:provider.promptCaching===false ? "explicit" : mode,ttl:profile.promptCache.responsesTtl ?? "30m"}
      // Для агентского tool-цикла по умолчанию implicit: OpenAI сама ставит breakpoint на последний tool response.
      // В explicit-режиме breakpoint стоит на стабильном префиксе, а не на последнем input_text хода, который меняется каждый шаг.
      if(provider.promptCaching!==false && mode==="explicit") {
        const input=body.input as Array<Record<string,unknown>>
        // Верхнеуровневые instructions не принимают explicit breakpoint: без переноса system-промпт не кэшируется.
        // Codex-бэкенд ChatGPT требует instructions на верхнем уровне, поэтому перенос только для api.openai.com.
        if(provider.accountAuth!=="chatgpt" && typeof body.instructions==="string" && body.instructions) {
          const developer={role:"developer",content:[{type:"input_text",text:body.instructions}]}
          input.unshift(developer);movedInstructions.add(developer)
          delete body.instructions
        }
        const isInstruction=(item:Record<string,unknown>)=>item.role==="system" || item.role==="developer"
        const lastText=(item:Record<string,unknown>|undefined)=>Array.isArray(item?.content) ? [...item.content as Array<Record<string,unknown>>].reverse().find(block=>block.type==="input_text") : undefined
        const stableIndex=Math.max(input.findLastIndex(isInstruction),input.findLastIndex(item=>item.type==="compaction"))
        const block=lastText(input[stableIndex]) ?? lastText(input[input.findLastIndex(item=>isInstruction(item) && !!lastText(item))])
        if(block)block.prompt_cache_breakpoint={mode:"explicit"}
        // Вторая точка: последний input_text прошлого запроса этого чата, иначе растущая история остаётся без кэша.
        const previousInput=opts.cacheKey ? previousResponsesInputs.get(opts.cacheKey) : undefined
        if(previousInput && previousInput.count<=input.length && inputDigest(input.slice(0,previousInput.count))===previousInput.hash) {
          const index=input.slice(0,previousInput.count).findLastIndex(item=>!!lastText(item))
          const boundary=index>=0 ? lastText(input[index]) : undefined
          if(boundary && boundary!==block)boundary.prompt_cache_breakpoint={mode:"explicit"}
        }
        if(opts.cacheKey) {previousResponsesInputs.delete(opts.cacheKey);previousResponsesInputs.set(opts.cacheKey,{count:input.length,hash:inputDigest(input)});if(previousResponsesInputs.size>1000)previousResponsesInputs.delete(previousResponsesInputs.keys().next().value!)}
      }
    } else if(!paidOpenAICache(provider) && provider.promptCaching!==false && extendedCacheRetention(provider.model)) body.prompt_cache_retention=profile.promptCache.retention ?? "24h"
  }
  const selectedModel=provider.models.find(model=>model.id===provider.model)
  const management={...provider.capabilities.contextManagement,toolClearing:selectedModel?.toolClearing ?? provider.capabilities.contextManagement?.toolClearing,thinkingClearing:selectedModel?.thinkingClearing ?? provider.capabilities.contextManagement?.thinkingClearing}
  const budget=budgetForProvider(provider)
  const physical=opts.contextBudget ?? budget.snapshot(budget.estimate(opts.messages,opts.tools))
  if(management && provider.protocol==='anthropic' && !opts.compaction) {
    const edits:Record<string,unknown>[]=[]
    if(management.toolClearing)edits.push({type:'clear_tool_uses_20250919',trigger:{type:'input_tokens',value:Math.max(1,opts.contextPolicy?.owner==='provider' ? opts.contextPolicy.T : physical.inputLimit-(opts.contextPolicy?.S ?? 0))},keep:{type:'tool_uses',value:Math.max(3,protectedToolUses(opts.messages))},clear_tool_inputs:!opts.messages.some(message=>message.economyDiff),exclude_tools:(opts.tools??[]).filter(tool=>isRecallToolName(tool.name)||tool.name==='ask_user'||tool.name.startsWith(TASK_TOOL_PREFIX)||tool.name.startsWith(NOTES_TOOL_PREFIX)).map(tool=>tool.name),clear_at_least:{type:'input_tokens',value:Math.ceil(Math.max(1,opts.contextPolicy?.H ?? budget.requiredSaving(physical.estimatedInput),.2*(opts.contextPolicy?.T ?? physical.inputLimit)))}})
    if(management.thinkingClearing) {
      const protectedIndices=protectedContext(opts.messages)
      const thinkingTurns=opts.messages.filter((message,index)=>protectedIndices.has(index) && (message.thinkingBlocks?.length || message.reasoningState?.thinkingBlocks?.length)).length
      edits.unshift({type:'clear_thinking_20251015',keep:physical.deficit>0 ? {type:'thinking_turns',value:Math.max(1,thinkingTurns)} : 'all'})
    }
    const modelCompaction=provider.models.find(model=>model.id===provider.model)?.serverCompaction
    const server=modelCompaction !== undefined ? modelCompaction : provider.capabilities.serverCompaction
    const onDemandHistory=opts.messages.some(m=>m.reasoningState?.anthropicCompaction?.length && m.reasoningState?.anthropicCompactionOrigin!=='threshold')
    const thresholdEdit:Record<string,unknown>[]=server==='anthropic-threshold' && opts.contextPolicy?.owner==='provider' && !onDemandHistory && !contextEditRejected(provider,'compact_20260112')
      ? [{type:'compact_20260112',trigger:{type:'input_tokens',value:Math.max(50000,opts.contextPolicy.T)},instructions:opts.compactionInstructions ?? SUMMARY_INSTRUCTION,pause_after_compaction:false}] : []
    // порядок: clear_thinking первым (требование API). С compact оставляем только clear_thinking: совместимость clear_tool_uses с compact_20260112 в одном edits не подтверждена документацией
    const kept=edits.filter(edit=>!contextEditRejected(provider,String(edit.type)) && (!thresholdEdit.length || String(edit.type).startsWith('clear_thinking')))
    if(kept.length || thresholdEdit.length)body.context_management={edits:[...kept,...thresholdEdit]}
  }
  if(provider.protocol==='anthropic' && body.thinking) {
    const type=String((body.thinking as Record<string,unknown>).type)
    const adaptiveOnly=ADAPTIVE_ONLY_BINDING.test(provider.model)
    if(type==='adaptive' || type==='enabled' && !adaptiveOnly)(body.thinking as Record<string,unknown>).block_binding={prefix_mismatch_behavior:'drop_block'}
    else if(type==='enabled' && adaptiveOnly)stripThinkingAfterCompaction(body)
  }
  if(Array.isArray(body.input)) {
    body.store=false
    const modelCompaction=provider.models.find(model=>model.id===provider.model)?.serverCompaction
    const server=modelCompaction !== undefined ? modelCompaction : provider.capabilities.serverCompaction
    if(server==='openai-inline' && opts.contextPolicy?.owner==='provider') body.context_management=[{type:'compaction',compact_threshold:Math.max(1000,Math.floor(opts.contextPolicy.T))}]
    const latest=body.input.findLastIndex(item=>(item as Record<string,unknown>)?.type==='compaction')
    if(latest>0 && !opts.messages.some(message=>message.economySummary==='openai-endpoint'))body.input=[...body.input.slice(0,latest).filter(item=>movedInstructions.has(item as object)),...body.input.slice(latest)]
  }
  if(opts.allowedToolNames && (provider.accountAuth==="chatgpt" || new URL(provider.baseUrl).hostname==="api.openai.com")) {
    const tools=opts.allowedToolNames.map(name=>body.input ? {type:'function',name} : {type:'function',function:{name}})
    body.tool_choice=!tools.length ? 'none' : body.input ? {type:'allowed_tools',mode:'auto',tools} : {type:'allowed_tools',allowed_tools:{mode:'auto',tools}}
  }
  if(opts.allowedToolNames?.length===0)body.tool_choice=provider.protocol==='anthropic'?{type:'none'}:'none'
  applyToolSearch(body, provider, opts)
  applyCacheMarkers(body, provider, opts.cacheKey, { markCompaction: provider.protocol==='anthropic' && opts.messages.some(m=>m.reasoningState?.anthropicCompaction?.length && m.reasoningState?.anthropicCompactionOrigin!=='threshold') })
  // ТЗ-АРХ-1 (Столп 2, фикс B-04): Chat Completions с автоматическим кэшем
  // получают кэш-безопасный trailing system-блок; строгие провайдеры —
  // прежнюю приклейку к role:"tool" (fallback по §3.5.8).
  appendEphemeralState(body, opts.ephemeralState, provider.protocol, { supportsMidConversationSystem: provider.protocol !== 'anthropic' && profile.promptCache.mode === 'automatic' })
  for (const field of rejectedFields(provider)) {
    if (field === "cache_control" && (provider.promptCaching === "5m" || provider.promptCaching === "1h")) continue
    stripCapabilityField(body, field)
  }
  if (profile.reasoning.roundTripForbidden === true) for (const field of ["reasoning_content", "reasoning_details", "thought_signature", "thoughtSignature", "extra_content"]) removeField(body.messages, field)
  if(!nativeClaude(provider) && (provider.protocol==='anthropic' || /(?:^|\/)anthropic\//.test(provider.model))) {
    // ТЗ-c22 (B-01): t=0 ingest ставит economyOriginals на КАЖДОЕ усечённое/
    // дедуплицированное сообщение в момент рождения — наличие одного лишь
    // economyOriginals больше НЕ считается признаком переписанного префикса.
    // Стрип thinking только при реальной компакции (economyEmergency/
    // economySummary/economyStale) или ретро-чистке старого префикса
    // (economyOriginals без economyIngested — сообщения до эпохи ingest).
    const edited=opts.messages.findIndex(message=>Boolean(message.economyEmergency || message.economySummary || message.economyStale || (message.economyOriginals?.length && !message.economyIngested)))
    const current=opts.messages.findLastIndex(message=>message.role==='user' && !message.toolName && !message.economySummary)
    if(edited>=0 && current>edited && Array.isArray(body.messages)) {
      const assistants=opts.messages.flatMap((message,index)=>message.role==='assistant' ? [index] : [])
      let next=0
      body.messages=body.messages.map(value=>{
        const raw=value as Record<string,unknown>
        if(raw.role!=='assistant')return raw
        const index=assistants[next++]
        if(index<edited || index>=current)return raw
        const clean={...raw}
        if(Array.isArray(clean.content)) {
          clean.content=clean.content.filter(block=>!['thinking','redacted_thinking'].includes(String((block as Record<string,unknown>).type)))
          if(!(clean.content as unknown[]).length)clean.content=[{type:'text',text:'(прошлое мышление опущено после изменения префикса)'}]
        }
        delete clean.reasoning_details
        return clean
      })
    }
  }
}
export async function compatibleFetch(provider: LLMProvider, opts: CompleteOptions, body: Record<string, unknown>, send: () => Promise<Response>): Promise<Response> {
  if (MODELS_DEV_HOSTS[new URL(provider.baseUrl).hostname] || provider.accountAuth === "chatgpt") scheduleRegistryRefresh(provider.capabilities.modelsDev ?? "auto")
  const retried = new Set<string>()
  const trace: { requestAttempts: number; compatibilityRetries: Record<string, number>; apiErrors: Record<string, number> } = { requestAttempts: 0, compatibilityRetries: {}, apiErrors: {} }
  const finish = (response: Response) => { responseTraces.set(response, structuredClone(trace)); return response }
  for (let attempt = 0; ; attempt++) {
    // ТЗ V39-09: допуск каждой фактической попытки (включая повтор совместимости
    // с изменённым телом) — ДО транспорта и до журнала «отправлено».
    if (opts.admitAttempt) {
      try { opts.admitAttempt(body, { index: attempt, sentAttempts: trace.requestAttempts }) }
      catch (error) {
        if (error && typeof error === "object" && "sentAttempts" in error) (error as { sentAttempts: number }).sentAttempts = trace.requestAttempts
        throw error
      }
    }
    opts.onRequestBody?.(body)
    requestStarts.set(body, Date.now())
    const response = await send()
    trace.requestAttempts++
    if (!response.ok) trace.apiErrors[String(response.status)] = (trace.apiErrors[String(response.status)] ?? 0) + 1
    if (response.ok || ![400, 422, 529].includes(response.status) || attempt >= 3) return finish(response)
    const error = await response.clone().text().catch(() => "")
    const errorCode = compactionErrorCode(safeJson(error))
    let reason = ""
    if (errorCode === "compaction_unavailable" || response.status === 529) {
      // Перегрузка сервиса: тот же запрос один раз, capabilities не меняем.
      if (response.status !== 529 || retried.has("compaction-unavailable")) return finish(response)
      reason = "compaction-unavailable"
      await new Promise(resolve => setTimeout(resolve, compactionRetryDelayMs))
    } else if (errorCode === "compaction_signature_invalid" || errorCode === "compaction_content_mismatch") {
      console.error(`[caps] ${provider.id}/${provider.model}: ${errorCode}: блок compaction изменён после ответа API (ошибка в коде)`)
      return finish(response)
    } else if (errorCode === "compaction_block_misplaced") {
      if (retried.has(reason = "compaction-block-misplaced")) return finish(response)
      if (Array.isArray(body.messages)) body.messages = enforceOnDemandInvariants(body.messages as Array<{ role?: unknown; content?: unknown }>).messages
    } else if (/task_budget/i.test(error) && /remaining/i.test(error)) {
      if (retried.has(reason = "task-budget-remaining") || !stripTaskBudgetRemaining(body)) return finish(response)
    } else if (/requires anthropic-beta: compact-2026-09-04|`?compaction`? is not one of the expected content block types/i.test(error)) {
      if (retried.has(reason = "on-demand-beta-header")) return finish(response)
      forceOnDemandBeta.add(body)
    } else if (response.status === 529) return finish(response)
    else
    if (/expected[^\n]*(thinking|redacted_thinking)|(?:required|missing)[^\n]*(thought.?signature|reasoning_content)|(?:thought.?signature|reasoning_content)[^\n]*(required|missing)/i.test(error)) {
      reason = "round-trip-required"
      if (retried.has(reason)) return finish(response)
      learn(provider, "reasoning.roundTripRequiredWithTools", true, "required-field")
      const profile = capabilityProfile(provider)
      let restored = false
      const assistants = opts.messages.filter(message => message.role === "assistant")
      let index = 0
      if (Array.isArray(body.messages)) body.messages = body.messages.map(message => {
        const raw = message as Record<string, unknown>
        if (raw.role !== "assistant") return raw
        const source = assistants[index++]
        const state = source?.reasoningState ?? (source?.thinkingBlocks ? { thinkingBlocks: source.thinkingBlocks } : undefined)
        if (!state || profile.source["reasoning.roundTrip"] === "override" && (profile.reasoning.roundTrip === "none" || profile.reasoning.roundTripForbidden === true)) return raw
        const strategy = state.thinkingBlocks?.length ? "anthropic-thinking" : state.reasoningDetails ? "openrouter-reasoning-details" : state.toolCallExtras ? "gemini-thought-signature" : state.reasoningContent !== undefined ? "reasoning-content" : undefined
        if (!strategy) return raw
        learn(provider, "reasoning.roundTrip", strategy, "required-field")
        restored = true
        const clean = structuredClone(raw)
        if (Array.isArray(clean.content)) clean.content = clean.content.filter(block => !["thinking", "redacted_thinking"].includes(String((block as Record<string, unknown>).type)))
        return attachReasoning(clean, state, profile, true)
      })
      if (!restored) {
        for (const field of ["thinking", "reasoning", "reasoning_effort", "chat_template_kwargs", "output_config"]) stripCapabilityField(body, field)
        disableCycle(provider, opts)
        console.warn(`[caps] ${provider.id}/${provider.model}: reasoning выключен до конца tool-цикла: подписи отсутствуют`)
      }
    } else if (/context_management|compact_|clear_tool_uses|clear_thinking|anthropic-beta/i.test(error) && Array.isArray((body.context_management as {edits?: unknown} | undefined)?.edits) && ((body.context_management as {edits: unknown[]}).edits.length)) {
      const list = (body.context_management as { edits: Array<{ type?: string }> }).edits
      const named = list.find(edit => edit.type && error.includes(edit.type))
        ?? list.find(edit => edit.type === 'compact_20260112') ?? list.find(edit => String(edit.type).startsWith('clear_tool_uses')) ?? list[0]
      const base = `rejected-edit:${named.type}`
      if (/beta|header/i.test(error) && !retried.has(`${base}:header`)) reason = `${base}:header`
      else {
        reason = base
        if (retried.has(reason)) return finish(response)
        const rest = list.filter(edit => edit !== named)
        if (rest.length) (body.context_management as { edits: unknown[] }).edits = rest; else delete body.context_management
        rejectContextEdit(provider, String(named.type))
        if (named.type === 'compact_20260112') { persistContextModel(provider, { serverCompaction: null, contextCapabilitiesCheckedAt: Date.now() }); provider.capabilities.serverCompaction = null }
        console.warn(`[caps] ${provider.id}/${provider.model}: стратегия ${named.type} отклонена провайдером, остальные сохранены`)
      }
    } else {
      const field = FIELDS.find(name => new RegExp(`\\b${name}\\b`, "i").test(error) && containsField(body, name))
      if (!field || !/unsupported|not.support|not.allowed|unexpected|unknown|unrecognized|invalid|extra|reject|cache_control|forbidden|deprecated/i.test(error)) return finish(response)
      reason = `rejected:${field}`
      const explicitEffort = opts.reasoningEffort
      if (explicitEffort !== undefined && (field === "reasoning_effort" || field === "thinking" || field === "reasoning" || field === "output_config" || field === "chat_template_kwargs" && (typeof explicitEffort === "number" || explicitEffort === "on" || explicitEffort === "off"))) return finish(response)
      if (retried.has(reason) || !stripCapabilityField(body, field)) return finish(response)
      rejectField(provider, field)
      if(field==='context_management') {persistContextModel(provider,{serverCompaction:null,contextCapabilitiesCheckedAt:Date.now()});provider.capabilities.serverCompaction=null}
      if (field === "cache_control") {
        const state = structuredClone(learnedEntry(provider).cache)
        state.support = "unsupported"; state.checkedAt = Date.now(); updateCache(provider, state)
        learn(provider, "promptCache.mode", "none", "rejected-field")
      } else if (["reasoning_content", "reasoning_details", "thought_signature", "thoughtSignature", "extra_content"].includes(field)) learn(provider, "reasoning.roundTripForbidden", true, "rejected-input")
    }
    retried.add(reason); recordRetry(provider, reason)
    trace.compatibilityRetries[reason] = (trace.compatibilityRetries[reason] ?? 0) + 1
    await response.body?.cancel().catch(() => {})
  }
}
export function recordUsageDialect(provider: LLMProvider, raw: unknown): void {
  const dialect = detectUsageDialect(raw)
  if (dialect !== "unknown" && dialect !== capabilityProfile(provider).usage.dialect) learn(provider, "usage.dialect", dialect, "usage")
}
export function observeCompletion(provider: LLMProvider, completion: WorkerCompletion, body: Record<string, unknown>, response?: Response): WorkerCompletion {
  const effortState = messageEffortState(body)
  if (Object.keys(effortState).length) completion = { ...completion, reasoningState: { ...completion.reasoningState, ...effortState } }
  if(provider.accountAuth==='chatgpt' && (openAIModelVersion(provider.model)?.major ?? 0)>=6 && body.reasoning && typeof body.reasoning==='object') {
    completion={...completion,reasoningState:{...completion.reasoningState,responsesInitialReasoning:structuredClone(body.reasoning as Record<string,unknown>),...(configurationUpdates.has(body)?{responsesConfigurationUpdate:structuredClone(configurationUpdates.get(body)!)}:{})}}
  }
  const usage = normalizeUsage(completion.usage)
  const scope=requestScopes.get(body)
  if (containsField(body, "cache_control")) usage.cacheTtl = cacheTtl(provider,scope) ?? "5m"
  if(paidOpenAICache(provider)) usage.cacheTtl=(body.prompt_cache_options as {ttl?:"30m"|"12h"}|undefined)?.ttl ?? "30m"
  const state = completion.reasoningState, profile = capabilityProfile(provider)
  if (state && profile.reasoning.roundTrip === "unknown") {
    const strategy = state.thinkingBlocks?.length ? "anthropic-thinking" : state.reasoningDetails ? "openrouter-reasoning-details" : state.toolCallExtras ? "gemini-thought-signature" : state.reasoningContent !== undefined ? "reasoning-content" : undefined
    if (strategy) learn(provider, "reasoning.roundTrip", strategy, "response")
  }
  const pricing = resolvedPricing(provider)
  const prefixBody = { ...body, messages: Array.isArray(body.messages) ? body.messages.slice(0, -1) : body.messages }
  const prefixTokens = Math.min(usage.inputTokens, estimateTextTokens(JSON.stringify(prefixBody,(field,value)=>field==="data" || typeof value==="string" && value.startsWith("data:image/") ? "[image]" : value)))
  observeCache(provider, usage, containsField(body, "cache_control"), pricing, prefixTokens, scope, requestStarts.get(body))
  return { ...completion, ...(response ? responseTraces.get(response) : {}), usage, ...(provider.freeTokens ? { cacheSavings: 0, cost: 0 } : { cacheSavings: cacheSavings(usage, pricing), cost: (usage.outputTokens * pricing.outputPer1M / 1e6) + (usage.inputTokens * pricing.inputPer1M / 1e6 - cacheSavings(usage, pricing)) }) }
}
