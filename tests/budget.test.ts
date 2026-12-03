/**
 * §C. freeTokens: расширенные бюджеты (×2 итераций / +1 ретрай) и режим brute.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "text", text: finalReport("ok") }) // sticky success
  servers.push(s)
  return s
}

function harness(seed: Parameters<typeof setupHarness>[0]): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

describe("§C.2.1 расширенные бюджеты freeTokens", () => {
  it("free-провайдер удваивает maxIterations и добавляет +1 к ретраям", async () => {
    const free = await server()
    const h = harness([{ id: "free", baseUrl: free.baseUrl, freeTokens: true }])
    const res = await h.service.callDelegate({ task: "t", budget: { maxIterations: 25, maxRetries: 2 } })
    const task = h.service.getTask(res.task_id)
    expect(task?.effectiveBudget?.maxIterations).toBe(50)
    expect(task?.effectiveBudget?.maxRetries).toBe(3)
  })

  it("платный провайдер бюджет не расширяет", async () => {
    const paid = await server()
    const h = harness([{ id: "paid", baseUrl: paid.baseUrl, pricing: { inputPer1M: 1, outputPer1M: 1 } }])
    const res = await h.service.callDelegate({ task: "t", budget: { maxIterations: 25, maxRetries: 2 } })
    const task = h.service.getTask(res.task_id)
    expect(task?.effectiveBudget?.maxIterations).toBe(25)
    expect(task?.effectiveBudget?.maxRetries).toBe(2)
  })
})

describe("§C.2.2 режим brute", () => {
  it("brute на платном провайдере игнорируется (bruteIgnored)", async () => {
    const paid = await server()
    const h = harness([{ id: "paid", baseUrl: paid.baseUrl, pricing: { inputPer1M: 1, outputPer1M: 1 } }])
    const res = await h.service.callDelegate({ task: "t", brute: true })
    expect(res.bruteIgnored).toBe(true)
    expect(res.status).toBe("done")
    expect(paid.completionCount).toBe(1) // одна попытка, не N
  })

  it("brute на free-провайдере запускает N попыток и выбирает победителя", async () => {
    const free = await server()
    const h = harness([{ id: "free", baseUrl: free.baseUrl, freeTokens: true, maxConcurrent: 3 }])
    const res = await h.service.callDelegate({ task: "t", brute: true })
    expect(res.status).toBe("done")
    expect(res.usage.bruteAttempts).toBe(3)
    expect(res.usage.winner).toBeGreaterThanOrEqual(1)
    // Победитель мог финишировать так быстро, что проигравшие абортнулись до
    // своего HTTP-запроса — поэтому проверяем лишь, что запросы вообще были.
    expect(free.completionCount).toBeGreaterThanOrEqual(1)
  })
})
