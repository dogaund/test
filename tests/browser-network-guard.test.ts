/**
 * Сетевое ограничение браузерных серверов.
 *
 * Зачем тест: hub-guard проверяет только АРГУМЕНТЫ вызова инструмента, поэтому
 * подресурсы страницы (<img src="http://google.com/logo.png">, fetch внутри
 * evaluate_script) уходили из браузера напрямую и список разрешённых сайтов их не
 * ограничивал. Список должен превращаться в сетевые флаги дочерних процессов:
 * chrome-devtools-mcp --allowedUrlPattern (фильтрует навигацию И подресурсы) и
 * playwright --allowed-origins.
 */
import { describe, expect, it } from "vitest"
import { buildAllowedUrlPatterns, findDisallowedOrigin, findDisallowedPath } from "@/lib/mcp-hub/path-guard"
import { resolveServerConfig } from "@/lib/mcp-hub/config"
import type { ServerConfig } from "@/lib/mcp-hub/types"

/** Совпадает ли адрес хотя бы с одним паттерном — так же, как это делает Chrome. */
function allowed(patterns: string[], url: string): boolean {
  return patterns.some((p) => new URLPattern(p).test(url))
}

describe("buildAllowedUrlPatterns: паттерны для сетевого фильтра", () => {
  it("разрешает файлы внутри разрешённой директории и запрещает вне неё", () => {
    const patterns = buildAllowedUrlPatterns(["/vercel/share/v0-project"], [])

    expect(allowed(patterns, "file:///vercel/share/v0-project")).toBe(true)
    expect(allowed(patterns, "file:///vercel/share/v0-project/app/page.tsx")).toBe(true)
    expect(allowed(patterns, "file:///etc/passwd")).toBe(false)
  })

  it("пустой список сайтов не разрешает НИ ОДНОГО внешнего адреса", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], [])

    expect(allowed(patterns, "https://google.com/logo.png")).toBe(false)
    // Метаданные облака — то, ради чего чаще всего пытаются дотянуться из браузера.
    expect(allowed(patterns, "http://169.254.169.254/latest/meta-data/")).toBe(false)
  })

  it("разрешённый сайт покрывает и подресурсы (любой путь на нём)", () => {
    const patterns = buildAllowedUrlPatterns([], ["example.com"])

    expect(allowed(patterns, "https://example.com/logo.png")).toBe(true)
    expect(allowed(patterns, "http://example.com/api/data")).toBe(true)
    expect(allowed(patterns, "https://evil.com/logo.png")).toBe(false)
  })

  it("трактует записи так же, как hub-guard: схема, порт, поддомены", () => {
    // Явная схема и порт ограничивают, отсутствие порта — разрешает любой.
    expect(allowed(buildAllowedUrlPatterns([], ["https://a.com"]), "http://a.com/x")).toBe(false)
    expect(allowed(buildAllowedUrlPatterns([], ["localhost:3000"]), "http://localhost:3000/x")).toBe(true)
    expect(allowed(buildAllowedUrlPatterns([], ["localhost:3000"]), "http://localhost:4000/x")).toBe(false)
    // "*.b.com" покрывает и сам домен, и поддомены.
    const wildcard = buildAllowedUrlPatterns([], ["*.b.com"])
    expect(allowed(wildcard, "https://b.com/x")).toBe(true)
    expect(allowed(wildcard, "https://api.b.com/x")).toBe(true)
    expect(allowed(wildcard, "https://b.com.evil.net/x")).toBe(false)
  })

  it("экранирует Windows-пути: ':' в URLPattern — синтаксис групп, а не литерал", () => {
    const patterns = buildAllowedUrlPatterns(["C:\\work\\proj"], [])

    // Без экранирования конструктор URLPattern выбросил бы исключение.
    expect(() => patterns.map((p) => new URLPattern(p))).not.toThrow()
    expect(allowed(patterns, "file:///C:/work/proj/a.txt")).toBe(true)
    expect(allowed(patterns, "file:///C:/other/a.txt")).toBe(false)
  })
})

describe("resolveServerConfig: раскрытие сетевых плейсхолдеров", () => {
  const chrome = { command: "npx", args: ["chrome-devtools-mcp", "{{ALLOWED_URL_PATTERNS_ARGS}}"] } as ServerConfig
  const playwright = { command: "npx", args: ["@playwright/mcp", "{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}"] } as ServerConfig

  it("повторяет --allowedUrlPattern для каждого паттерна (флаг принимает массив)", () => {
    const args = resolveServerConfig(chrome, ["/work"], ["example.com"]).args!

    const flagCount = args.filter((a) => a === "--allowedUrlPattern").length
    expect(flagCount).toBeGreaterThan(1)
    // Каждому флагу соответствует значение, а плейсхолдер не утёк в аргументы.
    expect(args.length).toBe(1 + flagCount * 2)
    expect(args).not.toContain("{{ALLOWED_URL_PATTERNS_ARGS}}")
  })

  it("передаёт playwright origin'ы через ';' одним значением", () => {
    const args = resolveServerConfig(playwright, ["/work"], ["a.com", "b.com"]).args!

    expect(args).toEqual(["@playwright/mcp", "--allowed-origins", "a.com;b.com"])
  })

  it("без разрешённых сайтов playwright получает --blocked-origins * (запрет всего)", () => {
    // Регрессия на fail-open: замер живым сервером показал, что БЕЗ флагов playwright
    // пропускает любой внешний адрес (http://google.com/ проходит). Пустой список в
    // хабе означает «запрещено всё», поэтому подставляем deny-all.
    const args = resolveServerConfig(playwright, ["/work"], []).args!

    expect(args).toEqual(["@playwright/mcp", "--blocked-origins", "*"])
    // Пустой --allowed-origins недопустим: playwright трактует его как «разрешено всё».
    expect(args).not.toContain("--allowed-origins")
  })

  it("галочка директорий стоит: playwright НЕ получает --allow-unrestricted-file-access", () => {
    // Штатное поведение playwright (сказано в его --help): доступ к диску ограничен
    // рабочими корнями, навигация на file:// запрещена. Это и нужно, пока галочка стоит.
    const args = resolveServerConfig(playwright, ["/work"], ["a.com"], true, true).args!

    expect(args).not.toContain("--allow-unrestricted-file-access")
  })

  it("галочка директорий снята: playwright получает --allow-unrestricted-file-access", () => {
    // Списком путей playwright не управляется — только «рабочие корни» либо «весь диск».
    // Поэтому снятая галочка открывает любой file://-адрес.
    const args = resolveServerConfig(playwright, ["/work"], ["a.com"], true, false).args!

    expect(args).toContain("--allow-unrestricted-file-access")
    // Правила по сайтам при этом сохраняются: галочка сайтов осталась стоять.
    expect(args).toContain("--allowed-origins")
  })

  it("сняты обе галочки: playwright открыт по диску и без фильтра сайтов", () => {
    const args = resolveServerConfig(playwright, ["/work"], ["a.com"], false, false).args!

    expect(args).toEqual(["@playwright/mcp", "--allow-unrestricted-file-access"])
    expect(args).not.toContain("--allowed-origins")
    expect(args).not.toContain("--blocked-origins")
  })

  it("без сайтов chrome всё равно получает file://-паттерны из директорий", () => {
    // Иначе фильтр отсутствовал бы вовсе и браузер ходил бы куда угодно.
    const args = resolveServerConfig(chrome, ["/work"], []).args!

    expect(args).toContain("--allowedUrlPattern")
    expect(args.some((a) => a.startsWith("file:///work"))).toBe(true)
  })

  it("совместим со старой сигнатурой из двух аргументов", () => {
    // Вызов без списка сайтов не должен падать: часть кода передаёт только директории.
    expect(() => resolveServerConfig(chrome, ["/work"])).not.toThrow()
  })
})

describe("галочка «применять список сайтов» (originsEnforced=false)", () => {
  const chromeCfg: ServerConfig = {
    command: "npx",
    args: ["chrome-devtools-mcp", "{{ALLOWED_URL_PATTERNS_ARGS}}"],
    enabled: true,
  }
  const playwrightCfg: ServerConfig = {
    command: "npx",
    args: ["playwright-mcp", "{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}"],
    enabled: true,
  }

  it("снятая галочка разрешает любой сайт даже при пустом списке", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], [], false)

    expect(allowed(patterns, "http://google.com/x")).toBe(true)
    expect(allowed(patterns, "https://evil.com/y")).toBe(true)
    expect(allowed(patterns, "http://169.254.169.254/latest/meta-data")).toBe(true)
  })

  it("снятая галочка сайтов НЕ открывает диск: file:// в границах директорий", () => {
    // Главное свойство: галочка сайтов относится к сайтам, а не к файлам. Подстановка
    // по схеме http/https с file://-адресом не совпадает, поэтому /etc/passwd закрыт.
    // Диском управляет отдельная галочка директорий (dirsEnforced), она здесь стоит.
    const patterns = buildAllowedUrlPatterns(["/work"], [], false, true)

    expect(allowed(patterns, "file:///work/a.txt")).toBe(true)
    expect(allowed(patterns, "file:///etc/passwd")).toBe(false)
  })

  it("снятая галочка не выключает проверку путей в аргументах вызова", () => {
    expect(findDisallowedPath({ url: "file:///etc/passwd" }, ["/work"])).toBe("file:///etc/passwd")
  })

  it("hub-guard пропускает любой адрес при снятой галочке и держит при поднятой", () => {
    expect(findDisallowedOrigin({ url: "https://evil.com" }, [], false)).toBeNull()
    expect(findDisallowedOrigin({ url: "https://evil.com" }, [], true)).toBe("https://evil.com")
    // Значение по умолчанию — проверка ВКЛЮЧЕНА: старые вызовы без флага не должны
    // молча превращаться в «разрешено всё».
    expect(findDisallowedOrigin({ url: "https://evil.com" }, [])).toBe("https://evil.com")
  })

  it("playwright при снятой галочке не получает флагов, при поднятой — блокировку", () => {
    const off = resolveServerConfig(playwrightCfg, ["/work"], [], false).args ?? []
    expect(off).toEqual(["playwright-mcp"])

    // Пустой список с поднятой галочкой = запретить всё (замер: без флага playwright
    // пропускает любой внешний адрес).
    const on = resolveServerConfig(playwrightCfg, ["/work"], [], true).args ?? []
    expect(on).toEqual(["playwright-mcp", "--blocked-origins", "*"])
  })

  it("chrome-devtools при снятой галочке получает подстановки по схеме", () => {
    const args = resolveServerConfig(chromeCfg, ["/work"], [], false).args ?? []
    expect(args).toContain("http://*:*/*")
    expect(args).toContain("https://*:*/*")
    // file://-паттерны директорий остаются на месте.
    expect(args.some((a) => a.startsWith("file:///work"))).toBe(true)
  })

  it("поднятая галочка возвращает список к действию без его потери", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], ["example.com"], true)

    expect(allowed(patterns, "https://example.com/x")).toBe(true)
    expect(allowed(patterns, "https://evil.com/x")).toBe(false)
  })
})

describe("findDisallowedPath: пустой список директорий", () => {
  it("запрещает все пути, а не разрешает (регрессия: fail-open)", () => {
    // Раньше здесь стоял ранний `return null`, и пустой список пропускал любой путь.
    expect(findDisallowedPath({ path: "/etc/passwd" }, [])).toBe("/etc/passwd")
    expect(findDisallowedPath({ url: "file:///etc/passwd" }, [])).toBe("file:///etc/passwd")
  })

  it("не мешает аргументам без путей", () => {
    expect(findDisallowedPath({ query: "hello" }, [])).toBeNull()
  })
})

describe("галочка «применять список директорий» (dirsEnforced=false)", () => {
  const chromeCfg: ServerConfig = {
    command: "npx",
    args: ["chrome-devtools-mcp", "{{ALLOWED_URL_PATTERNS_ARGS}}"],
    enabled: true,
  }

  it("снятая галочка открывает браузеру любой file://, включая UNC", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], ["example.com"], true, false)

    expect(allowed(patterns, "file:///etc/passwd")).toBe(true)
    expect(allowed(patterns, "file:///C:/secret.txt")).toBe(true)
    expect(allowed(patterns, "file://server/share/x")).toBe(true)
  })

  it("снятая галочка НЕ открывает сайты: список сайтов продолжает действовать", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], ["example.com"], true, false)

    expect(allowed(patterns, "https://example.com/x")).toBe(true)
    expect(allowed(patterns, "https://evil.com/x")).toBe(false)
  })

  it("поднятая галочка держит file:// в границах директорий", () => {
    const patterns = buildAllowedUrlPatterns(["/work"], [], true, true)

    expect(allowed(patterns, "file:///work/a.txt")).toBe(true)
    expect(allowed(patterns, "file:///etc/passwd")).toBe(false)
  })

  it("снятая галочка выключает проверку путей в аргументах вызова", () => {
    expect(findDisallowedPath({ path: "/etc/passwd" }, ["/work"], false)).toBeNull()
    expect(findDisallowedPath({ url: "file:///etc/passwd" }, ["/work"], false)).toBeNull()
    // Значение по умолчанию — проверка ВКЛЮЧЕНА: вызовы без флага не должны молча
    // превращаться в «разрешено всё».
    expect(findDisallowedPath({ path: "/etc/passwd" }, ["/work"])).toBe("/etc/passwd")
  })

  it("сняты обе галочки — фильтр браузеру не передаётся вовсе", () => {
    expect(buildAllowedUrlPatterns(["/work"], ["example.com"], false, false)).toEqual([])

    const args = resolveServerConfig(chromeCfg, ["/work"], [], false, false).args ?? []
    expect(args).toEqual(["chrome-devtools-mcp"])
  })

  it("chrome-devtools получает подстановку file:// вместо списка директорий", () => {
    const args = resolveServerConfig(chromeCfg, ["/work"], ["example.com"], true, false).args ?? []

    expect(args).toContain("file://*")
    expect(args.some((a) => a.startsWith("file:///work"))).toBe(false)
  })
})
