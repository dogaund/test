import {afterEach,describe,expect,it,vi} from 'vitest'
import {createServer,type Server,type RequestListener} from 'node:http'
import {once} from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {createWorkerClient,providerContextEffects,type ChatMessage,type WorkerCompletion,type WorkerLLMClient} from '@/lib/mcp-hub/delegate/llm-client'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'
import {ContextBudget,estimatedMessageTokens,messageMeasure,sentContext} from '@/lib/mcp-hub/agent/context-budget'
import {ContextPolicy} from '@/lib/mcp-hub/agent/context-policy'
import {prepareCapabilityBody} from '@/lib/mcp-hub/delegate/capabilities/runtime'
import {serverCompaction,serverCompactionRange} from '@/lib/mcp-hub/agent/server-compaction'
import {sourceId,replaceGroup,restoreEconomyMessages} from '@/lib/mcp-hub/agent/summary-selection'
import {newEconomyBudget,optimizeMessages} from '@/lib/mcp-hub/agent/token-economy'
import {resolveTokenEconomy} from '@/lib/mcp-hub/agent/token-economy-settings'
import {forkSummaryRequest,preferCachedSummary} from '@/lib/mcp-hub/agent/summary-fork'
import {attachWorkingSet,materializeWorkingSet} from '@/lib/mcp-hub/agent/working-set'
import {compactPhysically} from '@/lib/mcp-hub/agent/physical-compaction'
import {contextMarker} from '@/lib/mcp-hub/agent/context-result'
import {generateHistorySummary,summaryRequest} from '@/lib/mcp-hub/history-summary'
import {estimateTextTokens} from '@/lib/mcp-hub/agent/token-estimate'
import {recordProviderContextEffects,readContextLedger} from '@/lib/mcp-hub/agent/context-journal'
import {pruneContextArchive,saveContextViewAsync,restoreContextViewAsync} from '@/lib/mcp-hub/agent/context-archive'
import {getHubHome} from '@/lib/mcp-hub/cache-dir'
import {postCompactionRepeats,compactionEconomics} from '../bench/context-metrics.mjs'
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"

const budget=()=>new ContextBudget({maxContextTokens:200000,maxOutputTokens:32000,outputFloor:4096,toolCalling:'native',vision:'none'})
const answer=(text='',extra:Partial<WorkerCompletion>={}):WorkerCompletion=>({text,toolCalls:[],usage:{inputTokens:100,outputTokens:20},finishReason:'end_turn',timing:{ttftMs:null,genMs:null},...extra})
const block={type:'compaction',content:'summary',signature:'signed'}
const provider=(url='http://127.0.0.1:1',protocol='anthropic')=>validateProvider({id:'audit',model:'test',protocol,baseUrl:url,useProxy:false,capabilities:{modelsDev:'off'}})!
const servers:Server[]=[],directories:string[]=[]
afterEach(async()=>{await Promise.all(servers.splice(0).map(server=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve())})));await Promise.all(directories.splice(0).map(directory=>fs.rm(directory,{recursive:true,force:true})))})
async function httpServer(handler:RequestListener) {
  const server=createServer(handler);servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening')
  return `http://127.0.0.1:${(server.address() as {port:number}).port}`
}
async function directory(){const value=await fs.mkdtemp(path.join(tmpdir(),'audit-context-'));directories.push(value);return value}

describe('P0: native compaction and thinking safety',()=>{
  it('never cuts into a large current tool turn or replays older user messages',async()=>{
    const messages:ChatMessage[]=[{role:'system',content:'fixed'},{role:'user',content:'never delete tests'},{role:'assistant',content:'old work '.repeat(8000)},{role:'user',content:'current'}]
    for(let index=0;index<6;index++)messages.push({role:'assistant',content:'',toolCalls:[{id:`t${index}`,name:'read_file',arguments:{path:'a'}}]},{role:'tool',toolCallId:`t${index}`,content:'tail '.repeat(3000)})
    expect(serverCompactionRange(messages,4000)).toEqual({start:1,end:3})
    const compact=vi.fn(async()=>answer('',{finishReason:'compaction',reasoningState:{anthropicCompaction:[block]}}))
    const client={provider:{capabilities:{serverCompaction:'anthropic-on-demand'}},compact} as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
    const result=await serverCompaction({client,budget:budget(),messages,tools:[],target:4000,signal:new AbortController().signal})
    expect(result?.slice(2)).toEqual(messages.slice(3))
    expect(result?.[2]).toBe(messages[3])
    expect(result?.filter(message=>message.content==='never delete tests')).toHaveLength(0)
    expect((compact.mock.calls as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Array<[{compactionInstructions:string}]>)[0][0].compactionInstructions).toContain('never delete tests')
    expect(restoreEconomyMessages(result!)).toEqual(messages)
  })
  it('moves a cut before a user whose preceding message is a tool result',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'first'},{role:'assistant',content:'done'},{role:'user',content:'second'},{role:'assistant',content:'',toolCalls:[{id:'r',name:'read',arguments:{}}]},{role:'tool',toolCallId:'r',content:'r'},{role:'user',content:'third'}]
    expect(serverCompactionRange(messages)).toEqual({start:0,end:2})
  })
  it('retries max_tokens once with a larger budget and meters both calls',async()=>{
    const compact=vi.fn().mockResolvedValueOnce(answer('',{finishReason:'max_tokens'})).mockResolvedValueOnce(answer('',{finishReason:'compaction',reasoningState:{anthropicCompaction:[block]}}))
    const onUsage=vi.fn(),messages:ChatMessage[]=[{role:'user',content:'old'},{role:'assistant',content:'data '.repeat(8000)},{role:'user',content:'new'}]
    await serverCompaction({client:{provider:{capabilities:{serverCompaction:'anthropic-on-demand'}},compact} as unknown /* contract-cast: частичное поле «client» стенда: сценарий читает лишь его часть */ as WorkerLLMClient,budget:budget(),messages,tools:[],signal:new AbortController().signal,onUsage})
    expect(compact).toHaveBeenCalledTimes(2);expect(onUsage).toHaveBeenCalledTimes(2)
    expect(compact.mock.calls[1][0].maxOutputTokens).toBeGreaterThan(compact.mock.calls[0][0].maxOutputTokens)
  })
  it.each([false,true])('sends binding beta and retains provider edits (stream=%s)',async stream=>{
    let header='',body:Record<string,unknown>={}
    const transformations=[{type:'thinking_block_dropped',message_index:1}],edits=[{type:'clear_tool_uses_20250919',cleared_input_tokens:500,cleared_tool_uses:2}]
    const url=await httpServer(async(req,res)=>{
      let raw='';for await(const chunk of req)raw+=chunk.toString();body=JSON.parse(raw);header=String(req.headers['anthropic-beta'])
      const effects={input_transformations:transformations,context_management:{applied_edits:edits}}
      res.writeHead(200,{'content-type':stream?'text/event-stream':'application/json'})
      if(!stream){res.end(JSON.stringify({...effects,content:[{type:'text',text:'done'}],usage:{input_tokens:100,output_tokens:3},stop_reason:'end_turn'}));return}
      res.end([{type:'message_start',message:{...effects,usage:{input_tokens:100}}},{type:'content_block_start',index:0,content_block:{type:'text',text:'done'}},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:3}},{type:'message_stop'}].map(event=>`data: ${JSON.stringify(event)}\n\n`).join(''))
    })
    const p=provider(url);p.models[0].reasoningEffort=1024;p.models[0].reasoningOptions=[{type:'budget_tokens',min:1024}]
    const completion=await createWorkerClient(p).complete({messages:[{role:'user',content:'hello'}],maxOutputTokens:4096})
    expect(header).toContain('thinking-binding-controls-2026-08-01')
    expect(body.thinking).toMatchObject({block_binding:{prefix_mismatch_behavior:'drop_block'}})
    expect(completion.inputTransformations).toEqual(transformations)
    expect(completion.contextManagement?.appliedEdits).toEqual(edits)
    await recordProviderContextEffects(`audit-effects-${stream}`,completion,1000)
    expect((await readContextLedger(`audit-effects-${stream}`)).events.at(-1)).toMatchObject({after:500,stages:['thinking-dropped','provider-clearing'],appliedEdits:edits,inputTransformations:transformations})
  })
  it('uses provider clearing only at the physical safety threshold with a useful minimum',()=>{
    const p=provider();p.capabilities.contextManagement={toolClearing:true}
    const b=budget(),policy=ContextPolicy(b.snapshot(120000),{qualityCeilingTokens:100000},'economy')
    const body:Record<string,unknown>={model:'test',messages:[],max_tokens:4096}
    prepareCapabilityBody(body,p,{messages:[],contextBudget:b.snapshot(120000),contextPolicy:policy})
    const edit=(body.context_management as {edits:Array<{trigger:{value:number};clear_at_least:{value:number}}>}).edits[0]
    expect(edit.trigger.value).toBe(policy.L-policy.S)
    expect(edit.clear_at_least.value).toBeGreaterThanOrEqual(Math.max(policy.H,.2*policy.T))
  })
  it('does not let server clearing make the local budget underestimate retained history',()=>{
    const b=budget(),messages:ChatMessage[]=[{role:'user',content:'x'.repeat(4000)}]
    b.observe(messages,[],answer('',{usage:{inputTokens:100,outputTokens:1},contextManagement:{appliedEdits:[{cleared_input_tokens:900}]}}))
    expect(b.estimate(messages)).toBe(1000)
  })
})

describe('P1: estimates, rolling summaries and working set',()=>{
  it('does not count encrypted reasoning or signatures as visible text, but keeps their bytes and fingerprints',()=>{
    const small:ChatMessage={role:'assistant',content:'visible',reasoningState:{responsesReasoning:[{type:'reasoning',encrypted_content:'a'}],thinkingBlocks:[{type:'thinking',thinking:'reason',signature:'a'}]}}
    const large={...small,reasoningState:{responsesReasoning:[{type:'reasoning',encrypted_content:'a'.repeat(100000)}],thinkingBlocks:[{type:'thinking' as const,thinking:'reason',signature:'a'.repeat(100000)}]}}
    expect(estimatedMessageTokens(large)).toBe(estimatedMessageTokens(small))
    expect(messageMeasure(large).bytes).toBeGreaterThan(messageMeasure(small).bytes+190000)
    expect(messageMeasure(large).hash).not.toBe(messageMeasure(small).hash)
  })
  it('counts code text without JSON escaping overhead',()=>{
    const content='const value = "quoted";\n'.repeat(1000),message:ChatMessage={role:'user',content}
    expect(estimatedMessageTokens(message)).toBeLessThan(estimateTextTokens(JSON.stringify({role:'user',content})))
  })
  it('drops threshold history from both the physical estimate and the actual Anthropic request',()=>{
    const messages:ChatMessage[]=[{role:'system',content:'fixed'},{role:'user',content:'discard '.repeat(10000)},{role:'assistant',content:'',reasoningState:{anthropicCompaction:[block]}},{role:'user',content:'current'}]
    expect(sentContext(messages)).toEqual([messages[0],messages[2],messages[3]])
    const body=createWorkerClient(provider()).previewBody!({messages,maxOutputTokens:4096})
    expect(JSON.stringify(body)).not.toContain('discard')
    expect(budget().estimate(messages)).toBe(budget().estimate(sentContext(messages)))
  })
  it('counts OpenAI Responses requests via input_tokens, not completion generation',async()=>{
    let endpoint='',request:Record<string,unknown>={}
    const url=await httpServer(async(req,res)=>{endpoint=req.url!;let raw='';for await(const chunk of req)raw+=chunk;request=JSON.parse(raw);res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({object:'response.input_tokens',input_tokens:4321}))})
    const p=provider(url+'/v1','openai');p.models[0].serverCompaction='openai-inline'
    const count=await createWorkerClient(p).countTokens!({messages:[{role:'user',content:'count this'}],tools:[{name:'read',description:'Read',inputSchema:{type:'object'}}]})
    expect(count).toBe(4321);expect(endpoint).toBe('/v1/responses/input_tokens');expect(request.tools).toBeDefined();expect(request.stream).toBeUndefined()
  })
  it('enforces the quality ceiling well before a million-token physical limit',()=>{
    const b=new ContextBudget({maxContextTokens:1000000,maxOutputTokens:32000,toolCalling:'native',vision:'none'})
    const policy=ContextPolicy(b.snapshot(450000),{qualityCeilingTokens:400000},'quality')
    expect(policy.T).toBe(400000);expect(policy.reason).toBe('threshold');expect(policy.shouldCompact).toBe(true)
  })
  it('puts processed requests before one summary without dangling user turns, and preserves recall',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'Never delete tests'},{role:'assistant',content:'done'},{role:'user',content:'Now continue'}]
    const result=replaceGroup(messages,{id:'summary',content:'Current summary',sourceIds:messages.slice(0,2).map(sourceId),sourceTokens:300,model:'m',createdAt:0,inputTokens:0,outputTokens:0,profileRevision:1})
    expect(result).toHaveLength(2);expect(result[0].content.indexOf('Never delete tests')).toBeLessThan(result[0].content.indexOf('Current summary'))
    expect(restoreEconomyMessages(result)).toEqual(messages)
  })
  it('reuses one cumulative summary and carries an early needle through two compactions',async()=>{
    const profile={...resolveTokenEconomy(),rules:false,summary:true,cache:false,keepExchanges:1,maxRequests:10,minSourceTokens:0}
    const inputs:string[]=[]
    const compact=(messages:ChatMessage[])=>optimizeMessages({chatId:'audit-rolling',messages,tools:[],pins:[],profile,forceSummary:true,contextTokens:200000,maxOutputTokens:1000,budget:newEconomyBudget(),generate:async input=>{
      inputs.push(input[1].content)
      return {model:'test',cost:0,completion:answer('<summary>\n1. Goal\nNever delete tests.\n7. Current\nContinue updated decision.\n8. Next\nVerify.\n</summary>',{finishReason:'stop'})}
    }, policy: defaultEconomyPolicy(200000, 1000, messages, [])})
    const first=await compact([{role:'user',content:'Never delete tests'},{role:'assistant',content:'old '.repeat(4000)},{role:'user',content:'step 20'},{role:'assistant',content:'progress '.repeat(4000)}])
    const second=await compact([...first.messages,{role:'user',content:'step 40'},{role:'assistant',content:'tail'}])
    expect(first.summaries).toHaveLength(1);expect(second.summaries).toHaveLength(1)
    expect(second.messages.filter(message=>message.economySummary)).toHaveLength(1)
    expect(inputs[1]).toContain('PREVIOUS');expect(inputs[1]).toContain('Never delete tests')
    expect(second.messages.find(message=>message.economySummary)?.content).toContain('Never delete tests')
  })
  it('forks the exact prefix and chooses cached main vs cold cheap by pricing',()=>{
    const prefix:ChatMessage[]=[{role:'system',content:'fixed'},{role:'user',content:'old request'},{role:'assistant',content:'old result'},{role:'user',content:'current'}]
    const fork=forkSummaryRequest(prefix,'summarize',prefix.slice(1,3))!
    expect(fork.slice(0,-1)).toEqual(prefix);expect(fork[0]).toBe(prefix[0]);expect(fork.at(-1)?.content).toContain(sourceId(prefix[1]))
    expect(preferCachedSummary({inputPer1M:3,outputPer1M:15,cacheReadPer1M:.3},{inputPer1M:1,outputPer1M:5},150000,3000,150000,1000,true)).toBe(true)
    expect(preferCachedSummary({inputPer1M:3,outputPer1M:15},{inputPer1M:1,outputPer1M:5},150000,3000,150000,1000,false)).toBe(false)
  })
  it('reads current files once after compact, places it right after the summary and persists a stable snapshot',async()=>{
    const root=await directory(),file=path.join(root,'active.ts');await fs.writeFile(file,'CURRENT FILE\n'.repeat(100))
    const old:ChatMessage={role:'tool',content:'OLD FILE',economyFileSnapshots:[{path:file,mtime:0,size:0,sha256:'old'}]}
    const tail:ChatMessage={role:'user',content:'current'},summary:ChatMessage={role:'assistant',content:'summary',economySummary:'audit-summary',economyOriginals:[old]}
    const result=await attachWorkingSet([summary,tail],[old],root,10000)
    expect(result[2]).toBe(tail);expect(result[1].economyWorkingSet).toBe(true);expect(result[1].content).toContain('CURRENT FILE')
    await fs.writeFile(file,'NEWER FILE')
    expect(await attachWorkingSet(result,[old],root,10000)).toEqual(result)
    await saveContextViewAsync('audit-working',result)
    const restored=await restoreContextViewAsync('audit-working',[old,tail])
    expect(restored[1]?.content).toContain('CURRENT FILE');expect(materializeWorkingSet(restored)).toHaveLength(3)
  })
  it('replaces stale reads at a checkpoint even when the context already fits',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'old task'},{role:'assistant',content:'',toolCalls:[{id:'r',name:'fs__read_file',arguments:{path:'/tmp/audit-stale'}}]},{role:'tool',toolCallId:'r',toolName:'fs__read_file',content:'OLD CONTENT\n'.repeat(1000)},{role:'assistant',content:'',toolCalls:[{id:'w',name:'fs__write_file',arguments:{path:'/tmp/audit-stale',content:'new'}}]},{role:'tool',toolCallId:'w',content:'written'},{role:'assistant',content:'done'},{role:'user',content:'new task'}]
    const result=compactPhysically(messages,{limit:200000,target:100000,replaceStale:true,losslessOnly:true})
    expect(result.stages).toContain('stale-reads');expect(result.messages[2].content).toContain('stale');expect(restoreEconomyMessages(result.messages)).toEqual(messages)
  })
})

describe('P2: bounded fallback, markers, storage and benchmark accounting',()=>{
  it('emits a short ASCII recall marker instead of repeated instructions',()=>{
    const marker=contextMarker('0123456789abcdef',12345,'read_file path=a.ts 1000L')
    expect(marker).toMatch(/^\[recall:/);expect(marker.length).toBeLessThan(100);expect(marker).not.toMatch(/[^\x00-\x7f]/)
  })
  it('caps every tool result sent to the standalone summarizer',()=>{
    const request=summaryRequest([{role:'tool',toolName:'read_file',content:'line\n'.repeat(100000)}])
    expect(estimateTextTokens(request[1].content)).toBeLessThan(1600)
  })
  it('bounds the structural fallback before validating it',async()=>{
    const result=await generateHistorySummary({messages:[{role:'user',content:'preserve '.repeat(3000)},{role:'assistant',content:'work '.repeat(3000)}],contextTokens:200000,summaryTarget:256,allowStructuralFallback:true,signal:new AbortController().signal,generate:async()=>({completion:answer('invalid',{finishReason:'stop'})}),validate:summary=>{expect(estimateTextTokens(summary.content)).toBeLessThanOrEqual(256)}})
    expect(result.summary.structuralFallback).toBe(true)
  })
  it('evicts expired/LRU sources without deleting the current view or journal',async()=>{
    const chat='audit-retention',dir=path.join(getHubHome(),'agent','context',chat);await fs.mkdir(dir,{recursive:true})
    const names=['1111111111111111.json','2222222222222222.json','3333333333333333.json','view.json','journal.json']
    for(const name of names)await fs.writeFile(path.join(dir,name),'x'.repeat(20))
    const now=Date.now();await fs.utimes(path.join(dir,names[0]),new Date(now-100000),new Date(now-100000))
    await pruneContextArchive(chat,{quotaBytes:80,ttlMs:1000,now})
    const files=await fs.readdir(dir)
    expect(files).not.toContain(names[0]);expect(files).toContain('view.json');expect(files).toContain('journal.json')
    expect(files.length*20).toBeLessThanOrEqual(80)
  })
  it('reports identical actions only across actual compression boundaries and never fabricates unknown savings',()=>{
    const executions=[{at:1,key:'read',result:'same'},{at:2,key:'read',result:'same'},{at:4,key:'read',result:'same'},{at:5,key:'command',result:'new'}]
    expect(postCompactionRepeats(executions,[{at:3,before:100,after:50}])).toMatchObject({count:1,perCompaction:1})
    expect(compactionEconomics({available:true,compactionCost:1,cacheRewriteCost:2,grossSavings:4,netSavings:1,unknownCostOperations:1,pendingRewrite:false}).net_context_savings).toBeNull()
    expect(providerContextEffects({context_management:{applied_edits:'invalid'}})).toEqual({})
  })
})
