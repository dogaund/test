import {expect,it} from 'vitest'
import {prepareCapabilityBody} from '@/lib/mcp-hub/delegate/capabilities/runtime'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'

const provider=(model:string)=>validateProvider({id:'o',protocol:'openai',baseUrl:'https://api.openai.com/v1',model,capabilityOverrides:{promptCache:{responsesMode:'explicit'}}} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
const text=(role:string,value:string)=>({role,content:[{type:'input_text',text:value}]})
const prepare=(model:string,input:Array<Record<string,unknown>>)=>{
  const body:Record<string,unknown>={model,input}
  prepareCapabilityBody(body,provider(model),{messages:[]} /* contract-cast: частичный стенд аргумента prepareCapabilityBody: заполнены только поля, которые читает сценарий */ as never)
  return body
}
const marked=(input:Array<Record<string,unknown>>)=>input.flatMap((item,index)=>Array.isArray(item.content)&&(item.content as Array<Record<string,unknown>>).some(block=>block.prompt_cache_breakpoint)?[index]:[])

it('explicit: breakpoint на developer, а не на последнем user',()=>{
  const input=[text('developer','правила'),text('user','вопрос'),{type:'function_call',call_id:'c',name:'t',arguments:'{}'},{type:'function_call_output',call_id:'c',output:'ok'}]
  const body=prepare('gpt-5.6',input)
  expect((body.prompt_cache_options as {mode:string}).mode).toBe('explicit')
  expect(marked(input)).toEqual([0])
})
it('explicit: после compaction-элемента без текста breakpoint остаётся на последнем developer',()=>{
  const input=[text('developer','правила'),text('user','старое'),{type:'compaction',encrypted_content:'x'},text('user','новое')]
  prepare('gpt-5.6',input)
  expect(marked(input)).toEqual([0])
})
it('старая модель: prompt_cache_options не используется, работает retention',()=>{
  const body=prepare('gpt-5.1',[text('developer','правила'),text('user','вопрос')])
  expect(body.prompt_cache_options).toBeUndefined()
  expect(body.prompt_cache_retention).toBeDefined()
})

it('explicit, второй запрос чата: точки у developer и у последнего input_text первого запроса, у нового вопроса точки нет',()=>{
  const first=[text('developer','правила'),text('user','вопрос 1')]
  const opts={messages:[],cacheKey:'chat-explicit-2'} /* contract-cast: частичный стенд «opts»: заполнены только поля, нужные сценарию */ as never
  prepareCapabilityBody({model:'gpt-5.6',input:first},provider('gpt-5.6'),opts)
  const second=[...structuredClone(first).map(item=>{const copy=structuredClone(item) as Record<string,unknown>;for(const block of copy.content as Array<Record<string,unknown>>)delete block.prompt_cache_breakpoint;return copy}),{type:'function_call',call_id:'c',name:'t',arguments:'{}'},{type:'function_call_output',call_id:'c',output:'ok'},text('user','вопрос 2')]
  prepareCapabilityBody({model:'gpt-5.6',input:second},provider('gpt-5.6'),opts)
  expect(marked(second)).toEqual([0,1])
})
it('режим не меняется внутри чата без сжатия',()=>{
  const opts={messages:[],cacheKey:'chat-sticky'} /* contract-cast: частичный стенд «opts»: заполнены только поля, нужные сценарию */ as never
  const explicit=provider('gpt-5.6')
  prepareCapabilityBody({model:'gpt-5.6',input:[text('developer','правила'),text('user','a')]},explicit,opts)
  const implicit=validateProvider({id:'o2',protocol:'openai',baseUrl:'https://api.openai.com/v1',model:'gpt-5.6',capabilityOverrides:{promptCache:{responsesMode:'implicit'}}} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
  const body:Record<string,unknown>={model:'gpt-5.6',input:[text('developer','правила'),text('user','a'),text('user','b')]}
  prepareCapabilityBody(body,implicit,opts)
  expect((body.prompt_cache_options as {mode:string}).mode).toBe('explicit')
})
it('compact_threshold не меньше 1000 и целый',()=>{
  const p=validateProvider({id:'o3',protocol:'openai',baseUrl:'https://api.openai.com/v1',model:'gpt-5.6',capabilities:{serverCompaction:'openai-inline'}} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
  const body:Record<string,unknown>={model:'gpt-5.6',input:[text('user','a')]}
  prepareCapabilityBody(body,p,{messages:[],contextPolicy:{owner:'provider',T:500.7,C:1,S:1,H:1,L:200000,shouldCompact:false}} /* contract-cast: частичный стенд аргумента prepareCapabilityBody: заполнены только поля, которые читает сценарий */ as never)
  expect(body.context_management).toEqual([{type:'compaction',compact_threshold:1000}])
})
