import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { textResult } from "./helpers/fake-host"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

describe("Метрики savedTokens (§E)", () => {
  it("E.3: 3 инструмента × 10000 симв., ответ ~мал → savedTokens по формуле", async () => {
    const srv = await server()
    // 3 tool_call'а + компактный финальный JSON.
    srv.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { i: 1 } }] },
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { i: 2 } }] },
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { i: 3 } }] },
      { kind: "text", text: '{"summary":"готово","steps":[]}' },
    )
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])
    const big = "x".repeat(10_000)
    h.host.addTool("fs__read", { handler: () => textResult(big) })

    const res = await h.service.callDelegate({ task: "прочитай файлы", tools: ["fs__read"] })
    expect(res.status).toBe("done")
    const task = h.service.getTask(res.task_id)
    const bd = task?.savedBreakdown
    expect(bd).toBeTruthy()
    expect(bd!.toolResultChars).toBe(30_000)
    // savedTokens = токены результатов (оценщик по алфавиту: 30 000 латинских букв × 0.19 = 5 700) − токены ответа
    expect(bd!.savedTokens).toBeLessThanOrEqual(5_700)
    expect(bd!.savedTokens).toBeGreaterThan(5_300)
  })

  it("E.3: задача без инструментов → savedTokens = 0 (не отрицательный)", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"ничего не делал, но ответ длинный ".concat","steps":[]}' })
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])
    const res = await h.service.callDelegate({ task: "просто ответь", tools: [] })
    const bd = h.service.getTask(res.task_id)?.savedBreakdown
    expect(bd!.toolResultChars).toBe(0)
    expect(bd!.savedTokens).toBe(0)
  })

  it("recordDelegate вызывается с providerId, outcome и classKey", async () => {
    const srv = await server()
    srv.enqueue({ kind: "text", text: '{"summary":"ok","steps":[]}' })
    const h = harness([{ id: "p", baseUrl: srv.baseUrl }])
    h.host.addTool("a__x", { handler: () => textResult("ok") })
    h.host.addTool("b__y", { handler: () => textResult("ok") })

    await h.service.callDelegate({ task: "t", tools: ["b__y", "a__x"] })
    expect(h.metrics.length).toBe(1)
    const m = h.metrics[0]
    expect(m.providerId).toBe("p")
    expect(m.outcome).toBe("done")
    // classKey = отсортированный whitelist.
    expect(m.classKey).toBe("a__x,b__y")
  })
})
