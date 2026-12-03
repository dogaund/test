import { afterEach, expect, it, vi } from "vitest"
import { AgentSessionService, type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import { appendMessage, createChat, createProject, getChat, updateProject } from "@/lib/mcp-hub/agent/store"
import { ProviderError, type WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
import { accountAgentClient, LocalQuotaWaitError } from "@/lib/mcp-hub/delegate/request-accounting"
import { createTestSessionService } from "./helpers/session-harness"

const result: WorkerCompletion = {
  text: "done", toolCalls: [], usage: {inputTokens: 8, outputTokens: 2},
  finishReason: "stop", timing: {ttftMs: 1, genMs: 1},
}
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
})

function endpoint(model: string, error?: Error, providerId = "p") {
  const complete = vi.fn(async () => result)
  if (error) complete.mockRejectedValueOnce(error)
  const lease: EndpointLease = {
    providerId, model, keyId: "key", contextTokens: 100000, maxOutputTokens: 1000,
    requestTimeoutMs: 10000, noteStart() {}, success() {}, failure() {},
    client: {provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, complete, probe: async () => ({ttftMs:1, genMs:1, outputTokens:1})},
  }
  return {lease, complete}
}

function start(acquire: ConstructorParameters<typeof AgentSessionService>[0]["acquire"]) {
  vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]})
  const project = createProject({name:"Quota retry", dir:process.cwd(), dirWasPreexisting:true})
  updateProject(project.id, {settings:{maxIterations:1}})
  const chat = createChat(project.id)
  appendMessage(chat.id, {role:"user", text:"Hello", at:Date.now()})
  const host = {logger:{info(){},warn(){},error(){}}} /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as never
  const svc = createTestSessionService({host,listTools:()=>[],acquire})
  cleanups.push(()=>svc.dispose())
  const events: AgentEvent[] = []
  expect(svc.startTurn(chat.id)).toBe(true)
  svc.subscribe(chat.id, event=>events.push(event))
  const notes = () => events.flatMap(event=>event.type==="note"?[event.text]:[]).join(" ")
  return {svc, chat, notes, events}
}

it("honors Retry-After on the same model with one working iteration",async()=>{
  const model=endpoint("m",new ProviderError("rate limited",429,1000))
  const {svc,chat,notes,events}=start(()=>model.lease)
  await vi.waitFor(()=>expect(events.some(event=>event.type==='llm-wait' && event.phase==='wait')).toBe(true))
  const wait=events.findLast(event=>event.type==='llm-wait' && event.phase==='wait')
  if(wait?.type!=='llm-wait' || !wait.deadlineAt)throw new Error('Нет deadline ожидания')
  await vi.advanceTimersByTimeAsync(wait.deadlineAt-Date.now()-1)
  expect(model.complete).toHaveBeenCalledTimes(1)
  expect(svc.isRunning(chat.id)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
  expect(model.complete).toHaveBeenCalledTimes(2)
  expect(getChat(chat.id)?.messages.at(-1)).toMatchObject({role:"assistant",text:"done"})
  expect(notes()).toContain("повтор после ожидания")
  expect(notes()).not.toContain("эндпоинт сменён")
})

it("stops during the wait without retrying or reporting the iteration limit",async()=>{
  const model=endpoint("m",new ProviderError("rate limited",429,1000))
  const {svc,chat,notes}=start(()=>model.lease)
  await vi.waitFor(()=>expect(model.complete).toHaveBeenCalledTimes(1))
  svc.stopTurn(chat.id)
  await vi.advanceTimersByTimeAsync(5000)
  expect(model.complete).toHaveBeenCalledTimes(1)
  expect(svc.isRunning(chat.id)).toBe(false)
  expect(notes()).not.toContain("предел итераций")
})

it("uses an available alternative immediately without spending the iteration",async()=>{
  const a=endpoint("a",new ProviderError("rate limited",429,60000))
  const b=endpoint("b")
  const {svc,chat,notes}=start((_role,_tokens,_forced,options)=>options?.excludePairs?.includes("p/a")?b.lease:a.lease)
  await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
  expect(a.complete).toHaveBeenCalledTimes(1)
  expect(b.complete).toHaveBeenCalledTimes(1)
  expect(svc.isRunning(chat.id)).toBe(false)
  expect(notes()).toContain("p/a → p/b")
})

it("holds a locally busy provider and counts only the sent request",async()=>{
  const model=endpoint("m"), fallback=endpoint("b",undefined,"q")
  model.lease.client=accountAgentClient(model.lease.client,{
    admit:()=>{throw new LocalQuotaWaitError("concurrency",429,1000,"provider")},
    usage:()=>{},
  })
  const {svc,chat,notes}=start((_role,_tokens,_forced,options)=>options?.excludeProviders?.includes("p")?fallback.lease:model.lease)
  await vi.waitFor(()=>expect(svc.isRunning(chat.id)).toBe(false))
  expect(model.complete).not.toHaveBeenCalled()
  expect(fallback.complete).toHaveBeenCalledTimes(1)
  expect(svc.isRunning(chat.id)).toBe(false)
  expect(notes()).toContain("Запрос к провайдеру не отправлен")
  expect(getChat(chat.id)?.messages.at(-1)).toMatchObject({tokenUsage:{requests:1,inputIncomplete:false,outputIncomplete:false}})
})

it("bounds a persistent 429 without reporting the working iteration limit",async()=>{
  const model=endpoint("m")
  model.complete.mockRejectedValue(new ProviderError("rate limited",429,1000))
  const {svc,chat,notes}=start(()=>model.lease)
  await vi.waitFor(()=>expect(model.complete).toHaveBeenCalledTimes(1))
  await vi.advanceTimersByTimeAsync(8000)
  expect(model.complete).toHaveBeenCalledTimes(5)
  expect(svc.isRunning(chat.id)).toBe(false)
  expect(notes()).not.toContain("предел итераций")
})
