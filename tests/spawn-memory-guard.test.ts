import { describe, expect, it } from "vitest"

import baseline from "@/lib/mcp-hub/memory-baseline.json"
import { requiredMemMb } from "@/lib/mcp-hub/server-health"
import serversConfig from "./fixtures/mcp-servers.json"

/**
 * Д60/Д61. Живой отказ: попытка включить все серверы разом убивала ВСЁ приложение —
 * ядро выбирало жертвой сам next-server («Out of memory: Killed process
 * next-server, anon-rss:1.7GB»), потому что песочница даёт 4,2 ГБ без swap, а хаб
 * спавнил дочерние процессы без учёта памяти. Для пользователя это выглядело как
 * «нажал включить всё — зависло».
 *
 * Д61 заменил догадку «тяжёлый/лёгкий по имени пакета» на ЗАМЕР
 * (`memory-baseline.json`, стенд `scripts/measure-mcp-memory.mjs`). Догадка
 * ошибалась в ОБЕ стороны: codebase-memory-mcp считался тяжёлым (из-за его
 * собственного сообщения `budget_mb=1070`), а берёт 184 МБ; serena считалась
 * лёгкой, а она самая тяжёлая — 431 МБ.
 */
describe("Д61: запас памяти перед спавном сервера", () => {
  const measured = baseline.servers as Record<string, number>

  it("таблица замеров не пуста и содержит ожидаемые серверы", () => {
    // Без этой проверки весь набор проходил ВПУСТУЮ на пустых замерах: тесты,
    // перебирающие Object.entries(measured), не выполняли ни одной итерации, а
    // остальные молча уходили на запасной путь по имени пакета. Положительный
    // контроль это вскрыл — сначала фиксируем, что данные вообще есть.
    expect(Object.keys(measured).length).toBeGreaterThanOrEqual(7)
    for (const name of ["serena", "chrome-devtools", "context7", "git"]) {
      expect(measured[name]).toBeGreaterThan(0)
    }
  })

  it("замер ПЕРЕВЕШИВАЕТ догадку по имени пакета", () => {
    // context7 по имени пакета не похож на тяжёлый, то есть запасной путь дал бы
    // ему минимальные 150 МБ. Замер — 237 МБ, и требование обязано идти от него.
    // Именно этот тест ловит подмену/потерю файла замеров: на пустой таблице он
    // падает, потому что значение схлопывается к 150.
    const need = requiredMemMb("context7", { command: "npx", args: ["-y", "@upstash/context7-mcp"] })
    expect(need).toBe(Math.round(measured["context7"] * 1.5))
    expect(need).toBeGreaterThan(150)
  })

  it("для замеренных серверов требование пропорционально ЗАМЕРУ, а не догадке", () => {
    // serena по имени пакета не выглядит браузерной, но замер 431 МБ — самый
    // высокий из всех. Требование обязано это отражать.
    expect(requiredMemMb("serena", { command: "uvx", args: ["serena"] })).toBeGreaterThan(
      requiredMemMb("git", { command: "uvx", args: ["mcp-server-git"] }),
    )
  })

  it("codebase-memory-mcp больше НЕ считается самым тяжёлым", () => {
    // Ключевая ошибка догадки: сервер сам сообщает budget_mb=1070, и по этому
    // сообщению он был помечен тяжёлым. Замер показал 184 МБ — меньше filesystem.
    const cm = requiredMemMb("codebase-memory-mcp", { command: "npx", args: ["-y", "codebase-memory-mcp"] })
    const chrome = requiredMemMb("chrome-devtools", { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] })
    expect(cm).toBeLessThan(chrome)
  })

  it("требование строго больше замера — запас на работу под нагрузкой", () => {
    // Замер снят при ПРОСТОЕ сразу после старта, то есть это нижняя граница.
    // Разрешать спавн ровно в размер замера — значит падать при первой же работе.
    for (const [name, mb] of Object.entries(measured)) {
      expect(requiredMemMb(name, { command: "npx", args: [name] })).toBeGreaterThan(mb)
    }
  })

  it("Д62: пик НЕУДАЧНОЙ попытки запуска тоже учитывается", () => {
    // Сервер может не подняться, но npx всё равно успевает скачать пакет и занять
    // память. Догадка по имени давала таким серверам 150 МБ — то есть защита пропускала
    // бы запуск, которому памяти заведомо не хватает.
    //
    // Д66: раньше тест был жёстко привязан к zenith-mcp и упал, когда тот был починен и
    // ушёл из этой таблицы. Проверяем не конкретное имя, а правило для всех записей —
    // тогда починка очередного сервера не ломает тест.
    const peaks = baseline.failedStartupPeakMb as Record<string, number>
    const names = Object.keys(peaks)
    // Пустая таблица обессмыслила бы проверку: цикл ниже просто не выполнился бы.
    expect(names.length, "таблица пиков неудачных попыток пуста — правило не проверяется").toBeGreaterThan(0)
    for (const name of names) {
      expect(peaks[name]).toBeGreaterThan(0)
      const need = requiredMemMb(name, { command: "npx", args: ["-y", name] })
      expect(need).toBe(Math.round(peaks[name] * 1.5))
      // Главное: строго больше того, что дал бы запасной путь по имени пакета.
      expect(need).toBeGreaterThan(150)
    }
  })

  it("Д62: пик попытки не попадает в таблицу рабочих замеров", () => {
    // Иначе по данным было бы неотличимо, работает сервер или только тратит память
    // перед падением, и UI показывал бы неудачную попытку как расход сервера.
    const running = baseline.servers as Record<string, number>
    for (const name of Object.keys(baseline.failedStartupPeakMb as Record<string, number>)) {
      expect(running[name]).toBeUndefined()
    }
  })

  it("Д62: все серверы конфига имеют замер — ни один не идёт по догадке", () => {
    // Именно этого просил пользователь: догадка не должна остаться нигде.
    const byName = (serversConfig as { mcpServers: Record<string, { command: string; args?: string[] }> }).mcpServers
    const running = baseline.servers as Record<string, number>
    const peaks = baseline.failedStartupPeakMb as Record<string, number>
    for (const name of Object.keys(byName)) {
      const hasMeasurement = running[name] !== undefined || peaks[name] !== undefined
      expect(hasMeasurement, `сервер ${name} не замерен — защита работает по догадке`).toBe(true)
    }
  })

  it("для НЕзамеренного сервера остаётся запасной путь по имени пакета", () => {
    // Пользователь может добавить свой сервер, которого нет в замерах: защита
    // обязана работать и там, иначе новый браузерный сервер снова уронил бы хаб.
    const unknownHeavy = requiredMemMb("мой-новый", { command: "npx", args: ["-y", "playwright-mcp"] })
    const unknownLight = requiredMemMb("мой-новый-2", { command: "npx", args: ["-y", "какой-то-сервер"] })
    expect(unknownHeavy).toBeGreaterThan(unknownLight)
  })

  it("регистр не влияет на распознавание незамеренного сервера", () => {
    // Аргументы приходят из конфига пользователя, где регистр произвольный.
    const upper = requiredMemMb("x", { command: "npx", args: ["-y", "Chrome-DevTools-MCP"] })
    const lower = requiredMemMb("y", { command: "npx", args: ["-y", "chrome-devtools-mcp"] })
    expect(upper).toBe(lower)
  })

  it("каждый сервер из реального конфига получает конечное положительное требование", () => {
    // Страховка: требование обязано быть числом, иначе сравнение
    // `available < need` тихо стало бы всегда ложным и защита перестала бы
    // работать, не сломав ни одного теста.
    const byName = (serversConfig as { mcpServers: Record<string, { command: string; args?: string[] }> }).mcpServers
    const names = Object.keys(byName)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const need = requiredMemMb(name, byName[name])
      expect(Number.isFinite(need)).toBe(true)
      expect(need).toBeGreaterThan(0)
    }
  })
})
