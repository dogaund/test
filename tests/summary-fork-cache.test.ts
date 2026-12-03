import {afterEach,expect,it} from 'vitest'
import {forkSummaryRequest} from '@/lib/mcp-hub/agent/summary-fork'
import {createWorkerClient} from '@/lib/mcp-hub/delegate/llm-client'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'
import {FakeLLMServer} from './helpers/fake-llm-server'

const servers:FakeLLMServer[]=[]
afterEach(async()=>{for(const server of servers.splice(0))await server.stop()})
async function setup(){
  const server=new FakeLLMServer('anthropic');await server.start();servers.push(server)
  const provider=validateProvider({id:'p',protocol:'anthropic',baseUrl:server.baseUrl,model:'fake-model'})!
  const model=provider.models.find(m=>m.id==='fake-model')!
  model.reasoningOptions=[{type:'effort',values:['low','medium','high']}]
  model.reasoningEffort='low'
  return {server,client:createWorkerClient(provider)}
}
const tools=[{name:'read_file',description:'read',inputSchema:{type:'object',properties:{}}}]
const sent=[{role:'user' as const,content:'цель'},{role:'assistant' as const,content:'ответ'},{role:'user' as const,content:'дальше'}]

it('fork-запрос совпадает с основным по tool_choice, thinking, tools и префиксу сообщений',async()=>{
  const {server,client}=await setup()
  server.enqueue({kind:'text',text:'main'},{kind:'text',text:'summary'})
  await client.complete({messages:sent,tools,reasoningEffort:'high'})
  await client.complete({messages:forkSummaryRequest(sent,'Сделай сводку',[])!,tools,reasoningEffort:'high'})
  const [main,fork]=[server.requests[0].body,server.requests[1].body] as Array<Record<string,unknown>>
  expect(fork.tool_choice).toEqual(main.tool_choice)
  expect(JSON.stringify(fork.tool_choice ?? null)).not.toContain('none')
  expect(JSON.stringify(fork.thinking)).toBe(JSON.stringify(main.thinking))
  expect(JSON.stringify(fork.tools)).toBe(JSON.stringify(main.tools))
  const mainMessages=main.messages as Array<{content:unknown[]}>,forkMessages=fork.messages as Array<{content:unknown[]}>
  const last=mainMessages.length-1
  expect(JSON.stringify(forkMessages.slice(0,last))).toBe(JSON.stringify(mainMessages.slice(0,last)))
  // подряд идущие user склеиваются: инструкция добавляется вторым блоком, блоки основного запроса не меняются
  expect(JSON.stringify(forkMessages[last].content.slice(0,mainMessages[last].content.length))).toBe(JSON.stringify(mainMessages[last].content))
})
it('инструкция fork запрещает вызов инструментов',()=>{
  expect(forkSummaryRequest(sent,'Сделай сводку',[])!.at(-1)!.content).toContain('НЕ вызывай инструменты')
})
it('регрессия: allowedToolNames:[] даёт tool_choice none и меняет тело',async()=>{
  const {server,client}=await setup()
  server.enqueue({kind:'text',text:'x'})
  await client.complete({messages:sent,tools,allowedToolNames:[]})
  expect(JSON.stringify((server.requests[0].body as Record<string,unknown>).tool_choice)).toContain('none')
})
