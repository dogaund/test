import {expect,it} from 'vitest'
import type {ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
import {dedupeByPath,serverCompaction} from '@/lib/mcp-hub/agent/server-compaction'
import {currentContextState} from '@/lib/mcp-hub/agent/context-state'
import {staleFileReads} from '@/lib/mcp-hub/agent/file-observations'
import type {AgentChat} from '@/lib/mcp-hub/agent/types'

const snapshot=(path:string,sha256:string)=>({path,mtime:1,size:1,sha256})
const history:ChatMessage[]=[
  {role:'system',content:'sys'},
  {role:'user',content:'Почини авторизацию в проекте',messageId:'m1'},
  {role:'assistant',content:'смотрю'},
  {role:'tool',content:'файл',toolName:'read_file',toolCallId:'c1',economyFileSnapshots:[snapshot('/p/a.ts','old')]},
  {role:'tool',content:'файл',toolName:'read_file',toolCallId:'c2',economyFileSnapshots:[snapshot('/p/a.ts','new'),snapshot('/p/b.ts','b')]},
]
const client={provider:{model:'gpt-x',models:[],capabilities:{serverCompaction:'openai-endpoint'}},compact:async()=>({text:'',toolCalls:[],usage:{inputTokens:1,outputTokens:1},finishReason:'completed',timing:{ttftMs:null,genMs:null},reasoningState:{responsesReasoning:[{type:'compaction',encrypted_content:'x'}]}})}

it('openai-endpoint: на заменяющем сообщении цель и последние снимки по path',async()=>{
  const result=await serverCompaction({client:client /* contract-cast: частичное поле «client» стенда: сценарий читает лишь его часть */ as never,budget:{} /* contract-cast: частичное поле «budget» стенда: сценарий читает лишь его часть */ as never,messages:history,tools:[],signal:new AbortController().signal})
  const replacement=result!.find(message=>message.economySummary==='openai-endpoint')!
  expect(replacement.economyGoal).toEqual({text:'Почини авторизацию в проекте',messageId:'m1'})
  expect(replacement.economyFileSnapshots).toEqual([snapshot('/p/a.ts','new'),snapshot('/p/b.ts','b')])
  const state=currentContextState({messages:[]} as unknown /* contract-cast: частичный стенд аргумента currentContextState: заполнены только поля, которые читает сценарий */ as AgentChat,[],'/p',undefined,{economyGoal:replacement.economyGoal,compaction:'выполнено'})
  expect(state).toContain('Цель: Почини авторизацию в проекте [msg:m1]')
  expect(state).not.toContain('последний запрос пользователя')
  expect(staleFileReads(result!)).toBeInstanceOf(Map)
})
it('без economyGoal остаётся прежний текст-заглушка',()=>{
  expect(currentContextState({messages:[]} as unknown /* contract-cast: частичный стенд аргумента currentContextState: заполнены только поля, которые читает сценарий */ as AgentChat,[],'/p',undefined,{compaction:'выполнено'})).toContain('последний запрос пользователя')
})
it('dedupeByPath оставляет последний снимок',()=>{
  expect(dedupeByPath([snapshot('/a','1'),snapshot('/b','2'),snapshot('/a','3')]).map(item=>item.sha256)).toEqual(['3','2'])
})
