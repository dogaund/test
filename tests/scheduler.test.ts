/**
 * §B. Планировщик: фильтрация/сортировка кандидатов, imageCritical, reassignment.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import path from "node:path"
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

/** Ждёт выполнения условия, опрашивая каждые 25мс до таймаута. */
async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

describe("§B.2.3 сортировка кандидатов", () => {
  it("freeTokens-провайдер выбирается раньше платного", async () => {
    const paid = await server()
    const free = await server()
    // Платный идёт первым в конфиге — если бы не freeTokens, выбрали бы его.
    const h = harness([
      { id: "paid", baseUrl: paid.baseUrl, pricing: { inputPer1M: 1, outputPer1M: 1 } },
      { id: "free", baseUrl: free.baseUrl, freeTokens: true },
    ])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.provider).toBe("free")
  })

  it("среди платных выбирается более дешёвый", async () => {
    const expensive = await server()
    const cheap = await server()
    const h = harness([
      { id: "expensive", baseUrl: expensive.baseUrl, pricing: { inputPer1M: 10, outputPer1M: 10 } },
      { id: "cheap", baseUrl: cheap.baseUrl, pricing: { inputPer1M: 1, outputPer1M: 1 } },
    ])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.provider).toBe("cheap")
  })

  it("более высокий historical success rate поднимает провайдера", async () => {
    const lucky = await server()
    const unlucky = await server()
    const h = harness([
      { id: "unlucky", baseUrl: unlucky.baseUrl, freeTokens: true },
      { id: "lucky", baseUrl: lucky.baseUrl, freeTokens: true },
    ])
    // Пред-сеем статистику классов: lucky 5/5 успехов, unlucky 0/5.
    fs.mkdirSync(h.cacheDir, { recursive: true })
    fs.writeFileSync(
      path.join(h.cacheDir, "delegate-class-stats.json"),
      JSON.stringify({
        lucky: { "(no-tools)": { done: 5, failed: 0 } },
        unlucky: { "(no-tools)": { done: 0, failed: 5 } },
      }),
      "utf8",
    )
    h.restart()
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.provider).toBe("lucky")
  })
})

describe("§B.2.4 imageCritical", () => {
  it("при imageCritical провайдер с vision:full опережает vision:none", async () => {
    const blind = await server()
    const seeing = await server()
    const h = harness([
      { id: "blind", baseUrl: blind.baseUrl, freeTokens: true, vision: "none" },
      { id: "seeing", baseUrl: seeing.baseUrl, freeTokens: true, vision: "full" },
    ])
    const res = await h.service.callDelegate({ task: "t", imageCritical: true })
    expect(res.provider).toBe("seeing")
  })

  it("без imageCritical vision-штраф не применяется (побеждает порядок конфига)", async () => {
    const blind = await server()
    const seeing = await server()
    const h = harness([
      { id: "blind", baseUrl: blind.baseUrl, freeTokens: true, vision: "none" },
      { id: "seeing", baseUrl: seeing.baseUrl, freeTokens: true, vision: "full" },
    ])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.provider).toBe("blind")
  })
})

describe("§B.2.5 переназначение и отсутствие кандидатов", () => {
  it("нет доступных провайдеров → отказ без создания зомби-задачи", async () => {
    const h = harness([])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("failed")
    expect(h.service.listTasks()).toHaveLength(0)
  })

  it("5xx-failover пишет запись reassigned в лог задачи", async () => {
    const bad = new FakeLLMServer()
    await bad.start()
    bad.enqueue({ kind: "error", status: 500 })
    servers.push(bad)
    const good = await server()
    const h = harness([
      { id: "bad", baseUrl: bad.baseUrl },
      { id: "good", baseUrl: good.baseUrl },
    ])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.provider).toBe("good")
    const task = h.service.getTask(res.task_id)
    const reassignEntry = task?.log.find((e) => e.text.includes("reassigned:"))
    expect(reassignEntry).toBeTruthy()
    expect(reassignEntry?.text).toContain("provider_5xx_failover")
  })

  it("DELETE провайдера переназначает running-задачу на другого", async () => {
    const old = new FakeLLMServer()
    await old.start()
    old.enqueue({ kind: "hang" }) // задача зависает на old, пока его не удалят
    servers.push(old)
    const fresh = await server() // sticky success
    const h = harness([
      { id: "old", baseUrl: old.baseUrl }, // цена 0 → выбран первым
      { id: "fresh", baseUrl: fresh.baseUrl, pricing: { inputPer1M: 5, outputPer1M: 5 } },
    ])
    const start = await h.service.callDelegate({ task: "t", async: true })
    await waitFor(() => h.service.getTask(start.task_id)?.status === "running")
    expect(h.service.getTask(start.task_id)?.provider).toBe("old")

    h.service.deleteProvider("old")
    await waitFor(() => h.service.getTask(start.task_id)?.status === "done")
    const task = h.service.getTask(start.task_id)
    expect(task?.provider).toBe("fresh")
    expect(task?.log.some((e) => e.text.includes("provider_deleted"))).toBe(true)
  })

  it("DELETE единственного провайдера роняет задачу в no_provider", async () => {
    const only = new FakeLLMServer()
    await only.start()
    only.enqueue({ kind: "hang" })
    servers.push(only)
    const h = harness([{ id: "only", baseUrl: only.baseUrl }])
    const start = await h.service.callDelegate({ task: "t", async: true })
    await waitFor(() => h.service.getTask(start.task_id)?.status === "running")

    h.service.deleteProvider("only")
    await waitFor(() => h.service.getTask(start.task_id)?.status === "failed")
    expect(h.service.getTask(start.task_id)?.reason).toBe("no_provider")
  })
})
