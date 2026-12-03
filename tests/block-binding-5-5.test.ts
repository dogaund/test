import {expect,it} from 'vitest'
import {prepareCapabilityBody} from '@/lib/mcp-hub/delegate/capabilities/runtime'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'

const provider=(model:string)=>validateProvider({id:'p',protocol:'anthropic',baseUrl:'http://x.invalid',model})!
const history=()=>[
  {role:'user',content:'старая цель'},
  {role:'assistant',content:[{type:'compaction',content:'summary',signature:'s'}]},
  {role:'user',content:'после сжатия'},
  {role:'assistant',content:[{type:'thinking',thinking:'old',signature:'a'},{type:'text',text:'ответ'}]},
  {role:'user',content:'новый вопрос'},
  {role:'assistant',content:[{type:'thinking',thinking:'live',signature:'b'},{type:'tool_use',id:'t1',name:'read',input:{}}]},
  {role:'user',content:[{type:'tool_result',tool_use_id:'t1',content:'ok'}]},
]
const prepare=(model:string,type:string)=>{
  const body:Record<string,unknown>={model,messages:history(),thinking:{type,...(type==='enabled'?{budget_tokens:2048}:{})},max_tokens:4096}
  prepareCapabilityBody(body,provider(model),{messages:[]} /* contract-cast: частичный стенд аргумента prepareCapabilityBody: заполнены только поля, которые читает сценарий */ as never)
  return body
}
const blocks=(body:Record<string,unknown>,index:number)=>((body.messages as Array<{content:Array<{type:string}>}>)[index].content).map(block=>block.type)

it('claude-sonnet-5-5 + thinking.enabled: нет block_binding и старого thinking после compaction, текущий цикл цел',()=>{
  const body=prepare('claude-sonnet-5-5','enabled')
  expect((body.thinking as Record<string,unknown>).block_binding).toBeUndefined()
  expect(blocks(body,3)).toEqual(['text'])
  expect(blocks(body,5)).toContain('thinking')
})
it('claude-haiku-5.5 ведёт себя так же',()=>{
  expect((prepare('claude-haiku-5.5','enabled').thinking as Record<string,unknown>).block_binding).toBeUndefined()
})
it('claude-opus + thinking.enabled: block_binding есть, история не тронута',()=>{
  const body=prepare('claude-opus-4-7','enabled')
  expect((body.thinking as Record<string,unknown>).block_binding).toEqual({prefix_mismatch_behavior:'drop_block'})
  expect(blocks(body,3)).toContain('thinking')
})
it('claude-sonnet-5-5 + adaptive: block_binding есть',()=>{
  expect((prepare('claude-sonnet-5-5','adaptive').thinking as Record<string,unknown>).block_binding).toEqual({prefix_mismatch_behavior:'drop_block'})
})
