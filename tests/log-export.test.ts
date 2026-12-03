import fs from "node:fs"

import { describe, expect, it } from "vitest"

import { buildLogReport, redactArgs, redactSecrets } from "@/lib/mcp-hub/log-export"
import type { HubSnapshot, LogEntry, ServerSnapshot } from "@/lib/mcp-hub/types"

function entry(over: Partial<LogEntry> = {}): LogEntry {
  return { id: 1, timestamp: Date.UTC(2026, 7, 2, 10, 0, 0), level: "info", server: "git", message: "ok", ...over }
}

function server(over: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    name: "git",
    status: "connected",
    command: "uvx",
    args: ["mcp-server-git"],
    toolCount: 12,
    lastError: null,
    autoRestarts: 0,
    ...over,
  } as ServerSnapshot
}

function snapshot(servers: ServerSnapshot[]): HubSnapshot {
  return { servers, totals: { memoryAvailableMb: 1062 } } as HubSnapshot
}

const ENV = {
  platform: "win32",
  release: "10.0.22631",
  arch: "x64",
  nodeVersion: "v22.14.0",
  hubVersion: "0.1.0",
}

describe("Д66: маскировка секретов в выгрузке", () => {
  it("скрывает значение в KEY=value, оставляя имя", () => {
    const got = redactSecrets("CONTEXT7_API_KEY=abc123secret")
    expect(got).toContain("CONTEXT7_API_KEY")
    expect(got).not.toContain("abc123secret")
  })

  it("скрывает токен с узнаваемым префиксом даже без имени переменной", () => {
    const got = redactSecrets("fatal: authentication failed for ghp_AbCdEf0123456789xyz")
    expect(got).not.toContain("ghp_AbCdEf0123456789xyz")
    // Остальная часть сообщения обязана сохраниться, иначе теряется смысл записи.
    expect(got).toContain("authentication failed")
  })

  it("скрывает значение после флага --api-key", () => {
    const got = redactArgs(["--api-key", "sk-live-777", "--verbose"])
    expect(got).not.toContain("sk-live-777")
    expect(got).toContain("--verbose")
    // Структура команды должна остаться читаемой: имя флага на месте.
    expect(got[0]).toBe("--api-key")
  })

  it("не портит безобидные слова с «key» внутри", () => {
    // Слишком жадная маска сделала бы отчёт нечитаемым — это тоже провал, а не перестраховка.
    expect(redactSecrets("--keyword monkey business")).toBe("--keyword monkey business")
    expect(redactArgs(["--keyword", "monkey"])).toEqual(["--keyword", "monkey"])
  })

  it("пустую строку не ломает", () => {
    expect(redactSecrets("")).toBe("")
  })
})

describe("Д66: отчёт содержит то, без чего разбор невозможен", () => {
  const report = buildLogReport({
    entries: [entry({ id: 2, level: "error", message: "spawn uvx ENOENT" }), entry({ id: 1, message: "старт" })],
    snapshot: snapshot([
      server(),
      // Статус именно «error»: выдуманного «failed» в ServerStatus нет, и tsc это поймал.
      server({ name: "codemod", status: "error", command: "npx", lastError: "GLIBC_2.35 not found", toolCount: 0 }),
    ]),
    env: ENV,
    now: Date.UTC(2026, 7, 2, 12, 0, 0),
  })

  it("указывает ОС и версию Node — от них зависят отказы вроде spawn EINVAL", () => {
    expect(report).toContain("win32")
    expect(report).toContain("v22.14.0")
  })

  it("показывает команду запуска: на Windows именно она чаще всего и виновата", () => {
    expect(report).toContain("uvx mcp-server-git")
  })

  // Живая проверка показала пробел: в отчёте стоял сам шаблон `{{ALLOWED_DIRS_ARGS}}`,
  // тогда как при разборе падений на Windows подозрение именно на настоящие пути.
  it("раскрывает подстановки в аргументах и сохраняет исходную строку конфига", () => {
    const withPlaceholder = buildLogReport({
      entries: [],
      snapshot: snapshot([server({ name: "zenith-mcp", args: ["-y", "{{ALLOWED_DIRS_ARGS}}"] })]),
      env: ENV,
      resolveArgs: () => ["-y", "C:\\Users\\Иван\\Мои проекты"],
    })
    expect(withPlaceholder).toContain("C:\\Users\\Иван\\Мои проекты")
    // Обе строки нужны: что запускается и что записано в конфиге.
    expect(withPlaceholder).toContain("в конфиге:")
    expect(withPlaceholder).toContain("{{ALLOWED_DIRS_ARGS}}")
  })

  it("не дублирует строку конфига, когда подставлять нечего", () => {
    // Иначе отчёт распухнет вдвое на всех обычных серверах.
    expect(report).not.toContain("в конфиге:")
  })

  it("выводит причину отказа сервера целиком", () => {
    expect(report).toContain("GLIBC_2.35 not found")
  })

  it("располагает записи от старых к новым и подписывает порядок", () => {
    // list() отдаёт новые первыми; в файле порядок обратный, и это заявлено в заголовке.
    const older = report.indexOf("старт")
    const newer = report.indexOf("spawn uvx ENOENT")
    expect(older).toBeGreaterThan(0)
    expect(older).toBeLessThan(newer)
    expect(report).toContain("от старых к новым")
  })

  it("честно предупреждает, что журнал живёт в памяти процесса", () => {
    // Без этой пометки отсутствие старых записей примут за потерю при выгрузке.
    expect(report).toMatch(/в памяти процесса/)
  })

  it("не падает на пустом журнале и без серверов", () => {
    const empty = buildLogReport({ entries: [], snapshot: snapshot([]), env: ENV })
    expect(empty).toContain("журнал пуст")
    expect(empty).toContain("ни один сервер не зарегистрирован")
  })

  it("маскирует секрет, попавший в сообщение журнала", () => {
    const withSecret = buildLogReport({
      entries: [entry({ message: "GITHUB_TOKEN=ghp_SuperSecretValue123 отклонён" })],
      snapshot: snapshot([]),
      env: ENV,
    })
    expect(withSecret).not.toContain("ghp_SuperSecretValue123")
  })
})

describe("Д66: выгрузка берёт полный журнал, а не дашбордную выборку", () => {
  // Главная ловушка: страница держит 200 записей из 500. Сборка файла из состояния
  // страницы молча теряла бы самые старые — там же, где причина падения при запуске.
  it("маршрут запрашивает всю вместимость журнала", () => {
    const src = fs.readFileSync(new URL("../app/api/logs/export/route.ts", import.meta.url), "utf8")
    const limit = /limit:\s*(\d+)/.exec(src)
    expect(limit, "в маршруте выгрузки нет явного limit").not.toBeNull()
    expect(Number(limit![1]), "лимит выгрузки меньше вместимости журнала — часть записей потеряется").toBe(500)
  })

  it("кнопка обращается к серверному маршруту, а не собирает файл из entries", () => {
    const src = fs.readFileSync(new URL("../components/error-log.tsx", import.meta.url), "utf8")
    expect(src).toContain('fetch("/api/logs/export")')
  })
})
