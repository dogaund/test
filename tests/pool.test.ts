/**
 * §H.3.5 пул: maxPoolConcurrency, per-provider maxConcurrent, rpm-троттлинг,
 * приоритет sync над async, circuit breaker (3 ошибки → error, probe закрывает),
 * отмена рвёт in-flight HTTP.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"
import { DelegateTaskStore } from "../lib/mcp-hub/delegate/task-store"
import type { DelegateRequest } from "../lib/mcp-hub/delegate/types"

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

async function hangingServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "hang" }) // sticky hang: задачи «зависают» в running
  servers.push(s)
  return s
}

async function okServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "text", text: finalReport("ok") }) // sticky success
  servers.push(s)
  return s
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

/** Перезаписывает defaults в конфиге и уведомляет сервис. */
function setDefaults(h: Harness, seed: ProviderOpts[], defaults: Record<string, number>): void {
  fs.writeFileSync(
    h.configPath,
    JSON.stringify({ providers: seed.map(providerRaw), defaults }, null, 2),
    "utf8",
  )
  h.service.notifyConfigChanged()
}

function statuses(h: Harness): Record<string, number> {
  const acc: Record<string, number> = {}
  for (const t of h.service.listTasks()) acc[t.status] = (acc[t.status] ?? 0) + 1
  return acc
}

describe("§8 лимиты параллелизма", () => {
  it("maxPoolConcurrency ограничивает число одновременно running задач", async () => {
    const s = await hangingServer()
    const seed: ProviderOpts[] = [{ id: "p", baseUrl: s.baseUrl, maxConcurrent: 10 }]
    const h = harness(seed)
    setDefaults(h, seed, { maxPoolConcurrency: 2 })

    // 5 async-задач, все зависают → пул держит не больше 2 одновременно.
    for (let i = 0; i < 5; i++) await h.service.callDelegate({ task: `t${i}`, async: true })
    await waitFor(() => (statuses(h).running ?? 0) === 2)
    await new Promise((r) => setTimeout(r, 150)) // стабильность: не подрос ли лимит
    expect(statuses(h).running).toBe(2)
    expect(statuses(h).queued).toBe(3)
  })

  it("per-provider maxConcurrent ограничивает провайдера ниже пула", async () => {
    const s = await hangingServer()
    const seed: ProviderOpts[] = [{ id: "p", baseUrl: s.baseUrl, maxConcurrent: 1 }]
    const h = harness(seed)
    setDefaults(h, seed, { maxPoolConcurrency: 5 })

    for (let i = 0; i < 4; i++) await h.service.callDelegate({ task: `t${i}`, async: true })
    await waitFor(() => (statuses(h).running ?? 0) === 1)
    await new Promise((r) => setTimeout(r, 150))
    expect(statuses(h).running).toBe(1) // упёрлись в maxConcurrent провайдера
  })
})

describe("§8 приоритет sync над async", () => {
  it("queued(): sync-задачи отдаются раньше async, внутри группы — по времени", () => {
    // Прямой юнит-тест приоритезации очереди в TaskStore.
    const store = new DelegateTaskStore()
    const async1 = store.create({ task: "async-early" }, false)
    const async2 = store.create({ task: "async-late" }, false)
    const sync1 = store.create({ task: "sync-late" }, true)

    const order = store.queued().map((t) => t.id)
    // sync встаёт впереди обеих async, несмотря на то что поставлена последней.
    expect(order[0]).toBe(sync1.id)
    // async сохраняют FIFO-порядок между собой.
    expect(order.indexOf(async1.id)).toBeLessThan(order.indexOf(async2.id))
  })

  it("при занятом пуле дополнительные async-задачи ждут в FIFO-очереди", async () => {
    // Пул размером 1: слот занят «висящей» задачей, следующие ждут по порядку.
    const hangs = await hangingServer()
    const seed: ProviderOpts[] = [{ id: "p", baseUrl: hangs.baseUrl, maxConcurrent: 5 }]
    const h = harness(seed)
    setDefaults(h, seed, { maxPoolConcurrency: 1 })

    const blocker = await h.service.callDelegate({ task: "blocker", async: true })
    await waitFor(() => h.service.getTask(blocker.task_id)?.status === "running")

    // B ставится раньше C — обе висят в очереди, B впереди (одинаковый sync=false → по времени).
    await h.service.callDelegate({ task: "B", async: true })
    await new Promise((r) => setTimeout(r, 20))
    await h.service.callDelegate({ task: "C", async: true })

    const s = h.service as unknown /* contract-cast: частичный стенд «s»: заполнены только поля, нужные сценарию */ as {
      store: { queued: () => Array<{ request: DelegateRequest }> }
    }
    const queued = s.store.queued()
    expect(queued.map((t) => t.request.task)).toEqual(["B", "C"])
  })
})

describe("§8 circuit breaker", () => {
  it("3 подряд ошибки открывают breaker (health error), успешный probe закрывает", async () => {
    const s = await okServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, pricing: { inputPer1M: 5, outputPer1M: 5 } }])
    const port = s.port

    // Роняем провайдера и валим breaker тремя ошибками probe.
    await s.stop()
    servers.splice(servers.indexOf(s), 1)
    for (let i = 0; i < 3; i++) await h.service.probeProvider("p")
    const brokenHealth = h.service.listProvidersPublic().find((p) => p.id === "p")?.health
    expect(brokenHealth).toBe("error")

    // Поднимаем мок на том же порту, ручной probe закрывает breaker.
    const revived = new FakeLLMServer()
    await revived.start(port)
    servers.push(revived)
    const probe = await h.service.probeProvider("p")
    expect(probe.health).toBe("ok")
    expect(h.service.listProvidersPublic().find((p) => p.id === "p")?.health).toBe("ok")
  })
})

describe("§9 отмена рвёт in-flight HTTP", () => {
  it("DELETE задачи прерывает запрос воркера, статус cancelled", async () => {
    const s = await hangingServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl }])
    const start = await h.service.callDelegate({ task: "cancel-me", async: true })
    await waitFor(() => h.service.getTask(start.task_id)?.status === "running")
    await waitFor(() => s.completionCount >= 1) // запрос долетел до сервера

    const ok = await h.service.cancelTask(start.task_id)
    expect(ok).toBe(true)
    await waitFor(() => h.service.getTask(start.task_id)?.status === "cancelled")
    // Сервер зафиксировал разрыв соединения клиентом.
    await waitFor(() => s.requests.some((r) => r.aborted))
    expect(s.requests.some((r) => r.aborted)).toBe(true)
  })
})

describe("§8 rpm-троттлинг", () => {
  it("rpm=1: второй запрос в том же окне откладывается (задача не завершается сразу)", async () => {
    const s = await okServer()
    // seed → без авто-probe, чтобы probe не съел единственный rpm-слот.
    const h = harness([{ id: "p", baseUrl: s.baseUrl, rpm: 1 }])

    // Первая задача укладывается в 1 запрос (сразу финальный отчёт) → занимает слот.
    const first = await h.service.callDelegate({ task: "first" })
    expect(first.status).toBe("done")
    expect(s.completionCount).toBe(1)

    // Вторая задача: её первый LLM-запрос упирается в окно rpm и ждёт.
    const second = await h.service.callDelegate({ task: "second", async: true })
    await waitFor(() => h.service.getTask(second.task_id)?.status === "running")
    await new Promise((r) => setTimeout(r, 400))
    // За 400мс окно (60с) не освободилось → задача всё ещё не завершилась.
    expect(h.service.getTask(second.task_id)?.status).toBe("running")
    expect(s.completionCount).toBe(1) // второй запрос ещё не выпущен
    // Отменяем, чтобы не ждать 60с.
    await h.service.cancelTask(second.task_id)
  })
})

/**
 * Окно «Пул задач делегирования» показывает то, что отдаёт store.list().
 * Повод: пул рос в памяти без границ (лимит 500 действовал только на файл),
 * поэтому список забивался однотипными прогонами и свежую задачу было не найти.
 */
describe("пул задач для UI: порядок и удержание", () => {
  /** Завершает задачу тем же путём, что и сервис: смена статуса + touch(). */
  function finish(store: DelegateTaskStore, id: string): void {
    const t = store.get(id)
    if (t) {
      t.status = "done"
      t.finishedAt = Date.now()
    }
    store.touch(id)
  }

  it("list() отдаёт свежие задачи первыми", () => {
    const store = new DelegateTaskStore()
    const first = store.create({ task: "старая" }, false)
    const second = store.create({ task: "новая" }, false)
    // createdAt в пределах одного тика может совпасть — разводим явно, иначе
    // тест проверял бы стабильность сортировки, а не сам порядок.
    const t1 = store.get(first.id)
    if (t1) t1.createdAt = Date.now() - 60_000

    const ids = store.list().map((t) => t.id)
    expect(ids[0]).toBe(second.id)
    expect(ids[1]).toBe(first.id)
  })

  it("завершённых остаётся не больше 20, лишние удаляются", () => {
    const store = new DelegateTaskStore()
    const created: string[] = []
    const base = Date.now()
    for (let i = 0; i < 26; i++) {
      const t = store.create({ task: `задача ${i}` }, false)
      const rec = store.get(t.id)
      if (rec) rec.createdAt = base + i // детерминированная «свежесть»
      created.push(t.id)
      finish(store, t.id)
    }

    const kept = store.list()
    expect(kept).toHaveLength(20)
    // Удалены именно САМЫЕ СТАРЫЕ: остаться должны последние 20 созданных.
    expect(kept.map((t) => t.id).sort()).toEqual(created.slice(6).sort())
    expect(store.get(created[0])).toBeUndefined()
  })

  it("активная задача не удаляется и не занимает лимит", () => {
    // Иначе выполняющаяся задача могла бы исчезнуть из окна прямо во время работы.
    const store = new DelegateTaskStore()
    const active = store.create({ task: "выполняется" }, false)
    const rec = store.get(active.id)
    if (rec) rec.status = "running"
    for (let i = 0; i < 25; i++) finish(store, store.create({ task: `f${i}` }, false).id)

    expect(store.get(active.id)?.status).toBe("running")
    expect(store.list()).toHaveLength(21) // 20 завершённых + активная сверх лимита
  })
})
