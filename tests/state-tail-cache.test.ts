import {expect,it} from 'vitest'
import {appendEphemeralState,currentContextState} from '@/lib/mcp-hub/agent/context-state'
import {estimateTextTokens} from '@/lib/mcp-hub/agent/token-estimate'
import type {AgentChat,ToolCallRecord} from '@/lib/mcp-hub/agent/types'
it('does not emit an empty state',()=>expect(currentContextState({tasks:[]} as unknown /* contract-cast: частичный стенд аргумента currentContextState: заполнены только поля, которые читает сценарий */ as AgentChat,[],'/project','goal')).toBe(''))
it('puts Anthropic state after tool_result without mutating permanent messages',()=>{
  const messages=[{role:'assistant',content:[{type:'tool_use',id:'1'}]},{role:'user',content:[{type:'tool_result',tool_use_id:'1',content:'ok',cache_control:{type:'ephemeral'}}]}]
  const before=JSON.stringify(messages),body:Record<string,unknown>={messages}
  appendEphemeralState(body,'<state>files:a.ts</state>','anthropic')
  expect(JSON.stringify(messages)).toBe(before)
  expect(JSON.stringify(body)).toContain('files:a.ts')
  expect((body.messages as typeof messages).at(-1)?.content.at(-1)).not.toHaveProperty('cache_control')
})
it('keeps permanent prefixes byte stable between changed states',()=>{
  const input=[{type:'compaction',encrypted_content:'signed'},{role:'user',content:'continue'},{type:'function_call_output',call_id:'c1',output:'tool result bytes'}]
  const first:Record<string,unknown>={input},second:Record<string,unknown>={input}
  appendEphemeralState(first,'a.ts','openai');appendEphemeralState(second,'b.ts','openai')
  expect(JSON.stringify((first.input as unknown[]).slice(0,-1))).toBe(JSON.stringify((second.input as unknown[]).slice(0,-1)))
  expect(JSON.stringify((first.input as unknown[]).slice(0,-1))).toBe(JSON.stringify(input))
  // ТЗ-АРХ-1 (фикс B-04, §3.5.8): Responses API — ОТДЕЛЬНЫЙ trailing
  // developer-элемент; function_call_output не мутируется.
  expect((second.input as Array<{role?:string}>).at(-1)?.role).toBe('developer')
  expect(JSON.stringify((second.input as unknown[]).at(-1))).toContain('Напоминание системы о состоянии, не новый запрос пользователя')
})
it('ТЗ-АРХ-1 (B-04): function_call_output остаётся байт-в-байт неизменным (кэш)',()=>{
  const input=[{type:'function_call_output',call_id:'c1',output:'RAW TOOL OUTPUT'}]
  const original=JSON.stringify(input)
  const body:Record<string,unknown>={input}
  appendEphemeralState(body,'<state>x</state>','openai')
  expect(JSON.stringify((body.input as unknown[])[0])).toBe(original.slice(1,-1))
  expect((body.input as unknown[]).length).toBe(2)
})
it('bounds state and does not hash filesystem contents',()=>{
  const records=Array.from({length:90},(_,i)=>({name:'fs__write_file',args:JSON.stringify({path:`src/${i}.ts`}),at:1}) as ToolCallRecord)
  const state=currentContextState({tasks:[]} as unknown /* contract-cast: частичный стенд аргумента currentContextState: заполнены только поля, которые читает сценарий */ as AgentChat,records,'/project','goal',{limit:200000})
  expect(estimateTextTokens(state)).toBeLessThanOrEqual(1500);expect(state).not.toMatch(/sha256|mtime/);expect(state).toContain('и ещё 60')
})
