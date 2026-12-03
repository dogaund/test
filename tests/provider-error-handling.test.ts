/**
 * §A. Обработка ошибок провайдера: 429 backoff/ротация, 5xx failover, таймауты.
 *
 * Провайдеры сидятся в конфиг ДО старта сервиса (setupHarness(seed)), чтобы
 * авто-probe (§D.2.1) не подъедал заскриптованные ответы фейкового сервера.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

async function server(protocol: "openai" | "anthropic" = "openai"): Promise<FakeLLMServer> {
  const s = new FakeLLMServer(protocol)
  await s.start()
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

describe("§A.2.1 429 rate limit", () => {
  it("после 429 повторяет запрос и завершает задачу успешно", async () => {
    const s = await server()
    // Один ключ/модель → ротация пары невозможна, идём по ветке backoff.
    s.enqueue({ kind: "error", status: 429, retryAfterSec: 0 }, { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl }])

    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("done")
    expect(s.completionCount).toBe(2) // 429 + успешный повтор
  })

  it("после RETRY_429_MAX подряд 429 задача падает как quota_exhausted", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 429, retryAfterSec: 0 })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl }])

    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("failed")
    // Контракт изменён намеренно: раньше здесь ожидался provider_error, и
    // исчерпание лимита было неотличимо от поломки провайдера — заказчик не
    // знал, ждать сброса или чинить. Лимит не отпустил после ротации пар и
    // backoff'а, замены в пуле нет, то есть лечение исчерпано → отдельный код.
    expect(res.reason).toBe("quota_exhausted")
    expect(res.summary.toLowerCase()).toContain("лимиты исчерпаны")
  })
})

describe("§A.2.1 5xx failover между провайдерами", () => {
  it("после исчерпания 5xx-повторов переключается на другого провайдера", async () => {
    const bad = await server()
    const good = await server()
    bad.enqueue({ kind: "error", status: 500 }) // sticky 500
    good.enqueue({ kind: "text", text: finalReport("ок на резерве") })
    const h = harness([
      { id: "p-bad", baseUrl: bad.baseUrl },
      { id: "p-good", baseUrl: good.baseUrl },
    ])

    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("done")
    expect(res.provider).toBe("p-good")
    // Плохой провайдер получил ≥2 запроса (первый + один 5xx-повтор), затем failover.
    expect(bad.completionCount).toBeGreaterThanOrEqual(2)
  })

  it("явно запрошенный провайдер НЕ переключается (no silent failover)", async () => {
    const bad = await server()
    const good = await server()
    bad.enqueue({ kind: "error", status: 500 })
    good.enqueue({ kind: "text", text: finalReport("ок") })
    const h = harness([
      { id: "p-bad", baseUrl: bad.baseUrl },
      { id: "p-good", baseUrl: good.baseUrl },
    ])

    const res = await h.service.callDelegate({ task: "t", provider: "p-bad" })
    expect(res.status).toBe("failed")
    expect(res.provider).toBe("p-bad")
    expect(good.completionCount).toBe(0) // резерв не трогали (seed → без авто-probe)
  })
})

/**
 * Д39: 5xx/сетевой таймаут обязан СНАЧАЛА пробовать другой эндпоинт того же
 * провайдера (как это давно делает 429), и только потом уходить на другого
 * провайдера. Живой повод — NVIDIA: таймаут `minimax-m3` валил задачу целиком,
 * хотя рядом у того же провайдера стояли здоровые `nemotron` и `glm-5.2`, а
 * бюджет задачи израсходован не был.
 */
describe("Д39: на 5xx/таймауте сначала ротация эндпоинта внутри провайдера", () => {
  it("явно запрошенный провайдер доезжает на другой своей модели", async () => {
    const s = await server()
    // Первый ответ — 500, дальше успех. Провайдер один, но моделей две, поэтому
    // спасение возможно ТОЛЬКО через ротацию пары внутри провайдера.
    s.enqueue({ kind: "error", status: 500 }, { kind: "text", text: finalReport("ок на второй модели") })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl, models: ["m-slow", "m-fast"], freeTokens: true }])

    const res = await h.service.callDelegate({ task: "t", provider: "p1" })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("p1")
  })

  it("в журнал пишется смена пары, а не только повтор", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 503 }, { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl, models: ["m1", "m2"], freeTokens: true }])

    const res = await h.service.callDelegate({ task: "t", provider: "p1" })

    expect(res.status).toBe("done")
    // Смена эндпоинта должна быть зафиксирована в журнале свитчей — иначе
    // диагностика показывает «повтор» там, где реально сменилась модель. Смена
    // модели пишется как "model-switch" с исходной причиной в cause.
    const switches = h.service.getDelegateStats().switches.filter((sw) => sw.taskId === res.task_id)
    expect(switches.some((sw) => sw.cause === "failover-5xx" || sw.reason === "failover-5xx")).toBe(true)
  })

  it("единственная модель — поведение прежнее: повтор, затем провал", async () => {
    // Регрессия: ротации нет и быть не может, поэтому ветка повторов и честный
    // provider_error обязаны сохраниться (иначе Д39 маскировал бы реальный сбой).
    const s = await server()
    s.enqueue({ kind: "error", status: 500 }) // sticky
    const h = harness([{ id: "p1", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "t", provider: "p1" })

    expect(res.status).toBe("failed")
    expect(res.reason).toBe("provider_error")
    expect(s.completionCount).toBeGreaterThanOrEqual(2)
  })
})

describe("§A.2.3 таймауты", () => {
  it("зависший провайдер прерывается по task-timeout", async () => {
    const s = await server()
    s.enqueue({ kind: "hang" })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl, requestTimeoutMs: 60_000 }])

    const res = await h.service.callDelegate({ task: "t", budget: { timeoutMs: 400 } })
    expect(res.status).toBe("failed")
    expect(res.reason).toBe("timeout")
  })

  it("hardTimeoutMs фиксируется как 2× базового timeoutMs в effectiveBudget", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("быстро") })
    const h = harness([{ id: "p1", baseUrl: s.baseUrl }])

    const res = await h.service.callDelegate({ task: "t", budget: { timeoutMs: 5_000 } })
    expect(res.status).toBe("done")
    const task = h.service.getTask(res.task_id)
    expect(task?.effectiveBudget?.timeoutMs).toBe(5_000)
    expect(task?.effectiveBudget?.hardTimeoutMs).toBe(10_000)
  })
})

/**
 * Д37: модель, не умеющая tool calling, отвечает 400 на КАЖДЫЙ запрос воркера
 * (инструменты уходят всегда). Живой пример — Groq `allam-2-7b`: «Tool calling
 * is not supported». Такая модель обязана вылетать из ротации, а задача —
 * доезжать на соседней, а не падать provider_error по вине одной модели пула.
 */
describe("Д37: модель без tool calling исключается из ротации", () => {
  const NO_TOOLS_BODY = JSON.stringify({
    error: { message: "Tool calling is not supported for model allam-2-7b", type: "invalid_request_error" },
  })

  it("400 «tool calling is not supported» → задача доезжает на другой модели", async () => {
    const noTools = await server()
    const good = await server()
    noTools.enqueue({ kind: "error", status: 400, body: NO_TOOLS_BODY }) // sticky
    good.enqueue({ kind: "text", text: finalReport("ок на модели с инструментами") })
    const h = harness([
      { id: "p-notools", baseUrl: noTools.baseUrl, freeTokens: true },
      { id: "p-good", baseUrl: good.baseUrl, freeTokens: true },
    ])

    const res = await h.service.callDelegate({ task: "t" })

    // Главное: 400 от «безынструментальной» модели не убивает задачу целиком.
    expect(res.status).toBe("done")
    expect(good.completionCount).toBeGreaterThan(0)
  })

  it("единственная модель без tool calling → честный диагноз, а не «internal»", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 400, body: NO_TOOLS_BODY })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "t" })

    expect(res.status).toBe("failed")
    // Причина не маскируется под internal: пул исчерпан пригодными эндпоинтами.
    expect(["no_provider", "provider_error"]).toContain(res.reason)
    expect(res.reason).not.toBe("internal")
  })
})
