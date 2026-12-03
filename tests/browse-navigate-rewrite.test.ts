import { describe, expect, it } from "vitest"
import { hubOrigin, normalizeNavigateTarget, unwrapBrowseUrlsForGuard } from "../lib/mcp-hub/browse-proxy"
import { dirToFileProxyUrlPatterns, findDisallowedOrigin, findDisallowedPath } from "../lib/mcp-hub/path-guard"

const origin = hubOrigin()

describe("normalizeNavigateTarget: локальные цели навигации → URL прокси хаба", () => {
  it("относительный путь прокси получает origin хаба", () => {
    expect(normalizeNavigateTarget("/api/agent/browse/file/vercel/share/v0-project/index.html")).toBe(
      `${origin}/api/agent/browse/file/vercel/share/v0-project/index.html`,
    )
  })

  it("голый абсолютный путь ФС уходит в файловую схему", () => {
    expect(normalizeNavigateTarget("/vercel/share/v0-project/index.html")).toBe(
      `${origin}/api/agent/browse/file/vercel/share/v0-project/index.html`,
    )
  })

  it("file:// URL уходит в файловую схему", () => {
    expect(normalizeNavigateTarget("file:///vercel/share/v0-project/index.html")).toBe(
      `${origin}/api/agent/browse/file/vercel/share/v0-project/index.html`,
    )
  })

  it("Windows-пути: голый и file:///C:/", () => {
    expect(normalizeNavigateTarget("C:\\projects\\app\\index.html")).toBe(
      `${origin}/api/agent/browse/file/C%3A/projects/app/index.html`,
    )
    expect(normalizeNavigateTarget("file:///C:/projects/app/index.html")).toBe(
      `${origin}/api/agent/browse/file/C%3A/projects/app/index.html`,
    )
  })

  it("обычные http(s)/about и UNC не трогает", () => {
    expect(normalizeNavigateTarget("https://example.com/page")).toBeNull()
    expect(normalizeNavigateTarget("http://localhost:5173")).toBeNull()
    expect(normalizeNavigateTarget("about:blank")).toBeNull()
    expect(normalizeNavigateTarget("//server/share/x.html")).toBeNull()
  })
})

describe("unwrapBrowseUrlsForGuard: прокси не обходит guard'ы", () => {
  const allowedDirs = ["/vercel/share/v0-project"]

  it("файловая схема разворачивается в путь ФС и проверяется guard'ом директорий", () => {
    const good = unwrapBrowseUrlsForGuard({ url: `${origin}/api/agent/browse/file/vercel/share/v0-project/index.html` })
    expect(findDisallowedPath(good, allowedDirs)).toBeNull()

    const evil = unwrapBrowseUrlsForGuard({ url: `${origin}/api/agent/browse/file/etc/passwd` })
    expect(findDisallowedPath(evil, allowedDirs)).toBe("/etc/passwd")
  })

  it("http-схема разворачивается в исходный адрес и проверяется guard'ом сайтов", () => {
    const wrapped = unwrapBrowseUrlsForGuard({ url: `${origin}/api/agent/browse/https/evil.com/steal` })
    expect(findDisallowedOrigin(wrapped, ["example.com"])).toBe("https://evil.com/steal")
    expect(findDisallowedOrigin(wrapped, ["evil.com"])).toBeNull()
  })

  it("строки без префикса прокси проходят без изменений (вложенно)", () => {
    const args = { a: "https://example.com", nested: { b: ["/tmp/x", 42] } }
    expect(unwrapBrowseUrlsForGuard(args)).toEqual(args)
  })

  it("полный цикл: нормализованный голый путь остаётся под контролем guard'а", () => {
    // Агент попросил /etc/passwd голым путём: нормализация завернёт в прокси,
    // развёртка вернёт путь — и guard его отсечёт. Обхода нет.
    const rewritten = normalizeNavigateTarget("/etc/passwd")
    expect(rewritten).not.toBeNull()
    const unwrapped = unwrapBrowseUrlsForGuard({ url: rewritten })
    expect(findDisallowedPath(unwrapped, allowedDirs)).toBe("/etc/passwd")
  })

  it("Windows-круг: перезапись → развёртка → guard директорий", () => {
    const winDirs = ["C:\\projects\\app"]
    // Путь внутри разрешённой директории проходит…
    const ok = unwrapBrowseUrlsForGuard({ url: normalizeNavigateTarget("C:\\projects\\app\\index.html") })
    expect(findDisallowedPath(ok, winDirs)).toBeNull()
    // …а системный — отсекается, включая форму file:///C:/.
    const evil = unwrapBrowseUrlsForGuard({ url: normalizeNavigateTarget("file:///C:/Windows/System32/config/SAM") })
    expect(findDisallowedPath(evil, winDirs)).toBeTruthy()
  })
})

describe("dirToFileProxyUrlPatterns: сетевой фильтр браузера пропускает перезаписанные URL", () => {
  // Матчим ровно тем движком, что и chrome-devtools-mcp: URLPattern.
  const matches = (patterns: string[], url: string) => patterns.some((p) => new URLPattern(p).test(url))

  it("POSIX: перезаписанный URL проходит, чужой путь и чужой сервис — нет", () => {
    const patterns = dirToFileProxyUrlPatterns("/vercel/share/v0-project")
    expect(matches(patterns, normalizeNavigateTarget("/vercel/share/v0-project/index.html")!)).toBe(true)
    expect(matches(patterns, normalizeNavigateTarget("/etc/passwd")!)).toBe(false)
    expect(matches(patterns, "http://127.0.0.1:9999/api/evil")).toBe(false)
  })

  it("Windows: паттерн директории матчит перезаписанный C:\\-путь (кодировка C%3A совпадает)", () => {
    const patterns = dirToFileProxyUrlPatterns("C:\\projects\\app")
    expect(matches(patterns, normalizeNavigateTarget("C:\\projects\\app\\index.html")!)).toBe(true)
    expect(matches(patterns, normalizeNavigateTarget("file:///C:/projects/app/sub/page.html")!)).toBe(true)
    expect(matches(patterns, normalizeNavigateTarget("C:\\Windows\\System32\\config\\SAM")!)).toBe(false)
  })
})
