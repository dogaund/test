import { describe, expect, it } from 'vitest'
import type { AgentChat, AgentMessage } from '@/lib/mcp-hub/agent/types'
import type { ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import { applyManualCompaction, compactionScope, manualCompactionDisplay } from '@/lib/mcp-hub/agent/manual-compaction'
import { economyHash, saveManualCompaction, type EconomySummary } from '@/lib/mcp-hub/agent/token-economy-store'

const user:AgentMessage={role:'user',text:'old task',at:1}
const tail:AgentMessage={role:'user',text:'literal recent task',at:2}
const chat=(id:string,messages:AgentMessage[]):AgentChat=>({id,projectId:'test',title:'test',createdAt:0,updatedAt:0,messages,runStatus:'idle'} as AgentChat)
const part=(message:AgentMessage,index:number,part:number)=>economyHash({origin:economyHash({...message,at:undefined,index}),part})
const summary=(sourceIds:string[]):EconomySummary=>({id:economyHash(sourceIds),sourceIds,content:'Цель: выполнить старую задачу.',model:'test',createdAt:1,inputTokens:100,outputTokens:20,sourceTokens:1000,profileRevision:1})

describe('manual compaction display and policy migration',()=>{
  it('restores originals instead of applying an old summary that may have consumed the tail',()=>{
    const stored=chat('legacy_compaction',[user,tail])
    const saved=summary(stored.messages.map((m,i)=>part(m,i,0)))
    saveManualCompaction(stored.id,{scope:economyHash({exclusions:[],pins:[]}),summaries:[saved]})
    const messages:ChatMessage[]=stored.messages.map((m,i)=>({role:'user',content:'text' in m?m.text:'',economySource:part(m,i,0)}))
    expect(applyManualCompaction(stored,messages)).toBe(messages)
    expect(manualCompactionDisplay(stored)).toEqual([])
  })
  it('keeps the summary at its original position after older protected messages',()=>{
    const stored=chat('summary_first',[user,tail]),saved=summary([part(user,0,0)])
    saveManualCompaction(stored.id,{scope:compactionScope(stored),summaries:[saved]})
    const protectedMessage:ChatMessage={role:'user',content:'pinned literal text',economyPinned:true}
    const literalTail:ChatMessage={role:'user',content:'literal recent task',economySource:part(tail,1,0)}
    const result=applyManualCompaction(stored,[{role:'system',content:'system'},protectedMessage,{role:'user',content:'old task',economySource:part(user,0,0)},literalTail])
    expect(result[0]).toEqual({role:'system',content:'system'})
    expect(result[1]).toEqual(protectedMessage)
    expect(result[2].economySummary).toBe(saved.id)
    expect(result[2].content).toContain('old task')
    expect(result[3]).toEqual(literalTail)
    expect(manualCompactionDisplay(stored)[0].indices).toEqual([0])
  })
  it('maps every source in a stored message with more than 64 expanded parts',()=>{
    const assistant:AgentMessage={role:'assistant',text:'done',at:3,toolCalls:Array.from({length:40},(_,i)=>({callId:`c${i}`,name:'read',args:'{}',result:'ok',isError:false,durationMs:1}))}
    const stored=chat('many_tool_parts',[user,assistant,tail])
    const ids=[part(user,0,0),...Array.from({length:81},(_,i)=>part(assistant,1,i))]
    const saved=summary(ids)
    saveManualCompaction(stored.id,{scope:compactionScope(stored),summaries:[saved]})
    expect(manualCompactionDisplay(stored)).toEqual([{id:saved.id,content:saved.content,indices:[0,1]}])
  })
  it('does not hide originals under a stale summary with a missing source',()=>{
    const stored=chat('stale_display',[user,tail]),saved=summary([part(user,0,0),economyHash('missing')])
    saveManualCompaction(stored.id,{scope:compactionScope(stored),summaries:[saved]})
    expect(manualCompactionDisplay(stored)).toEqual([])
  })
})
