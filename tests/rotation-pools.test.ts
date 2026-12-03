/**
 * §D пулов ротации: интеграционные тесты pool-aware DelegateService через
 * harness — фильтр членства в selectProvider, стратегия из пула, task.poolId,
 * зеркалирование success/failure в poolRotator (живые статы), синхронизация
 * состава пулов при upsert/delete провайдера.
 *
 * Пулов ровно два и они системные (`default` — воркеры, `router` —
 * оркестраторы): оператор их настраивает через updatePool, но не создаёт и не
 * удаляет. Поэтому «свой» состав здесь задаётся патчем эндпоинтов, а не новым
 * пулом.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"
import { DEFAULT_POOL_ID } from "@/lib/mcp-hub/delegate/providers-config"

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

/** Сервер, сразу отдающий финальный отчёт (задача завершается в 1 запрос). */
async function okServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "text", text: finalReport("ok") })
  servers.push(s)
  return s
}

/** Сервер, стабильно отдающий 400 (невосстановимо → задача failed без ретраев). */
async function badServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "error", status: 400 })
  servers.push(s)
  return s
}

/** Эндпоинты каталога по провайдеру (для сборки endpoints пула). */
function endpointsOf(h: Harness, providerId: string) {
  return h.service
    .getEndpointCatalog()
    .filter((e) => e.providerId === providerId)
    .map((e) => ({ providerId: e.providerId, model: e.model, keyId: e.keyId }))
}

describe("§5 фильтр членства в selectProvider", () => {
  it("авто-выбор ограничен провайдером, эндпоинты которого в пуле задачи", async () => {
    const sa = await okServer()
    const sb = await okServer()
    const seed: ProviderOpts[] = [
      { id: "a", baseUrl: sa.baseUrl },
      { id: "b", baseUrl: sb.baseUrl },
    ]
    const h = harness(seed)

    // Пул воркеров сужаем до эндпоинтов провайдера "b".
    const patched = h.service.updatePool(DEFAULT_POOL_ID, { endpoints: endpointsOf(h, "b") })
    expect(patched.ok).toBe(true)

    // Задача без явного провайдера → обязана уйти на "b": "a" не в пуле.
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("done")
    const task = h.service.getTask(res.task_id)!
    expect(task.poolId).toBe(DEFAULT_POOL_ID)
    expect(task.provider).toBe("b")
  })
})

describe("§5 стратегия пула применяется к выбору эндпоинта", () => {
  it("round-robin пула чередует модели одного провайдера между задачами", async () => {
    const s = await okServer()
    const seed: ProviderOpts[] = [{ id: "a", baseUrl: s.baseUrl, models: ["m1", "m2"] }]
    const h = harness(seed)

    // Строгий round-robin по обоим эндпоинтам (a/m1, a/m2).
    const patched = h.service.updatePool(DEFAULT_POOL_ID, {
      strategy: "round-robin",
      sticky: false,
      endpoints: endpointsOf(h, "a"),
    })
    expect(patched.ok).toBe(true)

    const models = new Set<string>()
    for (let i = 0; i < 6; i++) {
      const res = await h.service.callDelegate({ task: `t${i}` })
      expect(res.status).toBe("done")
      const m = h.service.getTask(res.task_id)!.model
      if (m) models.add(m)
    }
    // Round-robin по пулу перебирает эндпоинты, а не залипает на одном:
    // задействованы обе объявленные модели (плюс первичная из нормализации).
    expect(models.has("m1")).toBe(true)
    expect(models.has("m2")).toBe(true)
  })
})

describe("§6 зеркалирование результатов в poolRotator (живые статы)", () => {
  it("успешная задача инкрементит tasksDone эндпоинта в статах пула", async () => {
    const s = await okServer()
    const h = harness([{ id: "a", baseUrl: s.baseUrl }])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("done")

    const def = h.service.listPoolsPublic().find((p) => p.isDefault)!
    const stat = def.endpointStats.find((e) => e.providerId === "a")!
    expect(stat.tasksDone).toBeGreaterThanOrEqual(1)
    expect(stat.trafficShare).toBeGreaterThan(0)
  })

  it("проваленная задача инкрементит tasksFailed эндпоинта", async () => {
    const s = await badServer()
    const h = harness([{ id: "a", baseUrl: s.baseUrl }])
    const res = await h.service.callDelegate({ task: "t" })
    expect(res.status).toBe("failed")

    const def = h.service.listPoolsPublic().find((p) => p.isDefault)!
    const stat = def.endpointStats.find((e) => e.providerId === "a")!
    expect(stat.tasksFailed).toBeGreaterThanOrEqual(1)
  })
})

describe("§5.9 синхронизация пулов при изменении реестра провайдеров", () => {
  it("upsert нового провайдера добавляет его эндпоинты в пул воркеров", async () => {
    const s = await okServer()
    const h = harness([{ id: "a", baseUrl: s.baseUrl }])

    // Новый провайдер "b" (тот же fake-сервер) появляется в реестре.
    const up = h.service.upsertProvider(providerRaw({ id: "b", baseUrl: s.baseUrl }))
    expect(up.ok).toBe(true)

    const def = h.service.listPools().find((p) => p.id === DEFAULT_POOL_ID)!
    expect(def.endpoints.some((e) => e.providerId === "b")).toBe(true)
  })

  it("исключённый из пула эндпоинт не возвращается при upsert другого провайдера", async () => {
    const s = await okServer()
    const h = harness([
      { id: "a", baseUrl: s.baseUrl },
      { id: "b", baseUrl: s.baseUrl },
    ])
    // Оператор явно оставил в пуле только "a" → "b" помечен исключённым.
    expect(h.service.updatePool(DEFAULT_POOL_ID, { endpoints: endpointsOf(h, "a") }).ok).toBe(true)

    // Появление третьего провайдера не должно «лечить» исключение "b":
    // иначе ручная настройка пула сбрасывалась бы любой правкой реестра.
    expect(h.service.upsertProvider(providerRaw({ id: "c", baseUrl: s.baseUrl })).ok).toBe(true)

    const def = h.service.listPools().find((p) => p.id === DEFAULT_POOL_ID)!
    expect(def.endpoints.some((e) => e.providerId === "b")).toBe(false)
    expect(def.endpoints.some((e) => e.providerId === "c")).toBe(true)
  })

  it("delete провайдера вычищает его эндпоинты из всех пулов", async () => {
    const s = await okServer()
    const h = harness([
      { id: "a", baseUrl: s.baseUrl },
      { id: "b", baseUrl: s.baseUrl },
    ])

    const ok = h.service.deleteProvider("a")
    expect(ok).toBe(true)

    for (const p of h.service.listPools()) {
      expect(p.endpoints.some((e) => e.providerId === "a")).toBe(false)
    }
  })
})

describe("§5 состав пулов", () => {
  it("четыре системных пула: воркеры, роутер, VISION и SUMMARY", () => {
    const h = harness([])
    const ids = h.service.listPools().map((p) => p.id)
    expect(ids).toContain(DEFAULT_POOL_ID)
    expect(ids).toContain("router")
    expect(ids).toContain("vision")
    expect(ids).toContain("summary")
    expect(ids).toHaveLength(4)

    const roles = new Map(h.service.listPools().map((p) => [p.id, p.role]))
    expect(roles.get(DEFAULT_POOL_ID)).toBe("workers")
    expect(roles.get("router")).toBe("router")
    expect(roles.get("vision")).toBe("vision")
    expect(roles.get("summary")).toBe("summary")
  })

  it("роль пула патчем не меняется: воркеры не могут стать роутером", () => {
    const h = harness([])
    const res = h.service.updatePool(DEFAULT_POOL_ID, { role: "router" })
    expect(res.ok).toBe(true)
    expect(h.service.listPools().find((p) => p.id === DEFAULT_POOL_ID)!.role).toBe("workers")
  })
})
