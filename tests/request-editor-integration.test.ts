import { readSummaryTranscript } from "./summary-transcript"
import {automaticEconomyPins,compactionScope,manualCompactionDisplay} from '@/lib/mcp-hub/agent/manual-compaction'
import {readManualCompaction,saveManualCompaction} from '@/lib/mcp-hub/agent/token-economy-store'
import {agentSession} from '@/lib/mcp-hub/agent/wiring'
import {POST as economyPost} from '@/app/api/agent/chats/[id]/economy/route'
import {describe,it,expect,vi,afterEach} from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {ProviderError,createWorkerClient,type WorkerLLMClient,type WorkerCompletion,type ChatMessage} from '@/lib/mcp-hub/delegate/llm-client'
import {validateProvider} from '@/lib/mcp-hub/delegate/providers-config'
import {FakeLLMServer} from './helpers/fake-llm-server'
import {AgentSessionService,type EndpointLease} from '@/lib/mcp-hub/agent/session'
import { createChat, appendMessage, setChatModel, updateProject, getChat, setChatTokenEconomy } from '@/lib/mcp-hub/agent/store'
import {saveAttachment,readTextAttachment,sanitizeAttachments} from '@/lib/mcp-hub/agent/attachments'
import {requestBlocks,applyRequestEdits,type RequestSelection} from '@/lib/mcp-hub/agent/request-preview'
import {recordRequest,readRequests,readRequest,removeRequests} from '@/lib/mcp-hub/agent/request-journal'
import {getHubHome} from '@/lib/mcp-hub/cache-dir'
import {validateRequestImages} from '@/lib/mcp-hub/agent/request-image-server'
import {PNG} from 'pngjs'
import type {AgentAttachment} from '@/lib/mcp-hub/agent/types'
import {DELEGATION_PROMPT,isDelegationTool} from '@/lib/mcp-hub/agent/delegation-context'
import { createTestSessionService, collectUntilDone } from "./helpers/session-harness"
import { createTestChat } from "./helpers/session-project"

vi.mock('@/lib/mcp-hub/agent/wiring',async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/agent/wiring')>()), agentSession:vi.fn()}))
vi.mock('@/lib/mcp-hub/api-guard',async importOriginal => ({ ...(await importOriginal<typeof import('@/lib/mcp-hub/api-guard')>()), guardDashboardRequest:vi.fn(async()=>null)}))

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});vi.restoreAllMocks()})
function setup() {
  return createTestChat({ prefix: 'request-editor-', name: 'Preview', track: dirs }).chat
}
const host={logger:{info(){},warn(){},error(){}},listTools:()=>[],callTool:vi.fn()} /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as never
const completion:WorkerCompletion={text:'done',toolCalls:[],usage:{inputTokens:1,outputTokens:1},finishReason:'stop',timing:{ttftMs:1,genMs:1}}
function fake(){const calls:ChatMessage[][]=[];const client:WorkerLLMClient={provider:{} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,complete:async opts=>{calls.push(structuredClone(opts.messages));return completion},probe:async()=>({ttftMs:1,genMs:1,outputTokens:1})};const lease:EndpointLease={client,providerId:'p',model:'m',keyId:'k',contextTokens:100000,maxOutputTokens:1000,requestTimeoutMs:5000,noteStart(){},success(){},failure(){}};return {calls,lease}}
function selection(view:{revision:string;blocks:ReturnType<typeof requestBlocks>}):RequestSelection{return {revision:view.revision,edits:view.blocks.map(({id,enabled,content,automatic})=>({id,enabled,content,automatic}))}}

describe('wire representation is shared with transport',()=>{
  it.each(['openai','anthropic'] as const)('serializes the actual %s request without network or credentials',async protocol=>{
    const server=new FakeLLMServer(protocol);server.enqueue({kind:'text',text:'ok'});await server.start()
    try {
      const provider=validateProvider({id:'p',protocol,baseUrl:server.baseUrl,model:'fake-model',limits:{rpm:0,maxConcurrent:2,requestTimeoutMs:5000}})!
      const client=createWorkerClient(provider),opts={messages:[{role:'system' as const,content:'rule'},{role:'user' as const,content:'edited question'}],tools:[{name:'read',description:'edited description',inputSchema:{type:'object'}}],maxOutputTokens:50}
      const before=client.previewBody!(opts)
      expect(server.requests).toHaveLength(0)
      await client.complete(opts)
      expect(server.requests[0].body).toEqual(before)
      expect(JSON.stringify(before)).not.toContain('authorization')
    }finally{await server.stop()}
  })
  it('removes both sides of an excluded tool call while keeping user text',()=>{
    const messages:ChatMessage[]=[{role:'user',content:'goal'},{role:'assistant',content:'',toolCalls:[{id:'one',name:'read',arguments:{}}]},{role:'tool',content:'result',toolCallId:'one',toolName:'read'}]
    const blocks=requestBlocks(messages,[],-1),edited=blocks.map(b=>({...b,enabled:b.role!=='tool'})),result=applyRequestEdits(messages,[],blocks,edited)
    expect(result.messages).toEqual([expect.objectContaining({role:'user',content:'goal'})])
  })
  it('does not allow editing tool protocol identity',()=>{
    const messages:ChatMessage[]=[{role:'assistant',content:'',toolCalls:[{id:'one',name:'read',arguments:{}}]}],blocks=requestBlocks(messages,[])
    expect(()=>applyRequestEdits(messages,[],blocks,[{id:'p0',enabled:true,content:'[]'}])).toThrow('только для чтения')
  })
})

describe('prepared chat request',()=>{
  it.each(['worker','supervisor','router'] as const)('only exposes delegation in router project mode: %s',mode=>{
    const chat=setup()
    updateProject(chat.projectId,{settings:{poolMode:mode}})
    const names=['delegate','hub__delegate','task_status','hub__task_status','fsx__read_file']
    const svc=createTestSessionService({host,listTools:()=>names.map(name=>({name,description:name,inputSchema:{type:'object'}})),acquire:()=>null})
    const view=svc.prepareRequest(chat.id,'task',[])
    expect(view.tools.some(tool=>isDelegationTool(tool.name))).toBe(mode==='router')
    expect(view.blocks.some(block=>block.group==='Делегирование')).toBe(mode==='router')
    expect(view.messages.some(message=>message.content.includes(DELEGATION_PROMPT))).toBe(mode==='router')
    expect(view.tools.some(tool=>tool.name==='fsx__read_file')).toBe(true)
    if(mode!=='router')expect(svc.estimateContext(chat.id)?.delegation).toBe(0)
    svc.dispose()
  })
  it('does not advertise or execute guessed delegation tools in worker mode',async()=>{
    const chat=setup(),f=fake(),names=['delegate','hub__delegate','task_status','hub__task_status']
    updateProject(chat.projectId,{settings:{poolMode:'worker',confirmMode:'auto'}})
    const runTool=vi.fn(async()=>({content:[{type:'text',text:'must not run'}]}))
    f.lease.client.complete=async opts=>{
      f.calls.push(structuredClone(opts.messages))
      expect(opts.tools?.some(tool=>isDelegationTool(tool.name))).toBe(false)
      return f.calls.length===1 ? {...completion,text:'',toolCalls:names.map((name,i)=>({id:`call${i}`,name,arguments:{task:'work'}}))} : completion
    }
    const svc=createTestSessionService({host:{logger:{info(){},warn(){},error(){}},runTool} /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,listTools:()=>names.map(name=>({name,description:name,inputSchema:{type:'object'}})),acquire:()=>f.lease})
    appendMessage(chat.id,{role:'user',text:'task',at:1})
    svc.startTurn(chat.id)
    // ARCH5 §4.3: событие done по подписке вместо поллинга isRunning (флак под нагрузкой).
    await collectUntilDone(svc,chat.id,10_000)
    expect(runTool).not.toHaveBeenCalled()
    expect(f.calls).toHaveLength(2)
    expect(f.calls[1].filter(message=>message.role==='tool'&&message.content.includes('только в режиме РОУТЕР'))).toHaveLength(4)
    svc.dispose()
  })
  it('keeps exclusions on disk across new turns, service restart and requests without the editor',async()=>{
    const chat=setup(),first=fake()
    const listTools=()=>[{name:'fs__read_file',description:'Read a file',inputSchema:{type:'object'}}]
    const codex=createWorkerClient(validateProvider({
      id:'chatgpt-account',protocol:'openai',model:'gpt-6.1-sol',accountAuth:'chatgpt',
      baseUrl:'https://chatgpt.com/backend-api/codex',
    })!)
    const complete=first.lease.client.complete
    first.lease.client.complete=async opts=>{
      opts.onRequestBody?.(codex.previewBody!(opts))
      return complete(opts)
    }
    appendMessage(chat.id,{role:'user',text:'old question',at:1})
    appendMessage(chat.id,{role:'assistant',text:'old answer',at:2})
    const svc=createTestSessionService({host,listTools,acquire:()=>first.lease})
    const view=svc.prepareRequest(chat.id,'first task',[])
    const chosen=selection(view)
    chosen.edits=chosen.edits.map(edit=>({...edit,enabled:!['Инструкции','Инструменты','История'].includes(view.blocks.find(b=>b.id===edit.id)!.group)}))
    const result=svc.validateRequest(chat.id,'first task',[],false,chosen)
    svc.saveRequestExclusions(chat.id,result.blocks)
    const keys=getChat(chat.id)!.requestExclusions!
    expect(keys.length).toBeGreaterThan(0)
    expect(keys.every(key=>/^[a-f0-9]{64}$/.test(key))).toBe(true)
    svc.dispose()
    const restarted=createTestSessionService({host,listTools,acquire:()=>first.lease})
    const next=restarted.prepareRequest(chat.id,'second task',[])
    expect(next.blocks.filter(b=>['Инструкции','Инструменты','История'].includes(b.group)).every(b=>!b.enabled)).toBe(true)
    expect(next.blocks.find(b=>b.current)?.enabled).toBe(true)
    appendMessage(chat.id,{role:'user',text:'second task',at:3})
    restarted.startTurn(chat.id)
    // ARCH5 §4.3: событие done по подписке вместо поллинга isRunning (флак под нагрузкой).
    await collectUntilDone(restarted,chat.id,10_000)
    expect(first.calls).toHaveLength(1)
    const records=readRequests(chat.id)
    expect(records).toHaveLength(1)
    expect(readRequest(chat.id,records[0].id).body).not.toHaveProperty('tools')
    expect(first.calls[0].some(m=>m.role==='system'||m.content==='old question'||m.content==='old answer')).toBe(false)
    expect(first.calls[0].some(m=>m.content==='second task')).toBe(true)
    restarted.dispose()
    const other=createChat(chat.projectId),otherView=svc.prepareRequest(other.id,'new chat',[])
    expect(otherView.blocks.every(b=>b.enabled)).toBe(true)
  })
  it('restores all saved exclusions, including tools absent from the current preview',()=>{
    const chat=setup(),svc=createTestSessionService({host,listTools:()=>[],acquire:()=>null})
    const initial=svc.prepareRequest(chat.id,'task',[])
    svc.saveRequestExclusions(chat.id,initial.blocks.map(b=>({...b,enabled:b.role!=='system'})))
    expect(svc.prepareRequest(chat.id,'next',[]).blocks.filter(b=>b.role==='system').every(b=>!b.enabled)).toBe(true)
    svc.saveRequestExclusions(chat.id,[],true)
    expect(getChat(chat.id)?.requestExclusions).toEqual([])
    expect(svc.prepareRequest(chat.id,'next',[]).blocks.every(b=>b.enabled)).toBe(true)
    svc.dispose()
  })
  it('shows JSON for an empty next draft while still rejecting an empty send',()=>{
    const chat=setup(),f=fake()
    f.lease.client.previewBody=opts=>({model:'m',messages:opts.messages,max_tokens:opts.maxOutputTokens})
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>f.lease,previewModel:()=>({client:f.lease.client,contextTokens:100000,maxOutputTokens:1000})})
    const view=svc.prepareRequest(chat.id,'',[]),chosen=selection(view)
    const preview=svc.validateRequest(chat.id,'',[],false,chosen,true)
    expect(svc.serializeRequest(chat.id,preview)).toMatchObject({model:'m',messages:expect.any(Array)})
    expect(()=>svc.validateRequest(chat.id,'',[],false,chosen)).toThrow('Включите текущее сообщение')
    expect(f.calls).toHaveLength(0)
    svc.dispose()
  })
  it('retains literal file markers inside user/file text as single source blocks',async()=>{
    const chat=setup(),[attachment]=await saveAttachment(chat.id,'notes.txt',Buffer.from('file text\n\nФайл: literal inside file'))
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>null}),view=svc.prepareRequest(chat.id,'user\n\nФайл: literal inside message',[attachment])
    expect(view.blocks.filter(b=>b.group==='Файлы')).toHaveLength(1)
    expect(view.blocks.filter(b=>b.group==='Сообщение')).toHaveLength(1)
    expect(view.blocks.find(b=>b.group==='Файлы')?.attachmentName).toBe(attachment.name)
  })
  it('reallocates attachment budget when earlier files are excluded',async()=>{
    const chat=setup(),attachments:AgentAttachment[]=[]
    for(let i=0;i<3;i++)attachments.push(...await saveAttachment(chat.id,`file${i}.txt`,Buffer.from(String(i).repeat(128*1024))))
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>null}),view=svc.prepareRequest(chat.id,'goal',attachments),selected=selection(view)
    const first=view.blocks.find(b=>b.attachmentName===attachments[0].name)!
    selected.edits.find(b=>b.id===first.id)!.enabled=false
    const result=svc.validateRequest(chat.id,'goal',attachments,undefined,selected)
    expect(result.blocks.find(b=>b.attachmentName===attachments[2].name)?.content).toContain('2'.repeat(1000))
    expect(result.messages.at(-1)?.content).not.toContain('0'.repeat(1000))
  })
  it('keeps manual file edits instead of automatically restoring the disk content',async()=>{
    const chat=setup(),attachments=await saveAttachment(chat.id,'a.txt',Buffer.from('original'))
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>null}),view=svc.prepareRequest(chat.id,'goal',attachments),selected=selection(view)
    const edit=selected.edits.find(e=>e.id===view.blocks.find(b=>b.attachmentName)?.id)!
    edit.content='manual file';edit.automatic=false
    expect(svc.validateRequest(chat.id,'goal',attachments,undefined,selected).messages.at(-1)?.content).toContain('manual file')
    expect(readTextAttachment(chat.id,attachments[0].name)).toBe('original')
  })
  it('preserves original bytes before conversion and ignores forged original metadata',async()=>{
    const chat=setup(),raw=Buffer.from([0xcf,0xf0,0xe8,0xe2,0xe5,0xf2]),[attachment]=await saveAttachment(chat.id,'legacy.txt',raw)
    const [clean]=sanitizeAttachments(chat.id,[{...attachment,originalName:'../../secret',originalBytes:999}])
    expect(clean.originalBytes).toBe(raw.length);expect(clean.originalName).toBe(attachment.originalName)
  })
  it('invalidates a prepared revision after model/settings change',()=>{
    const chat=setup(),svc=createTestSessionService({host,listTools:()=>[],acquire:()=>null}),view=svc.prepareRequest(chat.id,'goal',[])
    setChatModel(chat.id,'p/new')
    expect(()=>svc.validateRequest(chat.id,'goal',[],undefined,selection(view))).toThrow('изменился')
  })
})

describe('review each LLM step',()=>{
  it('sends nothing until approval and applies edits once',async()=>{
    const chat=setup(),{calls,lease}=fake(),svc=createTestSessionService({host,listTools:()=>[],acquire:()=>lease})
    const view=svc.prepareRequest(chat.id,'goal',[]),selected={...selection(view),reviewEachStep:true},prepared=svc.validateRequest(chat.id,'goal',[],undefined,selected)
    appendMessage(chat.id,{role:'user',text:'goal',at:1});svc.startTurn(chat.id,{prepared})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)).not.toBeNull())
    expect(calls).toHaveLength(0)
    const pending=svc.getRequestReview(chat.id)!,review={revision:pending.id,edits:pending.blocks.map(b=>({id:b.id,enabled:b.enabled,content:b.role==='user'?'reviewed goal':b.content}))}
    svc.acceptRequestReview(chat.id,pending.id,review)
    await vi.waitFor(()=>expect(calls).toHaveLength(1))
    expect(calls[0].at(-1)?.content).toBe('reviewed goal')
    expect(()=>svc.acceptRequestReview(chat.id,pending.id,review)).toThrow('устарела')
    await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
  })
  it('pauses again after a tool result and preserves a valid protocol after exclusion',async()=>{
    const chat=setup(),{calls,lease}=fake()
    lease.client.complete=async opts=>{calls.push(structuredClone(opts.messages));return calls.length===1?{...completion,text:'',toolCalls:[{id:'tasks',name:'tasks__set',arguments:{tasks:['Review task']}}]}:completion}
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>lease}),view=svc.prepareRequest(chat.id,'goal',[]),prepared=svc.validateRequest(chat.id,'goal',[],undefined,{...selection(view),reviewEachStep:true})
    appendMessage(chat.id,{role:'user',text:'goal',at:1});svc.startTurn(chat.id,{prepared})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)).not.toBeNull())
    const first=svc.getRequestReview(chat.id)!
    svc.acceptRequestReview(chat.id,first.id,{revision:first.id,edits:first.blocks.map(({id,content,enabled})=>({id,content,enabled}))})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)?.id).not.toBe(first.id))
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)).not.toBeNull())
    expect(calls).toHaveLength(1)
    const second=svc.getRequestReview(chat.id)!
    expect(second.blocks.some(b=>b.role==='tool')).toBe(true)
    svc.acceptRequestReview(chat.id,second.id,{revision:second.id,edits:second.blocks.map(b=>({id:b.id,content:b.content,enabled:b.role!=='tool'}))})
    await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
    expect(calls).toHaveLength(2);expect(calls[1].some(m=>m.role==='tool'||m.toolCalls?.length)).toBe(false)
  })
  it('keeps excluded instructions and tools across a rate-limit retry',async()=>{
    const chat=setup(),{calls,lease}=fake()
    lease.client.complete=async opts=>{calls.push(structuredClone(opts.messages));if(calls.length===1)throw new ProviderError('rate limited',429,1);expect(opts.tools).toBeUndefined();return completion}
    const svc=createTestSessionService({host,listTools:()=>[],acquire:()=>lease}),view=svc.prepareRequest(chat.id,'goal',[]),selected=selection(view)
    selected.edits=selected.edits.map(e=>({...e,enabled:!view.blocks.find(b=>b.id===e.id)!.group.match(/Инструкции|Инструменты/)}))
    const prepared=svc.validateRequest(chat.id,'goal',[],undefined,selected)
    appendMessage(chat.id,{role:'user',text:'goal',at:1});svc.startTurn(chat.id,{prepared})
    await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false),{timeout:4000})
    expect(calls).toHaveLength(2);expect(calls.every(messages=>messages.every(m=>m.role!=='system'))).toBe(true)
  })
  it('also pauses the supervisor before its separate LLM request',async()=>{
    const chat=setup();updateProject(chat.projectId,{settings:{poolMode:'supervisor',confirmMode:'auto'}})
    const worker=fake(),supervisor=fake();supervisor.lease.providerId='supervisor';supervisor.lease.client.complete=async opts=>{supervisor.calls.push(structuredClone(opts.messages));return {...completion,text:'ПРИНЯТО'}}
    worker.lease.client.complete=async opts=>{worker.calls.push(structuredClone(opts.messages));return worker.calls.length===1?{...completion,text:'',toolCalls:[{id:'read',name:'fsx__read_file',arguments:{}}]}:completion}
    const readHost={logger:{info(){},warn(){},error(){}},runTool:async()=>({content:[{type:'text',text:'file contents'}]}),resolveToolDefs:()=>[],isScreenshotTool:()=>false,storeArtifact:()=>null,readArtifact:()=>null} /* contract-cast: частичный стенд «readHost»: заполнены только поля, нужные сценарию */ as never
    const svc=createTestSessionService({host:readHost,listTools:()=>[{name:'fsx__read_file',description:'read file',inputSchema:{type:'object'}}],acquire:role=>role==='router'?supervisor.lease:worker.lease}),view=svc.prepareRequest(chat.id,'goal',[]),prepared=svc.validateRequest(chat.id,'goal',[],undefined,{...selection(view),reviewEachStep:true})
    appendMessage(chat.id,{role:'user',text:'goal',at:1});svc.startTurn(chat.id,{prepared})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)).not.toBeNull())
    const first=svc.getRequestReview(chat.id)!
    svc.acceptRequestReview(chat.id,first.id,{revision:first.id,edits:[]})
    await vi.waitFor(()=>{expect(svc.getRequestReview(chat.id)).not.toBeNull();expect(svc.getRequestReview(chat.id)?.id).not.toBe(first.id)})
    const second=svc.getRequestReview(chat.id)!
    svc.acceptRequestReview(chat.id,second.id,{revision:second.id,edits:[]})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)?.model).toBe('supervisor/m'))
    expect(supervisor.calls).toHaveLength(0)
    const third=svc.getRequestReview(chat.id)!
    svc.acceptRequestReview(chat.id,third.id,{revision:third.id,edits:[]})
    await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
    expect(supervisor.calls).toHaveLength(1)
  })
  it('cancels a pending review without generating or leaking the pending state',async()=>{
    const chat=setup(),{calls,lease}=fake(),svc=createTestSessionService({host,listTools:()=>[],acquire:()=>lease})
    const view=svc.prepareRequest(chat.id,'goal',[]),prepared=svc.validateRequest(chat.id,'goal',[],undefined,{...selection(view),reviewEachStep:true})
    appendMessage(chat.id,{role:'user',text:'goal',at:1});svc.startTurn(chat.id,{prepared})
    await vi.waitFor(()=>expect(svc.getRequestReview(chat.id)).not.toBeNull());svc.stopTurn(chat.id)
    expect(calls).toHaveLength(0);expect(svc.getRequestReview(chat.id)).toBeNull();expect(svc.isRunning(chat.id)).toBe(false)
  })
})

describe('image validation and bounded exact request journal',()=>{
  it('decodes actual images and rejects valid base64 containing non-image bytes',async()=>{
    const png=PNG.sync.write(new PNG({width:1,height:1})).toString('base64')
    await expect(validateRequestImages([{role:'user',content:'image',images:[{mimeType:'image/png',data:png}]}])).resolves.toBeUndefined()
    await expect(validateRequestImages([{role:'user',content:'bad',images:[{mimeType:'image/png',data:Buffer.from('not a picture').toString('base64')}]}])).rejects.toThrow()
    await expect(validateRequestImages([{role:'user',content:'wrong mime',images:[{mimeType:'image/jpeg',data:png}]}])).rejects.toThrow()
  })
  it('deduplicates attachments, reconstructs exact bytes, and retains revision/hash metadata',()=>{
    const chat=setup(),body={messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(10000)}}]}]}
    try {
      const first=recordRequest(chat.id,'p','m',body,{revision:'r1',runId:'run'}),second=recordRequest(chat.id,'p','m',body,{revision:'r1'})
      const root=path.join(getHubHome(),'agent','request-journal',chat.id)
      expect(fs.readdirSync(path.join(root,'blobs'))).toHaveLength(1)
      expect(readRequest(chat.id,first).body).toEqual(body);expect(readRequest(chat.id,second).body).toEqual(body)
      expect(readRequests(chat.id)[0]).toMatchObject({revision:'r1',bodyHash:expect.stringMatching(/^[a-f0-9]{64}$/)})
      for(let i=0;i<21;i++)recordRequest(chat.id,'p','m',{text:String(i)})
      expect(readRequests(chat.id)).toHaveLength(20);expect(fs.readdirSync(path.join(root,'blobs'))).toHaveLength(0)
      expect(()=>readRequest(chat.id,'../escape')).toThrow()
    }finally{removeRequests(chat.id)}
  })
})

it('computes automatic toolbar metrics without provider serialization or an LLM request',()=>{
  const chat=setup(),f=fake(),previewBody=vi.fn(()=>{throw new Error('wire serialization is not needed for metrics')})
  f.lease.client.previewBody=previewBody
  const service=createTestSessionService({host,acquire:()=>f.lease,previewModel:()=>({client:f.lease.client,contextTokens:100000,maxOutputTokens:1000}),listTools:()=>[],systemPrompt:()=> 'Rules'} /* contract-cast: частичный стенд аргумента createTestSessionService: заполнены только поля, которые читает сценарий */ as never)
  const prepared=service.prepareRequest(chat.id,'Draft',[],false,true)
  expect(prepared.blocks.length).toBeGreaterThan(0)
  expect(prepared.contextTokens).toBe(100000)
  expect(previewBody).not.toHaveBeenCalled()
  expect(f.calls).toHaveLength(0)
  service.dispose()
})

it('exposes the real active model window while waiting for its response',async()=>{
  const chat=setup(),{lease}=fake()
  appendMessage(chat.id,{role:'user',text:'Current task',at:Date.now()})
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  lease.client.complete=async()=>{await gate;return completion}
  const service=createTestSessionService({host,listTools:()=>[],acquire:()=>lease})
  try {
    expect(service.startTurn(chat.id)).toBe(true)
    await vi.waitFor(()=>expect(service.getLiveRequestMetrics(chat.id)).not.toBeNull())
    expect(service.getLiveRequestMetrics(chat.id)).toMatchObject({source:'live',contextTokens:100000,maxOutputTokens:1000})
    expect(service.getLiveRequestMetrics(chat.id)!.inputTokens).toBeGreaterThan(0)
    const live=service.getLiveRequestMetrics(chat.id)!
    expect(live.breakdown?.reduce((sum,group)=>sum+group.tokens,0)).toBe(live.inputTokens)
    expect(live.breakdown?.some(group=>group.label==='Черновик'||group.label==='Сообщение')).toBe(false)
    release()
    await vi.waitFor(()=>expect(service.isRunning(chat.id)).toBe(false))
    expect(service.getLiveRequestMetrics(chat.id)).toBeNull()
  } finally {release();service.dispose()}
})

describe('manual context compaction',()=>{
  function history() {
    const chat=setup()
    setChatModel(chat.id,'p/m')
    for(let i=0;i<7;i++) {
      appendMessage(chat.id,{role:'user',text:`question-${i} `+'x'.repeat(2200),at:100+i*2})
      appendMessage(chat.id,{role:'assistant',text:`answer-${i} `+'y'.repeat(2200),at:101+i*2})
    }
    return chat
  }
  function summarizer() {
    const f=fake()
    f.lease.client.complete=async opts=>{
      f.calls.push(structuredClone(opts.messages))
      if(!opts.messages.some(message=>message.content.includes('Подготовь передачу работы Coding Agent')))return completion
      const sources=readSummaryTranscript(opts.messages)
      return {...completion,text:JSON.stringify({goal:[{text:'Original task preserved',sources:[sources[0].id],status:'unknown'}],constraints:[],decisions:[],actions:[],artifacts:[],checks:[],pending:[]})}
    }
    const acquire=vi.fn(()=>f.lease)
    const service=()=>createTestSessionService({host,listTools:()=>[],acquire,previewModel:()=>f.lease})
    return {...f,acquire,service}
  }
  it('uses the chosen worker without tools, compacts completed history and uses the saved summary after restart and on the wire',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const original=getChat(chat.id)!.messages
    const result=await svc.compactContext(chat.id,new AbortController().signal)
    expect(result.after).toBeLessThan(result.before)
    expect(f.calls).toHaveLength(1)
    expect(f.acquire.mock.calls[0]).toMatchObject(['worker',expect.any(Number),'p/m',{requireTools:false,maxOutputTokens:1000}])
    expect(JSON.stringify(f.calls)).toContain('question-2')
    expect(JSON.stringify(f.calls)).toContain('question-5')
    expect(JSON.stringify(f.calls.map(readSummaryTranscript))).not.toContain('question-6')
    expect(getChat(chat.id)!.messages).toEqual(original)
    const display=manualCompactionDisplay(getChat(chat.id)!)
    expect(display.length).toBeGreaterThan(0)
    expect(display.some(item=>item.indices.includes(0))).toBe(true)
    expect(display.some(item=>item.content.includes('Original task preserved'))).toBe(true)
    svc.dispose()
    const next=f.service()
    const preview=next.prepareRequest(chat.id,'next',[])
    expect(preview.messages.some(m=>!!m.economySummary)).toBe(true)
    expect(preview.messages.some(m=>m.content.includes('question-6'))).toBe(true)
    expect(preview.messages.slice(-3,-1).map(m=>m.content)).toEqual(original.slice(12).map(m=>'text' in m?m.text:''))
    expect(preview.messages.filter(m=>m.role==='user'&&!m.economySummary).some(m=>m.content.startsWith('question-0'))).toBe(false)
    expect(preview.messages[1].content).toContain('обработаны, учтены в сводке')
    expect(preview.messages[0].role).toBe('system')
    expect(preview.messages[1].economySummary).toBeTruthy()
    expect(display.flatMap(item=>item.indices)).toEqual(Array.from({length:12},(_,index)=>index))
    expect(preview.messages.at(-1)?.content).toContain('next')
    expect(preview.messages.some(m=>m.content.includes('question-0'))).toBe(true)
    appendMessage(chat.id,{role:'user',text:'next',at:200})
    next.startTurn(chat.id)
    // ARCH5 §4.3: событие done по подписке вместо поллинга isRunning (флак под нагрузкой).
    await collectUntilDone(next,chat.id,10_000)
    expect(f.calls.at(-1)!.some(m=>!!m.economySummary)).toBe(true)
    expect(f.calls.at(-1)!.some(m=>m.content.includes('question-0'))).toBe(true)
    expect(f.calls.at(-1)!.some(m=>m.content.includes('question-6'))).toBe(true)
    next.dispose()
  })
  async function economyRequest(chatId:string,svc:AgentSessionService,body:Record<string,unknown>) {
    vi.mocked(agentSession).mockReturnValue(svc)
    const response=await economyPost(new Request(`http://localhost/api/agent/chats/${chatId}/economy`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}),{params:Promise.resolve({id:chatId})})
    return {status:response.status,body:await response.json()}
  }
  it('reports current compaction through the real API without another model call, including after restart',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    let restarted:AgentSessionService|undefined
    try {
      expect((await economyRequest(chat.id,svc,{compact:true})).status).toBe(200)
      const saved=readManualCompaction(chat.id)
      const same=await economyRequest(chat.id,svc,{compact:true})
      expect(same.status).toBe(200)
      expect(same.body.message).toBe('Сжатие актуально.')
      expect(same.body.inputTokens+same.body.outputTokens).toBe(0)
      svc.dispose()
      restarted=f.service()
      expect((await economyRequest(chat.id,restarted,{compact:true})).body.message).toBe('Сжатие актуально.')
      expect(f.calls).toHaveLength(1)
      expect(f.acquire).toHaveBeenCalledTimes(1)
      expect(readManualCompaction(chat.id)).toEqual(saved)
    } finally {svc.dispose();restarted?.dispose()}
  })
  it('merges the old summary with newly completed older exchanges and restores all covered originals together',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    try {
      await economyRequest(chat.id,svc,{compact:true})
      const first=readManualCompaction(chat.id)!.summaries[0]
      for(let i=7;i<9;i++) {
        appendMessage(chat.id,{role:'user',text:`question-${i} `+'x'.repeat(2200),at:200+i*2})
        appendMessage(chat.id,{role:'assistant',text:`answer-${i} `+'y'.repeat(2200),at:201+i*2})
      }
      const original=getChat(chat.id)!.messages
      const result=await economyRequest(chat.id,svc,{compact:true})
      expect(result.status).toBe(200)
      expect(f.calls).toHaveLength(2)
      const sources=readSummaryTranscript(f.calls[1])
      expect(sources[0].content).toContain(first.content)
      const input=sources.map(source=>source.content).join('\n')
      expect(input).toContain('question-6')
      expect(input).toContain('question-7')
      for(const i of [0,1,2,3,4,5,8])expect(input).not.toContain(`question-${i}`)
      const saved=readManualCompaction(chat.id)!.summaries
      expect(saved).toHaveLength(1)
      expect(saved[0].id).not.toBe(first.id)
      expect(saved[0].sourceIds).toEqual(expect.arrayContaining(first.sourceIds))
      expect(manualCompactionDisplay(getChat(chat.id)!)[0].indices).toEqual(Array.from({length:16},(_,index)=>index))
      const preview=svc.prepareRequest(chat.id,'next',[])
      expect(preview.messages.filter(message=>message.economySummary)).toHaveLength(1)
      expect(preview.messages.slice(-3,-1).map(message=>message.content)).toEqual(original.slice(16).map(message=>'text' in message?message.text:''))
      expect(getChat(chat.id)!.messages).toEqual(original)
      expect((await economyRequest(chat.id,svc,{restoreSummary:saved[0].id})).status).toBe(200)
      expect(readManualCompaction(chat.id)!.summaries).toEqual([])
      expect(readManualCompaction(chat.id)!.restoredSourceIds).toEqual(saved[0].sourceIds)
      expect(svc.prepareRequest(chat.id,'next',[]).messages.some(message=>message.content.includes('question-0'))).toBe(true)
    } finally {svc.dispose()}
  })
  it('supports compact → restore → compact through the real API without pinning restored sources',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const original=getChat(chat.id)!.messages
    try {
      expect((await economyRequest(chat.id,svc,{compact:true})).status).toBe(200)
      const first=readManualCompaction(chat.id)!.summaries[0]
      expect((await economyRequest(chat.id,svc,{restoreSummary:first.id})).status).toBe(200)
      expect(getChat(chat.id)!.economyPins??[]).toEqual([])
      expect(readManualCompaction(chat.id)!.restoredSourceIds).toEqual(first.sourceIds)
      expect(automaticEconomyPins(getChat(chat.id))).toEqual(first.sourceIds)
      expect(manualCompactionDisplay(getChat(chat.id)!)).toEqual([])
      expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>m.content.includes('question-0'))).toBe(true)
      const result=await economyRequest(chat.id,svc,{compact:true})
      expect(result.status).toBe(200)
      expect(result.body.after).toBeLessThan(result.body.before)
      expect(f.calls).toHaveLength(2)
      expect(manualCompactionDisplay(getChat(chat.id)!)[0].indices).toEqual(Array.from({length:12},(_,index)=>index))
      expect(readManualCompaction(chat.id)!.restoredSourceIds).toEqual([])
      expect(getChat(chat.id)!.messages).toEqual(original)
      expect(JSON.stringify(readSummaryTranscript(f.calls[1]))).not.toContain('question-6')
    } finally {svc.dispose()}
  })
  it('keeps restored sources verbatim across restart and an automatically optimized turn',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    setChatTokenEconomy(chat.id,true)
    await svc.compactContext(chat.id,new AbortController().signal)
    const saved=readManualCompaction(chat.id)!.summaries[0]
    await economyRequest(chat.id,svc,{restoreSummary:saved.id})
    svc.dispose()
    const restarted=f.service()
    try {
      expect(restarted.prepareRequest(chat.id,'next',[]).messages.some(m=>m.content.includes('question-0'))).toBe(true)
      appendMessage(chat.id,{role:'user',text:'next',at:300})
      restarted.startTurn(chat.id)
      // ARCH5 §4.3: событие done по подписке вместо поллинга isRunning (флак под нагрузкой).
      await collectUntilDone(restarted,chat.id,10_000)
      expect(f.calls.filter(messages=>messages.some(message=>message.content.includes('Подготовь передачу работы Coding Agent')))).toHaveLength(1)
      expect(f.calls.at(-1)!.some(m=>m.content.includes('question-0'))).toBe(true)
      expect(manualCompactionDisplay(getChat(chat.id)!)).toEqual([])
      expect((await restarted.compactContext(chat.id,new AbortController().signal)).after).toBeLessThan(10000)
      expect(manualCompactionDisplay(getChat(chat.id)!).length).toBeGreaterThan(0)
    } finally {restarted.dispose()}
  })
  it('preserves explicit user pins when restoring and manually recompressing other sources',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const pinned=svc.originalHistory(chat.id).find(m=>m.content.includes('question-0'))!.economySource!
    setChatTokenEconomy(chat.id,false,[pinned])
    try {
      await svc.compactContext(chat.id,new AbortController().signal)
      const saved=readManualCompaction(chat.id)!.summaries[0]
      await economyRequest(chat.id,svc,{restoreSummary:saved.id})
      expect(getChat(chat.id)!.economyPins).toEqual([pinned])
      const result=await svc.compactContext(chat.id,new AbortController().signal)
      expect(result.after).toBeLessThan(result.before)
      expect(getChat(chat.id)!.economyPins).toEqual([pinned])
      expect(JSON.stringify(readSummaryTranscript(f.calls.at(-1)!))).not.toContain('question-0')
      expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>m.content.includes('question-0'))).toBe(true)
    } finally {svc.dispose()}
  })
  async function legacyRestoration(chatId:string,svc:AgentSessionService) {
    await svc.compactContext(chatId,new AbortController().signal)
    const summary=readManualCompaction(chatId)!.summaries[0]
    const updated=setChatTokenEconomy(chatId,false,summary.sourceIds)
    saveManualCompaction(chatId,{scope:compactionScope(updated),summaries:[]})
    return summary.sourceIds
  }
  it('offers recovery for legacy restoration pins and removes them only with explicit confirmation',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const original=getChat(chat.id)!.messages
    try {
      const pins=await legacyRestoration(chat.id,svc)
      const blocked=await economyRequest(chat.id,svc,{compact:true})
      expect(blocked.status).toBe(200)
      expect(blocked.body.canResetPins).toBe(true)
      expect(blocked.body.message).toContain('Не сокращать')
      expect(f.calls).toHaveLength(1)
      expect(getChat(chat.id)!.economyPins).toEqual(pins)
      expect((await economyRequest(chat.id,svc,{compact:true,resetPins:'true'})).status).toBe(400)
      expect(getChat(chat.id)!.economyPins).toEqual(pins)
      const result=await economyRequest(chat.id,svc,{compact:true,resetPins:true})
      expect(result.status).toBe(200)
      expect(result.body.after).toBeLessThan(result.body.before)
      expect(getChat(chat.id)!.economyPins).toEqual([])
      expect(getChat(chat.id)!.messages).toEqual(original)
      expect(f.calls).toHaveLength(2)
      expect(manualCompactionDisplay(getChat(chat.id)!)[0].indices).toEqual(Array.from({length:12},(_,index)=>index))
    } finally {svc.dispose()}
  })
  it('keeps legacy pins and original history if the confirmed recovery fails',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const original=getChat(chat.id)!.messages
    try {
      const pins=await legacyRestoration(chat.id,svc)
      f.lease.client.complete=async()=>({...completion,text:'not valid JSON'})
      expect((await economyRequest(chat.id,svc,{compact:true,resetPins:true})).status).toBe(400)
      expect(getChat(chat.id)!.economyPins).toEqual(pins)
      expect(getChat(chat.id)!.messages).toEqual(original)
      expect(manualCompactionDisplay(getChat(chat.id)!)).toEqual([])
    } finally {svc.dispose()}
  })
  it('does not offer to reset pins when only the protected last exchange exists',async()=>{
    const chat=setup(),f=summarizer(),svc=f.service()
    appendMessage(chat.id,{role:'user',text:'latest request',at:1})
    appendMessage(chat.id,{role:'assistant',text:'latest answer',at:2})
    const source=svc.originalHistory(chat.id).find(m=>m.content==='latest request')!.economySource!
    setChatTokenEconomy(chat.id,false,[source])
    try {
      const result=await svc.compactContext(chat.id,new AbortController().signal)
      expect(result.canResetPins).toBe(false)
      expect(f.calls).toHaveLength(0)
      expect(getChat(chat.id)!.economyPins).toEqual([source])
    } finally {svc.dispose()}
  })
  it('keeps explicit compaction when automatic economy is enabled',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    await svc.compactContext(chat.id,new AbortController().signal)
    setChatTokenEconomy(chat.id,true)
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(true)
    appendMessage(chat.id,{role:'user',text:'next',at:200})
    svc.startTurn(chat.id)
    // ARCH5 §4.3: событие done по подписке вместо поллинга isRunning (флак под нагрузкой).
    await collectUntilDone(svc,chat.id,10_000)
    expect(f.calls.at(-1)!.some(m=>!!m.economySummary)).toBe(true)
    svc.dispose()
  })
  it('discards a summary if the history changes while the model is working',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const complete=f.lease.client.complete
    f.lease.client.complete=async opts=>{
      const result=await complete(opts)
      appendMessage(chat.id,{role:'user',text:'Changed requirements',at:300})
      return result
    }
    await expect(svc.compactContext(chat.id,new AbortController().signal)).rejects.toThrow('изменились')
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(false)
    svc.dispose()
  })
  it('can retry after a connection failure without changing the original history',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const complete=f.lease.client.complete
    f.lease.client.complete=async()=>{throw new Error('ECONNREFUSED')}
    await expect(svc.compactContext(chat.id,new AbortController().signal)).rejects.toThrow()
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(false)
    f.lease.client.complete=complete
    expect((await svc.compactContext(chat.id,new AbortController().signal)).after).toBeLessThan(10000)
    svc.dispose()
  })
  it('retries truncated JSON and replaces history only after a complete validated response',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    const original=getChat(chat.id)!.messages
    const complete=f.lease.client.complete
    let attempts=0
    f.lease.client.complete=async opts=>{
      const result=await complete(opts)
      attempts++
      return attempts===1?{...result,text:'{"goal":[{"text":"unfinished',finishReason:'length'}:result
    }
    try {
      const result=await svc.compactContext(chat.id,new AbortController().signal)
      expect(attempts).toBe(2)
      expect(result.after).toBeLessThan(result.before)
      expect(getChat(chat.id)!.messages).toEqual(original)
      expect(manualCompactionDisplay(getChat(chat.id)!).length).toBeGreaterThan(0)
      expect(manualCompactionDisplay(getChat(chat.id)!)[0].content).not.toContain('unfinished')
      expect(f.calls[1][1].content).toBe(f.calls[0][1].content)
    } finally {svc.dispose()}
  })
  it('uses the chosen model timeout instead of the automatic summary deadline',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    f.lease.requestTimeoutMs=180_000
    const complete=f.lease.client.complete
    const timed=vi.fn(complete)
    f.lease.client.complete=timed
    const timeout=vi.spyOn(AbortSignal,'timeout')
    try {
      await svc.compactContext(chat.id,new AbortController().signal)
      expect(timeout).toHaveBeenCalledWith(180_000)
      expect(timed.mock.calls[0][0].timeoutMs).toBe(180_000)
      const {readEconomyPreparation}=await import('@/lib/mcp-hub/agent/token-economy-store')
      expect(readEconomyPreparation(chat.id)?.status).toBe('completed')
    } finally {svc.dispose();timeout.mockRestore()}
  })
  it('compacts a short older exchange while preserving the latest completed exchange',async()=>{
    const chat=setup(),f=summarizer(),svc=f.service()
    appendMessage(chat.id,{role:'user',text:'Can you help with vibe coding?',at:1})
    appendMessage(chat.id,{role:'assistant',text:'Yes, I can implement features and fix bugs with you. '.repeat(8),at:2})
    appendMessage(chat.id,{role:'user',text:'Keep this latest question verbatim',at:3})
    appendMessage(chat.id,{role:'assistant',text:'Keep this latest answer verbatim',at:4})
    const original=getChat(chat.id)!.messages
    try {
      const result=await svc.compactContext(chat.id,new AbortController().signal)
      expect(f.calls).toHaveLength(1)
      expect(result.after).toBeLessThan(result.before)
      expect(result.message).toContain('сохранённым дословно хвостом')
      expect(JSON.stringify(f.calls.map(readSummaryTranscript))).not.toContain('Keep this latest')
      expect(getChat(chat.id)!.messages).toEqual(original)
      const display=manualCompactionDisplay(getChat(chat.id)!)
      expect(display).toHaveLength(1)
      expect(display[0].indices).toEqual([0,1])
      expect(display[0].content).not.toMatch(/[a-f0-9]{64}/)
      const preview=svc.prepareRequest(chat.id,'Next task',[])
      expect(preview.messages.some(m=>!!m.economySummary)).toBe(true)
      expect(preview.messages.some(m=>m.content.includes('Can you help with vibe coding?'))).toBe(true)
    } finally {svc.dispose()}
  })
  it('preserves an unanswered user request while compacting completed exchanges',async()=>{
    const chat=setup(),f=summarizer(),svc=f.service()
    appendMessage(chat.id,{role:'user',text:'Earlier request '+ 'x'.repeat(800),at:1})
    appendMessage(chat.id,{role:'assistant',text:'Earlier answer '+ 'y'.repeat(800),at:2})
    appendMessage(chat.id,{role:'user',text:'Do not lose this unanswered request',at:3})
    try {
      await svc.compactContext(chat.id,new AbortController().signal)
      expect(JSON.stringify(f.calls.map(readSummaryTranscript))).not.toContain('Do not lose this unanswered request')
      const display=manualCompactionDisplay(getChat(chat.id)!)
      expect(display[0].indices).toEqual([0,1])
      const preview=svc.prepareRequest(chat.id,'Follow-up',[])
      expect(preview.messages.some(m=>m.content.includes('Do not lose this unanswered request'))).toBe(true)
    } finally {svc.dispose()}
  })
  it('does not call a model for a chat containing only an unanswered request' ,async()=>{
    const chat=setup(),f=summarizer(),svc=f.service()
    appendMessage(chat.id,{role:'user',text:'hello',at:1})
    const result=await svc.compactContext(chat.id,new AbortController().signal)
    expect(result.message).toContain('Нет завершённой истории')
    expect(f.calls).toHaveLength(0)
    svc.dispose()
  })
  it('cancels a hung summary without saving a late answer or issuing a duplicate',async()=>{
    const chat=history(),f=summarizer(),svc=f.service(),abort=new AbortController()
    f.lease.client.complete=async()=>new Promise(()=>{})
    const work=svc.compactContext(chat.id,abort.signal)
    await vi.waitFor(()=>expect(f.acquire).toHaveBeenCalled())
    await expect(svc.compactContext(chat.id,new AbortController().signal)).rejects.toThrow('уже выполняется')
    abort.abort()
    await expect(work).rejects.toThrow()
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(false)
    svc.dispose()
  })
  it('rejects an invalid summary without modifying the history',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    f.lease.client.complete=async()=>({...completion,text:'not json'})
    await expect(svc.compactContext(chat.id,new AbortController().signal)).rejects.toThrow()
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(false)
    svc.dispose()
  })
  it('does not reuse a summary after exclusions change',async()=>{
    const chat=history(),f=summarizer(),svc=f.service()
    await svc.compactContext(chat.id,new AbortController().signal)
    const view=svc.prepareRequest(chat.id,'next',[])
    const blocks=view.blocks.map(b=>({...b,enabled:b.group==='Инструменты'?false:b.enabled}))
    svc.saveRequestExclusions(chat.id,blocks)
    expect(svc.prepareRequest(chat.id,'next',[]).messages.some(m=>!!m.economySummary)).toBe(false)
    svc.dispose()
  })
})
