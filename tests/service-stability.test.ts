/**
 * Регрессии стабильности сервиса делегата: то, что не ломает один запрос, но
 * копится/валит процесс в долгоживущем хабе.
 *
 *  - С1: служебные Map, привязанные к задаче (`pendingSwitch`, `reassigning`),
 *    обязаны освобождаться в finish(). Их потребитель — выбор следующего
 *    эндпоинта; у задачи, упавшей раньше выбора (no_provider), потребителя не
 *    будет никогда, и записи оставались в памяти навсегда.
 *  - С2: окно RPM привязано к паре «провайдер × модель» (Д34) и должно умирать
 *    вместе с провайдером, иначе новый провайдер под прежним id наследует чужие
 *    метки времени и тормозится минутным пейсером «за предшественника». Ключ
 *    именно per-model: провайдеры лимитируют каждую модель отдельно, и общее
 *    окно заставляло модели делить один лимит.
 *  - С3: fire-and-forget запуск планировщика не имеет права превращать сбой в
 *    unhandled rejection (Node гасит на нём процесс целиком).
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function okServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  s.enqueue({ kind: "text", text: finalReport("ok") })
  return s
}

async function waitFor(cond: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

/** Доступ к приватным Map сервиса: тест следит именно за отсутствием роста. */
function internals(h: Harness): {
  pendingSwitch: Map<string, unknown>
  reassigning: Set<string>
  rpmWindows: Map<string, number[]>
} {
  return h.service as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as {
    pendingSwitch: Map<string, unknown>
    reassigning: Set<string>
    rpmWindows: Map<string, number[]>
  }
}

describe("С1: служебные записи задачи освобождаются на finish()", () => {
  it("задача, упавшая без нового эндпоинта, не оставляет записей pendingSwitch/reassigning", async () => {
    // Провайдер «висит» в запросе, поэтому задача успевает стать running и
    // попасть под переназначение при удалении провайдера.
    const s = new FakeLLMServer()
    await s.start()
    servers.push(s)
    s.enqueue({ kind: "hang" })
    const h = harness([{ id: "p", baseUrl: s.baseUrl }])
    const priv = internals(h)

    const res = await h.service.callDelegate({ task: "задача под удаление", async: true })
    await waitFor(() => s.completionCount === 1)

    // Единственный провайдер исчезает: reassignTasksFrom ставит pendingSwitch и
    // прерывает задачу, а на пробуждении кандидата уже нет → no_provider.
    // Нового эндпоинта не будет никогда, значит отложенную причину свитча
    // никто не потребит — освободить её обязан finish().
    expect(h.service.deleteProvider("p")).toBe(true)
    await waitFor(() => h.service.getTask(res.task_id)?.status === "failed")

    expect(h.service.getTask(res.task_id)?.reason).toBe("no_provider")
    expect(priv.pendingSwitch.has(res.task_id)).toBe(false)
    expect(priv.reassigning.has(res.task_id)).toBe(false)
  })

  it("успешная задача тоже не оставляет за собой служебных записей", async () => {
    const s = await okServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl }])
    const priv = internals(h)

    const res = await h.service.callDelegate({ task: "обычная задача" })
    expect(res.status).toBe("done")

    expect(priv.pendingSwitch.size).toBe(0)
    expect(priv.reassigning.size).toBe(0)
  })
})

describe("С2: окно RPM умирает вместе с провайдером", () => {
  /**
   * Д34: ключ окна стал составным («провайдер::модель»), поэтому проверяем
   * наличие окон провайдера по префиксу, а не точным `has(id)`.
   */
  function windowKeysOf(priv: { rpmWindows: Map<string, number[]> }, providerId: string): string[] {
    return [...priv.rpmWindows.keys()].filter((k) => k === providerId || k.startsWith(`${providerId}::`))
  }

  it("удаление провайдера чистит его окно RPM", async () => {
    const s = await okServer()
    // Окно ведётся только при заданном limits.rpm (иначе троттлинг выключен).
    const h = harness([{ id: "p", baseUrl: s.baseUrl, rpm: 10 }])
    const priv = internals(h)

    await h.service.callDelegate({ task: "разогрев окна rpm" })
    expect(windowKeysOf(priv, "p")).not.toHaveLength(0)

    expect(h.service.deleteProvider("p")).toBe(true)
    // Составной ключ обязан вычищаться целиком: иначе провайдер, созданный позже
    // под тем же id, унаследует чужие метки и будет тормозиться «за предшественника».
    expect(windowKeysOf(priv, "p")).toHaveLength(0)
  })

  it("переименование провайдера чистит окно прежнего id", async () => {
    const s = await okServer()
    const h = harness([{ id: "old", baseUrl: s.baseUrl, rpm: 10 }])
    const priv = internals(h)

    await h.service.callDelegate({ task: "разогрев окна rpm" })
    expect(windowKeysOf(priv, "old")).not.toHaveLength(0)

    const r = h.service.renameProvider("old", "new")
    expect(r.ok).toBe(true)
    expect(windowKeysOf(priv, "old")).toHaveLength(0)
  })

  it("Д34: у каждой модели своё окно — модели не делят лимит провайдера", async () => {
    // Дефект: окно ключевалось по провайдеру, и все модели делили один лимит.
    // На Groq это значило 30 запросов в минуту на пять моделей суммарно вместо
    // 30 на каждую (провайдер лимитирует per-model: rpd там 1000/250/7000).
    const s = await okServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, rpm: 10, models: ["m1", "m2"] }])
    const priv = internals(h)
    const svc = h.service as unknown /* contract-cast: частичный стенд «svc»: заполнены только поля, нужные сценарию */ as {
      acquireRpm: (view: { id: string; model: string; limits: { rpm: number } }) => Promise<void>
    }

    await svc.acquireRpm({ id: "p", model: "m1", limits: { rpm: 10 } })
    await svc.acquireRpm({ id: "p", model: "m2", limits: { rpm: 10 } })

    // Две модели — два независимых окна, в каждом ровно свой запрос.
    expect(priv.rpmWindows.get("p::m1")).toHaveLength(1)
    expect(priv.rpmWindows.get("p::m2")).toHaveLength(1)
  })
})

describe("С3: сбой планировщика не уносит процесс", () => {
  it("падение schedule() логируется, а не всплывает unhandled rejection", async () => {
    const s = await okServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl }])
    const svc = h.service as unknown /* contract-cast: частичный стенд «svc»: заполнены только поля, нужные сценарию */ as { schedule: () => Promise<void>; scheduleSoon: () => void }
    const errors: string[] = []
    // logger.error возвращает id записи (number) — мок обязан сохранить сигнатуру.
    vi.spyOn(h.host.logger, "error").mockImplementation((m: string) => errors.push(m))
    vi.spyOn(svc, "schedule").mockRejectedValue(new Error("планировщик сломался"))

    // Синхронный вызов не должен выбрасывать; отказ гасится в catch и логируется.
    expect(() => svc.scheduleSoon()).not.toThrow()
    await new Promise((r) => setTimeout(r, 10))

    expect(errors.some((m) => m.includes("планировщик пула упал"))).toBe(true)
  })
})
