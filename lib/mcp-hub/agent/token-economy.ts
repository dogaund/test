import {SummaryFormatError, SUMMARY_VERSION, markPreviousSummary} from '../history-summary'
import {generateCumulativeSummary} from './manual-summary'
import { inputLimitFor, ContextBudget, estimatedMessageTokens } from './context-budget'
import { compactionPaysOff, type ContextPolicyResult } from './context-policy'
import { compactPhysically } from './physical-compaction'

import {summaryEligible as eligible, sourceId, replaceGroup, restoreEconomyMessages} from './summary-selection'
import type { ChatMessage, ToolDef, WorkerCompletion } from '../protocol'
import { estimateTextTokens } from './token-estimate'
import type { TokenEconomySettings } from './token-economy-settings'
import { economyHash, readSummary, saveSummary, type EconomySummary } from './token-economy-store'

export interface EconomyBudget { requests: number; inputTokens: number; outputTokens: number; failedInputTokens: number; failures: number; cost: number; unknownCostRequests: number; elapsedMs?: number }
export const newEconomyBudget = (): EconomyBudget => ({requests:0,inputTokens:0,outputTokens:0,failedInputTokens:0,failures:0,cost:0,unknownCostRequests:0})
export function messageTokens(m: ChatMessage): number {
  return estimatedMessageTokens(m)
}
/** @deprecated UI-only approximation. Use ContextBudget for decisions. */
export const messagesTokens = (messages: ChatMessage[]) => messages.reduce((n,m)=>n+messageTokens(m),0)
export {sourceId, replaceGroup, restoreEconomyMessages} from './summary-selection'
export function profileKey(profile: TokenEconomySettings) { return economyHash(profile) }
// c21 (аудит, B7/P2): мёртвый ruleMessages удалён — экспортировался, но не
// вызывался нигде (чистка существующей истории живёт в
// applyExistingEconomyStable + compactPhysically); его логика (shorten по
// resultTokens, коллапс дубликатов) дублировалась и устарела.
export { SUMMARY_INSTRUCTION, validateSummary } from '../history-summary'
export interface EconomyOptions {
  contextBudget?: ContextBudget
  forceSummary?: boolean
  chatId: string
  messages: ChatMessage[]
  tools: ToolDef[]
  profile: TokenEconomySettings
  pins: string[]
  summaryWindow?: number
  summaryOutputLimit?: number
  contextTokens: number
  maxOutputTokens: number
  budget?: EconomyBudget
  signal?: AbortSignal
  valid?: () => boolean
  /** Rebuild this cached group while retaining the old file until a valid replacement is ready. */
  regenerateId?: string
  /** ТЗ-АРХ-2 (§3.1): НЕ запускать compactPhysically внутри previewEconomy —
 * основной цикл итерации уже выполнил свой единственный проход
 * (ContextEngine.prepareIterationContext). Полный конвейер остаётся
 * UI-инспектору предпросмотра (request-preview.ts). */
  skipPhysicalCompaction?: boolean
  /** ТЗ-АРХ-2 (R3-policy): политика обязательна — расчёт ContextPolicy живёт
 * только в context-policy/context-engine/request-preview; скрытый фолбэк
 * policyFor удалён. */
  policy: ContextPolicyResult
  generate?: (messages:ChatMessage[], maxOutput:number, signal:AbortSignal, sources?:ChatMessage[])=>Promise<{completion:WorkerCompletion;model:string;cost:number|null}>
}
export interface EconomyResult { messages:ChatMessage[]; before:number; afterRules:number; afterSummary:number; cacheHits:number; needsSummary:boolean; status:string; summaries:EconomySummary[] }
export async function optimizeMessages(opts: EconomyOptions): Promise<EconomyResult> {
  opts={...opts,messages:opts.messages.filter(message=>!message.economyState)}
  const result=previewEconomy(opts)
  const generate=opts.generate
  if(!result.needsSummary || !generate || !opts.budget) return result
  const budget=opts.budget, profile=opts.profile, started=Date.now()
  const remaining=profile.timeoutSeconds*1000-(budget.elapsedMs??0)
  if(remaining<=0) {result.status='Исчерпан срок подготовки сводок на этот ход';return result}
  const deadline=AbortSignal.timeout(Math.ceil(remaining))
  const signal=AbortSignal.any([opts.signal ?? new AbortController().signal,deadline])
  try {
    for(const group of summaryGroups(opts)) {
      if((!opts.forceSummary && result.afterSummary<=policyFor(opts).R && group.key!==opts.regenerateId) || budget.requests>=profile.maxRequests || signal.aborted) continue
      if(result.summaries.some(s=>s.id===group.key)) continue
      try {
        const sourceTokens=budgetFor(opts).estimate(group.messages, [])
        const {summary:validated,response}=await generateCumulativeSummary({
          messages:restoreEconomyMessages(group.messages.filter(message=>!message.economySummary)),previous:group.messages.filter(message=>message.economySummary).map(message=>({...message,content:markPreviousSummary(message.content)})),summaryTarget:Math.min(12000,Math.max(1500,.08*policyFor(opts).R)),contextTokens:opts.summaryWindow ?? opts.contextTokens,modelOutputLimit:opts.summaryOutputLimit ?? opts.maxOutputTokens,
          allowStructuralFallback:!opts.forceSummary && opts.policy?.reason==='physical',structuralFallbackAfterTooLong:!opts.forceSummary,signal,valid:opts.valid,canRequest:()=>budget.requests<profile.maxRequests,generate,
          onAttempt:()=>{budget.requests++},
          onResponse:(response,inputTokens)=>{
            if(response.cost===null)budget.unknownCostRequests++;else budget.cost+=response.cost
            budget.inputTokens+=response.completion.usage.inputTokens || inputTokens
            budget.outputTokens+=response.completion.usage.outputTokens || estimateTextTokens(response.completion.text)
          },
          onError:(error,inputTokens,received)=>{
            budget.failures++
            if(!received && error && typeof error==='object' && 'summarySent' in error && error.summarySent===true) {budget.failedInputTokens+=inputTokens;budget.unknownCostRequests++}
          },
          validate:summary=>{
            if(estimateTextTokens(summary.content)>=sourceTokens || estimateTextTokens(summary.content)>policyFor(opts).R) throw new SummaryFormatError('too_long')
          },
        })
        const summary:EconomySummary={id:group.key,sourceIds:group.ids,content:validated.content,sourceTokens,model:response.model,createdAt:Date.now(),inputTokens:response.completion.usage.inputTokens,outputTokens:response.completion.usage.outputTokens,profileRevision:profile.revision}
        if(profile.cache) saveSummary(opts.chatId,summary)
        result.messages=replaceGroup(result.messages,summary)
        result.summaries.push(summary)
        result.afterSummary=countFor(opts,result.messages)
        result.status='Сводка подготовлена'
      }catch(error) {
        result.status=opts.signal?.aborted?'Подготовка отменена пользователем или закрытием запроса':deadline.aborted?`Истёк срок подготовки сводки (${profile.timeoutSeconds} с). Исходные сообщения сохранены.`:error instanceof SyntaxError?'Провайдер вернул повреждённый или обрезанный ответ. Исходные сообщения сохранены.':error instanceof SummaryFormatError&&error.code!=='too_long'?`Сводка не подготовлена: модель не вернула сводку в нужном формате (${error.code}), история не изменена, запрос продолжается с полными сообщениями. ${error.message}`:`Сводка недоступна: ${error instanceof Error?error.message:String(error)}`
        if(signal.aborted || opts.valid && !opts.valid()) break
      }
    }
  }finally {budget.elapsedMs=(budget.elapsedMs??0)+Date.now()-started}
  result.needsSummary=summaryGroups(opts).some(g=>!result.summaries.some(s=>s.id===g.key) && (opts.forceSummary || g.key===opts.regenerateId || result.afterSummary>policyFor(opts).R))
  if(result.needsSummary && result.summaries.length) result.status+='; часть истории сохранена полностью'
  return result
}

function policyFor(opts: EconomyOptions): ContextPolicyResult {
  // ТЗ-АРХ-2 (R3-policy): скрытый пересчёт ContextPolicy удалён — политика
  // обязательна и приходит от вызывающего (ContextEngine / предпросмотр).
  return opts.policy
}
function budgetFor(opts: EconomyOptions): ContextBudget {
  return opts.contextBudget ??= new ContextBudget({maxContextTokens:opts.contextTokens,maxOutputTokens:opts.maxOutputTokens,vision:'none',toolCalling:'native'})
}
const countFor = (opts: EconomyOptions, messages: ChatMessage[]) => budgetFor(opts).estimate(messages, opts.tools)
function summaryGroups(opts:EconomyOptions) {
  const allowed=eligible(opts.messages,opts.profile,opts.pins,opts.forceSummary)
  const groups:Array<{messages:ChatMessage[];ids:string[];key:string}>=[]
  let current:ChatMessage[]=[], currentTokens=0
  const budget=budgetFor(opts)
  const maxChunk=inputLimitFor(opts.summaryWindow ?? opts.contextTokens, opts.summaryOutputLimit ?? opts.maxOutputTokens)
  // c17 (аудит c16, D-05): авто-пинки не считаются «последним запросом
  // пользователя» при группировке сводки — иначе настоящий ТЗ мог уйти в
  // сводку, а пинок остался дословным.
  const lastUser=opts.messages.findLastIndex(message=>message.role==='user' && !message.toolName && !message.economySummary && !message.economyAutoKick)
  const flush=()=>{if(!current.length)return;const ids=current.map(sourceId);groups.push({messages:current,ids,key:economyHash({version:SUMMARY_VERSION,profile:profileKey(opts.profile),messages:current.map(m=>({...m,economySource:sourceId(m)}))})});current=[];currentTokens=0}
  // A group ends only at a user/exchange boundary or before a protected block.
  for(let i=0;i<opts.messages.length;i++) {
    const m=opts.messages[i]
    if(!allowed[i]) {if(m.role!=='user' || i===lastUser)flush();continue}
    const tokens=budget.countMessage(m)
    if((m.role==='user' || m.toolCalls?.length) && (((!opts.forceSummary || opts.profile.minSourceTokens>0) && currentTokens>=opts.profile.minSourceTokens) || currentTokens+tokens>maxChunk)) flush()
    current.push(m)
    currentTokens+=tokens
  }
  flush()
  const selected=groups.flatMap(group=>group.messages)
  if(!selected.some(message=>!message.economySummary) || budget.estimate(selected,[])<opts.profile.minSourceTokens || selected.some(message=>message.toolCalls?.some(call=>!selected.some(result=>result.toolCallId===call.id))) || selected.some(message=>message.role==='tool' && !selected.some(caller=>caller.toolCalls?.some(call=>call.id===message.toolCallId))))return []
  const ids=selected.map(sourceId)
  return [{messages:selected,ids,key:economyHash({version:SUMMARY_VERSION,profile:profileKey(opts.profile),previous:selected.filter(message=>message.economySummary).map(message=>message.content),ids,messages:selected.map(message=>({...message,economySource:sourceId(message)}))})}]
}
/** Pure preparation: opening the inspector never calls a provider. */
export function previewEconomy(opts:EconomyOptions):EconomyResult {
  opts={...opts,messages:opts.messages.filter(message=>!message.economyState)}
  const before=countFor(opts,opts.messages)
  const reduce = () => {
    const policy = policyFor(opts)
    if (!opts.forceSummary && (!policy.shouldCompact || policy.owner === 'provider')) return opts.messages
    // ТЗ-АРХ-2 (§3.1): skipPhysicalCompaction — повторный проход компактатора
    // внутри экономной подготовки отключён (единственный проход делает
    // ContextEngine.prepareIterationContext); ветка окупаемости ниже при этом
    // сохранена для полного конвейера UI-инспектора.
    // c21 (audit, B3/P1): Suffix-Cost защита кэша больше не обходится при
    // наличии устаревших чтений. Раньше любое staleFileReads.size > 0
    // пропускало проверку compactionPaysOff, и Economy-режим заранее
    // переписывал префикс (сброс Prompt Cache) ради маскирования мелкого
    // устаревшего чтения; suffixTokens не передавался (undefined → 0 →
    // перезапись считалась бесплатной). Теперь — как в основном цикле
    // (session.ts): суффикс после первого изменённого индекса — плата
    // перезаписи кэша, и гейт окупаемости обязателен для ВСЕХ причин сжатия.
    const compacted = opts.profile.rules && !opts.skipPhysicalCompaction ? compactPhysically(opts.messages,{replaceStale:true,
      // ТЗ-c22 (B-03): строго симметрично session.ts:3418 — stale-masking ниже
      // порога T выполняет ТОЛЬКО маскирование устаревших чтений + дедуп
      // (losslessOnly), без тяжёлых lossy-стадий write-inputs/observations/
      // commands/images.
      ...(policy.reason === 'stale-masking' ? { losslessOnly: true } : {}),
      limit:policy.L,target:policy.R,count:value=>countFor(opts,value),messageCount:message=>budgetFor(opts).countMessage(message),allowOversizedResult:false}) : undefined
    const messages = compacted?.messages ?? opts.messages.map(m=>({...m}))
    if (!opts.forceSummary) {
      const suffixTokens = compacted?.firstChangedIndex === undefined ? 0 : opts.messages.slice(compacted.firstChangedIndex+1).reduce((sum,message)=>sum+budgetFor(opts).countMessage(message),0)
      if (!compactionPaysOff(policy, before, countFor(opts,messages), suffixTokens)) return opts.messages
    }
    // Чистка существующей истории выполняется в economy-режиме всегда
    // (previewEconomy вызывается только для него); флаги абляции
    // costMode/existingEconomy удалены ARCH7 7.1.
    // ТЗ-АРХ-1 (Этап 6.1, §3.3): ретро-контур applyExistingEconomyStable
    // УДАЛЁН — все сообщения проходят t=0 ingest при рождении (economyIngested),
    // а правило «скриншоты старше последних 3» переехало в стадию
    // old-screenshots компактатора (physical-compaction.ts). Прежний слой
    // конфликтовал с shouldCompact ниже порога T и запускал лишний проход
    // compactPhysically (§1.2, находка 2).
    return messages
  }
  // ТЗ-c22 (B-03): policy вычисляется ОДИН раз; cold-cache/stale-masking
  // выполняются и ниже порога T. ТЗ-АРХ-1 (Этап 6.1): обёртка stableEconomyView
  // (скрытый кэш видов поверх messages) УДАЛЕНА — reduce() детерминирован сам
  // по себе (t=0 ingest при рождении + идемпотентные стадии компактатора).
  let messages = reduce()
  const afterRules=countFor(opts,messages), summaries:EconomySummary[]=[]
  const groups=opts.profile.summary ? summaryGroups(opts) : []
  if(opts.regenerateId && !groups.some(g=>g.key===opts.regenerateId)) throw new Error('Исходники сводки изменились; обновите состав запроса')
  if(opts.profile.summary && opts.profile.cache && (opts.forceSummary || policyFor(opts).shouldCompact)) for(const group of groups) {
    if(group.key===opts.regenerateId) continue
    const saved=readSummary(opts.chatId,group.key)
    if(saved && saved.profileRevision===opts.profile.revision && JSON.stringify(saved.sourceIds)===JSON.stringify(group.ids) && saved.sourceTokens===budgetFor(opts).estimate(group.messages,[])) {messages=replaceGroup(messages,saved);summaries.push(saved)}
  }
  const afterSummary=countFor(opts,messages)
  const trigger=policyFor(opts).T
  const needsSummary=opts.profile.summary && (opts.forceSummary || policyFor(opts).owner === 'local') && opts.contextTokens>0 && groups.some(g=>!summaries.some(s=>s.id===g.key) && (opts.forceSummary || g.key===opts.regenerateId || afterSummary>=trigger))
  const manualStatus=opts.forceSummary && !groups.length
    ? eligible(opts.messages,opts.profile,opts.pins,true).some(Boolean)
      ? 'Сжатие не выполнено: целый обмен или блок инструментов не помещается в окно модели.'
      : 'Нет завершённой истории перед сохраняемым хвостом для сжатия. Последний обмен, уже сжатые блоки, незавершённый запрос, закреплённые сообщения и изображения сохранены.'
    : undefined
  return {messages,before,afterRules,afterSummary,cacheHits:summaries.length,needsSummary,status:manualStatus ?? (needsSummary?'Требуется подготовка сводки':summaries.length?'Сохранённая сводка':opts.profile.rules?'Сокращение правилами':'История без сокращения'),summaries}
}
