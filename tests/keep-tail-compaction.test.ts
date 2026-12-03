import { readSummaryTranscript } from "./summary-transcript"
import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
import { newEconomyBudget, optimizeMessages, restoreEconomyMessages, sourceId } from '@/lib/mcp-hub/agent/token-economy'
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"

const user=(content:string):ChatMessage=>({role:'user',content})
const answer=(content:string):ChatMessage=>({role:'assistant',content})
const exchange=(n:number)=>[user(`request-${n} `+'x'.repeat(1000)),answer(`answer-${n} `+'y'.repeat(1000))]
const call=(ids:string[]):ChatMessage=>({role:'assistant',content:'',toolCalls:ids.map(id=>({id,name:'read',arguments:{path:`/${id}`}}))})
const tool=(id:string,content='result'):ChatMessage=>({role:'tool',content,toolCallId:id,toolName:'read'})
async function compact(messages:ChatMessage[],pins:string[]=[]) {
  const sources:ChatMessage[][]=[]
  const result=await optimizeMessages({chatId:'keep_tail',messages,tools:[],pins,forceSummary:true,
    profile:{...resolveTokenEconomy(),rules:false,summary:true,cache:false,maxRequests:10},
    contextTokens:100000,summaryWindow:100000,maxOutputTokens:1000,budget:newEconomyBudget(),
    generate:async input=>{
      const source=readSummaryTranscript(input[1].content)
      sources.push(source)
      return {model:'test',cost:0,completion:{text:JSON.stringify({goal:[{text:'Сохранены цель, ограничения, решения и незавершённые действия.',sources:[source[0].id],status:'unknown'}],constraints:[],decisions:[],actions:[],artifacts:[],checks:[],pending:[]}),toolCalls:[],finishReason:'stop',usage:{inputTokens:100,outputTokens:100},timing:{ttftMs:null,genMs:null}}}
    }, policy: defaultEconomyPolicy(100000, 20000, messages, [])})
  return {result,sources}
}

describe('manual keep-tail compaction',()=>{
  it('summarizes the prefix and preserves the latest complete exchange byte for byte',async()=>{
    const messages=[{role:'system' as const,content:'system'},...[0,1,2,3,4,5,6].flatMap(exchange)]
    const original=structuredClone(messages)
    const {result,sources}=await compact(messages)
    expect(result.summaries).toHaveLength(1)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(1,13).map(sourceId))
    expect(JSON.stringify(sources)).not.toContain('request-6')
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2))
    expect(result.messages).toHaveLength(4)
    expect(result.messages.filter(message=>message.role==='user' && !message.economySummary)).toEqual([messages.at(-2)])
    expect(result.messages[1].content).toContain('обработаны, учтены в сводке')
    expect(result.messages[1].economySummary).toBeTruthy()
    expect(restoreEconomyMessages(result.messages)).toEqual(original)
    expect(messages).toEqual(original)
  })
  it('compacts a short older exchange but retains the last completed exchange',async()=>{
    const messages=[...exchange(0),...exchange(1)]
    const {result}=await compact(messages)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2))
  })
  it('does not shrink the protected latest exchange on repeated compaction',async()=>{
    const first=await compact([0,1,2,3,4,5,6].flatMap(exchange))
    const saved=first.result.messages.map(message=>message.economySummary?{...message,economyPinned:true,economyManual:true}:message)
    const second=await compact(saved)
    expect(second.sources).toHaveLength(0)
    expect(second.result.messages).toEqual(saved)
  })
  it('does not compact the only exchange away',async()=>{
    const messages=exchange(0),{result,sources}=await compact(messages)
    expect(sources).toHaveLength(0)
    expect(result.messages).toEqual(messages)
    expect(result.status).toContain('сохраняемым хвостом')
  })
  it('retains unfinished user turns and unresolved parallel tools intact',async()=>{
    const messages=[...exchange(0),user('pending user'),call(['one','two']),tool('one')]
    const {result}=await compact(messages)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(result.messages.slice(-3)).toEqual(messages.slice(-3))
  })
  it('moves the cut before a tool call if a result would fall in the tail',async()=>{
    const messages=[...exchange(0),call(['cross']),user('recent user'),tool('cross'),answer('tail')]
    const {result}=await compact(messages)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(result.messages.slice(-4)).toEqual(messages.slice(-4))
  })
  it('compacts complete parallel call/result batches together',async()=>{
    const messages=[user('old task '+'x'.repeat(2000)),call(['one','two']),tool('two','y'.repeat(1000)),tool('one'),answer('done'),...exchange(1)]
    const {result}=await compact(messages)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,5).map(sourceId))
    expect(result.messages.some(message=>message.toolCalls||message.role==='tool')).toBe(false)
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2))
  })
  it('pinning one parallel result protects its caller and every sibling result',async()=>{
    const batch=[call(['one','two']),tool('one'),tool('two')]
    const messages=[...exchange(0),...batch,...exchange(1)]
    const {result}=await compact(messages,[sourceId(batch[2])])
    expect(result.messages.filter(message=>message.toolCalls||message.role==='tool')).toEqual(batch)
    expect(result.summaries.flatMap(summary=>summary.sourceIds)).not.toContain(sourceId(batch[0]))
  })
  it('does not count synthetic screenshot messages as new user exchanges',async()=>{
    const screenshot:ChatMessage={role:'user',toolName:'browser',content:'screenshot',images:[{mimeType:'image/png',data:'AA=='}]}
    const messages=[...exchange(0),user('latest real request'),call(['screen']),tool('screen'),screenshot,answer('latest literal answer')]
    const {result}=await compact(messages)
    expect(result.summaries[0].sourceIds).toEqual(messages.slice(0,2).map(sourceId))
    expect(result.messages.slice(-5)).toEqual(messages.slice(-5))
  })
})
