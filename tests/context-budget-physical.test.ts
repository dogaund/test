import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ContextBudget, inputLimitFor, TokenCalibration, compactionHeadroom } from '@/lib/mcp-hub/agent/context-budget'
import { contextFailure } from '@/lib/mcp-hub/agent/context-overflow'
import { compactPhysically, structuralDigest } from '@/lib/mcp-hub/agent/physical-compaction'
import { resultWindow } from '@/lib/mcp-hub/agent/context-result'
import { protectedContext } from '@/lib/mcp-hub/agent/protected-context'
import { emergencyCompaction } from '@/lib/mcp-hub/agent/emergency-compaction'
import { estimatedMessageTokens } from '@/lib/mcp-hub/agent/context-budget'
import { sourceId } from '@/lib/mcp-hub/agent/summary-selection'
import { recallSource } from '@/lib/mcp-hub/agent/context-recall'
import { captureFileReadsAsync, refreshFileObservations, staleFileReads } from '@/lib/mcp-hub/agent/file-observations'
import { protocolHistory } from '@/lib/mcp-hub/agent/protocol-history'
import type { ChatMessage, WorkerCompletion } from '@/lib/mcp-hub/delegate/llm-client'
const caps={vision:'none' as const,toolCalling:'native' as const,maxContextTokens:10000,maxOutputTokens:2000}
const reply=(inputTokens:number,outputTokens=100):WorkerCompletion=>({text:'done',toolCalls:[],usage:{inputTokens,outputTokens},finishReason:'stop',timing:{ttftMs:null,genMs:null}})
const history=():ChatMessage[]=>[{role:'system',content:'system'},{role:'user',content:'task'},...Array.from({length:12},(_,i)=>[{role:'assistant' as const,content:'',toolCalls:[{id:`c${i}`,name:'fs__read_file',arguments:{path:`/f${i}.ts`}}]},{role:'tool' as const,content:'file line\n'.repeat(600),toolCallId:`c${i}`,toolName:'fs__read_file'}]).flat()]
describe('physical context budget',()=>{
  it('uses W - Oneed and a reported request limit, never a policy percentage',()=>{
    expect(inputLimitFor(10000,2000)).toBe(8000)
    expect(inputLimitFor(10000,2000,4000,.1)).toBe(3600)
    expect(inputLimitFor(10000,2000,undefined,0,true)).toBe(10000)
    expect(()=>inputLimitFor(0,0)).toThrow('capabilities')
  })
  it('does not collapse the output floor after a short response',()=>{
    const budget=new ContextBudget(caps)
    expect(budget.outputNeed).toBe(2000)
    budget.observe([{role:'user',content:'question'}],[],reply(20,100))
    expect(budget.outputNeed).toBe(2000)
    expect(budget.snapshot(9700)).toMatchObject({fits:false,maxOutputTokens:300,Oneed:2000})
  })
  it('honors the coding floor and allows an explicit smaller capability floor',()=>{
    // c14 (аудит c13, порог Oneed): дефолт пола вывода — min(Omax, 16000, 0.25·W).
    // На окне 10k старый дефолт min(Omax,16000) = 10000 съедал ВСЁ окно (100%);
    // теперь четверть окна, и компактный промпт помещается вместе с ответом.
    // Явный capabilities.outputFloor по-прежнему приоритетнее дефолта.
    const budget=new ContextBudget({...caps,maxOutputTokens:10000})
    expect(budget.outputNeed).toBe(2500)
    expect(budget.snapshot(1000)).toMatchObject({fits:true,maxOutputTokens:9000,Oneed:2500})
    const small=new ContextBudget({...caps,maxOutputTokens:10000,outputFloor:1000})
    expect(small.snapshot(1000)).toMatchObject({fits:true,maxOutputTokens:9000,Oneed:1000})
    expect(budget.snapshot(10000).fits).toBe(false)
  })
  it('counts input and output together against the reported request limit',()=>{
    const budget=new ContextBudget({...caps,outputFloor:100},{requestLimit:3000})
    expect(budget.snapshot(1000)).toMatchObject({fits:true,maxOutputTokens:2000})
    const messages:ChatMessage[]=[{role:'user',content:'question'}]
    budget.observe(messages,[],reply(budget.estimate(messages),100))
    expect(budget.snapshot(2950)).toMatchObject({fits:false,maxOutputTokens:50,Oneed:100})
    budget.setRequestLimit(4000)
    expect(budget.snapshot(2950)).toMatchObject({fits:true,maxOutputTokens:1050})
    expect(budget.snapshot(2950).inputLimit).toBe(Math.floor(3900*.92))
  })
  it('anchors the next request to actual usage and estimates only appended messages',()=>{
    const budget=new ContextBudget(caps), messages:ChatMessage[]=[{role:'user',content:'hello'}]
    budget.observe(messages,[],reply(500))
    expect(budget.estimate(messages)).toBe(500)
    const extended=[...messages,{role:'assistant' as const,content:'ok'}]
    expect(budget.estimate(extended)).toBeGreaterThan(500)
    expect(budget.estimate([{role:'user',content:'changed'}])).not.toBe(500)
  })
  it('does not tokenize archived originals or image base64 as prompt text',()=>{
    const budget=new ContextBudget(caps,{countText:text=>text.length})
    const message:ChatMessage={role:'tool',content:'short',toolCallId:'r'}
    const original={...message,content:'original'.repeat(100000)}
    expect(budget.estimate([{...message,economyOriginals:[original],economyFileSnapshots:[]}])).toBe(budget.estimate([message]))
    const image={mimeType:'image/png',data:'A'.repeat(100000)}
    expect(budget.estimate([{...message,images:[image]}])-budget.estimate([message])).toBeLessThan(image.data.length)
  })
  it('includes signed thinking in a local-tokenizer estimate',()=>{
    const budget=new ContextBudget(caps,{countText:text=>text.length})
    const message:ChatMessage={role:'assistant',content:'answer'}
    expect(budget.estimate([{...message,thinkingBlocks:[{type:'thinking',thinking:'reasoning',signature:'signed'}]}])).toBeGreaterThan(budget.estimate([message]))
  })
  it('can summarize a completed previous reply after a new unanswered user request',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'old'},{role:'assistant',content:'done'},{role:'user',content:'current'}]
    const protectedIndices=protectedContext(messages)
    expect(protectedIndices.has(1)).toBe(false)
    expect(protectedIndices.has(2)).toBe(true)
  })
  it('checks HTTP bytes independently from tokens',()=>{
    const budget=new ContextBudget({...caps,maxRequestBytes:10})
    expect(budget.snapshot(1,{body:{text:'many bytes in the body'}})).toMatchObject({fits:false,deficit:0})
  })
  it('checks the reported image-count limit independently',()=>{
    const budget=new ContextBudget({...caps,images:{maxCount:1}})
    expect(budget.snapshot(1,{images:[{mimeType:'image/png',data:'a'},{mimeType:'image/png',data:'b'}]}).imageViolations).toEqual(['image_count'])
  })
  it('measures relative error rather than using a fixed safety coefficient',()=>{
    const calibration=new TokenCalibration()
    calibration.observe({kind:'code',estimated:100,actual:125})
    expect(calibration.epsilon).toBe(.2)
    expect(calibration.ratio('code')).toBe(1.25)
    const other=new TokenCalibration();other.load(calibration.export())
    expect(other.epsilon).toBe(.2)
  })
  it('uses one future iteration when cache pricing is unavailable',()=>expect(compactionHeadroom(100,20,1000)).toBe(120))
})
describe('provider overflow classification',()=>{
  it.each([
    'prompt is too long: 200001 tokens > 200000 maximum',
    'Your input exceeds the context window of this model',
    'context_length_exceeded',
    "This model\'s maximum context length is 8192 tokens",
    'input token count 10000 exceeds the maximum number of tokens allowed 8192',
  ])('recognizes %s',message=>expect(contextFailure(message).kind).toBe('window'))
  it('extracts real token counts',()=>expect(contextFailure('prompt is too long: 200001 tokens > 200000 maximum')).toMatchObject({inputTokens:200001,windowTokens:200000}))
  it.each(['HTTP 429: tokens per minute exceeded','HTTP 413: request exceeds TPM quota Limit 6000','rate_limit_exceeded'])('does not compact on %s',message=>expect(contextFailure(message).kind).toBe('rate-limit'))
  it('classifies a structured error code before text',()=>expect(contextFailure({error:{code:'context_length_exceeded',message:'localized error'}}).kind).toBe('window'))
  it('recognizes a body-size failure',()=>expect(contextFailure({status:413,error:{type:'request_too_large'}}).kind).toBe('request-bytes'))
})
describe('content-driven compaction',()=>{
  it('leaves every byte unchanged below the physical limit, including the first request',()=>{
    const messages=history(),original=JSON.stringify(messages)
    expect(compactPhysically(messages,{limit:Infinity}).messages).toBe(messages)
    // ТЗ-АРХ-1 (Этап 6.1): stableEconomyView удалён; инвариант «ниже порога
    // reduce не запускается» теперь проверяет сам компактатор — shouldCompact
    // ниже T возвращает исходные сообщения без замены байтов.
    expect(JSON.stringify(compactPhysically(messages,{limit:Infinity}).messages)).toBe(original)
  })
  it('keeps the newest duplicate rather than the oldest',()=>{
    const messages=history();messages[5]={...messages[3],toolCallId:'c1'};messages[4]={role:'assistant',content:'',toolCalls:[{id:'c1',name:'fs__read_file',arguments:{path:'/f0.ts'}}]}
    const result=compactPhysically(messages,{limit:10000,count:value=>value.reduce((sum,m)=>sum+m.content.length,0)})
    expect(result.messages[3].content).toContain('duplicate=')
    expect(result.messages.at(-1)!.content).toBe(messages.at(-1)!.content)
  })
  it('shrinks completed write bodies and keeps originals available through recall',()=>{
    const messages:ChatMessage[]=[{role:'system',content:'sys'},{role:'user',content:'task'},{role:'assistant',content:'',toolCalls:[{id:'w',name:'fs__write_file',arguments:{path:'/x',content:'long file\n'.repeat(4000)}}]},{role:'tool',content:'written',toolCallId:'w',toolName:'fs__write_file'},{role:'assistant',content:'next'}]
    const result=compactPhysically(messages,{limit:1000})
    expect(result.messages[2].toolCalls?.[0].arguments).toMatchObject({path:'/x',recall:sourceId(messages[2])})
    expect(result.messages[2].toolCalls?.[0].arguments).not.toHaveProperty('content')
    expect(result.messages[2].toolCalls?.[0].arguments).toHaveProperty('change')
    expect(recallSource(result.messages,{id:sourceId(messages[2])})).toContain('long file')
    expect(structuralDigest(messages).length).toBeLessThan(JSON.stringify(messages).length)
  })
  it('shows the error at the end of an oversized command and preserves the source',()=>{
    const text='working\n'.repeat(10000)+'FAIL final test: lost connection'
    const window=resultWindow(text,1000,'abcdabcd','command')
    expect(window.text).toContain('FAIL final test: lost connection')
    expect(window.text).toContain('10001')
    expect(window.text.length).toBeLessThan(text.length)
  })
  it('protects recall until the next assistant response',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'task'},{role:'assistant',content:'',toolCalls:[{id:'r',name:'context__recall',arguments:{}}]},{role:'tool',content:'recalled',toolCallId:'r',toolName:'context__recall'}]
    expect(protectedContext(messages).has(2)).toBe(true)
    messages.push({role:'assistant',content:'used recall'})
    expect(protectedContext(messages).has(2)).toBe(true)
    messages.push({role:'user',content:'next turn'})
    expect(protectedContext(messages).has(2)).toBe(false)
  })
  it('can compact old tool results inside a signed thinking cycle',()=>{
    const messages=history();messages[2].thinkingBlocks=[{type:'thinking',thinking:'reason',signature:'signed'}]
    const before=JSON.stringify(messages[2].thinkingBlocks),result=compactPhysically(messages,{limit:1000,allowOversizedResult:false})
    expect(result.after).toBeLessThan(result.before);expect(JSON.stringify(result.messages[2].thinkingBlocks)).toBe(before)
  })
  it('does not discard protocols larger than one megabyte',()=>{
    const messages:ChatMessage[]=[{role:'assistant',content:'',toolCalls:[{id:'r',name:'read_file',arguments:{path:'/large'}}]},{role:'tool',content:'x'.repeat(1024*1024+1),toolCallId:'r'}]
    expect(protocolHistory(messages)?.[1].content.length).toBeGreaterThan(1024*1024)
  })
  it('runs more than 100 iterations without exceeding the physical limit',()=>{
    let messages:ChatMessage[]=[{role:'system',content:'system'},{role:'user',content:'task'}]
    for(let i=0;i<120;i++) {
      messages.push({role:'assistant',content:'',toolCalls:[{id:`i${i}`,name:'fs__read_file',arguments:{path:`/f${i}`}}]},{role:'tool',content:'observed\n'.repeat(100),toolCallId:`i${i}`,toolName:'fs__read_file'})
      const count=(value:ChatMessage[])=>value.reduce((sum,message)=>sum+estimatedMessageTokens(message),0)
      const result=compactPhysically(messages,{limit:5000});messages=result.messages
      if(!result.fits)messages=emergencyCompaction(messages,undefined,5000,count) ?? messages
      expect(count(messages),JSON.stringify({i,messages:messages.map(message=>({role:message.role,summary:message.economySummary,chars:message.content.length,originals:message.economyOriginals?.length}))})).toBeLessThanOrEqual(5000)
    }
  })
  it('detects an external edit but not a successful read-only command',async()=>{
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'budget-read-')),file=path.join(directory,'x.ts')
    try {
      fs.writeFileSync(file,'before')
      const call={id:'r',name:'fs__read_file',arguments:{path:file}}
      const observed=await captureFileReadsAsync({role:'tool',content:'before',toolCallId:'r'},call)
      const messages:ChatMessage[]=[{role:'assistant',content:'',toolCalls:[call]},observed,{role:'assistant',content:'',toolCalls:[{id:'test',name:'hub__run_command',arguments:{command:'npm test'}}]},{role:'tool',content:'passed',toolCallId:'test'}]
      expect(staleFileReads(messages).size).toBe(0)
      fs.writeFileSync(file,'after')
      await refreshFileObservations(messages)
      expect(staleFileReads(messages).get(sourceId(observed))).toContain(file)
    } finally { fs.rmSync(directory,{recursive:true,force:true}) }
  })
})
