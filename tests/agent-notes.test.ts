import {expect,it,vi} from 'vitest'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'
import {ContextBudget} from '@/lib/mcp-hub/agent/context-budget'
import {prepareCapabilityBody} from '@/lib/mcp-hub/delegate/capabilities/runtime'
import {NOTES_TOOL_DEFS,applyNotesTool,readNotes} from '@/lib/mcp-hub/agent/notes'
import {ContextPolicy} from '@/lib/mcp-hub/agent/context-policy'
import {currentContextState} from '@/lib/mcp-hub/agent/context-state'
import {protectedContext} from '@/lib/mcp-hub/agent/protected-context'
import type {ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
const chatId='notes-test-chat'
it('replace/append и лимит 8000 символов',()=>{
  expect(applyNotesTool(chatId,'notes__write',{content:'решение A'}).ok).toBe(true)
  expect(applyNotesTool(chatId,'notes__write',{content:'отвергли B',mode:'append'}).ok).toBe(true)
  expect(applyNotesTool(chatId,'notes__read',{}).text).toBe('решение A\nотвергли B')
  const tooLong=applyNotesTool(chatId,'notes__write',{content:'x'.repeat(8000+1)})
  expect(tooLong.ok).toBe(false)
  expect(readNotes(chatId)).toBe('решение A\nотвергли B')
})
it('заметка попадает в <state> и не больше половины лимита',()=>{
  applyNotesTool(chatId,'notes__write',{content:'важное решение: не трогать схему БД'})
  const state=currentContextState({messages:[{role:'user',text:'сделай'}],tasks:[]} as any,[],'/p',undefined,{notes:readNotes(chatId),limit:150000})
  expect(state).toContain('Заметки: важное решение: не трогать схему БД')
  const huge=currentContextState({messages:[{role:'user',text:'q'}]} as any,[],'/p',undefined,{notes:'слово '.repeat(5000),limit:150000})
  expect(huge.length).toBeLessThan(6000)
})
it('exclude_tools у clear_tool_uses содержит notes__write; результаты notes__ защищены',()=>{
  const p=validateProvider({id:'n',model:'test',protocol:'anthropic',baseUrl:'http://127.0.0.1:1',useProxy:false,capabilities:{modelsDev:'off'}})!
  p.capabilities.contextManagement={toolClearing:true}
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:32000,outputFloor:4096,toolCalling:'native',vision:'none'})
  const body:Record<string,unknown>={model:'test',messages:[],max_tokens:4096}
  prepareCapabilityBody(body,p,{messages:[],tools:NOTES_TOOL_DEFS,contextBudget:b.snapshot(120000)})
  const edit=(body.context_management as {edits:Array<{exclude_tools:string[]}>}).edits[0]
  expect(edit.exclude_tools).toContain('notes__write')
  const messages:ChatMessage[]=[{role:'user',content:'a'},{role:'assistant',content:'',toolCalls:[{id:'1',name:'notes__write',arguments:{}}]},{role:'tool',content:'ok',toolCallId:'1',toolName:'notes__write'},...Array.from({length:40},(_,i)=>({role:'user' as const,content:'x'.repeat(4000)+i}))]
  expect(protectedContext(messages).has(2)).toBe(true)
})
it('T16a: trigger провайдера = T, clear_tool_inputs=false при economyDiff',()=>{
  const p=validateProvider({id:'n',model:'test',protocol:'anthropic',baseUrl:'http://127.0.0.1:1',useProxy:false,capabilities:{modelsDev:'off'}})!
  p.capabilities.contextManagement={toolClearing:true}
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:32000,outputFloor:4096,toolCalling:'native',vision:'none'})
  const policy={...ContextPolicy(b.snapshot(120000),{},'quality'),owner:'provider' as const}
  const run=(messages:ChatMessage[])=>{const body:Record<string,unknown>={model:'test',messages:[],max_tokens:4096};prepareCapabilityBody(body,p,{messages,contextBudget:b.snapshot(120000),contextPolicy:policy});return (body.context_management as {edits:Array<{trigger:{value:number};clear_tool_inputs:boolean}>}).edits[0]}
  expect(run([]).trigger.value).toBe(policy.T)
  expect(run([]).clear_tool_inputs).toBe(true)
  expect(run([{role:'tool',content:'x',economyDiff:'d'} as ChatMessage]).clear_tool_inputs).toBe(false)
})
it('T16b: точный счёт у порога только для Anthropic',async()=>{
  const {needsExactCount}=await import('@/lib/mcp-hub/agent/context-policy')
  const policy={T:100000,S:1000,L:200000}
  expect(needsExactCount(95000,policy,0,'api.anthropic.com')).toBe(true)
  expect(needsExactCount(95000,policy,0,'api.openai.com')).toBe(false)
  expect(needsExactCount(50000,policy,0,'api.anthropic.com')).toBe(false)
  expect(needsExactCount(50000,policy,19,'api.openai.com')).toBe(true)
})
it('T16c: emergency-compaction сообщает о вытесненных сообщениях для архива',async()=>{
  const {emergencyCompaction}=await import('@/lib/mcp-hub/agent/emergency-compaction')
  const messages:ChatMessage[]=[{role:'user',content:'start'},...Array.from({length:30},(_,i)=>({role:'assistant' as const,content:`step ${i} `+'x'.repeat(3000)})),{role:'user',content:'now'}]
  const evicted:ChatMessage[]=[]
  const reduced=emergencyCompaction(messages,undefined,2000,m=>m.reduce((n,x)=>n+Math.ceil(String(x.content).length/4),0),m=>{evicted.push(m)})
  expect(reduced).not.toBeNull()
  expect(evicted.length).toBeGreaterThan(0)
  expect(reduced!.some(m=>m.economySummary==='emergency-summary'&&m.economyOriginals?.length)).toBe(true)
})
it('T16f: свежие capabilities (<24ч) не опрашиваются повторно',async()=>{
  const {refreshContextModel}=await import('@/lib/mcp-hub/delegate/capabilities/context-model')
  const p=validateProvider({id:'gpt',model:'m',protocol:'openai',baseUrl:'https://chatgpt.com/backend-api/codex',accountAuth:'chatgpt',useProxy:false,capabilities:{modelsDev:'off'}} as any)!
  p.models=[{id:'m',contextCapabilitiesCheckedAt:Date.now()-1000} as any]
  const spy=vi.spyOn(globalThis,'fetch')
  await refreshContextModel(p)
  expect(spy).not.toHaveBeenCalled()
  spy.mockRestore()
})
it('T16d: reason — коды и подписи',async()=>{
  const {REASON_LABEL}=await import('@/lib/mcp-hub/agent/context-policy')
  expect(REASON_LABEL).toEqual({physical:'физика','cold-cache':'холодный кэш','stale-masking':'маскирование устаревших чтений',threshold:'порог',none:'нет'})
})
