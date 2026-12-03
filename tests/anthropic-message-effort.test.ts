import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkerClient, type ChatMessage } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { supportsMessageEffort } from '@/lib/mcp-hub/delegate/capabilities/anthropic-effort'
import { serverCompaction, serverCompactionRange } from '@/lib/mcp-hub/agent/server-compaction'
import { ContextBudget } from '@/lib/mcp-hub/agent/context-budget'

const clean = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => key === 'cache_control' ? undefined : item))
function provider(model = 'claude-opus-5-5') {
  const p = validateProvider({id:'message-effort',protocol:'anthropic',baseUrl:'https://api.anthropic.com',model,apiKeyEnv:'TEST_EFFORT_KEY',promptCaching:'5m',capabilities:{serverCompaction:'anthropic-on-demand',maxContextTokens:200000,maxOutputTokens:16000}} /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
  p.models.find(item => item.id === model)!.reasoningOptions = [{type:'effort',values:['low','medium','high','max']}]
  return p
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('20.7: per-message effort (local protocol tests, not live cache evidence)', () => {
  it.each(['claude-fable-5-1','claude-mythos-5-1','claude-opus-5','claude-opus-5-5','claude-sonnet-5-5','claude-haiku-5-5'])('supports documented model %s', model => {
    expect(supportsMessageEffort(provider(model))).toBe(true)
  })
  it.each(['claude-fable-5','claude-mythos-5','claude-opus-4-8','claude-sonnet-5','claude-sonnet-4-6'])('does not invent support for %s', model => {
    expect(supportsMessageEffort(provider(model))).toBe(false)
  })
  it('third turn keeps the top level and full prefix, adds beta, survives reload and removes changes at compaction', async () => {
    vi.stubEnv('TEST_EFFORT_KEY','fixture-key')
    const requests: Array<{body:any;headers:Headers}> = []
    vi.stubGlobal('fetch', vi.fn(async (_url:unknown, init:RequestInit) => {
      const body = JSON.parse(String(init.body)); requests.push({body,headers:new Headers(init.headers)})
      return Response.json({content:body.compaction ? [{type:'compaction',content:'short summary',signature:'synthetic-not-a-live-signature'}] : [{type:'text',text:'ok'}],stop_reason:body.compaction?'compaction':'end_turn',usage:{input_tokens:10,output_tokens:2}})
    }))
    const p = provider()
    let messages: ChatMessage[] = [{role:'system',content:'Stable system'}]
    for(let turn=0;turn<3;turn++) {
      messages.push({role:'user',content:'question '+turn+' details '.repeat(800)})
      const completion = await createWorkerClient(p).complete({messages,reasoningEffort:turn<2?'high':'low',cacheKey:'effort-three-turns'})
      messages.push({role:'assistant',content:completion.text,reasoningState:completion.reasoningState})
    }
    expect(requests.map(request=>request.body.output_config.effort)).toEqual(['high','high','high'])
    expect(clean(requests[2].body.messages.slice(0,requests[1].body.messages.length))).toEqual(clean(requests[1].body.messages))
    expect(requests[2].body.messages.at(-1)).toEqual({role:'system',content:[],output_config:{effort:'low'}})
    expect(requests[2].headers.get('anthropic-beta')).toContain('mid-conversation-output-config-2026-07-01')
    messages = JSON.parse(JSON.stringify(messages))
    messages.push({role:'user',content:'next'})
    const replay = createWorkerClient(p).previewBody!({messages,reasoningEffort:'low',cacheKey:'effort-reloaded'}) as any
    expect(replay.output_config.effort).toBe('high')
    expect(replay.messages.filter((message:any)=>message.role==='system')).toHaveLength(1)
    expect(replay.messages.at(-1).role).toBe('user')
    const compacted = await serverCompaction({client:createWorkerClient(p),budget:new ContextBudget(p.capabilities),messages,tools:[],signal:AbortSignal.timeout(10000)})
    expect(compacted).not.toBeNull()
    const compactRequest = requests.at(-1)!.body
    expect(compactRequest.output_config.effort).toBe('low')
    expect(compactRequest.messages.some((message:any)=>message.role==='system')).toBe(false)
    const after = createWorkerClient(p).previewBody!({messages:compacted!,reasoningEffort:'low',cacheKey:'effort-compacted'}) as any
    expect(after.output_config.effort).toBe('low')
    expect(after.messages.some((message:any)=>message.role==='system')).toBe(false)
    expect(after.messages[0].content[0].type).toBe('compaction')
  })
  it('allows only empty effort-only system messages through serverCompactionRange', () => {
    const messages:ChatMessage[]=[{role:'system',content:'fixed'},{role:'user',content:'q'},{role:'assistant',content:'a'},{role:'system',content:'',meta:{kind:'effort',effort:'low'}},{role:'user',content:'new'}]
    expect(serverCompactionRange(messages)).not.toBeNull()
    messages[3]={...messages[3],content:'do something else'}
    expect(serverCompactionRange(messages)).toBeNull()
    expect(()=>createWorkerClient(provider()).previewBody!({messages})).toThrow('Effort-сообщение')
  })
  it('preview never commits a change or leaks it into another chat', () => {
    const client=createWorkerClient(provider())
    const messages:ChatMessage[]=[{role:'user',content:'hello'}]
    expect(client.previewBody!({messages,reasoningEffort:'low',cacheKey:'one'}).output_config).toEqual({effort:'low'})
    expect(client.previewBody!({messages,reasoningEffort:'high',cacheKey:'two'}).output_config).toEqual({effort:'high'})
    expect(messages).toEqual([{role:'user',content:'hello'}])
  })
})
