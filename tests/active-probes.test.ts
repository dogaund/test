/**
 * Сценарные тесты планировщика активных проб на уровне сервиса (§пробы 4.1–4.4).
 *
 * Уровнем ниже (ротатор) уже покрыты последствия пробы: EWMA скорости, учёт
 * токенов, квотное удержание. Здесь проверяется САМ планировщик —
 * `runActiveProbes()` через тест-хук `runActiveProbesForTest()`:
 *  - кого он вообще имеет право пробовать (§4.2: только эндпоинты пулов,
 *    включённые провайдеры, включённые пробы);
 *  - когда он обязан молчать (свежий рабочий замер, занятый провайдер,
 *    квотное удержание, открытый breaker);
 *  - как адаптируется интервал (§4.3: стабильный TPS → ×2 до потолка,
 *    отклонение выше stabilityPct → сброс к базовому);
 *  - что проба не дублируется параллельными тиками и её токены попадают в
 *    окно квоты (§4.4).
 *
 * Время двигаем сдвигом `Date.now` (реальные таймеры и HTTP остаются живыми) —
 * планировщик считает сроки только по Date.now, поэтому этого достаточно, а
 * fake timers сломали бы fetch к локальному fake-серверу.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"
import type { EndpointStatsPublic } from "@/lib/mcp-hub/delegate/types"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

/** Сдвиг мокнутого Date.now относительно реального времени, мс. */
let clockOffset = 0
const realNow = Date.now.bind(Date)

beforeEach(() => {
  clockOffset = 0
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset)
})

afterEach(async () => {
  // Сначала снимаем моки (dispose и остановка серверов должны видеть реальное время).
  vi.restoreAllMocks()
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

/** Перематывает «часы» планировщика вперёд, не трогая реальные таймеры. */
function advance(ms: number): void {
  clockOffset += ms
}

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

/**
 * Сервер для проб: SSE-стрим (иначе genMs = null и TPS пробы не измерить) с
 * коротким «залипающим» ответом — сколько бы проб ни пришло, все успешны.
 */
async function probeServer(): Promise<FakeLLMServer> {
  const s = await server()
  s.enableStreaming(10, 4)
  s.enqueue({ kind: "text", text: "Привет! Это короткий пробный ответ.", outputTokens: 12 })
  return s
}

/** Провайдер с базовым интервалом проб 1 минута (минимум, разрешённый нормализацией). */
function probed(id: string, baseUrl: string, extra: Partial<ProviderOpts> = {}): ProviderOpts {
  return { id, baseUrl, probes: { enabled: true, intervalMinutes: 1 }, ...extra }
}

/** Публичная статистика эндпоинта дефолт-пула. */
function stat(h: Harness, providerId: string, model = "fake-model"): EndpointStatsPublic {
  const def = h.service.listPoolsPublic().find((p) => p.isDefault)!
  return def.endpointStats.find((e) => e.providerId === providerId && e.model === model)!
}

/** Через сколько миллисекунд запланирована следующая проба эндпоинта. */
function nextProbeIn(h: Harness, providerId: string, model = "fake-model"): number {
  return stat(h, providerId, model).nextProbeAt - Date.now()
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = realNow() + timeoutMs
  while (realNow() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

/** Базовый интервал проб провайдера с intervalMinutes = 1. */
const BASE_MS = 60_000
/** Потолок адаптации (глобальный ProbeSettings.maxIntervalMs по умолчанию). */
const CEIL_MS = 15 * 60_000

describe("§4.1 тик планировщика: проба и планирование следующей", () => {
  it("первый тик пробует эндпоинт пула и планирует следующую пробу через базовый интервал", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])

    await h.service.runActiveProbesForTest()

    // Проба ушла реальным HTTP-запросом и дала «холодный» замер скорости.
    expect(s.completionCount).toBe(1)
    const st = stat(h, "p")
    expect(st.health).toBe("ok")
    expect(st.avgTps).toBeGreaterThan(0)
    // Первый замер нестабилен по определению (сравнивать не с чем) → базовый интервал.
    expect(nextProbeIn(h, "p")).toBeGreaterThan(BASE_MS - 3_000)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(BASE_MS)
  })

  it("повторный тик до наступления срока не отправляет запрос, после срока — отправляет", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])

    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)

    // Срок не пришёл — планировщик молчит (в том числе на «частых» тиках).
    advance(BASE_MS / 2)
    await h.service.runActiveProbesForTest()
    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)

    // Интервал истёк → вторая проба.
    advance(BASE_MS / 2 + 1_000)
    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(2)
  })
})

describe("§4.2 область действия: кого пробовать нельзя", () => {
  it("провайдер с выключенными пробами не пробуется и не имеет плана", async () => {
    const s = await probeServer()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, probes: { enabled: false, intervalMinutes: 1 } }])

    await h.service.runActiveProbesForTest()

    expect(s.completionCount).toBe(0)
    // Плана нет → UI не показывает «проба через N» для такого эндпоинта.
    expect(stat(h, "p").nextProbeAt).toBe(0)
  })

  it("выключенный провайдер не пробуется, включённый — пробуется", async () => {
    const off = await probeServer()
    const on = await probeServer()
    const h = harness([probed("off", off.baseUrl, { enabled: false }), probed("on", on.baseUrl)])

    await h.service.runActiveProbesForTest()

    expect(off.completionCount).toBe(0)
    expect(on.completionCount).toBe(1)
  })

  it("исключённый из пула эндпоинт не пробуется", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl, { models: ["fake-model", "m2"] })])

    // Оставляем в дефолт-пуле только fake-model: m2 уходит в excludedEndpoints.
    const def = h.service.listPools().find((p) => p.isDefault)!
    const upd = h.service.updatePool(def.id, {
      endpoints: [{ providerId: "p", model: "fake-model", keyId: "local" }],
    })
    expect(upd.ok).toBe(true)

    await h.service.runActiveProbesForTest()

    // Проба ушла только по эндпоинту, оставшемуся в пуле.
    expect(s.requests.map((r) => r.body?.model)).toEqual(["fake-model"])
  })

  it("Д25: эндпоинты выключенного пула не пробуются", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl, { models: ["fake-model", "m2"] })])

    // Проверяем на пуле ROUTER: m2 убираем из воркеров и оставляем только в
    // ROUTER, который выключаем. Так выключенным оказывается ровно один пул, и
    // видно, что пробы прекратились именно по нему, а не по всей системе.
    const def = h.service.listPools().find((x) => x.isDefault)!
    expect(h.service.updatePool(def.id, { endpoints: [{ providerId: "p", model: "fake-model", keyId: "local" }] }).ok).toBe(
      true,
    )
    expect(
      h.service.updatePool("router", {
        enabled: false,
        endpoints: [{ providerId: "p", model: "m2", keyId: "local" }],
      }).ok,
    ).toBe(true)

    await h.service.runActiveProbesForTest()

    // Задачи на выключенном пуле не исполняются (resolvePool подменяет его
    // дефолтным), значит фоновый замер m2 никому не нужен — тратить на него
    // дневной лимит нельзя. Проба ушла только по эндпоинту активного пула.
    expect(s.requests.map((r) => r.body?.model)).toEqual(["fake-model"])
  })

  it("свежий рабочий замер отменяет пробу и сдвигает её срок", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("ok") })
    const h = harness([probed("p", s.baseUrl)])

    const res = await h.service.callDelegate({ task: "рабочая задача" })
    expect(res.status).toBe("done")
    const afterTask = s.completionCount

    await h.service.runActiveProbesForTest()

    // Рабочий замер свежее любого пробного — HTTP-запрос не тратим.
    expect(s.completionCount).toBe(afterTask)
    expect(nextProbeIn(h, "p")).toBeGreaterThan(BASE_MS - 3_000)
  })

  it("занятый реальной задачей провайдер не пробуется", async () => {
    const s = await server()
    // Задача уходит в запрос и «висит»: провайдер остаётся inFlight > 0.
    s.enqueue({ kind: "hang" })
    const h = harness([probed("p", s.baseUrl)])

    const res = await h.service.callDelegate({ task: "висящая задача", async: true })
    await waitFor(() => s.completionCount === 1)

    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)

    await h.service.cancelTask(res.task_id)
  })

  it("keeps the real security rejection and diagnostic ID instead of calling it a missing key", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 405, body: JSON.stringify({ code: 3012, msg: "request has been blocked due to unusual activity" }) })
    const h = harness([{ ...probed("p", s.baseUrl), protocol: "anthropic" }])
    const result = await h.service.probeProvider("p")
    expect(result.health).toBe("error")
    expect(result.detail).toContain("HTTP 405")
    expect(result.detail).toContain("3012")
    expect(result.detail).toContain("Диагностика:")
    expect(result.detail).toContain("проверкой безопасности")
    expect(s.completionCount).toBe(1)
  })

  it("квотный 429 в пробе останавливает пробы до сброса окна и пишет событие quota/probe", async () => {
    const s = await server()
    // Залипающий квотный 429: текст с «daily quota» классифицируется как квота,
    // а не как минутный rate-limit.
    s.enqueue({
      kind: "error",
      status: 429,
      body: JSON.stringify({ error: { message: "Rate limit reached: daily quota exceeded for this key" } }),
    })
    const h = harness([probed("p", s.baseUrl)])
    const events: Array<{ kind: string; reason?: string }> = []
    vi.spyOn(h.service.getPersistence(), "recordEvent").mockImplementation((ev) => {
      events.push(ev as { kind: string; reason?: string })
    })

    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)

    const st = stat(h, "p")
    expect(st.quota.quotaHits).toBeGreaterThanOrEqual(1)
    expect(st.quota.quotaHeldUntil).toBeGreaterThan(Date.now())
    // Проба переносится ровно на момент сброса окна — раньше стучаться бессмысленно.
    expect(st.nextProbeAt).toBe(st.quota.quotaHeldUntil)
    expect(events.some((e) => e.kind === "quota" && e.reason === "probe")).toBe(true)

    // Пока удержание держится, пробы не уходят даже после истечения базового интервала.
    advance(BASE_MS + 1_000)
    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)
  })

  it("открытый breaker эндпоинта откладывает пробу до half-open", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    // Открываем breaker эндпоинта рабочим провалом (429 минутного вида).
    const rot = (h.service as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { poolRotator: { recordFailure: (...args: unknown[]) => unknown } }).poolRotator
    rot.recordFailure("p", "fake-model", "local", "rate-limited", "HTTP 429: slow down")

    await h.service.runActiveProbesForTest()

    expect(s.completionCount).toBe(0)
    const st = stat(h, "p")
    expect(st.breakerOpenUntil).toBeGreaterThan(Date.now())
    expect(st.nextProbeAt).toBe(st.breakerOpenUntil)
  })
})

describe("§4.3 адаптивный интервал пробы", () => {
  /** Подменяет пробу детерминированным TPS: планировщик тестируем без сетевого шума. */
  function stubTps(h: Harness, series: number[]): void {
    const queue = [...series]
    vi.spyOn(h.service, "probeProvider").mockImplementation(async () => ({
      health: "ok" as const,
      model: "fake-model",
      keyId: "local",
      tps: queue.length > 1 ? (queue.shift() as number) : queue[0],
    }))
  }

  it("стабильный TPS удваивает интервал, отклонение выше stabilityPct возвращает к базовому", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    // 10 → 10.5 (отклонение 5% ≤ 25% — стабильно) → 40 (отклонение 281% — сброс).
    stubTps(h, [10, 10.5, 40])

    await h.service.runActiveProbesForTest()
    expect(nextProbeIn(h, "p")).toBeGreaterThan(BASE_MS - 3_000)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(BASE_MS)

    advance(BASE_MS + 1_000)
    await h.service.runActiveProbesForTest()
    // Скорость подтвердилась — щупаем вдвое реже.
    expect(nextProbeIn(h, "p")).toBeGreaterThan(2 * BASE_MS - 3_000)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(2 * BASE_MS)

    advance(2 * BASE_MS + 1_000)
    await h.service.runActiveProbesForTest()
    // Скорость «поехала» — возвращаемся к базовому интервалу наблюдения.
    expect(nextProbeIn(h, "p")).toBeGreaterThan(BASE_MS - 3_000)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(BASE_MS)
  })

  it("удвоение зажато потолком maxIntervalMs", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    stubTps(h, [20])

    // Первая проба задаёт базу, дальше каждая стабильная удваивает: 1→2→4→8→15 (потолок).
    for (let i = 0; i < 8; i++) {
      await h.service.runActiveProbesForTest()
      const planned = nextProbeIn(h, "p")
      expect(planned).toBeLessThanOrEqual(CEIL_MS)
      advance(CEIL_MS + 1_000)
    }
    await h.service.runActiveProbesForTest()
    expect(nextProbeIn(h, "p")).toBeGreaterThan(CEIL_MS - 3_000)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(CEIL_MS)
  })
})

describe("§4.4 цена пробы и отсутствие дублей", () => {
  it("токены пробы попадают в окно квоты эндпоинта", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])

    await h.service.runActiveProbesForTest()

    const q = stat(h, "p").quota
    expect(q.probeTokens).toBeGreaterThan(0)
    expect(q.windowTokens).toBeGreaterThanOrEqual(q.probeTokens)
  })

  it("параллельные тики не дублируют пробу одного эндпоинта", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])

    await Promise.all([h.service.runActiveProbesForTest(), h.service.runActiveProbesForTest()])

    // Слот следующей пробы резервируется до await — второй тик видит срок в будущем.
    expect(s.completionCount).toBe(1)
  })

  it("медленная проба не даёт наложиться второму тику (re-entrancy guard)", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    let concurrent = 0
    let maxConcurrent = 0
    vi.spyOn(h.service, "probeProvider").mockImplementation(async () => {
      maxConcurrent = Math.max(maxConcurrent, ++concurrent)
      await new Promise((r) => setTimeout(r, 60))
      concurrent--
      return { health: "ok" as const, model: "fake-model", keyId: "local", tps: 10 }
    })

    // Тик «висит» в пробе, пока рядом стучатся ещё три тика планировщика.
    await Promise.all([
      h.service.runActiveProbesForTest(),
      h.service.runActiveProbesForTest(),
      h.service.runActiveProbesForTest(),
      h.service.runActiveProbesForTest(),
    ])

    expect(maxConcurrent).toBe(1)
  })
})

describe("стабильность планировщика", () => {
  it("dispose() останавливает таймер проб (иначе HMR плодит фоновые пробы)", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    const internals = h.service as unknown /* contract-cast: частичный стенд «internals»: заполнены только поля, нужные сценарию */ as { activeProbeTimer: NodeJS.Timeout | null }

    expect(internals.activeProbeTimer).not.toBeNull()
    h.service.dispose()
    expect(internals.activeProbeTimer).toBeNull()
  })

  it("исчезновение эндпоинта из плана во время пробы не роняет тик", async () => {
    const s = await probeServer()
    const h = harness([probed("a", s.baseUrl), probed("b", s.baseUrl)])
    const internals = h.service as unknown /* contract-cast: частичный стенд «internals»: заполнены только поля, нужные сценарию */ as { probePlan: Map<string, unknown> }

    // Пока первая проба в await, эндпоинты выбывают из плана (CRUD пулов /
    // hot-reload конфига). Раньше следующая итерация обращалась к
    // `probePlan.get(...)!` вне try и валила весь тик планировщика.
    vi.spyOn(h.service, "probeProvider").mockImplementation(async () => {
      internals.probePlan.clear()
      return { health: "ok" as const, model: "fake-model", keyId: "local", tps: 10 }
    })

    await expect(h.service.runActiveProbesForTest()).resolves.toBeUndefined()
  })

  it("падение самой пробы не срывает тик и не мешает следующему", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])
    const spy = vi.spyOn(h.service, "probeProvider").mockRejectedValue(new Error("сеть отвалилась"))

    await expect(h.service.runActiveProbesForTest()).resolves.toBeUndefined()
    expect(spy).toHaveBeenCalledTimes(1)

    // Счётчик параллелизма отпущен в finally — следующий тик снова пробует.
    spy.mockRestore()
    advance(BASE_MS + 1_000)
    await h.service.runActiveProbesForTest()
    expect(s.completionCount).toBe(1)
  })

  it("после dispose() новые пробы не стартуют", async () => {
    const s = await probeServer()
    const h = harness([probed("p", s.baseUrl)])

    h.service.dispose()
    await h.service.runActiveProbesForTest()

    expect(s.completionCount).toBe(0)
  })

  it("dispose() посреди тика обрывает остаток очереди проб", async () => {
    const s = await probeServer()
    const h = harness([probed("a", s.baseUrl), probed("b", s.baseUrl), probed("c", s.baseUrl)])
    let calls = 0
    vi.spyOn(h.service, "probeProvider").mockImplementation(async () => {
      calls++
      // Первая же проба «застаёт» утилизацию сервиса (HMR / graceful shutdown).
      h.service.dispose()
      return { health: "ok" as const, model: "fake-model", keyId: "local", tps: 10 }
    })

    await h.service.runActiveProbesForTest()

    expect(calls).toBe(1)
  })
})

describe("Д23 расход лимитов фоновыми пробами", () => {
  /**
   * Тратит `n` ЗАВЕРШЁННЫХ запросов эндпоинта, как рабочая задача: учёт расхода
   * идёт через noteRequestStart, а парный noteRequestEnd обязателен — иначе слоты
   * in-flight «залипнут» и предиктивная проверка исключит эндпоинт по резерву,
   * а не по реальному расходу (то есть тест проверял бы не то, что нужно).
   */
  function spendRequests(h: Harness, providerId: string, n: number, model = "fake-model"): void {
    const rot = h.service.getRotatorForTest()
    for (let i = 0; i < n; i++) {
      rot.noteRequestStart(providerId, model, "local")
      rot.noteRequestEnd(providerId, model, "local")
    }
  }

  it("не тратит запрос на пробу, когда объявленный rpd уже исчерпан", async () => {
    const s = await probeServer()
    // rpd = 2: объявленный лимит засевает профиль пары, поэтому предиктивный блок
    // работает ещё до первого 429 от провайдера.
    const h = harness([
      probed("p", s.baseUrl, { models: [{ id: "fake-model", declaredLimits: { rpd: 2 } }] }),
    ])
    spendRequests(h, "p", 2)

    await h.service.runActiveProbesForTest()

    // Ключевое: 429 не заработан, потому что 3-й запрос вообще не ушёл. Раньше
    // планировщик смотрел только на реактивные quotaHeldUntil/breakerOpenUntil,
    // и проба сама перебирала известный заранее дневной лимит.
    expect(s.completionCount).toBe(0)
    const st = stat(h, "p")
    expect(st.quota.quotaHits).toBe(0)
    // И главное: ни одно из реактивных полей, на которые смотрел старый
    // планировщик, не выставлено — то есть остановил пробу именно предиктивный
    // блок по объявленному лимиту, а не последствия уже полученного отказа.
    expect(st.quota.quotaHeldUntil).toBe(0)
    expect(st.breakerOpenUntil).toBe(0)
    // Перепроверка запланирована, а не отложена навсегда: интервал провайдера
    // (1 мин) меньше 5-минутного потолка перепроверки, поэтому берётся он.
    expect(nextProbeIn(h, "p")).toBeGreaterThan(0)
    expect(nextProbeIn(h, "p")).toBeLessThanOrEqual(BASE_MS)
  })

  it("пробует, пока в объявленном rpd остаётся запас", async () => {
    const s = await probeServer()
    const h = harness([
      probed("p", s.baseUrl, { models: [{ id: "fake-model", declaredLimits: { rpd: 5 } }] }),
    ])
    spendRequests(h, "p", 2)

    await h.service.runActiveProbesForTest()

    // Запас есть (3 из 5) — гейт не должен глушить пробы вообще.
    expect(s.completionCount).toBe(1)
    expect(stat(h, "p").health).toBe("ok")
  })
})

describe("Д30/Д31: пробы не голодают из-за резерва по maxOutputTokens и разноса", () => {
  it("модель с большим бюджетом вывода при узком tpm всё равно пробуется", async () => {
    // Живой дефект: maxOutputTokens=32768 против tpm=12000 давал предиктивный блок
    // `0 + 32769 > 12000` на ПУСТОМ окне. Он не снимается временем, поэтому проба
    // не проходила никогда — модель простояла без замера 7.6 суток.
    const s = await probeServer()
    const h = harness([
      probed("p", s.baseUrl, {
        maxOutputTokens: 32_768,
        models: [{ id: "fake-model", declaredLimits: { tpm: 12_000 } }],
      }),
    ])

    await h.service.runActiveProbesForTest()

    expect(s.completionCount).toBe(1)
    expect(stat(h, "p").avgTps).toBeGreaterThan(0)
  })

  it("хвост списка эндпоинтов не голодает: все пробуются в пределах минуты после старта", async () => {
    // План проб живёт в памяти, поэтому каждый рестарт (в т.ч. hot-reload при
    // правке конфига) заново раздавал смещения. Растянутые на весь час, они
    // означали, что поздние эндпоинты не доживают до пробы, если конфиг правят
    // чаще раза в час. Разнос обязан укладываться в короткое окно.
    const s = await probeServer()
    const h = harness([
      probed("p1", s.baseUrl),
      probed("p2", s.baseUrl),
      probed("p3", s.baseUrl),
      probed("p4", s.baseUrl),
      probed("p5", s.baseUrl),
    ])

    // Минута с запасом на разнос: за это время обязаны опробоваться ВСЕ.
    for (let i = 0; i < 8; i++) {
      await h.service.runActiveProbesForTest()
      advance(10_000)
    }

    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      expect(stat(h, id).avgTps, `${id} должен быть опробован`).toBeGreaterThan(0)
    }
  })
})
