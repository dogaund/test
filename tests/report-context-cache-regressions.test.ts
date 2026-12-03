import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChatMessage, ToolCall } from '@/lib/mcp-hub/delegate/llm-client'
import { createWorkerClient } from '@/lib/mcp-hub/delegate/llm-client'
import { validateProvider } from '@/lib/mcp-hub/delegate/providers-config'
import { captureFileReads, fileScope, staleFileReads } from '@/lib/mcp-hub/agent/file-observations'
import * as config from '@/lib/mcp-hub/config'
import { sourceId, summaryEligible } from '@/lib/mcp-hub/agent/summary-selection'
import { effectiveCalls } from '@/lib/mcp-hub/effective-calls'
import { classifyWriteCall } from '@/lib/mcp-hub/delegate/file-edits'
import { emergencyCompaction } from '@/lib/mcp-hub/agent/emergency-compaction'
import { resolveTokenEconomy } from '@/lib/mcp-hub/agent/token-economy-settings'
import { prepareCapabilityBody } from '@/lib/mcp-hub/delegate/capabilities/runtime'
import { cacheTtl, observeCache, applyCacheMarkers } from '@/lib/mcp-hub/delegate/capabilities/cache-policy'
import { normalizeUsage } from '@/lib/mcp-hub/delegate/capabilities/usage-normalizer'
import { inputCost, resolvedPricing } from '@/lib/mcp-hub/delegate/pricing'
import { ResultStore, paginationNotice } from '@/lib/mcp-hub/result-store'
import { recallSource } from '@/lib/mcp-hub/agent/context-recall'

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'report-regressions-'))
  vi.stubEnv('MCP_HUB_HOME', home)
  vi.stubEnv('MCP_HUB_CACHE_DIR', path.join(home, 'cache'))
  const current=config.readConfig()
  vi.spyOn(config,'readConfig').mockReturnValue({...current,mcpServers:{
    filesystem:{command:'node',cwd:home},fs:{command:'node',cwd:home},serena:{command:'node',cwd:home},
  }})
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({ id: name, name, arguments: args })
const read = () => call('filesystem__read_file', { path: path.join(home,'a.ts') })
const write = () => call('filesystem__write_file', { path: path.join(home,'a.ts'), content: 'next' })
const wrapper = (inner: ToolCall) => call('call_tool', { name: inner.name, arguments: inner.arguments })
function history(a: ToolCall, b: ToolCall, error = false): ChatMessage[] {
  const file=path.join(home,'a.ts')
  fs.writeFileSync(file,'old content '.repeat(1000))
  const observed=captureFileReads({ role: 'tool', toolCallId: 'read', toolName: a.name, content: fs.readFileSync(file,'utf8') },a)
  if(!error && effectiveCalls(b).some(inner=>fileScope(inner).local && classifyWriteCall(inner.name,inner.arguments))) fs.writeFileSync(file,'changed on disk')
  return [{ role: 'user', content: 'task' },
    { role: 'assistant', content: '', toolCalls: [{ ...a, id: 'read' }] }, observed,
    { role: 'assistant', content: '', toolCalls: [{ ...b, id: 'write' }] },
    { role: 'tool', toolCallId: 'write', toolName: b.name, content: error ? 'ОШИБКА ИНСТРУМЕНТА: denied' : 'ok', economyError: error }]
}
const provider = (model: string, accountAuth?: 'chatgpt') => validateProvider({ id: 'report', protocol: 'openai', model, baseUrl: accountAuth === 'chatgpt' ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1', accountAuth, capabilities: { modelsDev: 'off' }, useProxy: false })!

describe('REPORT: file observation matrix', () => {
  const cases: Array<[string, () => ToolCall, () => ToolCall]> = [
    ['read_file', read, write],
    ['edit_file', read, () => call('filesystem__edit_file', { path: path.join(home,'a.ts') })],
    ['read_text_file', () => call('filesystem__read_text_file', { path: path.join(home,'a.ts') }), write],
    ['read_multiple_files', () => call('filesystem__read_multiple_files', { paths: [path.join(home,'a.ts'), '/other.ts'] }), write],
    ['native read_file_range', () => call('read_file_range', { path: path.join(home,'a.ts') }), write],
    ['alias', () => call('fs__read_file', { path: path.join(home,'a.ts') }), write],
    ['relative/absolute', () => call('filesystem__read_file', { path: 'a.ts' }), write],
    ['dot relative', () => call('filesystem__read_file', { path: './a.ts' }), () => call('filesystem__write_file', { path: 'a.ts' })],
    ['Serena', () => call('serena__read_file', { relative_path: 'a.ts' }), () => call('serena__replace_content', { relative_path: 'a.ts' })],
    ['wrapped write', read, () => wrapper(write())],
    ['wrapped read', () => wrapper(read()), write],
    ['batch write', read, () => call('batch_call', { calls: [write(), call('filesystem__read_file', { path: '/other.ts' })] })],
    ['shell barrier', read, () => call('run_command', { command: 'sed -i s/old/new/ a.ts' })],
    ['move source', read, () => call('filesystem__move_file', { source: path.join(home,'a.ts'), destination: path.resolve('b.ts') })],
    ['rollback barrier', read, () => call('rollback_edits', { task_id: 'task' })],
  ]
  it.each(cases)('invalidates %s', (_label, a, b) => {
    const messages = history(a(), b())
    expect(staleFileReads(messages).has(sourceId(messages[2]))).toBe(true)
  })
  it('isolates repositories and refs', () => {
    const a = call('github__get_file_contents', { owner: 'owner', repo: 'A', path: 'a.ts', ref: 'main' })
    const b = call('github__create_or_update_file', { owner: 'owner', repo: 'B', path: 'a.ts', branch: 'main' })
    expect(staleFileReads(history(a, b)).size).toBe(0)
    expect(staleFileReads(history(a, { ...b, arguments: { ...b.arguments, repo: 'A' } })).size).toBe(1)
  })
  it('does not invalidate after failed writes', () => expect(staleFileReads(history(read(), write(), true)).size).toBe(0))
  it('preserves all move targets through wrappers', () => {
    const move = wrapper(call('filesystem__move_file', { source: '/a', destination: '/b' }))
    expect(classifyWriteCall(move.name, move.arguments)?.paths).toEqual(['/b', '/a'])
    expect(effectiveCalls(move)[0].name).toBe('filesystem__move_file')
  })
  it('accounts for successful writes in partially failed batches', () => {
    const messages = history(read(), call('batch_call', { calls: [write(), call('filesystem__write_file', { path: '/failed' })] }), true)
    messages[4].economyCallOutcomes = [{ call: write(), ok: true }, { call: call('filesystem__write_file', { path: '/failed' }), ok: false }]
    fs.writeFileSync(path.join(home,'a.ts'),'successful batch write')
    expect(staleFileReads(messages).size).toBe(1)
  })
})

describe('REPORT: recoverable compaction', () => {
  it.each(['playwright__browser_snapshot', 'playwright__browser_console_messages', 'filesystem__directory_tree', 'call_tool', 'batch_call'])('prunes %s before digest', name => {
    const inner = call('playwright__browser_snapshot')
    const observation = name === 'call_tool' ? wrapper(inner) : name === 'batch_call' ? call(name, { calls: [inner, inner] }) : call(name)
    const messages = history(observation, call('read_result'))
    messages.push(...Array.from({ length: 8 }, (_, i): ChatMessage => ({ role: 'assistant', content: String(i) })))
    const reduced = emergencyCompaction(messages, messages[0])
    expect(reduced?.[2].economyEmergency).toBe(true)
    expect(reduced?.[2].content).toContain('[recall:')
    expect(reduced?.some(message => message.economySummary)).toBe(false)
  })
  it('preserves signed thinking while permitting old tool-result compaction', () => {
    const messages = history(read(), write())
    messages[1].thinkingBlocks = [{ type: 'thinking', thinking: 'opaque', signature: 'signed' }]
    expect(summaryEligible(messages, resolveTokenEconomy(), [])[1]).toBe(false)
    const reduced=emergencyCompaction(messages,messages[0])
    expect(reduced?.[1].thinkingBlocks).toEqual(messages[1].thinkingBlocks)
    expect(reduced?.[2].content.length).toBeLessThan(messages[2].content.length)
    // ARCH7 7.3: вторая половина (pruneToolResults воркера) снята вместе с функцией —
    // в рантайме её не вызывал никто; ступень 1 воркера — общий runPhysicalStage.
  })
  it('keeps chat results beyond transient TTL and entry eviction, including restart', () => {
    const store = new ResultStore()
    const full = 'prefix\n' + 'full source '.repeat(2000)
    const id = store.store('read_file', full, 'chat')!
    for (let i = 0; i < 45; i++) store.store('transient', String(i))
    const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 86400_000)
    const restored = new ResultStore()
    expect(restored.read(id, 0, 100, 'chat')?.text).toBe(full.slice(0, 100))
    expect(restored.read(id, 0, 100, 'other')).toBeNull()
    const message: ChatMessage = { role: 'tool', content: full.slice(0, 6000), economyArtifactId: id }
    expect(recallSource([message], { id: sourceId(message), offset: 8000, limit: 100 }, () => full)).toContain(full.slice(8000, 8100))
    expect(paginationNotice(id, 100, full.length, false)).toContain('recall {')
    expect(paginationNotice(id, 100, full.length, false)).not.toContain('read_result')
  })
})

describe('REPORT: provider caching', () => {
  it.each([undefined, 'chatgpt'] as const)('sends a stable OpenAI cache key (%s)', accountAuth => {
    const p = provider('gpt-5.5', accountAuth)
    const body = createWorkerClient(p).previewBody!({ messages: [{ role: 'user', content: 'task' }], cacheKey: 'chat' })
    expect(body.prompt_cache_key).toBe('chat')
    expect(body.prompt_cache_retention).toBe('24h')
  })
  it('requests and replays encrypted Responses reasoning', () => {
    const p = provider('gpt-5.6', 'chatgpt')
    const item = { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'opaque==' }
    const body = createWorkerClient(p).previewBody!({ messages: [{ role: 'assistant', content: '', reasoningState: { responsesReasoning: [item] } }, { role: 'user', content: 'continue' }], cacheKey: 'chat' })
    expect(body.include).toEqual(['reasoning.encrypted_content'])
    expect(body.input).toContainEqual(item)
    expect(body.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '30m' })
  })
  it('charges mixed 30m/12h cache writes without double billing', () => {
    const usage = normalizeUsage({ input_tokens: 12000, input_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 } } }, 'openai')
    expect(inputCost(usage, { inputPer1M: 1, outputPer1M: 0, cacheReadMultiplier: .1, cacheWriteMultiplier: 1.25 })).toBeCloseTo(.01515)
    expect(resolvedPricing(provider('gpt-5.6')).cacheWriteMultiplier).toBe(1.25)
  })
  it('fixes the manual thinking budget across output limits', () => {
    const p = validateProvider({ id: 'legacy', protocol: 'anthropic', baseUrl: 'https://proxy.invalid', model: 'claude-sonnet-4-5', capabilities: { modelsDev: 'off' } })!
    p.models[0].reasoningEffort = 'on'
    const client = createWorkerClient(p)
    const first = client.previewBody!({ messages: [{ role: 'user', content: 'one' }], cacheKey: 'chat', maxOutputTokens: 4096 })
    const second = client.previewBody!({ messages: [{ role: 'user', content: 'two' }], cacheKey: 'chat', maxOutputTokens: 8192 })
    expect(first.thinking).toEqual(second.thinking)
  })
  it('uses adaptive thinking independently of catalogue effort support', () => {
    const p = validateProvider({ id: 'modern', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-7', capabilities: { modelsDev: 'off' } })!
    p.models[0].reasoningEffort = 'high'
    const body = createWorkerClient(p).previewBody!({ messages: [{ role: 'user', content: 'one' }], cacheKey: 'modern-chat' })
    expect(body.thinking).toMatchObject({ type: 'adaptive' })
    expect(body.output_config).toEqual({ effort: 'high' })
    expect(body.context_management).toBeUndefined()
    p.models[0].toolClearing=true
    const discovered=createWorkerClient(p).previewBody!({messages:[{role:'user',content:'two'}],cacheKey:'modern-chat'})
    expect(discovered.context_management).toBeDefined()
  })
  it('keeps images and error flags inside Anthropic tool_result', () => {
    const p=validateProvider({id:'vision',protocol:'anthropic',baseUrl:'https://proxy.invalid',model:'test',capabilities:{modelsDev:'off'}})!
    const body=createWorkerClient(p).previewBody!({messages:[{role:'assistant',content:'',toolCalls:[{id:'shot',name:'browser_screenshot',arguments:{}}]},{role:'tool',toolCallId:'shot',toolName:'browser_screenshot',content:'error image',economyError:true,images:[{mimeType:'image/png',data:'AA=='}]}]})
    const messages=body.messages as Array<{content:Array<Record<string,unknown>>}>
    const result=messages.at(-1)!.content[0]
    expect(result.type).toBe('tool_result')
    expect(result.is_error).toBe(true)
    expect(result.content).toContainEqual({type:'image',source:{type:'base64',media_type:'image/png',data:'AA=='}})
  })
  it('isolates unprofitable cache windows by chat', () => {
    const p = validateProvider({ id: 'scoped', protocol: 'anthropic', baseUrl: 'https://proxy.invalid', model: 'test', capabilities: { modelsDev: 'off' } })!
    const usage = normalizeUsage({ input_tokens: 0, cache_creation_input_tokens: 4000 }, 'anthropic')
    for (let i = 0; i < 20; i++) observeCache(p, usage, true, { inputPer1M: 10, cacheReadMultiplier: .1, cacheWriteMultiplier: 1.25 }, 3000, 'slow-chat')
    expect(cacheTtl(p, 'slow-chat')).toBeUndefined()
    expect(cacheTtl(p, 'active-chat')).toBe('5m')
  })
  it('keeps four cache slots at most, including the previous request boundary', () => {
    const p = validateProvider({ id: 'markers', protocol: 'anthropic', baseUrl: 'https://proxy.invalid', model: 'test', promptCaching: '5m', capabilities: { modelsDev: 'off' } })!
    const a: Record<string, unknown> = { system: 'stable', tools: [{ name: 'read_file' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'one' }] }] }
    applyCacheMarkers(a, p, 'chat')
    const b: Record<string, unknown> = { system: 'stable', tools: [{ name: 'read_file' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'one' }] }, { role: 'assistant', content: [{ type: 'text', text: 'two' }] }, { role: 'user', content: [{ type: 'text', text: 'three' }] }] }
    applyCacheMarkers(b, p, 'chat')
    // system, граница прошлого запроса, последний блок; tools покрыты точкой на system (T20.1)
    expect(JSON.stringify(b).match(/cache_control/g)).toHaveLength(3)
    expect((b.tools as Array<Record<string, unknown>>)[0].cache_control).toBeUndefined()
  })
  it('uses protocol-specific allowed_tools without removing tool definitions', () => {
    const messages:ChatMessage[]=[{role:'user',content:'plan'}]
    const tools=[{name:'read_file',description:'read',inputSchema:{type:'object'}},{name:'write_file',description:'write',inputSchema:{type:'object'}}]
    const opts={messages,tools,allowedToolNames:['read_file']}
    const chat=createWorkerClient(provider('gpt-5.5')).previewBody!(opts)
    const responses=createWorkerClient(provider('gpt-5.5','chatgpt')).previewBody!(opts)
    expect((chat.tools as unknown[]).length).toBe(2)
    expect(chat.tool_choice).toMatchObject({type:'allowed_tools',allowed_tools:{mode:'auto'}})
    expect(responses.tool_choice).toMatchObject({type:'allowed_tools',mode:'auto'})
  })
  it('does not emit provider options to unrelated gateways', () => {
    const p = { ...provider('gpt-5.6'), baseUrl: 'https://proxy.invalid' }
    const body: Record<string, unknown> = { messages: [] }
    prepareCapabilityBody(body, p, { messages: [], cacheKey: 'chat' })
    expect(body.prompt_cache_key).toBeUndefined()
    expect(body.prompt_cache_options).toBeUndefined()
  })
})
