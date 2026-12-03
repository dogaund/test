import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkerClient, type ChatMessage, type ToolDef } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { applyToolSearch } from '@/lib/mcp-hub/delegate/capabilities/tool-search'
import { estimateTextTokens } from '@/lib/mcp-hub/agent/token-estimate'
import anthropicFixture from './fixtures/http/t20-anthropic-tool-search.json'
import openaiFixture from './fixtures/http/t20-openai-tool-search.json'

const clean=(value:unknown)=>JSON.parse(JSON.stringify(value,(key,item)=>key==='cache_control'?undefined:item))
const tools:ToolDef[] = ['weather','mail','files','calendar','crm','logs'].map(server=>({serverId:server,name:server+'__lookup',description:server+' lookup',inputSchema:{type:'object',properties:{city:{type:'string'}}}}))
const core:ToolDef[]=['context__recall','ask_user','tasks__list','notes__list'].map(name=>({name,description:name,inputSchema:{type:'object'}}))
function provider(protocol:'anthropic'|'openai', model=protocol==='anthropic'?'claude-opus-5-5':'gpt-5.6') {
  return validateProvider({id:'deferred-'+protocol,protocol,baseUrl:protocol==='anthropic'?'https://api.anthropic.com':'https://api.openai.com/v1',model,apiKeyEnv:'TEST_SEARCH_KEY',promptCaching:'5m',capabilities:{maxContextTokens:200000,maxOutputTokens:16000,serverCompaction:protocol==='openai'?'openai-inline':undefined}} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
}
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()})
const sse=(events:unknown[])=>new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})

describe('20.8: hosted deferred tools (synthetic protocol fixtures)',()=>{
  it.each(['anthropic','openai'] as const)('enables above five servers for %s, keeps core eager and definitions stable',protocol=>{
    const client=createWorkerClient(provider(protocol)), messages:ChatMessage[]=[{role:'user',content:'weather'}]
    const body=client.previewBody!({messages,tools:[...tools,...core]}) as any
    expect(body.tools.filter((tool:any)=>tool.defer_loading)).toHaveLength(6)
    for(const tool of body.tools.filter((tool:any)=>core.some(item=>item.name===tool.name))) expect(tool.defer_loading).toBeUndefined()
    expect(body.tools.at(-1).type).toBe(protocol==='anthropic'?'tool_search_tool_regex_20251119':'tool_search')
    expect(body.tools.filter((tool:any)=>tool.defer_loading).some((tool:any)=>tool.cache_control)).toBe(false)
    expect(clean(body.tools)).toEqual(clean(client.previewBody!({messages:[...messages,{role:'assistant',content:'ok'},{role:'user',content:'next'}],tools:[...tools,...core]}).tools))
    expect(tools.some(tool=>'defer_loading' in tool)).toBe(false)
  })
  it('uses a strict >10% threshold and does not require six servers',()=>{
    const p=provider('anthropic'), input=[{name:'one',description:'report '.repeat(1500),inputSchema:{type:'object'}}]
    const native=input.map(tool=>({name:tool.name,description:tool.description,input_schema:tool.inputSchema}))
    const tokens=estimateTextTokens(JSON.stringify(native))
    p.models.find(model=>model.id===p.model)!.contextTokens=tokens*10
    const equal:any={tools:structuredClone(native)}; applyToolSearch(equal,p,{messages:[],tools:input});expect(equal.tools).toHaveLength(1)
    p.models.find(model=>model.id===p.model)!.contextTokens=tokens*10-1
    const above:any={tools:structuredClone(native)}; applyToolSearch(above,p,{messages:[],tools:input});expect(above.tools.at(-1).type).toBe('tool_search_tool_regex_20251119')
  })
  it('small catalog, unsupported models, third-party and Chat Completions stay unchanged',()=>{
    expect((createWorkerClient(provider('anthropic')).previewBody!({messages:[{role:'user',content:'hello'}],tools:tools.slice(0,5)}).tools as any[]).some(tool=>tool.defer_loading)).toBe(false)
    for(const p of [provider('anthropic','claude-opus-4-1'),provider('openai','gpt-5.3')]) expect((createWorkerClient(p).previewBody!({messages:[],tools}).tools as any[]).some(tool=>tool.defer_loading)).toBe(false)
    const proxy=provider('anthropic');proxy.baseUrl='https://proxy.example';expect((createWorkerClient(proxy).previewBody!({messages:[],tools}).tools as any[]).some(tool=>tool.defer_loading)).toBe(false)
    const chat=provider('openai');chat.capabilities.serverCompaction=null;expect((createWorkerClient(chat).previewBody!({messages:[],tools}).tools as any[]).some(tool=>tool.defer_loading)).toBe(false)
  })
  it.each(['json','sse'] as const)('Anthropic %s: only actual client call executes; search blocks and order round-trip byte-for-byte',async mode=>{
    vi.stubEnv('TEST_SEARCH_KEY','synthetic-key')
    const fixture=anthropicFixture.response
    vi.stubGlobal('fetch',vi.fn(async()=>mode==='json'?Response.json(fixture):sse([
      {type:'message_start',message:{usage:fixture.usage}},
      ...fixture.content.flatMap((block,index)=>[
        {type:'content_block_start',index,content_block:block.type==='server_tool_use'?{...block,input:{}}:block},
        ...(block.type==='server_tool_use'?[{type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}}]:[]),
        {type:'content_block_stop',index}
      ]),
      {type:'message_delta',delta:{stop_reason:'tool_use'},usage:fixture.usage},{type:'message_stop'}
    ])))
    const client=createWorkerClient(provider('anthropic'))
    const messages:ChatMessage[]=[{role:'user',content:'Find weather'}]
    const result=await client.complete({messages,tools})
    expect(result.toolCalls).toEqual([{id:'toolu_weather',name:'weather__lookup',arguments:{city:'Paris'}}])
    expect(result.reasoningState?.anthropicToolSearchContent).toEqual(fixture.content)
    messages.push({role:'assistant',content:result.text,toolCalls:result.toolCalls,reasoningState:result.reasoningState},{role:'tool',content:'sunny',toolName:'weather__lookup',toolCallId:'toolu_weather'})
    const next=createWorkerClient(provider('anthropic')).previewBody!({messages:JSON.parse(JSON.stringify(messages)),tools}) as any
    expect(clean(next.messages[1].content)).toEqual(fixture.content)
    expect(next.messages[2].content[0].tool_use_id).toBe('toolu_weather')
    expect(JSON.stringify(next.messages[2])).not.toContain('srvtoolu_search')
  })
  it('count_tokens uses the same deferred catalogue and message-effort beta as generation',async()=>{
    vi.stubEnv('TEST_SEARCH_KEY','synthetic-key')
    let request:any
    vi.stubGlobal('fetch',vi.fn(async(url:unknown,init:RequestInit)=>{request={url:String(url),body:JSON.parse(String(init.body)),headers:new Headers(init.headers)};return Response.json({input_tokens:123})}))
    const client=createWorkerClient(provider('anthropic'))
    const messages:ChatMessage[]=[{role:'user',content:'question'},{role:'assistant',content:'answer'},{role:'system',content:'',meta:{kind:'effort',effort:'low'}},{role:'user',content:'next'}]
    expect(await client.countTokens!({messages,tools})).toBe(123)
    expect(request.url).toContain('/count_tokens')
    expect(clean(request.body.tools)).toEqual(clean(client.previewBody!({messages,tools}).tools))
    expect(request.body.tools.filter((tool:any)=>tool.defer_loading)).toHaveLength(6)
    expect(request.headers.get('anthropic-beta')).toContain('mid-conversation-output-config-2026-07-01')
    expect(request.headers.get('anthropic-version')).toBe('2026-10-21')
    expect(JSON.stringify(request.body)).not.toContain('"meta"')
  })
  it('OpenAI: server search items precede function_call and survive stateless Responses continuation',async()=>{
    vi.stubEnv('TEST_SEARCH_KEY','synthetic-key')
    vi.stubGlobal('fetch',vi.fn(async()=>sse([{type:'response.completed',response:openaiFixture.response}])))
    const p=provider('openai'), client=createWorkerClient(p), messages:ChatMessage[]=[{role:'user',content:'Find weather'}]
    const first=client.previewBody!({messages,tools}) as any
    const result=await client.complete({messages,tools})
    expect(result.toolCalls).toEqual([{id:'call_weather',name:'weather__lookup',arguments:{city:'Paris'}}])
    messages.push({role:'assistant',content:result.text,toolCalls:result.toolCalls,reasoningState:result.reasoningState},{role:'tool',content:'sunny',toolCallId:'call_weather',toolName:'weather__lookup'})
    const next=createWorkerClient(p).previewBody!({messages:JSON.parse(JSON.stringify(messages)),tools}) as any
    expect(next.input.slice(1,-1)).toEqual(openaiFixture.response.output)
    expect(next.input.at(-1)).toEqual({type:'function_call_output',call_id:'call_weather',output:'sunny'})
    expect(next.input.filter((item:any)=>item.type==='function_call')).toHaveLength(1)
    expect(next.tools).toEqual(first.tools)
  })
})
