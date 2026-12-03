import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { contextBudget, measureRequestBlocks } from "@/lib/mcp-hub/agent/request-metrics"
import { DELEGATION_PROMPT } from "@/lib/mcp-hub/agent/delegation-context"
import { requestBlocks, blockTokens } from "@/lib/mcp-hub/agent/request-preview"
const service = vi.hoisted(() => ({ prepareRequest: vi.fn(), serializeRequest: vi.fn(), validateRequest: vi.fn(), saveRequestExclusions: vi.fn(), getLiveRequestMetrics: vi.fn(() => null as import("@/lib/mcp-hub/agent/request-metrics").RequestMetrics | null) }))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => service }))
import { POST } from "@/app/api/agent/chats/[id]/request-preview/route"
beforeEach(()=>vi.clearAllMocks())

describe("request context budget", () => {
  it('shows zero input occupancy with every block disabled and keeps the future answer reserve separate',()=>{
    const blocks=requestBlocks([{role:'system',content:`Rules\n${DELEGATION_PROMPT}`},{role:'user',content:'Question',images:[{mimeType:'image/png',data:'image'}]}],[{name:'delegate',description:'Delegate',inputSchema:{type:'object'}}]).map(block=>({...block,enabled:false}))
    const metrics=measureRequestBlocks(blocks)
    const budget=contextBudget({...metrics,contextTokens:32000,maxOutputTokens:4096})!
    expect(metrics.inputTokens).toBe(0)
    expect(metrics.breakdown?.every(group=>group.tokens===0&&group.enabled===0)).toBe(true)
    expect(budget).toMatchObject({input:0,inputPercent:0,output:4096,remaining:27904})
    expect(budget.percent).toBe(27904/32000*100)
    expect(contextBudget({...metrics,contextTokens:32000,maxOutputTokens:0})).toMatchObject({inputPercent:0,remaining:32000,percent:100})
  })
  it('counts each enabled category directly and never uses a negative draft correction',()=>{
    const blocks=requestBlocks([{role:'system',content:`General rules\n${DELEGATION_PROMPT}`},{role:'user',content:'old question'},{role:'user',content:'new question',images:[{mimeType:'image/png',data:'image'}]}],[{name:'delegate',description:'Delegate task',inputSchema:{type:'object'}},{name:'read',description:'Read file',inputSchema:{type:'object'}}])
    const selected=blocks.map(b=>({...b,enabled:b.group==='Сообщение'}))
    const metrics=measureRequestBlocks(selected)
    expect(metrics.breakdown?.find(group=>group.label==='Системный промпт')).toMatchObject({tokens:0,enabled:0})
    expect(metrics.breakdown?.find(group=>group.label==='Делегирование')).toMatchObject({tokens:0,enabled:0,total:2})
    expect(metrics.breakdown?.find(group=>group.label==='Инструменты')).toMatchObject({tokens:0,enabled:0})
    expect(metrics.breakdown?.every(group=>group.tokens>=0)).toBe(true)
    expect(metrics.breakdown?.some(group=>group.label==='Черновик')).toBe(false)
    expect(metrics.breakdown?.reduce((sum,group)=>sum+group.tokens,0)).toBe(metrics.inputTokens)
    expect(metrics.inputTokens).toBe(selected.reduce((sum,block)=>sum+blockTokens(block),0))
  })
  it('makes the delegation prompt, tool schema and status tool one selectable group',()=>{
    const blocks=requestBlocks([{role:'system',content:`Rules\n${DELEGATION_PROMPT}`},{role:'user',content:'task'}],[{name:'hub__delegate',description:'Delegate',inputSchema:{type:'object'}},{name:'task_status',description:'Status',inputSchema:{type:'object'}}])
    const delegation=blocks.filter(b=>b.group==='Делегирование')
    expect(delegation).toHaveLength(3)
    expect(delegation.every(b=>!b.readonly)).toBe(true)
    const included=measureRequestBlocks(blocks),excluded=measureRequestBlocks(blocks.map(b=>({...b,enabled:b.group!=='Делегирование'})))
    expect(included.inputTokens-excluded.inputTokens).toBe(included.breakdown?.find(group=>group.label==='Делегирование')?.tokens)
    expect(excluded.breakdown?.find(group=>group.label==='Делегирование')).toMatchObject({tokens:0,enabled:0})
  })
  it('returns the selected provider JSON and persists only explicitly requested exclusions',async()=>{
    const blocks=requestBlocks([{role:'system',content:'rules'},{role:'user',content:''}],[])
    const selection={revision:'r1',edits:blocks.map(({id,content,enabled})=>({id,content,enabled}))}
    service.prepareRequest.mockReturnValue({revision:'r1',blocks})
    service.validateRequest.mockReturnValue({messages:[{role:'system',content:'rules'}],tools:[],blocks})
    const providerBody={model:'m',messages:[{role:'system',content:'rules'}]}
    service.serializeRequest.mockReturnValue(providerBody)
    service.saveRequestExclusions.mockClear()
    const post=async(extra:object)=>POST(new NextRequest('http://localhost/api/agent/chats/test/request-preview',{method:'POST',body:JSON.stringify({text:'',attachments:[],planMode:false,selection,includeBody:true,...extra}),headers:{'content-type':'application/json'}}),{params:Promise.resolve({id:'test'})})
    const response=await post({})
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({providerBody,wireBytes:Buffer.byteLength(JSON.stringify(providerBody))})
    expect(service.validateRequest).toHaveBeenCalledWith('test','',[],false,selection,true)
    expect(service.saveRequestExclusions).not.toHaveBeenCalled()
    expect((await post({persistExclusions:true,resetExclusions:true})).status).toBe(200)
    expect(service.saveRequestExclusions).toHaveBeenCalledWith('test',blocks,true)
  })
  it("reserves the answer and counts instructions, history, tools and image estimates", () => {
    const blocks = requestBlocks([{ role: "system", content: "System rules" }, { role: "user", content: "History" }, { role: "user", content: "Current", images: [{ mimeType: "image/png", data: "fake" }] }], [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }])
    const inputTokens = blocks.reduce((sum, block) => sum + blockTokens(block), 0)
    const result = contextBudget({ inputTokens, contextTokens: 10000, maxOutputTokens: 1000 })!
    expect(result.remaining).toBe(10000 - inputTokens - 1000)
    expect(result.percent).toBe(result.remaining / 10000 * 100)
  })
  it("does not invent a model window or show a negative progress bar", () => {
    expect(contextBudget({ inputTokens: 50 })).toBeNull()
    expect(contextBudget({ inputTokens: 50, contextTokens: 0 })).toBeNull()
    expect(contextBudget({ inputTokens: 9900, contextTokens: 10000, maxOutputTokens: 1000 })).toMatchObject({ remaining: 0, percent: 0, overLimit: true })
  })
  it("returns only numeric metrics and never serializes the request body", async () => {
    const blocks = requestBlocks([{ role: "system", content: "private system instruction" }, { role: "user", content: "typed draft" }], [])
    service.prepareRequest.mockReturnValue({ blocks, contextTokens: 32000, maxOutputTokens: 2000 })
    const response = await POST(new NextRequest("http://localhost/api/agent/chats/test/request-preview", { method: "POST", body: JSON.stringify({ text: "typed draft", attachments: [], planMode: false, metricsOnly: true }), headers: { "content-type": "application/json" } }), { params: Promise.resolve({ id: "test" }) })
    const data = await response.json()
    expect(data).toEqual({ ...measureRequestBlocks(blocks), contextTokens: 32000, maxOutputTokens: 2000 })
    expect(service.prepareRequest).toHaveBeenCalledWith("test", "typed draft", [], false, true)
    expect(service.serializeRequest).not.toHaveBeenCalled()
    expect(JSON.stringify(data)).not.toContain("private system instruction")
    expect(response.headers.get("cache-control")).toBe("no-store")
  })
  it("reads live model budget without rebuilding history during a running turn", async () => {
    service.prepareRequest.mockClear()
    service.getLiveRequestMetrics.mockReturnValueOnce({ inputTokens: 12000, contextTokens: 64000, maxOutputTokens: 4096, source: "live" })
    const response = await POST(new NextRequest("http://localhost/api/agent/chats/test/request-preview", { method: "POST", body: JSON.stringify({ text: "", metricsOnly: true }), headers: { "content-type": "application/json" } }), { params: Promise.resolve({ id: "test" }) })
    expect(await response.json()).toEqual({ inputTokens: 12000, contextTokens: 64000, maxOutputTokens: 4096, source: "live" })
    expect(service.prepareRequest).not.toHaveBeenCalled()
  })
})
