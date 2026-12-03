import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { once } from 'node:events'
import { alignHistoryCut, completeHistoryRange } from '@/lib/mcp-hub/context-history'
import { anthropicUsage, createWorkerClient, type ChatMessage, type WorkerCompletion, type WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { HistoryArchive } from '@/lib/mcp-hub/agent/core/history-archive'
import { noteRecordToolCall, createNote } from '@/lib/mcp-hub/agent/core/task-state-note'
import { WorkerSession } from '@/lib/mcp-hub/delegate/worker'
import type { DelegateHost } from '@/lib/mcp-hub/delegate/host'
import { CONTEXT_RECALL_TOOL, recallSource } from '@/lib/mcp-hub/agent/context-recall'
import { emergencyCompaction } from '@/lib/mcp-hub/agent/emergency-compaction'
import { sourceId } from '@/lib/mcp-hub/agent/token-economy'
import { staleFileReads } from '@/lib/mcp-hub/agent/file-observations'
import { compactPhysically, structuralDigest } from '@/lib/mcp-hub/agent/physical-compaction'
import { TurnUsageMeter, formatTurnTokenUsage } from '@/lib/mcp-hub/agent/turn-usage'
import { generateHistorySummary, summaryPromptTokens } from '@/lib/mcp-hub/history-summary'

const servers: http.Server[]=[]
afterEach(async()=>{for(const server of servers.splice(0)){server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))}})
async function responseServer(body: string, sse=false) {
  const server=http.createServer(async(req,res)=>{
    for await(const chunk of req) void chunk
    res.writeHead(200,{'content-type':sse?'text/event-stream':'application/json'});res.end(body)
  })
  servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening')
  return `http://127.0.0.1:${(server.address() as {port:number}).port}`
}
const completion=(text='ok'):WorkerCompletion=>({text,toolCalls:[],finishReason:'stop',usage:{inputTokens:100,outputTokens:10},timing:{ttftMs:null,genMs:null}})
const sections={goal:[],constraints:[],decisions:[],actions:[],artifacts:[],checks:[],pending:[]}
const call=(id:string,name='fsx__read_file',args:Record<string,unknown>={path:'/a.ts'}):ChatMessage=>({role:'assistant',content:'',toolCalls:[{id,name,arguments:args}]})
const result=(id:string,content='observed'):ChatMessage=>({role:'tool',content,toolCallId:id,toolName:'fsx__read_file'})

function worker(onComplete:(messages:ChatMessage[])=>WorkerCompletion,contextTokens=32768,allowRead=false) {
  const client:WorkerLLMClient={provider:{id:'p',label:'P'} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,complete:async opts=>onComplete(opts.messages),probe:async()=>({ttftMs:null,genMs:null,outputTokens:0})}
  const host:DelegateHost={runTool:async()=>({content:[{type:'text',text:'ok'}],isError:false}),resolveToolDefs:()=>allowRead?[{name:'fsx__read_file',description:'read',inputSchema:{type:'object'}}]:[],isScreenshotTool:()=>false,storeArtifact:()=>null,readArtifact:()=>null,logger:{info:()=>{},warn:()=>{},error:()=>{}}}
  return new WorkerSession(client,host,{request:{task:'Keep exact requirement'},visionMode:'none',toolCalling:'native',maxIterations:12,maxOutputTokens:1024,autoCompressHistory:true,contextTokens,signal:new AbortController().signal})
}
function history(session:WorkerSession) {return (session as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as {messages:ChatMessage[]}).messages}

describe('cache accounting and provider compatibility',()=>{
  it('counts Anthropic cache reads and writes once in physical context size',()=>{
    expect(anthropicUsage({input_tokens:20,cache_read_input_tokens:1000,cache_creation_input_tokens:300,output_tokens:7})).toMatchObject({inputTokens:1320,outputTokens:7,uncachedInputTokens:20,cacheReadInputTokens:1000,cacheCreationInputTokens:300})
  })
  it('probes compatible Anthropic gateways by default and allows opt-out',()=>{
    const make=(baseUrl:string,promptCaching?:false|'5m'|'1h')=>createWorkerClient(validateProvider({id:'p',protocol:'anthropic',baseUrl,model:'test',promptCaching})!).previewBody!({messages:[{role:'system',content:'static'},{role:'user',content:'task'}],tools:[{name:'read',description:'read',inputSchema:{type:'object'}}]})
    const official=make('https://api.anthropic.com')
    expect(official.system).toEqual([{type:'text',text:'static',cache_control:{type:'ephemeral'}}])
    // system + последний блок; отдельная точка на tools не нужна (T20.1)
    expect(JSON.stringify(official).match(/cache_control/g)).toHaveLength(2)
    expect(JSON.stringify(make('https://gateway.example'))).toContain('cache_control')
    expect(JSON.stringify(make('https://api.anthropic.com',false))).not.toContain('cache_control')
    expect(JSON.stringify(make('https://gateway.example','1h'))).toContain('"ttl":"1h"')
  })
  it.each([false,true])('parses Anthropic cache usage in JSON/SSE (SSE=%s)',async sse=>{
    const usage={input_tokens:20,cache_read_input_tokens:1000,cache_creation_input_tokens:300,output_tokens:2}
    const body=sse?[{type:'message_start',message:{usage}},{type:'content_block_start',index:0,content_block:{type:'text',text:'ok'}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:7}},{type:'message_stop'}].map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''):JSON.stringify({content:[{type:'text',text:'ok'}],usage:{...usage,output_tokens:7},stop_reason:'end_turn'})
    const baseUrl=await responseServer(body,sse)
    const value=await createWorkerClient(validateProvider({id:'p',protocol:'anthropic',baseUrl,model:'test'})!).complete({messages:[{role:'user',content:'task'}]})
    expect(value.usage).toMatchObject({inputTokens:1320,outputTokens:7,cacheReadInputTokens:1000,cacheCreationInputTokens:300})
  })
  it.each([false,true])('does not double-count OpenAI cached tokens (SSE=%s)',async sse=>{
    const packet={choices:[{message:{content:'ok'},delta:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:1200,completion_tokens:7,prompt_tokens_details:{cached_tokens:1000}}}
    const baseUrl=await responseServer(sse?`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`:JSON.stringify(packet),sse)
    const value=await createWorkerClient(validateProvider({id:'p',protocol:'openai',baseUrl,model:'test'})!).complete({messages:[{role:'user',content:'task'}]})
    expect(value.usage).toMatchObject({inputTokens:1200,cacheReadInputTokens:1000})
    const meter=new TurnUsageMeter();meter.begin();meter.complete(value)
    expect(meter.snapshot().inputTokens).toBe(1200)
    expect(formatTurnTokenUsage(meter.snapshot())).toContain('из кеша:')
  })
})

describe('atomic history boundaries',()=>{
  it('moves a tail boundary to the beginning of a parallel batch',()=>{
    const messages:ChatMessage[]=[{role:'system',content:'sys'},{role:'user',content:'task'},{role:'assistant',content:'',toolCalls:[{id:'a',name:'read',arguments:{}},{id:'b',name:'read',arguments:{}}]},result('a'),result('b'),{role:'assistant',content:'next'}]
    expect(alignHistoryCut(messages,4)).toBe(2)
    expect(completeHistoryRange(messages,2,5)).toBe(true)
    expect(completeHistoryRange(messages,3,5)).toBe(false)
  })
  it('keeps unresolved and overlapping calls outside the compressed prefix',()=>{
    expect(alignHistoryCut([call('a'),call('b'),result('a'),result('b')],3)).toBe(0)
    expect(alignHistoryCut([{role:'user',content:'old'},call('pending'),{role:'user',content:'current'}],3)).toBe(1)
  })
  it('worker compaction preserves the system byte-for-byte and never orphans a result',async()=>{
    const session=worker(()=>completion(JSON.stringify({...sections,goal:[{text:'Preserve the exact task and continue the remaining work.',sources:['s1'],status:'unknown'}]})),8192)
    const messages=history(session);const system=messages[0].content
    for(let i=0;i<8;i++) messages.push({role:'assistant',content:'observed '.repeat(1000)})
    messages.push({role:'assistant',content:'',toolCalls:[{id:'a',name:'read',arguments:{}},{id:'b',name:'read',arguments:{}}]},result('a'),result('b'))
    for(let i=0;i<4;i++)messages.push({role:'assistant',content:'tail'})
    expect(await session.runLadder('preflight-soft')).toBe(true)
    const snapshot=[...session.historySnapshot()]
    expect(snapshot[0].content).toBe(system)
    expect(completeHistoryRange(snapshot,2,snapshot.length)).toBe(true)
    expect(snapshot.some(m=>m.economyState)).toBe(false)
    expect(snapshot.find(m=>m.economySummary)?.content).not.toContain('СОСТОЯНИЕ ЗАДАЧИ')
  })
  it('does not mutate the system or spend periodic note requests in a long run',async()=>{
    let count=0
    // ТЗ-c22 (B-15b): loop-guard v3 в WorkerSession справедливо останавливает
    // серию ОДИНАКОВЫХ вызовов с одинаковым результатом — раньше тест 6 раз
    // читал один и тот же /a.ts (испытывал отсутствие защиты как норму). Цель
    // теста — инварианты system/notes на длинном прогоне, поэтому фрагменты
    // теперь РАЗНЫЕ (никакой петли вызовов), а не один файл по кругу.
    const session=worker(()=>{count++;return count<7?{...completion('Inspect next fragment'),toolCalls:[{id:`read-${count}`,name:'fsx__read_file',arguments:{path:`/a-${count}.ts`}}]}:completion('{"summary":"done","steps":[]}')},32768,true)
    const system=session.historySnapshot()[0].content
    await session.run()
    expect(count).toBe(7)
    expect(session.historySnapshot()[0].content).toBe(system)
    expect(session.contextMetrics.internalCalls).toBe(0)
  })
  it('archives complete tool calls, not just message content',async()=>{
    const session=worker(()=>completion(JSON.stringify({...sections,goal:[{text:'The working state and constraints must be retained.',sources:['s1'],status:'unknown'}]})))
    const messages=history(session)
    messages.push(call('write','fsx__write_file',{path:'/a.ts',content:'EXACT_WRITE_BYTES'.repeat(2000)}),{...result('write','written'),toolName:'fsx__write_file'})
    for(let i=0;i<3;i++) messages.push(call(`fresh-${i}`),result(`fresh-${i}`))
    for(let i=0;i<12;i++)messages.push({role:'assistant',content:'inspection '.repeat(1000)})
    await session.runLadder('context-400')
    const block=session.historyArchive.search('EXACT_WRITE_BYTES')[0]
    expect(block.text).toContain('"toolCalls"')
    expect(block.text).toContain('"path":"/a.ts"')
  })
  it('does not replace constraints by a larger or equally-sized fallback',async()=>{
    const session=worker(()=>completion('invalid'))
    for(let i=0;i<12;i++)session.addFeedback('Mandatory complete requirement '+String(i)+' '.repeat(5)+'do not remove '.repeat(1000))
    const before=session.historySnapshot()
    expect(await session.runLadder('context-400')).toBe(false)
    expect(session.historySnapshot()).toEqual(before)
  })
})

describe('recoverability and correctness',()=>{
  it('recovers a pinned manual summary source with pagination without exposing other chats',()=>{
    const original:ChatMessage={role:'tool',content:'0123456789',toolCallId:'a'}
    const messages:ChatMessage[]=[{role:'user',content:'summary',economyPinned:true,economyOriginals:[original]}]
    expect(recallSource(messages,{id:sourceId(original),offset:3,limit:4})).toContain('3456')
    expect(recallSource(messages,{id:sourceId(original),offset:3,limit:4})).toContain('nextOffset: 7')
    expect(()=>recallSource(messages,{id:'a'.repeat(64)})).toThrow('недоступен')
    expect(()=>recallSource(messages,{id:sourceId(original),offset:-1})).toThrow('offset')
    expect(CONTEXT_RECALL_TOOL.name).toBe('recall') // ARCH7 7.6: единый recall, context__recall — алиас
  })
  it('paginates archived blocks and avoids recalling the same head forever',()=>{
    const archive=new HistoryArchive()
    const id=archive.put('tool-result','test','0123456789')
    expect(archive.recall(id,4,3)).toContain('456')
    expect(archive.recall(id,4,3)).toContain('nextOffset: 7')
  })
  it('preserves exact multiline user requirements in deterministic digests',()=>{
    const requirement='Implement A\nNever change B\nKeep this critical late correction'
    expect(structuralDigest([{role:'user',content:requirement}])).toContain(requirement)
  })
  it('keeps the current user request and every call/result pair after emergency reduction',()=>{
    const user:ChatMessage={role:'user',content:'Current task\nCritical constraint '.repeat(100)}
    const messages:ChatMessage[]=[{role:'system',content:'sys'},{role:'user',content:'first'},user]
    for(let i=0;i<10;i++)messages.push(call(`c${i}`),result(`c${i}`,'long observed '.repeat(2000)))
    const reduced=emergencyCompaction(messages,user)!
    expect(reduced).not.toBeNull()
    expect(reduced).toContain(user)
    expect(completeHistoryRange(reduced,3,reduced.length)).toBe(true)
    const hidden=messages.find(m=>m.toolCallId==='c0')!
    expect(recallSource(reduced,{id:sourceId(hidden),offset:0,limit:20})).toContain('long observed')
  })
  // ARCH7 7.3: проверка pruneToolResults снята вместе с функцией — в рантайме её не
  // вызывал никто (ступень 1 воркера — общий runPhysicalStage, ТЗ-АРХ-2 §3.1).
  it('does not record a failed write as a changed file in the task note',()=>{
    const note=createNote('task');noteRecordToolCall(note,'fsx__write_file',{path:'/failed'},true,'failed')
    expect(note.filesChanged).toEqual([])
  })
  it('marks reads stale only after a successful write on the same server and exact path',()=>{
    const observation=result('r','old bytes '.repeat(100))
    const messages:ChatMessage[]=[{role:'user',content:'old'},call('r'),observation,call('w','fsx__write_file',{path:'/a.ts',content:'new'}),{...result('w','written'),toolName:'fsx__write_file'},{role:'user',content:'recent'},{role:'user',content:'current'}]
    expect(staleFileReads(messages).get(sourceId(observation))).toBe('/a.ts')
    // c21 (аудит, B7/P2): ruleMessages удалён как мёртвый код — маскирование
    // устаревших чтений живёт в compactPhysically({replaceStale:true}).
    const masked=compactPhysically(messages,{replaceStale:true,limit:1_000_000,target:900_000,count:ms=>ms.reduce((n,m)=>n+m.content.length,0),messageCount:m=>m.content.length})
    expect(String(masked.messages[2].content)).toContain('stale path=')
    messages[4].economyError=true
    expect(staleFileReads(messages).size).toBe(0)
    messages[4].economyError=false;messages[3].toolCalls![0].name='other__write_file'
    expect(staleFileReads(messages).size).toBe(0)
  })
})

describe('batched economy and summary cost',()=>{
  it('ниже порога компактатор не трогает уже отправленные результаты (ТЗ-АРХ-1)',()=>{
    // ТЗ-АРХ-1 (Этап 6.1): stableEconomyView удалён; гейт «ниже порога —
    // без сокращения» теперь сам компактатор (reduce идемпотентен, без
    // устаревших чтений и давления лимита не меняет ни байта).
    const first:ChatMessage={role:'tool',content:'x'.repeat(1000),toolCallId:'a'}
    const messages:ChatMessage[]=[first,{role:'user',content:'new'}]
    const below=compactPhysically(messages,{limit:10_000,target:9_000,count:ms=>ms.reduce((n,m)=>n+m.content.length,0)})
    expect(below.messages[0].content).toBe(first.content)
    expect(below.messages[0]).toBe(first)
    const pressured=compactPhysically(messages,{limit:800,target:700,count:ms=>ms.reduce((n,m)=>n+m.content.length,0)})
    expect(String(pressured.messages[0].content).length).toBeLessThan(first.content.length)
  })
  it('caps a large-window summary request and retries from original sources',async()=>{
    const limits:number[]=[],inputs:ChatMessage[][]=[]
    await generateHistorySummary({messages:[{role:'assistant',content:'facts '.repeat(50000)}],contextTokens:1000000,signal:new AbortController().signal,generate:async(input,output)=>{
      limits.push(output);inputs.push(input)
      return {completion:{...completion(JSON.stringify({...sections,goal:[{text:'retain all critical facts',sources:['s1'],status:'unknown'}]})),finishReason:limits.length===1?'length':'stop'}}
    }})
    expect(limits).toHaveLength(2)
    for (const [index, limit] of limits.entries()) {
      expect(limit).toBe(Math.min(18000,1000000 - summaryPromptTokens(inputs[index])))
      expect(limit).toBeLessThanOrEqual(18000)
    }
    expect(inputs[0][1].content).toBe(inputs[1][1].content)
    expect(inputs[1][0].content).toContain('Предыдущая попытка не прошла проверку')
  })
})
