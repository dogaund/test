/**
 * Аудит устойчивости: «не отвалиться посреди работы, не остановиться пока жив
 * хоть один API, и при этом правильно расходовать лимиты».
 *
 * Здесь проверяются именно те свойства, которые нельзя увидеть на одном удачном
 * запросе — они проявляются только на отказах, на границах квот и на рестартах.
 *
 *  - B1: квотный 429, устоявший против внутрипровайдерной ротации и backoff'а,
 *    обязан приводить к смене ПРОВАЙДЕРА, а не к падению задачи. До фикса
 *    кросс-провайдерный переход был реализован только для 5xx: провайдер выбирал
 *    дневную квоту — задача умирала при живом соседе в том же пуле.
 *  - B2: провайдер, у которого ВСЕ эндпоинты под удержанием, обязан уступать
 *    полностью свободному. Раньше сортировка кандидатов этого не учитывала:
 *    победитель по цене/скорости возвращался наверх, select() внутри него отдавал
 *    null — и задача уходила в ожидание при живом провайдере.
 *  - C1: скользящий ЧАС запросов (`rph`) обязан переживать рестарт процесса.
 *    Раньше окно объявлялось транзиентным вместе с минутным: после рестарта (в
 *    dev — на каждом HMR) часовой лимит считался полностью свободным, и хаб
 *    перерасходовал часовую квоту.
 *  - C2: восстановление часового окна обязано отсекать метки старше часа — иначе
 *    простой хаба дольше часа блокировал бы эндпоинт по расходу, которого в
 *    текущем окне уже нет.
 *  - D1/D2: сбой ЗАПИСИ в БД не должен ни валить процесс, ни терять расход квоты.
 *    Флашер тикает раз в 2с из setInterval — синхронное исключение SQLite
 *    (SQLITE_FULL на заполненном диске, SQLITE_BUSY) там не ловится ничем и по
 *    умолчанию завершает процесс. А `takeDirtyRows` очищает набор «грязных» ДО
 *    того, как запись состоялась: без возврата ключей потраченная квота
 *    потерялась бы навсегда и после рестарта хаб превысил бы лимит.
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"
import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import type { EndpointStateRow } from "../lib/mcp-hub/delegate/persistence"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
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

/** Ротатор с одним эндпоинтом ("p"/"m"/"k") и записанным расходом часа. */
function rotatorWithHourRequests(marks: number[]): PoolRotator {
  const r = new PoolRotator()
  for (const t of marks) r.noteRequestStart("p", "m", "k", t)
  return r
}

const HOUR_MS = 60 * 60_000

describe("B1: квотный 429 переводит задачу на другого провайдера, а не убивает её", () => {
  it("исчерпанный по квоте провайдер уступает живому — задача завершается успешно", async () => {
    // «Плохой» отвечает только квотными 429 (длинный Retry-After → классифицируется
    // как quota, а не как минутный rate-limit).
    const bad = await server()
    for (let i = 0; i < 16; i++) bad.enqueue({ kind: "error", status: 429, retryAfterSec: 6 * 60 * 60 })
    const good = await server()
    for (let i = 0; i < 6; i++) good.enqueue({ kind: "text", text: finalReport("готово на живом провайдере") })

    // Плохой стоит ПЕРВЫМ и бесплатный: по экономике он выигрывает выбор, а его
    // отказ до фикса означал смерть задачи.
    const h = harness([
      { id: "bad", baseUrl: bad.baseUrl, freeTokens: true },
      { id: "good", baseUrl: good.baseUrl, freeTokens: false },
    ])

    const res = await h.service.callDelegate({ task: "работа не должна останавливаться" })

    expect(res.status).toBe("done")
    // Успех пришёл именно от живого провайдера.
    expect(good.completionCount).toBeGreaterThan(0)
  }, 60_000)

  it("если живых провайдеров нет — задача честно падает, а не зависает", async () => {
    const bad = await server()
    for (let i = 0; i < 16; i++) bad.enqueue({ kind: "error", status: 429, retryAfterSec: 6 * 60 * 60 })
    const h = harness([{ id: "bad", baseUrl: bad.baseUrl }])

    const res = await h.service.callDelegate({ task: "единственный провайдер выбрал квоту" })

    // Ключевое: терминальный статус получен (нет вечного ожидания).
    expect(["failed", "done"]).toContain(res.status)
  }, 60_000)
})

describe("B2: выбор провайдера предпочитает того, у кого есть свободный эндпоинт", () => {
  it("провайдер под квотным удержанием уступает свободному, несмотря на приоритет по цене", async () => {
    const held = await server()
    const free = await server()
    for (let i = 0; i < 6; i++) free.enqueue({ kind: "text", text: finalReport("ок") })

    // "held" бесплатный и первый в конфиге — по экономике он выигрывает всегда.
    const h = harness([
      { id: "held", baseUrl: held.baseUrl, freeTokens: true },
      { id: "free", baseUrl: free.baseUrl, freeTokens: false },
    ])

    // Загоняем единственный эндпоинт "held" под долгое квотное удержание.
    const rotator = (h.service as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { poolRotator: PoolRotator }).poolRotator
    rotator.recordFailure("held", "fake-model", "local", "quota", "daily limit reached", 6 * 60 * 60_000)
    expect(rotator.snapshot("held", "fake-model", "local")!.quotaHeldUntil).toBeGreaterThan(Date.now())

    const res = await h.service.callDelegate({ task: "должен уйти на свободного" })

    expect(res.status).toBe("done")
    // Ключевое: удержанный провайдер не получил ни одного запроса — его лимит не тронут.
    expect(held.completionCount).toBe(0)
    expect(free.completionCount).toBeGreaterThan(0)
  }, 60_000)
})

describe("C1/C2: скользящий час запросов (rph) переживает рестарт", () => {
  it("расход часа сохраняется и восстанавливается через строку состояния", () => {
    const now = Date.now()
    // Три запроса внутри текущего часа.
    const before = rotatorWithHourRequests([now - 30 * 60_000, now - 10 * 60_000, now - 60_000])
    expect(before.snapshot("p", "m", "k")!.hourRequests.length).toBe(3)

    // Тот же путь, что у сервиса: takeDirtyRows() → SQLite → restore() при старте.
    const rows = before.takeDirtyRows(now)
    const after = new PoolRotator()
    after.restore(rows, now)

    // До фикса здесь был 0: окно считалось транзиентным, и часовой лимит после
    // рестарта выглядел полностью свободным.
    expect(after.snapshot("p", "m", "k")!.hourRequests.length).toBe(3)
  })

  it("при загрузке отсекаются метки старше часа (простой дольше окна)", () => {
    const now = Date.now()
    const stateKey = endpointStateKey("p", "m", "k")
    // Две метки внутри окна и две — заведомо вне (полтора и два часа назад).
    const row = {
      stateKey,
      providerId: "p",
      model: "m",
      keyId: "k",
      avgTps: 0,
      avgTtftMs: 0,
      avgLatencyMs: 0,
      tasksDone: 0,
      tasksFailed: 0,
      workerTokens: 0,
      consecutiveFailures: 0,
      breakerOpenUntil: 0,
      lastHealth: null,
      lastDetail: null,
      lastUsedAt: null,
      hourRequests: JSON.stringify([now - 2 * HOUR_MS, now - 1.5 * HOUR_MS, now - 10 * 60_000, now - 60_000]),
      updatedAt: now,
    } as unknown /* contract-cast: частичный стенд «row»: заполнены только поля, нужные сценарию */ as EndpointStateRow

    const r = new PoolRotator()
    r.restore([row], now)

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.hourRequests.length).toBe(2)
    expect(Math.min(...snap.hourRequests)).toBeGreaterThan(now - HOUR_MS)
  })

  it("простой дольше часа полностью освобождает часовое окно", () => {
    const now = Date.now()
    const before = rotatorWithHourRequests([now - 30 * 60_000, now - 10 * 60_000])
    const rows = before.takeDirtyRows(now)

    // Хаб стоял два часа — при загрузке ни одна метка уже не в окне.
    const after = new PoolRotator()
    after.restore(rows, now + 2 * HOUR_MS)

    expect(after.snapshot("p", "m", "k")!.hourRequests).toEqual([])
  })

  it("битый JSON часового окна не валит загрузку состояния", () => {
    const now = Date.now()
    const row = {
      stateKey: endpointStateKey("p", "m", "k"),
      providerId: "p",
      model: "m",
      keyId: "k",
      avgTps: 0,
      avgTtftMs: 0,
      avgLatencyMs: 0,
      tasksDone: 0,
      tasksFailed: 0,
      workerTokens: 0,
      consecutiveFailures: 0,
      breakerOpenUntil: 0,
      lastHealth: null,
      lastDetail: null,
      lastUsedAt: null,
      hourRequests: "{не json",
      updatedAt: now,
    } as unknown /* contract-cast: частичный стенд «row»: заполнены только поля, нужные сценарию */ as EndpointStateRow

    const r = new PoolRotator()
    expect(() => r.restore([row], now)).not.toThrow()
    expect(r.snapshot("p", "m", "k")!.hourRequests).toEqual([])
  })
})

describe("D. Сбой записи в БД не валит процесс и не теряет расход квоты", () => {
  it("D1: упавшая запись состояния не бросает наружу и не теряет строки", () => {
    const h = harness([{ id: "p1", baseUrl: "http://127.0.0.1:1", models: ["m1"], keys: [{ id: "k1", apiKey: "x" }] }])
    // Создаём расход, который обязан попасть в БД.
    h.service.getRotatorForTest().noteRequestStart("p1", "m1", "k1", Date.now())

    const p = h.service.getPersistence()
    const orig = p.saveEndpointStates.bind(p)
    let attempts = 0
    // Имитируем заполненный диск: SQLite бросает СИНХРОННО.
    p.saveEndpointStates = () => {
      attempts++
      throw new Error("SQLITE_FULL: database or disk is full")
    }

    // Ключевое: из таймера это исключение не поймал бы никто — процесс бы упал.
    expect(() => h.service.flushStatesForTest()).not.toThrow()
    expect(attempts).toBe(1)

    // Диск освободился — следующий тик обязан ДОПИСАТЬ то, что не сохранилось.
    const written: EndpointStateRow[] = []
    p.saveEndpointStates = (rows) => {
      written.push(...rows)
      orig(rows)
    }
    h.service.flushStatesForTest()

    expect(written.length).toBeGreaterThan(0)
    expect(written.some((r) => r.stateKey === endpointStateKey("p1", "m1", "k1"))).toBe(true)
  })

  it("D2: сбой обслуживания БД (чистка/бэкап) не валит процесс", () => {
    const h = harness([{ id: "p1", baseUrl: "http://127.0.0.1:1", models: ["m1"], keys: [{ id: "k1", apiKey: "x" }] }])
    const p = h.service.getPersistence()
    p.runJanitor = () => {
      throw new Error("SQLITE_IOERR: disk I/O error")
    }
    p.backupDaily = () => {
      throw new Error("SQLITE_FULL: database or disk is full")
    }

    expect(() => h.service.runMaintenanceForTest()).not.toThrow()
  })

  it("D3: restoreDirty возвращает ключи в набор грязных", () => {
    const now = Date.now()
    const r = new PoolRotator()
    r.noteRequestStart("p", "m", "k", now)

    const rows = r.takeDirtyRows(now)
    expect(rows.length).toBe(1)
    // takeDirtyRows очистил набор — повторный вызов пуст (это и есть причина потери).
    expect(r.takeDirtyRows(now)).toEqual([])

    r.restoreDirty(rows.map((x) => x.stateKey))
    expect(r.hasDirty()).toBe(true)
    expect(r.takeDirtyRows(now).map((x) => x.stateKey)).toEqual([endpointStateKey("p", "m", "k")])
  })
})
