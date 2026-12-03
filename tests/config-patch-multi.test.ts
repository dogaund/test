/**
 * PATCH /api/config: применение НЕСКОЛЬКИХ полей за один запрос.
 *
 * Зачем тест: раньше каждое поле завершалось `return NextResponse.json(...)`, поэтому
 * из тела `{lazyStart, idleShutdownMinutes}` применялось только первое поле, а остальные
 * молча терялись — ответ был 200, ошибки не было, в логе тоже. Баг не проявлялся в UI,
 * потому что дашборд шлёт поля по одному, и обнаружился только при ручном запросе:
 * таймаут простоя остался null, из-за чего гашение простаивающих серверов не работало.
 *
 * ARCH7 7.5: сеттеров-зеркал у хаба нет. Маршрут пишет каждое поле функцией
 * config.ts (здесь — шпионы writeX), а побочные действия прежних сеттеров
 * выполняет один вызов applySettingsChange(ключи, снимок-до) после всех записей
 * и ДО перезапуска серверов.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

// S13: vi.mock поднимается над всем файлом, поэтому фабрика ниже видит `record`/`calls`
// раньше, чем выполнится их обычный top-level const — ReferenceError (TDZ). vi.hoisted
// поднимает само значение вместе с mock-вызовами и чинит порядок инициализации.
const { calls, record } = vi.hoisted(() => {
  const calls: string[] = []
  const record = (label: string) => (v: unknown) => {
    calls.push(`${label}=${v === null ? "null" : typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    return { kind: "config" }
  }
  return { calls, record }
})

const manager = {
  ensureStarted: vi.fn(),
  ensureInitialized: vi.fn(async () => {}),
  reloadConfig: vi.fn(async () => {}),
  settings: vi.fn(() => ({ kind: "settings-before" })),
  applySettingsChange: vi.fn<(keys: readonly string[], before: unknown) => Promise<void>>(async () => {}),
  // Перезапуск серверов теперь один на весь запрос: и каталоги, и сайты помечают
  // устаревшие плейсхолдеры, а роут перезапускает затронутые серверы в конце.
  // Аргументы указаны явно, иначе mock.calls[0][0] выводится как never/undefined
  // и проверка списка плейсхолдеров не типизируется.
  restartServersUsingPlaceholders: vi.fn<(placeholders: string[], reason: string) => Promise<string[]>>(async () => ["filesystem"]),
  getSnapshot: vi.fn(() => ({ servers: [], kind: "snapshot" })),
}

vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), 
  guardDashboardRequest: vi.fn(async () => null),
}))

vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), 
  getHubManager: () => manager,
}))

vi.mock("@/lib/mcp-hub/agent/core/policy/settings-snapshot", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/core/policy/settings-snapshot")>()), 
  readHubConfig: () => ({ kind: "config" }),
}))

// Настоящие writeX пишут в settings.json — в тесте не нужны: шпионы фиксируют значения.
vi.mock("@/lib/mcp-hub/config", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/config")>()), 
  writeAuth: vi.fn(() => ({ kind: "config", auth: { enabled: true, token: "t" } })),
  writeAllowedOrigins: vi.fn(() => ({ kind: "config", allowedOrigins: [] })),
  writeAllowedDirectories: vi.fn(() => ({ kind: "config", allowedDirectories: [] })),
  writeBashEnabled: vi.fn(() => ({ kind: "config", bashEnabled: true })),
  writeLlmProxy: vi.fn((llmProxy: { enabled: boolean; url: string; bypassLocalhost: boolean }) => ({ kind: "config", llmProxy })),
  writePlaywrightPanel: vi.fn((playwrightPanel: unknown) => ({ kind: "config", playwrightPanel })),
  writeLazyStart: vi.fn(record("lazyStart")),
  writeIdleShutdownMinutes: vi.fn(record("idle")),
  writeSearchSettings: vi.fn((v: { semanticEnabled?: boolean }) => record("semantic")(v.semanticEnabled)),
  writeScreenshotJpegQuality: vi.fn(record("jpeg")),
  writeCleanResults: vi.fn(record("clean")),
  writeMaxResultChars: vi.fn(record("maxChars")),
}))

// Статический импорт безопасен: vi.mock поднимается выше импортов, поэтому роут
// получает уже подменённые модули (top-level await ломал проверку типов).
import { PATCH } from "@/app/api/config/route"
import { writeBashEnabled, writeCleanResults, writeLazyStart, writePlaywrightPanel } from "@/lib/mcp-hub/config"

function patch(body: unknown) {
  return PATCH(
    new Request("http://localhost/api/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  calls.length = 0
  vi.clearAllMocks()
})

it("saves panel mode and reloads the affected source", async () => {
  vi.clearAllMocks()
  const playwrightPanel = { enabled: true, cdpEndpoint: "http://127.0.0.1:9222/", hubOrigin: "http://localhost:3000" }
  const response = await patch({ playwrightPanel })
  expect(response.status).toBe(200)
  expect(writePlaywrightPanel).toHaveBeenCalledWith(playwrightPanel)
  expect(manager.reloadConfig).toHaveBeenCalledTimes(1)
})

it("rejects an invalid mode before applying another setting", async () => {
  vi.clearAllMocks()
  const response = await patch({ cleanResults: true, playwrightPanel: { enabled: true, cdpEndpoint: "file:///tmp/cdp", hubOrigin: "" } })
  expect(response.status).toBe(400)
  expect(writePlaywrightPanel).not.toHaveBeenCalled()
  expect(writeCleanResults).not.toHaveBeenCalled()
  expect(manager.applySettingsChange).not.toHaveBeenCalled()
})

describe("PATCH /api/config: несколько полей в одном запросе", () => {
  it("применяет и lazyStart, и idleShutdownMinutes (регрессия: терялось второе поле)", async () => {
    const res = await patch({ lazyStart: true, idleShutdownMinutes: 5 })

    expect(res.status).toBe(200)
    expect(calls).toContain("lazyStart=true")
    expect(calls).toContain("idle=5")
    // Одна реакция хаба на оба поля, снимок «до» — из manager.settings().
    expect(manager.applySettingsChange).toHaveBeenCalledTimes(1)
    expect(manager.applySettingsChange.mock.calls[0][0]).toEqual(["lazyStart", "idleShutdownMinutes"])
    expect(manager.applySettingsChange.mock.calls[0][1]).toEqual({ kind: "settings-before" })
  })

  it("применяет все поля разных типов за один запрос", async () => {
    const res = await patch({
      cleanResults: true,
      maxResultChars: 5000,
      screenshotJpegQuality: 70,
      search: { semanticEnabled: false },
    })

    expect(res.status).toBe(200)
    expect(calls).toEqual(
      expect.arrayContaining(["clean=true", "maxChars=5000", "jpeg=70", "semantic=false"]),
    )
    expect(manager.applySettingsChange.mock.calls[0][0]).toEqual(["maxResultChars", "cleanResults", "screenshotJpegQuality", "search"])
  })

  it("0 в лимите означает «без ограничения» и превращается в null", async () => {
    await patch({ idleShutdownMinutes: 0, maxResultChars: 0 })

    expect(calls).toContain("idle=null")
    expect(calls).toContain("maxChars=null")
  })

  it("отвечает снапшотом, когда конфиг на диск не писался", async () => {
    const res = await patch({ lazyStart: false })

    await expect(res.json()).resolves.toMatchObject({ kind: "snapshot" })
  })
})

describe("PATCH /api/config: проверка значений", () => {
  it("отклоняет неверный тип и НЕ применяет ничего из запроса", async () => {
    const res = await patch({ lazyStart: "да", idleShutdownMinutes: 5 })

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("lazyStart") })
    // Ключевое: при ошибке валидации запрос не должен применяться частично.
    expect(calls).not.toContain("idle=5")
  })

  it("сообщает об отсутствии известных полей, а не о путях каталогов", async () => {
    const res = await patch({})

    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toContain("не содержит ни одного известного поля")
    expect(body.error).not.toContain("абсолютных путей")
  })

  it("по-прежнему проверяет абсолютность путей в allowedDirectories", async () => {
    const res = await patch({ allowedDirectories: ["relative/path"] })

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("абсолютных путей"),
    })
  })

  it("не включает Bash, если более позднее поле каталогов невалидно", async () => {
    const config = await import("@/lib/mcp-hub/config")
    const res = await patch({ bashEnabled: true, allowedDirectories: "invalid-value" })
    expect(res.status).toBe(400)
    expect(config.writeAllowedDirectories).not.toHaveBeenCalled()
    expect(writeBashEnabled).not.toHaveBeenCalled()
    expect(manager.applySettingsChange).not.toHaveBeenCalled()
  })

  it("не применяет ранние поля при ошибке в auth", async () => {
    const res = await patch({ lazyStart: true, auth: { enabled: "yes" } })
    expect(res.status).toBe(400)
    expect(writeLazyStart).not.toHaveBeenCalled()
    expect(manager.applySettingsChange).not.toHaveBeenCalled()
  })

  it("не применяет остальные настройки при невалидном LLM-прокси", async () => {
    const res = await patch({ bashEnabled: true, llmProxy: { enabled: true, url: "file:///x", bypassLocalhost: true } })
    expect(res.status).toBe(400)
    expect(writeBashEnabled).not.toHaveBeenCalled()
  })

  it("сохраняет LLM-прокси как часть конфига", async () => {
    const llmProxy = { enabled: true, url: "http://127.0.0.1:3128", bypassLocalhost: true }
    const res = await patch({ llmProxy })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ kind: "config", llmProxy })
  })
})

describe("PATCH /api/config: форма ответа для записей на диск", () => {
  it("возвращает конфиг и список перезапущенных серверов для каталогов", async () => {
    const res = await patch({ allowedDirectories: ["/tmp/work"] })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      kind: "config",
      restartedServers: ["filesystem"],
    })
    expect(manager.applySettingsChange.mock.calls[0][0]).toEqual(["allowedDirectories"])
  })

  it("реакции и перезапуск идут последними, чтобы подхватить остальные настройки", async () => {
    await patch({ lazyStart: true, allowedDirectories: ["/tmp/work"] })

    expect(writeLazyStart).toHaveBeenCalled()
    expect(manager.applySettingsChange).toHaveBeenCalled()
    expect(manager.restartServersUsingPlaceholders).toHaveBeenCalled()
    const writeOrder = vi.mocked(writeLazyStart).mock.invocationCallOrder[0]
    const reactOrder = manager.applySettingsChange.mock.invocationCallOrder[0]
    const restartOrder = manager.restartServersUsingPlaceholders.mock.invocationCallOrder[0]
    expect(writeOrder).toBeLessThan(reactOrder)
    expect(reactOrder).toBeLessThan(restartOrder)
  })

  it("каталоги И сайты в одном запросе перезапускают серверы ОДИН раз", async () => {
    // Регрессия: браузерные серверы зависят от обоих списков, и раздельные
    // applyAllowedDirectories/applyAllowedOrigins поднимали бы браузер дважды.
    await patch({ allowedDirectories: ["/tmp/work"], allowedOrigins: ["example.com"] })

    expect(manager.restartServersUsingPlaceholders).toHaveBeenCalledTimes(1)
    const placeholders = manager.restartServersUsingPlaceholders.mock.calls[0][0]
    expect(placeholders).toEqual(
      expect.arrayContaining([
        "{{ALLOWED_DIR",
        "{{ALLOWED_URL_PATTERNS_ARGS}}",
        "{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}",
      ]),
    )
  })

  it("смена только сайтов тоже перезапускает браузерные серверы", async () => {
    // Сетевой флаг читается лишь при запуске: без перезапуска браузер продолжил бы
    // фильтровать трафик по старому списку.
    await patch({ allowedOrigins: ["example.com"] })

    expect(manager.restartServersUsingPlaceholders).toHaveBeenCalledTimes(1)
    const placeholders = manager.restartServersUsingPlaceholders.mock.calls[0][0]
    expect(placeholders).toContain("{{ALLOWED_URL_PATTERNS_ARGS}}")
    expect(placeholders).not.toContain("{{ALLOWED_DIR")
  })
})
