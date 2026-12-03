import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage, WorkerLLMClient } from '@/lib/mcp-hub/delegate/llm-client'
import type { DelegateHost } from '@/lib/mcp-hub/delegate/host'
import { WorkerSession } from '@/lib/mcp-hub/delegate/worker'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'

function fixture(maxRequestBytes?:number) {
  const complete=vi.fn()
  const provider=validateProvider({id:'guard',protocol:'openai',baseUrl:'http://localhost:9999',model:'guard-model',capabilities:{vision:'full',toolCalling:'native',maxContextTokens:100000,maxOutputTokens:1000,maxRequestBytes}})!
  const client:WorkerLLMClient={provider,complete,probe:vi.fn(),previewBody:opts=>({messages:opts.messages.map(({role,content})=>({role,content})),state:opts.ephemeralState})}
  const host:DelegateHost={resolveToolDefs:()=>[],runTool:vi.fn(),isScreenshotTool:()=>false,storeArtifact:()=>null,readArtifact:()=>null,logger:{info(){},warn(){},error(){}}}
  const session=new WorkerSession(client,host,{request:{task:'Keep the protected request'},contextTokens:100000,maxOutputTokens:1000,maxIterations:1,autoCompressHistory:false,visionMode:'full',toolCalling:'native',signal:new AbortController().signal})
  return {session,complete}
}

describe('worker final physical guard',()=>{
  it('never sends an oversized body even when its token count fits',async()=>{
    const {session,complete}=fixture(100)
    await expect(session.run()).rejects.toThrow(/Недостаточно места/)
    expect(complete).not.toHaveBeenCalled()
  })

  it('rejects the final body after two improving but insufficient attempts',async()=>{
    const {session,complete}=fixture(100)
    const inner=session as unknown /* contract-cast: частичный стенд «inner»: заполнены только поля, нужные сценарию */ as {messages:ChatMessage[]}
    const ladder=vi.spyOn(session,'runLadder').mockImplementation(async()=>{
      inner.messages[0]={...inner.messages[0],content:inner.messages[0].content.slice(0,-100)}
      return true
    })
    await expect(session.run()).rejects.toThrow(/двух попыток/)
    expect(ladder).toHaveBeenCalledTimes(2)
    expect(complete).not.toHaveBeenCalled()
  })

  it('uses quality mode by default only when explicitly disabled',()=>{
    const {session}=fixture()
    const inner=session as unknown /* contract-cast: частичный стенд «inner»: заполнены только поля, нужные сценарию */ as {contextPolicy:{L:number;T:number;S:number}}
    expect(inner.contextPolicy.T).toBe(Math.floor(inner.contextPolicy.L-inner.contextPolicy.S))
  })
})
