/**
 * Гейт по ОЗУ на входе в пул задач делегирования.
 *
 * Повод: задачи живут ВНУТРИ процесса хаба (HTTP к LLM плюс буферы контекста), и
 * отдельного процесса на задачу нет. Значит, нехватка памяти убивает не «текущую
 * задачу», а весь процесс вместе со всеми уже принятыми задачами и их
 * результатами. Отсюда две проверяемые здесь гарантии:
 *
 *  1) новая задача получает ОТКАЗ СРАЗУ (и sync, и async), а не зомби-task_id;
 *  2) уже принятая задача отказом не трогается — её защищает reserveMb.
 */
import { afterEach, describe, expect, it } from "vitest"

import { resolveMemoryGuardSettings } from "@/lib/mcp-hub/config"
import { DEFAULT_MEMORY_GUARD_SETTINGS } from "@/lib/mcp-hub/types"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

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

describe("гейт по ОЗУ: отказ на входе", () => {
  it("при нехватке памяти задача не принимается и получает reason=low_memory", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    // Резерв 400 + оценка 256 × 1.5 = 784 МБ требуется, доступно 300.
    h.host.memoryAvailableMb = 300

    const res = await h.service.callDelegate({ task: "Проверка гейта" })

    expect(res.status).toBe("failed")
    expect(res.reason).toBe("low_memory")
    // Провайдер не должен быть даже затронут: упёрлись в ресурс хоста, а не в LLM.
    expect(s.completionCount).toBe(0)
  })

  it("отказ приходит ПУСТЫМ task_id — зомби-задача в пуле не создаётся", async () => {
    const s = await server()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.memoryAvailableMb = 100

    const res = await h.service.callDelegate({ task: "Проверка", async: true })

    // Для async-вызова это главное: получив task_id, заказчик ждал бы результата
    // от задачи, которой не существует, и опрашивал бы её до таймаута.
    expect(res.task_id).toBe("")
    expect(res.status).toBe("failed")
    expect(res.reason).toBe("low_memory")
    expect(h.service.listTasks().length).toBe(0)
  })

  it("в тексте отказа есть арифметика: доступно, требуется, резерв и оценка", async () => {
    const s = await server()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.memoryAvailableMb = 300
    h.host.memoryGuardOverride = { reserveMb: 400, taskEstimateMb: 256 }

    const res = await h.service.callDelegate({ task: "Проверка" })

    // Без чисел заказчик не может решить, подождать или раздробить задачу, и
    // получил бы бесполезное «недостаточно памяти».
    expect(res.summary).toContain("300")
    expect(res.summary).toContain("784") // 400 + 256 × 1.5
    expect(res.summary).toContain("400")
    expect(res.summary).toContain("256")
  })

  it("отказ учитывается счётчиком для плашки ОЗУ", async () => {
    const s = await server()
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.memoryAvailableMb = 100

    await h.service.callDelegate({ task: "раз" })
    await h.service.callDelegate({ task: "два" })

    expect(h.service.getLowMemoryRefusals()).toBe(2)
    expect(h.refusals.count).toBe(2)
    // В статистику провайдеров такие отказы попадать не должны: задачи не было,
    // и success rate провайдера тут ни при чём.
    expect(h.metrics.length).toBe(0)
  })
})

describe("гейт по ОЗУ: когда пропускать обязан", () => {
  it("при достатке памяти задача проходит как обычно", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.memoryAvailableMb = 8_000

    const res = await h.service.callDelegate({ task: "Назови столицу Франции" })

    expect(res.status).toBe("done")
    expect(h.service.getLowMemoryRefusals()).toBe(0)
  })

  it("выключенный гейт пропускает задачу даже при нулевой памяти", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.memoryAvailableMb = 0
    h.host.memoryGuardOverride = { enabled: false }

    const res = await h.service.callDelegate({ task: "Проверка" })

    // Выключатель обязан выключать: иначе пользователь, столкнувшийся с ложными
    // отказами, не имел бы способа продолжить работу.
    expect(res.status).toBe("done")
    expect(res.reason).toBeUndefined()
  })

  it("ровно достаточная память — не отказ (граница включительная)", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    // Ровно 784 = 400 + 256 × 1.5. Отказ здесь означал бы, что порог трактуется
    // как строгое «больше», и задача не пролезала бы ровно в свой размер.
    h.host.memoryAvailableMb = 784
    h.host.memoryGuardOverride = { reserveMb: 400, taskEstimateMb: 256 }

    const res = await h.service.callDelegate({ task: "Проверка" })

    expect(res.status).toBe("done")
  })
})

describe("счётчик отказов в статистике (источник цифры для плашки ОЗУ)", () => {
  it("копится в snapshot и не попадает в totalTasks", async () => {
    const { UsageStats } = await import("@/lib/mcp-hub/usage-stats")
    const usage = new UsageStats()

    usage.recordLowMemoryRefusal()
    usage.recordLowMemoryRefusal()

    const snap = usage.snapshot().delegate
    expect(snap.lowMemoryRefusals).toBe(2)
    // Отклонённая задача не создавалась: попади она в totalTasks, средние по
    // задачам (токены, длительность) считались бы по несуществующим прогонам.
    expect(snap.totalTasks).toBe(0)
  })
})

describe("нормализация настроек гейта", () => {
  it("дефолты: гейт включён", () => {
    // Защита от OOM, выключенная по умолчанию, бесполезна: просить включить её
    // разумно только ПОСЛЕ первого падения, а падение уносит весь пул.
    expect(resolveMemoryGuardSettings(null).enabled).toBe(true)
  })

  it("нулевая оценка задачи поднимается до минимума, а не отключает пол-гейта молча", () => {
    // taskEstimateMb: 0 превратило бы порог в один reserveMb — то есть тихо
    // отключило бы учёт размера задачи. Явный enabled:false для этого честнее.
    expect(resolveMemoryGuardSettings({ taskEstimateMb: 0 }).taskEstimateMb).toBeGreaterThanOrEqual(32)
  })

  it("мусор в значениях не проходит и заменяется дефолтом", () => {
    const s = resolveMemoryGuardSettings({
      reserveMb: Number.NaN,
      taskEstimateMb: "много" as unknown /* contract-cast: частичное поле «taskEstimateMb» стенда: сценарий читает лишь его часть */ as number,
    })
    expect(Number.isFinite(s.reserveMb)).toBe(true)
    expect(Number.isFinite(s.taskEstimateMb)).toBe(true)
  })

  it("отрицательный резерв зажимается в ноль", () => {
    expect(resolveMemoryGuardSettings({ reserveMb: -500 }).reserveMb).toBe(0)
  })

  /**
   * Дефолт ровно один, и дашборд берёт его же.
   *
   * Ловит уже случившееся расхождение: фолбэк в дашборде был вписан руками как
   * reserveMb 512, тогда как сервер применял 400 — до первого снапшота UI показывал
   * порог, которого в действительности не было. Числа проверяются буквально: если
   * дефолт меняют осознанно, тест обязан упасть и заставить обновить обе стороны.
   */
  it("константа дефолтов совпадает с результатом нормализации", () => {
    expect(resolveMemoryGuardSettings(null)).toEqual(DEFAULT_MEMORY_GUARD_SETTINGS)
    expect(DEFAULT_MEMORY_GUARD_SETTINGS).toEqual({
      enabled: true,
      reserveMb: 400,
      taskEstimateMb: 256,
    })
  })

  it("реэкспорт из config — тот же объект, что и в types", async () => {
    // Дашборд импортирует из types (клиентский бандл не тянет node:fs), сервер — из
    // config. Разъехавшись, они снова начали бы обещать разные пороги.
    const fromConfig = await import("@/lib/mcp-hub/config")
    const fromTypes = await import("@/lib/mcp-hub/types")
    expect(fromConfig.DEFAULT_MEMORY_GUARD_SETTINGS).toBe(fromTypes.DEFAULT_MEMORY_GUARD_SETTINGS)
  })
})
