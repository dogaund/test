import {manualCompactionDisplay,restoreManualCompaction} from '@/lib/mcp-hub/agent/manual-compaction'
import {guardDashboardRequest} from '@/lib/mcp-hub/api-guard'
import {getChat} from '@/lib/mcp-hub/agent/store'
import { readHubUserSettings } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import {economyProfileOf} from '@/lib/mcp-hub/agent/core/policy/settings-view'
import {readEconomyMetrics,readEconomyPreparation,acknowledgeEconomyInterruption,readSummary,removeSummary} from '@/lib/mcp-hub/agent/token-economy-store'
import {agentSession} from '@/lib/mcp-hub/agent/wiring'
import {readContextLedger} from '@/lib/mcp-hub/agent/context-journal'
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  const denied=await guardDashboardRequest(request);if(denied)return denied
  const {id}=await params,chat=getChat(id)
  if(!chat)return Response.json({error:'Чат не найден'},{status:404})
  const sourceId=new URL(request.url).searchParams.get('source')
  if(sourceId)return Response.json({sources:agentSession().originalHistory(id).filter(m=>m.economySource===sourceId)},{headers:{'Cache-Control':'no-store'}})
  const summaryId=new URL(request.url).searchParams.get('summary')
  if(summaryId) {
    const summary=readSummary(id,summaryId) ?? agentSession().liveEconomySummary(id,summaryId)
    if(!summary)return Response.json({error:'Сводка отсутствует или вытеснена из кэша'},{status:404})
    const raw=agentSession().originalHistory(id), ids=new Set(summary.sourceIds)
    return Response.json({summary,sources:raw.filter(m=>m.economySource&&ids.has(m.economySource))},{headers:{'Cache-Control':'no-store'}})
  }
  const p=economyProfileOf(readHubUserSettings().tokenEconomy)
  const preview=agentSession().prepareRequest(id,'',[],chat.planMode,true)
  const live=agentSession().contextStatus(id)
  return Response.json({ledger:await readContextLedger(id),policy:live?.policy??preview.contextPolicy,estimatedInput:live?.estimatedInput??preview.estimatedInput,estimateSource:live?.estimateSource??preview.estimateSource,providerName:live?.providerName,enabled:chat.tokenEconomy===true,pins:chat.economyPins??[],profile:p,status:[p.rules?'Правила':'',p.summary?'Сводка':''].filter(Boolean).join(' + ')||'Нет выбранных методов',metrics:readEconomyMetrics(id),preparation:readEconomyPreparation(id),display:manualCompactionDisplay(chat)},{headers:{'Cache-Control':'no-store'}})
}

export async function POST(request:Request,{params}:{params:Promise<{id:string}>}) {
  const denied=await guardDashboardRequest(request);if(denied)return denied
  const {id}=await params
  try {
    const chat=getChat(id);if(!chat)throw new Error('Чат не найден')
    const body=await request.json()
    if(body.acknowledgeInterruption===true){acknowledgeEconomyInterruption(id);return Response.json({ok:true})}
    if(body.compact===true) {
      if(body.resetPins!==undefined && typeof body.resetPins!=='boolean')throw new Error('Некорректное подтверждение снятия закреплений')
      if(body.focus!==undefined && (typeof body.focus!=='string' || body.focus.length>2000))throw new Error('Фокус сводки: строка не длиннее 2000 символов')
      const focus=typeof body.focus==='string' && body.focus.trim() ? body.focus.trim() : undefined
      return Response.json(await agentSession().compactContext(id,request.signal,body.resetPins===true,focus),{headers:{'Cache-Control':'no-store'}})
    }
    if(body.cancelCompaction===true){agentSession().cancelEconomy(id);return Response.json({ok:true})}
    if(typeof body.removeSummary==='string') {agentSession().cancelEconomy(id);removeSummary(id,body.removeSummary);return Response.json({ok:true})}
    if(typeof body.restoreSummary!=='string')throw new Error('Ожидается идентификатор сводки')
    const summary=readSummary(id,body.restoreSummary) ?? agentSession().liveEconomySummary(id,body.restoreSummary);if(!summary)throw new Error('Сводка недоступна')
    agentSession().cancelEconomy(id)
    restoreManualCompaction(chat,summary)
    return Response.json({ok:true})
  }catch(error){return Response.json({error:error instanceof Error?error.message:String(error)},{status:400})}
}
