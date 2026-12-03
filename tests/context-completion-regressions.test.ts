import {describe,expect,it} from 'vitest'
import type {ChatMessage,WorkerCompletion} from '@/lib/mcp-hub/delegate/llm-client'
import {compactPhysically} from '@/lib/mcp-hub/agent/physical-compaction'
import {ContextBudget} from '@/lib/mcp-hub/agent/context-budget'
import {recallSource} from '@/lib/mcp-hub/agent/context-recall'
import {sourceId} from '@/lib/mcp-hub/agent/summary-selection'
import {TurnUsageMeter,aggregateTurnUsage} from '@/lib/mcp-hub/agent/turn-usage'
import {contextAcceptance,weightedInputTokens,weightedInputCost} from '../bench/context-metrics.mjs'
import {contextTasks,contextFixtureFiles,contextReferenceFiles} from '../bench/context-fixtures.mjs'

const completion=(cost?:number):WorkerCompletion=>({text:'done',toolCalls:[],finishReason:'stop',usage:{inputTokens:1000,outputTokens:50,cacheReadInputTokens:400,cacheCreationInputTokens:300,cacheCreation1hInputTokens:100},timing:{ttftMs:null,genMs:null},cost})

describe('completion safety regressions',()=>{
  it('bounds the combined three-batch tail after switching to a smaller model',()=>{
    const messages:ChatMessage[]=[{role:'system',content:'system'},{role:'user',content:'Never delete tests'}]
    for(let index=0;index<3;index++)messages.push({role:'assistant',content:'',toolCalls:[{id:`r${index}`,name:'read_file',arguments:{path:`/file${index}`}}]},{role:'tool',toolCallId:`r${index}`,toolName:'read_file',content:`file ${index}\n`+'original data\n'.repeat(10000)})
    const budget=new ContextBudget({maxContextTokens:16000,maxOutputTokens:1000,vision:'none',toolCalling:'native'})
    const limit=budget.snapshot(0).inputLimit
    const reduced=compactPhysically(messages,{limit,count:value=>budget.estimate(value),messageCount:message=>budget.countMessage(message)})
    expect(reduced.fits).toBe(true)
    expect(budget.estimate(reduced.messages)).toBeLessThanOrEqual(limit)
    expect(reduced.stages).toContain('oversized-result')
    expect(reduced.messages[1]).toBe(messages[1])
    for(const message of messages.filter(message=>message.role==='tool'))expect(recallSource(reduced.messages,{id:sourceId(message),offset:1000,limit:100})).toContain(message.content.slice(1000,1100))
  })

  it('keeps opaque Responses prefixes untouched under physical pressure',()=>{
    const old:ChatMessage={role:'tool',toolName:'read_file',content:'old result\n'.repeat(10000)}
    const messages:ChatMessage[]=[old,{role:'assistant',content:'',economyOpaque:true,reasoningState:{responsesReasoning:[{type:'compaction',encrypted_content:'signed'}]}},{role:'user',content:'current'}]
    expect(compactPhysically(messages,{limit:100}).messages[0]).toBe(old)
  })
})

describe('measured cost accounting',()=>{
  it('counts TTL cache buckets once and separates auxiliary charges',()=>{
    // ТЗ-АРХ-4-АУДИТ (P1-01): взвешенные платные входные токены считаются
    // ЕДИНЫМ нормализатором тарифа аренды (pricing.equivalentInputTokens) —
    // метр лишь принимает значение. 790 — тариф Anthropic (0,1/1,25/2) для
    // этого usage; без тарифа метрика честно incomplete (unknown ≠ 0).
    const meter=new TurnUsageMeter()
    meter.begin();meter.complete(completion(),false,790)
    meter.begin(true);meter.complete(completion(.002),true)
    const usage=meter.snapshot()
    expect(usage).toMatchObject({requests:2,auxiliaryRequests:1,weightedWorkingInputTokens:790,auxiliaryCost:.002})
    expect(weightedInputTokens(completion().usage)).toBe(790)
    expect(weightedInputCost(790,2,.002)).toBeCloseTo(.00358)
    expect(aggregateTurnUsage([usage,usage])).toMatchObject({requests:4,auxiliaryRequests:2,weightedWorkingInputTokens:1580,auxiliaryCost:.004})
    // Без тарифа — unknown, а не ноль/не сырая подстановка.
    const unknown=new TurnUsageMeter()
    unknown.begin();unknown.complete(completion())
    expect(unknown.snapshot().weightedWorkingInputIncomplete).toBe(true)
    expect(unknown.effectiveBillableInputTokens()).toBeUndefined()
  })

  it('never treats unknown usage or failed auxiliary requests as free',()=>{
    const meter=new TurnUsageMeter()
    meter.begin(true);meter.fail(true)
    expect(meter.snapshot().auxiliaryCostIncomplete).toBe(true)
    expect(weightedInputTokens({inputTokens:100,cacheReadInputTokens:undefined,cacheCreationInputTokens:0})).toBeNull()
    expect(weightedInputCost(100,1,null)).toBeNull()
    expect(weightedInputTokens({...completion().usage,cacheReadInputTokens:900})).toBeNull()
  })

  it('materializes three genuinely large fixtures with thirty independently verified modules',()=>{
    expect(contextTasks).toHaveLength(3)
    for(const task of contextTasks){
      expect(task.minIterations).toBe(60)
      expect(Object.keys(contextReferenceFiles(task))).toHaveLength(30)
      expect(Object.values(contextFixtureFiles(task)).join('').length).toBeGreaterThan(2000000)
    }
  })

  it('blocks fake measurements, identical revisions and short model runs',()=>{
    const measured=contextTasks.flatMap(task=>['baseline','quality','economy'].map(agent=>({agent,task:task.id,configuration:'one',repetition:0,revision:agent==='baseline'?'before':'after',dry:false,iterations:60,filesTouched:30,weighted_input_cost:agent==='baseline'?10:agent==='quality'?7:5,cache_hit_ratio:.9,overflow_errors:0,physical_fail:0,rereads:agent==='baseline'?10:4,success:true})))
    expect(contextAcceptance(measured).status).toBe('passed')
    expect(contextAcceptance(measured.map(run=>({...run,dry:true}))).status).toBe('blocked')
    expect(contextAcceptance(measured.map(run=>({...run,revision:'same'}))).status).toBe('blocked')
    expect(contextAcceptance(measured.map(run=>({...run,iterations:59}))).status).toBe('blocked')
    expect(contextAcceptance(measured.map(run=>({...run,weighted_input_cost:null}))).status).toBe('blocked')
    expect(contextAcceptance(measured.map(run=>({...run,physical_fail:1}))).status).toBe('failed')
  })
})
