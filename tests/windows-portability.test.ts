import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

import serversConfig from "./fixtures/mcp-servers.json"
import { dropMissingExecutablePath } from "@/lib/mcp-hub/config"
import { findDisallowedPath } from "@/lib/mcp-hub/path-guard"

/**
 * Переносимость на Windows/macOS (Д64).
 *
 * Проверять приходится косвенно: агент работает на Linux, и ветки, зависящие от
 * платформы, здесь просто не исполняются. Поэтому тесты бьют по чистым функциям с
 * подставленными данными, а не по `process.platform`.
 */
describe("Д64: переносимость на другие ОС", () => {
  it("несуществующий путь к бинарю выбрасывается вместе с флагом", () => {
    // Ключевая деталь: удалить надо И флаг, И значение. Если убрать только значение,
    // «--executablePath» съест следующий аргумент и сервер получит битую команду.
    const args = ["-y", "chrome-devtools-mcp@latest", "--executablePath", "C:\\nope\\chrome.exe", "--headless"]
    expect(dropMissingExecutablePath(args)).toEqual(["-y", "chrome-devtools-mcp@latest", "--headless"])
  })

  it("существующий путь к бинарю сохраняется", () => {
    // Иначе «починка» сломала бы рабочую конфигурацию этой машины.
    const real = process.execPath // гарантированно существует на любой ОС
    const args = ["--executablePath", real, "--headless"]
    expect(dropMissingExecutablePath(args)).toEqual(args)
  })

  it("форма --flag=значение обрабатывается тоже", () => {
    expect(dropMissingExecutablePath([`--executablePath=${process.execPath}`])).toEqual([
      `--executablePath=${process.execPath}`,
    ])
    expect(dropMissingExecutablePath(["--executablePath=/nope/chrome", "--headless"])).toEqual(["--headless"])
  })

  it("ни один сервер не получает путь к отсутствующему бинарю", () => {
    // Инвариант именно такой: путь в конфиге МОЖЕТ быть несуществующим (он привязан к
    // машине и легко устаревает — так и оказалось с chrome-devtools в этом репозитории),
    // но до запуска дойти не должен. Требовать существования пути было бы неверно:
    // конфиг один, а машин много.
    // Аудит тестов ARCH4 (§5.3): прежде при конфиге без --executablePath
    // проходил ПУСТОЙ кейс (нуль assertions — поймано requireAssertions).
    // Теперь конфиг реально отсканирован (не пуст) и каждая оставшаяся
    // пара --executablePath указывает на существующий бинарь.
    const servers = (serversConfig as { mcpServers: Record<string, { args?: string[] }> }).mcpServers
    expect(Object.keys(servers).length, "конфиг серверов пуст — инвариант проверять нечего").toBeGreaterThan(0)
    for (const [name, cfg] of Object.entries(servers)) {
      const resolved = dropMissingExecutablePath(cfg.args) ?? []
      for (let i = 0; i < resolved.length; i++) {
        if (resolved[i] !== "--executablePath") continue
        expect(fs.existsSync(resolved[i + 1]), `сервер ${name}: остался путь к несуществующему бинарю`).toBe(true)
      }
    }
  })

  it("корень диска Windows как разрешённый каталог не блокирует доступ", () => {
    // Регресс: "C:\" канонизуется в "c:" и терял признак Windows-пути, из-за чего
    // разделитель брался от хоста ("/" на Linux) и доступ ложно запрещался.
    expect(findDisallowedPath({ p: "C:\\work\\file.txt" }, ["C:\\"])).toBeNull()
    expect(findDisallowedPath({ p: "C:/work/file.txt" }, ["c:\\"])).toBeNull()
  })

  it("выход за пределы разрешённого каталога Windows по-прежнему запрещён", () => {
    // Обратная сторона: послабление не должно открыть чужой диск или соседний каталог.
    expect(findDisallowedPath({ p: "D:\\secrets\\x" }, ["C:\\"])).toBe("D:\\secrets\\x")
    expect(findDisallowedPath({ p: "C:\\other\\x" }, ["C:\\work"])).toBe("C:\\other\\x")
    // Приставка-обманка: "C:\work-secret" не внутри "C:\work".
    expect(findDisallowedPath({ p: "C:\\work-secret\\x" }, ["C:\\work"])).toBe("C:\\work-secret\\x")
  })

  it("в исходниках приложения нет линуксовых /proc и ps", () => {
    // Стенд замеров имеет платформенные ветки, а рантайм хаба обязан быть переносимым.
    const root = path.join(process.cwd(), "lib", "mcp-hub")
    const files: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (e.name.endsWith(".ts")) files.push(full)
      }
    }
    walk(root)
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8")
      // Исключаем комментарии: они упоминают /proc при объяснении решений.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|\*).*$/gm, "")
      expect(code, `${path.basename(f)}: чтение /proc не работает на Windows`).not.toMatch(/readFileSync\(\s*[`"']\/proc/)
      expect(code, `${path.basename(f)}: утилита ps есть только в POSIX`).not.toMatch(/["'`]ps -eo/)
    }
  })
})
