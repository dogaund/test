/**
 * §H.4 e2e: сквозные сценарии через публичный API DelegateService —
 * happy path (sync, верификация шагов, метрика), 5xx-failover между
 * провайдерами, async-жизненный цикл через пул с поллингом статуса и
 * персистентность завершённой задачи после рестарта хаба.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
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

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

describe("§H.4 happy path (sync)", () => {
  it("шаги верифицируются, задача done, метрика записана", async () => {
    const s = await server()
    // Воградиент: воркер читает файл через инструмент, затем сдаёт финальный отчёт.
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/notes.txt" } }] },
      {
        kind: "text",
        text: finalReport("прочитал файл", [{ id: "read", note: "содержимое получено" }]),
      },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", { handler: () => textResult("line1\nline2") })

    const res = await h.service.callDelegate({
      task: "прочитай /notes.txt",
      tools: ["fs__read"],
      steps: [{ id: "read", description: "файл прочитан" }],
    })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("p")
    // Шаг присутствует в отчёте о верификации.
    expect(res.steps.find((st) => st.id === "read")).toBeTruthy()
    expect(res.usage.free).toBe(true)
    // Инструмент реально вызван воркером.
    expect(h.host.callCounts.get("fs__read")).toBe(1)
    // Метрика делегирования ушла в usage-stats ровно одна.
    expect(h.metrics).toHaveLength(1)
    expect(h.metrics[0]?.outcome).toBe("done")
  })
})

describe("§H.4 5xx-failover", () => {
  it("первый провайдер отдаёт 500 → задача переезжает на второй и завершается", async () => {
    const broken = await server()
    const healthy = await server()
    // broken всегда 500; healthy сразу финальный отчёт.
    broken.enqueue({ kind: "error", status: 500 })
    healthy.enqueue({ kind: "text", text: finalReport("ок") })

    // broken дешевле → выбирается первым, но валится; failover уводит на healthy.
    const h = harness([
      { id: "broken", baseUrl: broken.baseUrl, pricing: { inputPer1M: 1, outputPer1M: 1 } },
      { id: "healthy", baseUrl: healthy.baseUrl, pricing: { inputPer1M: 5, outputPer1M: 5 } },
    ])

    const res = await h.service.callDelegate({ task: "сделай дело" })
    expect(res.status).toBe("done")
    expect(res.provider).toBe("healthy")
    // Здоровый провайдер получил свой запрос.
    expect(healthy.completionCount).toBeGreaterThanOrEqual(1)
  })
})

describe("§H.4 async-жизненный цикл", () => {
  it("async-задача проходит queued→running→done, статус доступен через getTask", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const ack = await h.service.callDelegate({ task: "фоновая задача", async: true })
    expect(ack.status).toBe("queued")
    expect(ack.task_id).toBeTruthy()

    await waitFor(() => h.service.getTask(ack.task_id)?.status === "done")
    const done = h.service.getTask(ack.task_id)
    expect(done?.status).toBe("done")
    expect(done?.provider).toBe("p")
    expect(done?.finishedAt).toBeTruthy()
  })
})

describe("§H.4 персистентность", () => {
  it("завершённая задача переживает рестарт хаба", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("сохранено") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "запиши результат" })
    expect(res.status).toBe("done")
    const id = res.task_id

    // Рестарт: новый DelegateService на том же cache-dir поднимает task-store с диска.
    const svc = h.restart()
    // Любой публичный вызов триггерит ensureLoaded() стора.
    await svc.callDelegate({ task: "wake", async: true }).catch(() => {})
    await waitFor(() => svc.getTaskStatus(id) !== null)
    const restored = svc.getTaskStatus(id)
    expect(restored?.status).toBe("done")
    expect(restored?.summary).toContain("сохранено")
  })
})
