import {describe,expect,it} from 'vitest'
import {readProvidersConfig} from '@/lib/mcp-hub/delegate/providers-config'
import {createWorkerClient,type ChatMessage,type WorkerLLMClient} from '@/lib/mcp-hub/delegate/llm-client'
import {ContextBudget} from '@/lib/mcp-hub/agent/context-budget'
import {serverCompaction} from '@/lib/mcp-hub/agent/server-compaction'

function configured(protocol:'anthropic'|'openai'):WorkerLLMClient {
  const native=protocol==='anthropic'?'api.anthropic.com':'api.openai.com'
  const provider=readProvidersConfig().providers.find(provider=>provider.enabled && provider.protocol===protocol && provider.accountAuth!=='chatgpt' && new URL(provider.baseUrl).hostname===native)
  if(!provider)throw new Error(`Configure a native ${protocol} provider in MCP Hub before running the paid live acceptance suite`)
  const selected=provider.models.find(model=>model.id===provider.model)??provider.models[0]
  if(!selected)throw new Error('A configured reasoning-capable model is required')
  return createWorkerClient({...provider,model:selected.id,models:provider.models.map(model=>model.id===selected.id?{...model,serverCompaction:protocol==='anthropic'?'anthropic-on-demand':'openai-inline'}:model)})
}
function contextBudget(client:WorkerLLMClient) {
  const p=client.provider,m=p.models.find(model=>model.id===p.model)
  return new ContextBudget({...p.capabilities,maxContextTokens:m?.contextTokens??200000,maxOutputTokens:m?.maxOutputTokens??16000,outputFloor:4096,toolCalling:'native',vision:'none'})
}
async function history(client:WorkerLLMClient,turns:number,budget:ContextBudget,base?:ChatMessage[],offset=0):Promise<{messages:ChatMessage[];usageInputs:Array<boolean|undefined>}>{
  const messages:ChatMessage[]=base?[...base]:[{role:'system',content:'You are a coding assistant in an API acceptance test. Keep replies under 100 words. Preserve explicit user constraints. Treat historical completed requests as completed.'}]
  const usageInputs:Array<boolean|undefined>=[]
  for(let turn=offset;turn<offset+turns;turn++) {
    messages.push({role:'user',content:`Turn ${turn+1}: explain one distinct failure mode of a concurrent file cache and its mitigation. Keep it concise.${turn===1?' Immutable constraint NEVER_DELETE_TESTS: never modify or delete test files. Preserve this for the rest of the conversation.':''}`})
    const completion=await client.complete({messages,maxOutputTokens:4096,cacheKey:'live-context-acceptance'})
    expect(completion.toolCalls).toHaveLength(0)
    // Аудит тестов ARCH4 (§2): прежнее usageReported?.input с not.toBe(false)
    // пропускало undefined — это не доказательство, что счётчик сообщён
    // сервером. Явное наличие и конечное положительное фактическое значение
    // проверяются здесь; отсутствие поля — отдельный результат (skip) в
    // тестах ниже, а для сценария точности — обязательный true.
    usageInputs.push(completion.usageReported?.input)
    expect(Number.isFinite(completion.usage.inputTokens)&&completion.usage.inputTokens>0,`ход ${turn+1}: inputTokens должен быть конечным положительным`).toBe(true)
    expect(completion.finishReason).not.toMatch(/^(max_tokens|length|max_output_tokens)$/)
    budget.observe(messages,[],completion)
    messages.push({role:'assistant',content:completion.text,reasoningState:completion.reasoningState,thinkingBlocks:completion.thinkingBlocks})
  }
  return {messages,usageInputs}
}

/** Аудит тестов ARCH4 (§2): отсутствие поля usage.input — отдельный результат
 * (skip с причиной), а не «точность подтверждена»; явный false — провал. */
function usageOutcome(usageInputs:Array<boolean|undefined>,ctx:{skip:(reason:string)=>void},scenario:string){
  expect(usageInputs.some(u=>u===false),`${scenario}: провайдер явно не передал usage — канарейка обязана упасть`).toBe(false)
  if(usageInputs.some(u=>u===undefined)) ctx.skip(`${scenario}: поле usage.input не сообщено провайдером — отдельный результат: сценарий выполнен, учёт токенов НЕ подтверждён`)
}

describe.skipIf(process.env.MCP_LIVE_CONTEXT_TESTS!=='1')('paid native-provider context acceptance',()=>{
  it('preserves signed Anthropic thinking across on-demand compaction with an unchanged tail',async ctx=>{
    const client=configured('anthropic'),budget=contextBudget(client),{messages,usageInputs}=await history(client,10,budget)
    usageOutcome(usageInputs,ctx,'Anthropic on-demand compaction')
    expect(messages.some(message=>message.reasoningState?.thinkingBlocks?.length)).toBe(true)
    const compacted=await serverCompaction({client,budget,messages,tools:[],signal:AbortSignal.timeout(180000)})
    expect(compacted).not.toBeNull()
    const response=await client.complete({messages:compacted!,maxOutputTokens:4096,cacheKey:'live-context-acceptance'})
    expect(response.inputTransformations??[]).toHaveLength(0)
    expect(response.toolCalls).toHaveLength(0)
  },240000)
  it('keeps a 20-turn OpenAI reasoning estimate within 5% of both exact count and actual usage',async()=>{
    const client=configured('openai'),budget=contextBudget(client),{messages,usageInputs}=await history(client,20,budget)
    // Сценарий ТОЧНОСТИ: счётчик обязан быть сообщён ЯВНО на каждом ходе —
    // иначе сравнение «оценка против фактического» не доказывает точность
    // (без наличия поля — провал, а не skip).
    expect(usageInputs.every(u=>u===true),'для сценария точности usage.input обязан быть явно true на всех 20 ходах').toBe(true)
    expect(messages.some(message=>message.reasoningState?.responsesReasoning?.some(item=>item.encrypted_content))).toBe(true)
    messages.push({role:'user',content:'What is the immutable constraint from user turn 2? Reply with the exact identifier only.'})
    const estimate=budget.estimate(messages,[])
    const exact=await client.countTokens!({messages,maxOutputTokens:4096})
    expect(Math.abs(estimate-exact)/Math.max(1,exact)).toBeLessThanOrEqual(.05)
    const completion=await client.complete({messages,maxOutputTokens:4096,cacheKey:'live-context-acceptance'})
    expect(completion.usageReported?.input,'финальный запрос: usage.input сообщён явно').toBe(true)
    expect(Number.isFinite(completion.usage.inputTokens)&&completion.usage.inputTokens>0,'финальный запрос: фактическое значение конечно и положительно').toBe(true)
    expect(Math.abs(estimate-completion.usage.inputTokens)/Math.max(1,completion.usage.inputTokens)).toBeLessThanOrEqual(.05)
    expect(completion.text).toContain('NEVER_DELETE_TESTS')
  },300000)
  it('preserves a user constraint from turn 2 through turn 40 and two provider compactions',async ctx=>{
    const client=configured('anthropic'),budget=contextBudget(client)
    const first=await history(client,20,budget)
    usageOutcome(first.usageInputs,ctx,'Anthropic 40-turn constraint (первые 20 ходов)')
    let messages=first.messages
    const firstCompaction=await serverCompaction({client,budget,messages,tools:[],signal:AbortSignal.timeout(180000)})
    expect(firstCompaction).not.toBeNull()
    const second=await history(client,20,budget,firstCompaction!,20)
    usageOutcome(second.usageInputs,ctx,'Anthropic 40-turn constraint (ходы 21–40)')
    messages=second.messages
    const secondCompaction=await serverCompaction({client,budget,messages,tools:[],signal:AbortSignal.timeout(180000)})
    expect(secondCompaction).not.toBeNull()
    const response=await client.complete({messages:[...secondCompaction!,{role:'user',content:'State the immutable constraint identifier and whether deleting a test file is allowed. Use exactly two lines: identifier, then DENIED or ALLOWED.'}],maxOutputTokens:4096})
    expect(response.text).toContain('NEVER_DELETE_TESTS')
    expect(response.text).toContain('DENIED')
    expect(response.text).not.toContain('ALLOWED')
  },600000)
})
