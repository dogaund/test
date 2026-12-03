import { describe, it, expect } from 'vitest'
import { requestBlocks, applyRequestEdits, blockTokens, selectionError, rebaseRequestBlocks, reconcileRequestBlocks } from '@/lib/mcp-hub/agent/request-preview'
import type { ChatMessage, ToolDef } from '@/lib/mcp-hub/delegate/llm-client'
const messages: ChatMessage[] = [{role:'system',content:'Rule one\nRule two'},{role:'user',content:'Old question'},{role:'assistant',content:'Old answer'},{role:'user',content:'New question\n\nФайл: example.txt\nhello',images:[{mimeType:'image/png',data:'aGVsbG8='}]}]
const tools: ToolDef[] = [{name:'read',description:'Read file',inputSchema:{type:'object',properties:{path:{type:'string'}}}},{name:'write',description:'Write file',inputSchema:{type:'object'}}]
const blocks=requestBlocks(messages,tools)
const edits=()=>blocks.map(({id,content,enabled})=>({id,content,enabled}))
describe('request editor contract',()=>{
  it('round trips the complete request without altering sources',()=>{
    const before=JSON.stringify({messages,tools}), result=applyRequestEdits(messages,tools,blocks,edits())
    expect(result.messages.map(m=>m.content)).toEqual(messages.map(m=>m.content))
    expect(result.messages.at(-1)?.images).toEqual(messages.at(-1)?.images)
    expect(result.tools).toEqual(tools)
    expect(JSON.stringify({messages,tools})).toBe(before)
  })
  it('removes disabled instructions, files, images and tools',()=>{
    const changed=edits().map(b=>({...b,enabled:!['m0:1','m3:1','i3:0','t1'].includes(b.id)})), result=applyRequestEdits(messages,tools,blocks,changed)
    expect(result.messages[0].content).toBe('Rule one')
    expect(result.messages.at(-1)?.content).toBe('New question')
    expect(result.messages.at(-1)?.images).toEqual([])
    expect(result.tools.map(t=>t.name)).toEqual(['read'])
  })
  it('edits descriptions without changing schemas',()=>{
    const changed=edits().map(b=>({...b,content:b.id==='t0'?'Edited':b.content}))
    expect(applyRequestEdits(messages,tools,blocks,changed).tools[0]).toEqual({...tools[0],description:'Edited'})
  })
  it('ignores injected protocol fields',()=>{
    const changed=edits().map(b=>({...b,kind:'image',message:0,tool:1,mime:'text/html',role:'system'}))
    expect(applyRequestEdits(messages,tools,blocks,changed).tools).toEqual(tools)
    expect(applyRequestEdits(messages,tools,blocks,changed).messages[0].images).toEqual([])
  })
  it('rejects unknown, duplicate and malformed edits',()=>{
    expect(()=>applyRequestEdits(messages,tools,blocks,[{id:'unknown',content:'x',enabled:true}])).toThrow()
    expect(()=>applyRequestEdits(messages,tools,blocks,[edits()[0],edits()[0]])).toThrow()
    expect(()=>applyRequestEdits(messages,tools,blocks,null /* contract-cast: частичный стенд аргумента applyRequestEdits: заполнены только поля, которые читает сценарий */ as never)).toThrow()
    expect(()=>applyRequestEdits(messages,tools,blocks,[null /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as never])).toThrow()
  })
  it('counts schemas and excludes disabled tokens',()=>{
    const tool=blocks.find(b=>b.kind==='tool')!
    expect(blockTokens(tool)).toBeGreaterThan(blockTokens({...tool,schema:{}}))
    expect(blockTokens({...tool,enabled:false})).toBe(0)
    expect(blockTokens({...blocks.find(b=>b.kind==='image')!,imageTokens:450})).toBe(450)
  })
  it('requires a task and validates image encoding',()=>{
    expect(selectionError(blocks)).toBe('')
    expect(selectionError(blocks.map(b=>({...b,enabled:b.group==='История'})))).not.toBe('')
    expect(selectionError(blocks.map(b=>b.kind==='image'?{...b,content:'invalid !'}:b))).toContain('base64')
  })
})

it('preserves draft/file/tool choices when history and tool indices move',()=>{
  const source=requestBlocks([{role:'user',content:'draft'}],tools),edited=source.map(b=>({...b,enabled:b.kind!=='tool'&&b.current!==true}))
  const next=requestBlocks([{role:'assistant',content:'new history'},{role:'user',content:'draft'}],[tools[1],tools[0]])
  const result=rebaseRequestBlocks(source,edited,next)
  expect(result.filter(b=>b.current).every(b=>!b.enabled)).toBe(true)
  expect(result.filter(b=>b.kind==='tool').every(b=>!b.enabled)).toBe(true)
  expect(result.find(b=>b.role==='assistant')?.enabled).toBe(true)
})

it('re-enables both halves of a previously excluded protocol batch',()=>{
  const source=requestBlocks([{role:'user',content:'goal'},{role:'assistant',content:'',toolCalls:[{id:'one',name:'read',arguments:{}}]},{role:'tool',content:'result',toolCallId:'one'}],[],-1)
  const disabled=source.map(b=>({...b,enabled:!b.callIds?.length}))
  const result=reconcileRequestBlocks(disabled,disabled.map(b=>b.role==='tool'?{...b,enabled:true}:b))
  expect(result.filter(b=>b.callIds?.length).every(b=>b.enabled)).toBe(true)
})
