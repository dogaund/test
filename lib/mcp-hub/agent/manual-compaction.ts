import { CONTEXT_TABLE } from "./core/policy/table"
import { modeOf } from "./core/policy/mode"
import type { ChatMessage } from '../protocol'
import type {AgentChat} from './types'
import {economyHash, readManualCompaction, saveManualCompaction, type EconomySummary} from './token-economy-store'
import {replaceGroup, sourceId} from './summary-selection'
import {materializeWorkingSet} from './working-set'

export function compactionScope(chat: AgentChat) {
  // Earlier manual summaries could consume the whole tail; restore their sources.
  return economyHash({policy:'keep-tail-v1',exclusions:chat.requestExclusions??[],pins:chat.economyPins??[]})
}
/** Restoration blocks automatic recompression, not a later explicit compaction. */
export function automaticEconomyPins(chat: AgentChat | null) {
  if(!chat)return []
  const saved=readManualCompaction(chat.id)
  return [...new Set([...(chat.economyPins??[]),...(saved?.scope===compactionScope(chat)?saved.restoredSourceIds??[]:[])])]
}
export function restoreManualCompaction(chat:AgentChat,summary:EconomySummary) {
  const saved=readManualCompaction(chat.id)
  const current=saved?.scope===compactionScope(chat)?saved:undefined
  saveManualCompaction(chat.id,{
    scope:compactionScope(chat),
    summaries:(current?.summaries??[]).filter(item=>item.id!==summary.id),
    restoredSourceIds:[...new Set([...(current?.restoredSourceIds??[]),...summary.sourceIds])],
  })
}
/** Missing/edited/excluded sources invalidate the whole affected summary. */
/** ARCH6 §4.2: automaticViews — поле контекстной оси политики (по умолчанию — из режима чата). */
export function applyManualCompaction(chat:AgentChat,messages:ChatMessage[],automaticViews:boolean=CONTEXT_TABLE[modeOf(chat).context].automaticViews):ChatMessage[] {
  const saved=readManualCompaction(chat.id)
  if(!saved || saved.scope!==compactionScope(chat))return messages
  let result=messages
  for(const summary of saved.summaries) {
    // ТЗ-5 (S1 аудита): автоматическая сводка живёт, только пока включена
    // экономия чата; ручные сжатия бессрочны.
    if(summary.automatic && !automaticViews)continue
    const ids=new Set(summary.sourceIds)
    const sources=result.filter(m=>ids.has(sourceId(m)))
    if(sources.length!==ids.size || sources.some(m=>m.economyPinned || m.economyManual || chat.economyPins?.includes(sourceId(m))))continue
    // Source IDs encode content in buildMessages. Preserve originals for inspection.
    result=replaceGroup(result,summary).map(m=>m.economySummary===summary.id?{...m,economyPinned:!summary.automatic,economyManual:!summary.automatic}:m)
  }
  return materializeWorkingSet(result)
}

/** Map saved source IDs back to stored transcript indices without changing the chat. */
export function manualCompactionDisplay(chat:AgentChat) {
  const saved=readManualCompaction(chat.id)
  if(!saved || saved.scope!==compactionScope(chat))return []
  const needed=new Set(saved.summaries.flatMap(summary=>summary.sourceIds))
  const bySource=new Map<string,number>()
  chat.messages.forEach((message,index)=>{
    if(!needed.size)return
    const origin=message.id ?? economyHash({chatId:chat.id,role:message.role,at:message.at,content:message})
    const legacyOrigin=message.legacySourceOrigin ?? economyHash({...message,at:undefined,index})
    const parts=message.role==='assistant'
      ? message.protocolMessages?.length ?? ((message.text?1:0)+(message.toolCalls??[]).length*2)
      : ['user','plan','question-request','question-answer'].includes(message.role)?1:0
    for(let part=0;part<parts;part++){
      const stable=economyHash({origin,part})
      const protocol=message.role==='assistant'?message.protocolMessages?.[part]:undefined
      const ids=[stable.substring(0,16),stable,economyHash({origin:legacyOrigin,part}),protocol?.economySource,...(protocol?.economyAliases??[])]
      for(const id of ids)if(id && needed.delete(id))bySource.set(id,index)
    }
  })
  return saved.summaries.flatMap(summary=>{
    if(!summary.sourceIds.every(id=>bySource.has(id)))return []
    const indices=[...new Set(summary.sourceIds.map(id=>bySource.get(id)).filter((n):n is number=>n!==undefined))].sort((a,b)=>a-b)
    return indices.length ? [{id:summary.id,content:summary.content,indices}] : []
  })
}
