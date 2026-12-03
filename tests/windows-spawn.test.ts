import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * Д63: Windows-совместимость запуска MCP-серверов.
 *
 * Контекст ошибки, которую эти тесты закрепляют. Я утверждал, что хаб не заработает на
 * Windows, потому что SDK создаёт процесс с `shell: false`, а `npx` там — это `npx.cmd`,
 * который Node без shell запускать отказывается. Утверждение было НЕВЕРНЫМ: SDK
 * запускает процессы через `cross-spawn`, который ровно эту задачу и решает — находит
 * `npx.cmd` по `PATHEXT` и заворачивает вызов в `cmd.exe /d /s /c` с корректным
 * экранированием. Своя обёртка поверх неё была лишней и ломала бы её экранирование.
 *
 * Тесты проверяют не «строчку кода», а инвариант: и хаб, и стенд замеров поднимают
 * серверы через cross-spawn. Если кто-то заменит его на сырой `node:child_process`,
 * Windows-запуск сломается молча — на Linux-агенте такую регрессию не видно вообще,
 * поэтому нужен именно статический тест.
 */
const ROOT = process.cwd()
const read = (p: string) => readFileSync(path.join(ROOT, p), "utf8")

describe("Д63: запуск процессов совместим с Windows", () => {
  it("SDK использует cross-spawn — своя обёртка cmd.exe не нужна", () => {
    // Источник истины — установленный SDK, а не моя память о нём.
    const sdk = read("node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js")
    expect(sdk).toContain('require("cross-spawn")')
    // shell:false там действительно есть — но он безвреден именно потому, что
    // cross-spawn сам подставляет cmd.exe. Проверяем оба факта вместе, чтобы
    // объяснение не разъехалось с кодом.
    expect(sdk).toContain("shell: false")
  })

  it("cross-spawn заворачивает не-исполняемые команды в cmd.exe /d /s /c", () => {
    // Ровно тот механизм, который делает npx.cmd запускаемым на Windows.
    const parse = read("node_modules/cross-spawn/lib/parse.js")
    expect(parse).toContain("'/d', '/s', '/c'")
    expect(parse).toContain("comspec")
    // windowsVerbatimArguments — признак того, что экранирование уже сделано за нас;
    // повторная обёртка сверху сломала бы его.
    expect(parse).toContain("windowsVerbatimArguments")
  })

  it("хаб передаёт команду в транспорт БЕЗ своей cmd.exe-обёртки", () => {
    // ARCH7 §2.5 (этап 7.5): manager.ts упразднён, stdio-транспорт создаёт
    // server-lifecycle.ts (подключение транспортов).
    const lifecycle = read("lib/mcp-hub/server-lifecycle.ts")
    expect(lifecycle).toContain("new StdioClientTransport(")
    expect(lifecycle).not.toContain("resolveSpawnCommand")
    // Двойная обёртка (`cmd.exe /c cmd.exe /c ...`) — именно то, что сломало бы
    // экранирование cross-spawn, включая двойной escape для cmd-shim'ов.
    expect(lifecycle).not.toMatch(/command:\s*["']cmd\.exe["']/)
  })

  it("стенд замеров поднимает серверы тем же cross-spawn, что и хаб", () => {
    // Иначе стенд мерил бы не тот способ запуска, который используется в работе,
    // и на Windows падал бы там, где хаб работает.
    const harness = read("scripts/measure-mcp-memory.mjs")
    expect(harness).toContain('from "cross-spawn"')
    expect(harness).not.toMatch(/import\s*\{[^}]*\bspawn\b[^}]*\}\s*from\s*"node:child_process"/)
  })

  it("cross-spawn объявлен в зависимостях, а не подтянут транзитивно", () => {
    // Стенд импортирует его напрямую: без явной записи в package.json установка
    // на чистой машине могла бы его не получить.
    const pkg = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const all = { ...pkg.dependencies, ...pkg.devDependencies }
    expect(all["cross-spawn"]).toBeDefined()
  })
})
