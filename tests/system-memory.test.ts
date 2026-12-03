import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { availableMemoryMb, processRssMb, totalMemoryMb } from "@/lib/mcp-hub/system-memory"

/**
 * Д62. Числа памяти теперь видит пользователь в сводке дашборда и на них же
 * опирается защита от OOM, поэтому они обязаны быть осмысленными на любой ОС.
 *
 * Главный риск не в том, что функция бросит исключение, а в том, что она вернёт
 * ПРАВДОПОДОБНУЮ ЧУШЬ: внутри контейнера `os.totalmem()` показывает память хоста, и
 * на машине с 64 ГБ при лимите 4 ГБ в UI красовалось бы «64 ГБ» ровно перед тем, как
 * OOM-killer убьёт процесс на 4 ГБ.
 */
describe("Д62: подсчёт системной памяти", () => {
  it("возвращает конечные положительные числа", () => {
    const total = totalMemoryMb()
    const avail = availableMemoryMb()
    expect(Number.isFinite(total)).toBe(true)
    expect(Number.isFinite(avail)).toBe(true)
    expect(total).toBeGreaterThan(0)
    expect(avail).toBeGreaterThanOrEqual(0)
  })

  it("доступная память не превышает общую", () => {
    // Ловит классическую ошибку смешения источников: freemem() от ХОСТА вместе с
    // total от лимита cgroup дал бы «доступно 40 000 из 4 200 МБ».
    expect(availableMemoryMb()).toBeLessThanOrEqual(totalMemoryMb())
  })

  it("общая память не выглядит как памятьочень большого хоста при лимите контейнера", () => {
    // 2 ТБ — величина, которой не бывает у контейнера с MCP-хабом. Если такое
    // появилось, значит лимит cgroup перестал учитываться.
    expect(totalMemoryMb()).toBeLessThan(2_000_000)
  })

  it("значения стабильны между вызовами (нет побочного состояния)", () => {
    const a = totalMemoryMb()
    const b = totalMemoryMb()
    // Общий объём не может меняться от вызова к вызову; расхождение означало бы
    // чтение разных источников в разных вызовах.
    expect(a).toBe(b)
  })
})

/**
 * Windows. На нём нет /sys/fs/cgroup вообще, и чтение падает с ENOENT.
 *
 * Это не абстрактная забота о переносимости: на этих же числах стоит гейт задач
 * делегирования. Если ENOENT просочится наружу или превратит доступную память в
 * 0/NaN, гейт начал бы отказывать ВСЕГДА — хаб на Windows не принимал бы ни одной
 * задачи, причём с сообщением про нехватку памяти при полностью свободной ОЗУ.
 */
describe("память на системе без cgroup (Windows)", () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.doUnmock("node:fs")
    vi.resetModules()
  })

  /** Загружает модуль заново с ФС, в которой любого файла cgroup «нет». */
  async function withoutCgroup() {
    vi.doMock("node:fs", () => ({
      readFileSync: () => {
        const e = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException
        e.code = "ENOENT"
        throw e
      },
    }))
    return await import("@/lib/mcp-hub/system-memory")
  }

  it("не бросает и возвращает осмысленные числа", async () => {
    const m = await withoutCgroup()
    const total = m.totalMemoryMb()
    const avail = m.availableMemoryMb()
    expect(Number.isFinite(total)).toBe(true)
    expect(Number.isFinite(avail)).toBe(true)
    expect(total).toBeGreaterThan(0)
    // Ноль здесь означал бы вечный отказ гейта на Windows.
    expect(avail).toBeGreaterThan(0)
  })

  it("откатывается ровно к os.freemem()/os.totalmem()", async () => {
    const os = await import("node:os")
    const m = await withoutCgroup()
    const mb = 1024 * 1024
    expect(m.totalMemoryMb()).toBe(Math.round(os.totalmem() / mb))
    // Допуск в 1 МБ: freemem() между двумя вызовами меняется естественным образом.
    expect(Math.abs(m.availableMemoryMb() - Math.round(os.freemem() / mb))).toBeLessThanOrEqual(1)
  })

  it("доступная память не превышает общую и без cgroup", async () => {
    const m = await withoutCgroup()
    expect(m.availableMemoryMb()).toBeLessThanOrEqual(m.totalMemoryMb())
  })
})

describe("RSS процесса (вход для замеров задач)", () => {
  it("положителен и кроссплатформенен", () => {
    // process.memoryUsage() не зависит от cgroup, поэтому работает и на Windows.
    expect(processRssMb()).toBeGreaterThan(0)
  })

  it("не превышает общую память машины", () => {
    // Ловит путаницу байтов и мегабайтов: без деления число было бы в миллионы раз
    // больше, и оценка расхода задачи оказалась бы астрономической.
    expect(processRssMb()).toBeLessThanOrEqual(totalMemoryMb())
  })
})
