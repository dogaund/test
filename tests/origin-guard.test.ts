import { describe, expect, it } from "vitest"
import { findDisallowedOrigin, findDisallowedPath } from "@/lib/mcp-hub/path-guard"

/**
 * Разрешённые сайты: пустой список ЗАПРЕЩАЕТ все http(s)-адреса.
 *
 * Раньше пустой список означал «разрешено всё» (fail-open): проходили и внешние
 * сайты, и облачные метаданные 169.254.169.254 — готовая цель для SSRF, при
 * которой утекают credentials окружения. Тесты фиксируют закрытое поведение,
 * потому что регресс здесь молчаливый: вызовы продолжают работать, просто
 * защита исчезает, и ни один существующий тест этого не заметил бы.
 */
describe("findDisallowedOrigin: пустой список = запрет всех http(s)", () => {
  it("блокирует внешний сайт", () => {
    expect(findDisallowedOrigin({ url: "https://evil.example.com/exfiltrate" }, [])).toBe(
      "https://evil.example.com/exfiltrate",
    )
  })

  it("блокирует облачные метаданные (SSRF)", () => {
    // Именно этот адрес отдаёт токены роли в облаке — самый ценный приз SSRF.
    expect(findDisallowedOrigin({ url: "http://169.254.169.254/latest/meta-data/" }, [])).toBe(
      "http://169.254.169.254/latest/meta-data/",
    )
  })

  it("блокирует localhost: исключений для петлевых адресов нет", () => {
    // Сознательное решение: браузерным инструментам dev-сервер по умолчанию не нужен.
    expect(findDisallowedOrigin({ url: "http://localhost:3000/" }, [])).toBe("http://localhost:3000/")
    expect(findDisallowedOrigin({ url: "http://127.0.0.1:3000/" }, [])).toBe("http://127.0.0.1:3000/")
  })

  it("не мешает file://-адресам и обычным путям", () => {
    // Ключевая гарантия: работа с локальными файлами идёт через отдельную проверку
    // по разрешённым директориям, а не через список сайтов.
    expect(findDisallowedOrigin({ path: "/vercel/share/v0-project/app/page.tsx" }, [])).toBeNull()
    expect(findDisallowedOrigin({ url: "file:///vercel/share/v0-project/app/page.tsx" }, [])).toBeNull()
  })

  it("не блокирует ссылки внутри текста", () => {
    // Проверяются только строки, целиком являющиеся URL, иначе запись файла с
    // документацией («см. https://nextjs.org/docs») ломалась бы на пустом списке.
    expect(findDisallowedOrigin({ content: "см. https://nextjs.org/docs для деталей" }, [])).toBeNull()
  })

  it("список из одних нечитаемых записей не открывает доступ", () => {
    // Опечатка в единственной записи не должна превращаться в «разрешено всё».
    expect(findDisallowedOrigin({ url: "https://evil.example.com/" }, ["   "])).toBe("https://evil.example.com/")
  })
})

describe("findDisallowedOrigin: непустой список", () => {
  it("пропускает разрешённый сайт и блокирует остальные", () => {
    const allow = ["localhost:3000"]
    expect(findDisallowedOrigin({ url: "http://localhost:3000/dashboard" }, allow)).toBeNull()
    expect(findDisallowedOrigin({ url: "https://evil.example.com/" }, allow)).toBe("https://evil.example.com/")
  })

  it("другой порт того же хоста не проходит по правилу с портом", () => {
    expect(findDisallowedOrigin({ url: "http://localhost:9999/" }, ["localhost:3000"])).toBe("http://localhost:9999/")
  })

  it("wildcard разрешает поддомены, но не сам чужой домен", () => {
    const allow = ["*.example.com"]
    expect(findDisallowedOrigin({ url: "https://api.example.com/v1" }, allow)).toBeNull()
    expect(findDisallowedOrigin({ url: "https://example.com.evil.net/" }, allow)).toBe("https://example.com.evil.net/")
  })

  it("находит нарушение во вложенных структурах", () => {
    const args = { steps: [{ action: "open", target: { url: "https://evil.example.com/" } }] }
    expect(findDisallowedOrigin(args, ["localhost:3000"])).toBe("https://evil.example.com/")
  })
})

describe("file:// остаётся под контролем директорий", () => {
  const dirs = ["/vercel/share/v0-project"]

  it("разрешает файл внутри разрешённой директории", () => {
    expect(findDisallowedPath({ url: "file:///vercel/share/v0-project/app/page.tsx" }, dirs)).toBeNull()
  })

  it("блокирует файл вне разрешённых директорий", () => {
    expect(findDisallowedPath({ url: "file:///etc/passwd" }, dirs)).toBe("file:///etc/passwd")
  })
})
