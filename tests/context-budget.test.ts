/**
 * [unit] Бюджет контекста: итерации usage, калибровка, оценка токенов, пол вывода, владелец сжатия, кап вставки, TTL кэша, стабильность префикса.
 *
 * ARCH5 §4.2: тематический доменный набор вместо однотестовых микро-файлов
 * (каждый исходный файл — свой describe: хелперы и хуки остаются в своей области).
 */
import { expect, it, describe, afterEach, beforeEach, vi } from "vitest"
import { normalizeUsage } from "@/lib/mcp-hub/delegate/capabilities/usage-normalizer"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import { type ChatMessage, type WorkerCompletion, createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
import { ContextPolicy } from "@/lib/mcp-hub/agent/context-policy"
import { saveArtifact, readSavedArtifact, deleteArtifacts } from "@/lib/mcp-hub/agent/context-artifacts"
import { resultWindow } from "@/lib/mcp-hub/agent/context-result"
import { recallSource } from "@/lib/mcp-hub/agent/context-recall"
import { cacheTtl, observeCache } from "@/lib/mcp-hub/delegate/capabilities/cache-policy"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { createHash } from "node:crypto"

describe("usage-iterations", () => {
it('sums every compaction iteration instead of zero-valued outer usage',()=>{
  expect(normalizeUsage({input_tokens:0,output_tokens:0,iterations:[{input_tokens:100,cache_read_input_tokens:50,output_tokens:20},{input_tokens:80,cache_creation_input_tokens:10,output_tokens:30}]},'anthropic')).toMatchObject({inputTokens:240,outputTokens:50,cacheReadInputTokens:50,cacheCreationInputTokens:10})
})
it('separates billing sum from context size of the last message iteration',()=>{
  const usage=normalizeUsage({input_tokens:0,output_tokens:0,iterations:[{type:'compaction',input_tokens:100,cache_read_input_tokens:50,output_tokens:20},{type:'message',input_tokens:80,cache_creation_input_tokens:10,output_tokens:30}]},'anthropic')
  expect(usage.inputTokens).toBe(240)
  expect(usage.contextInputTokens).toBe(90)
  expect(usage.compactionIterations).toBe(1)
})
})

describe("calibration-delta", () => {
const reply=(inputTokens:number):WorkerCompletion=>({text:'ok',toolCalls:[],usage:{inputTokens,outputTokens:30},finishReason:'stop',timing:{ttftMs:null,genMs:null}})
it('learns delta with an unchanged tool prefix and enforces epsilon minimum',()=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:16000,vision:'none',toolCalling:'native'})
  const tools=[{name:'read_file',description:'read',inputSchema:{type:'object'}}],messages:ChatMessage[]=[{role:'user',content:'goal'}]
  b.observe(messages,tools,reply(1000))
  b.observe([...messages,{role:'assistant',content:'code '.repeat(300)}],tools,reply(1800))
  expect(b.calibration.export().length).toBeGreaterThan(0);expect(b.epsilon).toBeGreaterThanOrEqual(.08)
  b.observeOverflow(messages,tools,'prompt is too long: 213456 tokens > 200000 maximum')
  expect(b.estimate(messages,tools)).toBe(213456)
})
})

describe("token-estimate-latin", () => {
const LIVE_LATIN_TOKENS_PER_CHAR = 2934 / 20000

describe('latin token estimate calibration', () => {
  const sample = 'The quick brown fox jumps over the lazy dog, and the model keeps reading plain English prose. '.repeat(250)

  it('stays conservative but within 40% of the live measurement', () => {
    const actual = sample.length * LIVE_LATIN_TOKENS_PER_CHAR
    const ratio = estimateTextTokens(sample) / actual
    expect(ratio).toBeGreaterThanOrEqual(1)
    expect(ratio).toBeLessThanOrEqual(1.4)
  })
})
})

describe("output-floor", () => {
const completion=(finishReason='stop'):WorkerCompletion=>({text:'ok',toolCalls:[],usage:{inputTokens:100,outputTokens:200},finishReason,timing:{ttftMs:null,genMs:null}})
it('keeps a coding output floor after short answers and doubles it after max_tokens',()=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:64000,vision:'none',toolCalling:'native'})
  for(let i=0;i<5;i++)b.observe([{role:'user',content:'hello'}],[],completion())
  expect(b.outputNeed).toBe(16000)
  b.observe([{role:'user',content:'next'}],[],completion('max_tokens'))
  expect(b.outputNeed).toBe(32000)
})
it('does not deduct output from a separate input window',()=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:64000,separateInputWindow:true,vision:'none',toolCalling:'native'})
  expect(b.snapshot(1000).inputLimit).toBe(184000)
})
})

describe("owner-selection", () => {
const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:16000,vision:'none',toolCalling:'native'})
it('selects one owner and falls back during degradation',()=>{
  const snapshot=b.snapshot(170000)
  expect(ContextPolicy(snapshot,{serverCompaction:'anthropic-on-demand'},'economy').owner).toBe('provider')
  expect(ContextPolicy(snapshot,{serverCompaction:'anthropic-on-demand',serverCompactionDegradedUntil:Date.now()+600000},'economy').owner).toBe('local')
  expect(ContextPolicy(snapshot,{serverCompaction:'openai-inline'},'economy',{settings:{compactionEngine:'local'}}).owner).toBe('local')
})
it('compacts on a cold cache before another request',()=>{
  const snapshot=b.snapshot(140000)
  const p=ContextPolicy(snapshot,{cacheTtlSeconds:300},'economy',{now:1000000,lastRequestAt:600000})
  expect(p.coldCache).toBe(true);expect(p.shouldCompact).toBe(true)
})
})

describe("context-budget-compaction-usage", () => {
const reply=(inputTokens:number,extra:Partial<WorkerCompletion['usage']>={}):WorkerCompletion=>({text:'ok',toolCalls:[],usage:{inputTokens,outputTokens:30,...extra},finishReason:'stop',timing:{ttftMs:null,genMs:null}})
it('compaction-итерация не портит рост, калибровку и точку отсчёта',()=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:16000,vision:'none',toolCalling:'native'})
  const tools=[{name:'read_file',description:'read',inputSchema:{type:'object'}}],messages:ChatMessage[]=[{role:'user',content:'goal'}]
  b.observe(messages,tools,reply(100000))
  const grown:ChatMessage[]=[...messages,{role:'assistant',content:'code '.repeat(300)}]
  const samplesBefore=b.calibration.export().length,growthBefore=b.growth.length
  b.observe(grown,tools,reply(150000+30000,{contextInputTokens:30000,compactionIterations:1}))
  expect(b.calibration.export().length).toBe(samplesBefore)
  expect(b.growth.length).toBe(growthBefore)
  expect(b.growth.every(value=>value>=0 && value<100000)).toBe(true)
  expect(b.estimateSource).toBe('эвристика')
})
})

describe("insertion-cap", () => {
it('stores a deduplicated 2 MB original and reconstructs it in bounded pages',async()=>{
  const text='line of original data\n'.repeat(100000),chat='insertion-cap'
  try {
    const id=await saveArtifact(chat,text)
    expect(await saveArtifact(chat,text)).toBe(id)
    const preview=resultWindow(text,6000,id,'file').text
    expect(estimateTextTokens(preview)).toBeLessThanOrEqual(6000)
    const original=await readSavedArtifact(chat,id)
    let restored=''
    for(let offset=0;offset<text.length;offset+=20000){const page=recallSource([],{id,offset,limit:20000},()=>original,100000);restored+=page.slice(page.indexOf('\n')+1)}
    expect(restored).toBe(text)
  }finally{await deleteArtifacts(chat)}
})
it('respects each result preview type cap',()=>{
  for(const kind of ['command','file','list','json','browser'] as const){const text=kind==='json'?JSON.stringify({rows:Array.from({length:3000},(_,i)=>({i,text:'value'.repeat(40)}))}):'button heading matched file\n'.repeat(2000);expect(estimateTextTokens(resultWindow(text,1000,'abcdabcd',kind).text)).toBeLessThanOrEqual(1000)}
})
})

describe("cache-ttl-start", () => {
const pricing = { inputPer1M: 5, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25 }
describe("20.3 срок кэша считается от начала запроса", () => {
  it("старт A=0, ответ 240 с, старт B=330 с: промахи ×3 → 1h", () => {
    const p = validateProvider({ id: "ttl-start", protocol: "anthropic", apiKeyEnv: "X", baseUrl: "http://ttl.invalid", model: "claude-test" } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
    const miss = normalizeUsage({ input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 5 }, "anthropic")
    expect(cacheTtl(p, "chat-ttl")).toBe("5m")
    for (const startedAt of [0, 330_000, 660_000, 990_000]) observeCache(p, miss, true, pricing, 5000, "chat-ttl", startedAt)
    expect(cacheTtl(p, "chat-ttl")).toBe("1h")
  })
  it("паузы короче 300 с от старта до старта не включают 1h", () => {
    const p = validateProvider({ id: "ttl-short", protocol: "anthropic", apiKeyEnv: "X", baseUrl: "http://ttl.invalid", model: "claude-test" } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
    const miss = normalizeUsage({ input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 5 }, "anthropic")
    for (const startedAt of [0, 200_000, 400_000, 600_000]) observeCache(p, miss, true, pricing, 5000, "chat-ttl2", startedAt)
    expect(cacheTtl(p, "chat-ttl2")).toBe("5m")
  })
})
})

describe("cache-prefix-stability", () => {
beforeEach(() => vi.stubEnv("STAB_KEY", "k"))
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

const stripMarks = (value: unknown) => JSON.stringify(value, (field, item) => field === "cache_control" ? undefined : item)
const digest = (value: unknown) => createHash("sha256").update(stripMarks(value)).digest("hex")

it("20.5: tools, system и настройки не меняются, каждый запрос начинается с предыдущего (5 ходов с инструментами)", async () => {
  const bodies: Array<Record<string, any>> = []
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } })
  }))
  const provider = validateProvider({ id: "stability", protocol: "anthropic", apiKeyEnv: "STAB_KEY", baseUrl: "http://stab.invalid", model: "claude-test", promptCaching: "5m" } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
  const client = createWorkerClient(provider)
  const tools = [{ name: "b_tool", description: "b", inputSchema: { type: "object", properties: {} } }, { name: "a_tool", description: "a", inputSchema: { type: "object", properties: {} } }]
  const messages: ChatMessage[] = [{ role: "system", content: "stable system" }]
  for (let turn = 0; turn < 5; turn++) {
    messages.push({ role: "user", content: `question ${turn}` })
    await client.complete({ messages: [...messages], tools, cacheKey: "stability-chat" } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `call-${turn}`, name: "a_tool", arguments: {} }] }, { role: "tool", toolName: "a_tool", toolCallId: `call-${turn}`, content: `result ${turn}` }, { role: "assistant", content: `answer ${turn}` })
  }
  expect(bodies).toHaveLength(5)
  for (const body of bodies.slice(1)) {
    expect(stripMarks(body.tools)).toBe(stripMarks(bodies[0].tools))
    expect(stripMarks(body.system)).toBe(stripMarks(bodies[0].system))
    for (const field of ["tool_choice", "thinking", "output_config"]) expect(stripMarks(body[field])).toBe(stripMarks(bodies[0][field]))
  }
  for (let index = 1; index < bodies.length; index++) {
    const previous = bodies[index - 1].messages as unknown[]
    expect(digest((bodies[index].messages as unknown[]).slice(0, previous.length - 1))).toBe(digest(previous.slice(0, previous.length - 1)))
  }
})
})
