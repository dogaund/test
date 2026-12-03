/**
 * Прокси встроенного браузера: маппинг адресов и переписывание ссылок.
 * Зачем прокси — см. lib/mcp-hub/browse-proxy.ts (mixed content и
 * «не тот localhost» при просмотре хаба через https-превью).
 */

import { describe, expect, it } from "vitest"
import {
  CONSOLE_CAPTURE_SCRIPT,
  fromProxyPath,
  injectConsoleCapture,
  isValidHost,
  refererBrowseTarget,
  rewriteLocation,
  toFileProxyPath,
  toProxyPath,
} from "@/lib/mcp-hub/browse-proxy"

describe("toProxyPath / fromProxyPath", () => {
  it("полный URL — в путь прокси и обратно без потерь", () => {
    const p = toProxyPath("http://localhost:5173/app/page?x=1")
    expect(p).toBe("/api/agent/browse/http/localhost:5173/app/page?x=1")
    expect(fromProxyPath(p!)).toBe("http://localhost:5173/app/page?x=1")
  })

  it("https и голый хост: путь дополняется корнем при обратном маппинге", () => {
    const p = toProxyPath("https://ya.ru")
    expect(p).toBe("/api/agent/browse/https/ya.ru/")
    expect(fromProxyPath("https://hub.example/api/agent/browse/https/ya.ru/")).toBe("https://ya.ru/")
  })

  it("не-http(s) схемы не проксируются", () => {
    expect(toProxyPath("about:blank")).toBeNull()
    expect(toProxyPath("javascript:alert(1)")).toBeNull()
    expect(fromProxyPath("/some/other/path")).toBeNull()
  })
})

describe("файловая схема", () => {
  it("путь песочницы — в прокси и обратно без потерь", () => {
    const p = toFileProxyPath("/vercel/share/v0-project")
    expect(p).toBe("/api/agent/browse/file/vercel/share/v0-project")
    expect(fromProxyPath(p)).toBe("/vercel/share/v0-project")
  })

  it("спецсимволы в именах переживают кодирование", () => {
    // Пробел и кириллица в имени файла — реальный случай (папки с русскими
    // именами, «Мои документы» и т.п.); без покодирования сегментов ссылка бы ломалась.
    const p = toFileProxyPath("/tmp/мои файлы/отчёт 2.txt")
    expect(fromProxyPath(p)).toBe("/tmp/мои файлы/отчёт 2.txt")
  })

  it("обратный маппинг работает и на полном href из iframe", () => {
    expect(fromProxyPath("https://hub.example/api/agent/browse/file/etc/hosts")).toBe("/etc/hosts")
  })

  it("Windows-путь с буквой диска — туда и обратно без корневого слэша", () => {
    // «/C:/Users» — невалидный путь: обратный маппинг обязан вернуть путь
    // так, как его понимает Windows-Node, иначе fs.stat на хабе под Windows упадёт.
    const p = toFileProxyPath("C:\\Users\\dev\\project")
    expect(p).toBe("/api/agent/browse/file/C%3A/Users/dev/project")
    expect(fromProxyPath(p)).toBe("C:/Users/dev/project")
  })

  it("обратные слэши из path.join на Windows приводятся к прямым", () => {
    // Листинг папок строит ссылки из path.join, который на Windows отдаёт «\».
    expect(toFileProxyPath("C:\\Users\\dev")).toBe(toFileProxyPath("C:/Users/dev"))
  })
})

describe("refererBrowseTarget", () => {
  // Контент страниц не переписывается: корневые запросы («/x») промахиваются
  // мимо префикса, и middleware восстанавливает целевой хост из Referer.
  it("достаёт цель из Referer прокси-страницы", () => {
    expect(refererBrowseTarget("https://hub.example/api/agent/browse/http/localhost:5173/app/page")).toBe(
      "http/localhost:5173",
    )
    expect(refererBrowseTarget("https://hub.example/api/agent/browse/https/ya.ru/")).toBe("https/ya.ru")
  })

  it("обычные Referer хаба и пустой — мимо (запросы самого хаба не задеваются)", () => {
    expect(refererBrowseTarget("https://hub.example/")).toBeNull()
    expect(refererBrowseTarget("https://hub.example/some/page")).toBeNull()
    expect(refererBrowseTarget(null)).toBeNull()
  })

  it("файловая схема и мусорный хост не дают цели", () => {
    expect(refererBrowseTarget("https://hub.example/api/agent/browse/file/etc/hosts")).toBeNull()
    // Хост с метасимволами не пройдёт isValidHost — редиректа не будет.
    expect(refererBrowseTarget("https://hub.example/api/agent/browse/http/bad%20host/x")).toBeNull()
  })
})

describe("injectConsoleCapture", () => {
  it("скрипт встаёт сразу после <head> — до скриптов страницы", () => {
    // Позиция критична: обёртки console.* должны установиться раньше кода
    // страницы, иначе её ранние логи пролетят мимо панели консоли.
    const out = injectConsoleCapture('<html><head><script src="/app.js"></script></head><body></body></html>')
    const headEnd = out.indexOf("<head>") + "<head>".length
    expect(out.slice(headEnd).startsWith("<script>(function(){")).toBe(true)
    expect(out.indexOf(CONSOLE_CAPTURE_SCRIPT)).toBeLessThan(out.indexOf('src="/app.js"'))
  })

  it("без <head> скрипт идёт префиксом, документ не ломается", () => {
    const out = injectConsoleCapture("<p>фрагмент без head</p>")
    expect(out.startsWith("<script>(function(){")).toBe(true)
    expect(out).toContain("<p>фрагмент без head</p>")
  })

  it("атрибуты у <head> не мешают внедрению", () => {
    const out = injectConsoleCapture('<html><head data-x="1"><title>t</title></head></html>')
    expect(out.indexOf(CONSOLE_CAPTURE_SCRIPT)).toBeLessThan(out.indexOf("<title>"))
  })
})

describe("rewriteLocation / isValidHost", () => {
  it("редирект остаётся внутри прокси", () => {
    expect(rewriteLocation("/login", "http", "localhost:3000")).toBe("/api/agent/browse/http/localhost:3000/login")
    expect(rewriteLocation("https://other.host/x", "http", "localhost:3000")).toBe(
      "/api/agent/browse/https/other.host/x",
    )
    // Относительный Location не трогаем — резолвится под прокси сам.
    expect(rewriteLocation("next-page", "http", "h")).toBe("next-page")
  })

  it("хосты с метасимволами отбрасываются", () => {
    expect(isValidHost("localhost:3000")).toBe(true)
    expect(isValidHost("my-app.dev")).toBe(true)
    expect(isValidHost("bad host")).toBe(false)
    expect(isValidHost("evil/../../etc")).toBe(false)
  })
})
