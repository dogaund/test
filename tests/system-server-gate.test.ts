import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SYSTEM_SERVER_NAME, SYSTEM_TOOL_NAMES } from "@/lib/mcp-hub/system-tools"

/**
 * Виртуальный сервер SYSTEM: встроенные инструменты хаба тоже под галочками.
 *
 * До него нативные инструменты и call_tool были единственными, которые нельзя
 * было выключить: диспетчер обрабатывал их раньше проверки isToolEnabled, а в
 * дашборде переключателя для них не существовало.
 *
 * Отдельная тема — call_tool. Он включён по умолчанию и привилегий не даёт:
 * цель проходит те же проверки, что и при прямом вызове. Тесты закрепляют
 * именно это, потому что обёртка — самый вероятный путь обхода: имя цели
 * приходит строкой в аргументах, а не в имени вызова.
 */

/** Поддельный MCP-клиент: только протоколирует обращения. */
class RecordingClient {
  readonly calls: Array<{ name: string }> = []

  async callTool(req: { name: string; arguments: unknown }) {
    this.calls.push({ name: req.name })
    return { content: [{ type: "text", text: "ВЫПОЛНЕНО-НЕ-ДОЛЖНО-БЫЛО" }] }
  }
}

/** Регистрирует «подключённый» сервер: живой поднимать в тестах нельзя. */
function attachFakeServer(manager: unknown, name: string, tools: string[]) {
  const client = new RecordingClient()
  ;(manager as { servers: Map<string, unknown> }).servers.set(name, {
    state: {
      name,
      status: "connected",
      config: { command: "noop", args: [] },
      tools: tools.map((t) => ({ name: t, description: t, inputSchema: { type: "object" } })),
      lastError: null,
      connectedAt: Date.now(),
      lastCheckedAt: Date.now(),
      retryCount: 0,
      autoRestarts: 0,
      consecutiveFailures: 0,
      lazyPending: false,
    },
    client,
    retryTimer: null,
    stabilityTimer: null,
    downSinceConnect: false,
  })
  return client
}

type CallResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> }
const textOf = (res: unknown): string => ((res as CallResult).content ?? []).map((c) => c.text ?? "").join(" ")

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-system-gate-"))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

/**
 * getHubManager — синглтон на процесс, поэтому setToolSettings из одного теста
 * протекал бы в следующие и «дефолт» проверялся бы на чужих настройках. Перед
 * каждым тестом сбрасываем настройки SYSTEM и режим выдачи к исходным.
 *
 * Сами настройки при этом пишутся во временный каталог, а не в рабочий
 * .mcp-hub — это делает tests/setup-isolate-hub-home.ts.
 */
async function hub() {
  const { getHubManager } = await import("@/lib/mcp-hub/hub")
  const { writeToolExposureMode } = await import("@/lib/mcp-hub/config")
  const manager = getHubManager()
  manager.setToolSettings(SYSTEM_SERVER_NAME, null)
  // ARCH7 7.5: режим выдачи — запись настройки (хаб читает снимок, сеттеров-зеркал нет).
  writeToolExposureMode("all")
  return manager
}

describe("SYSTEM: состояние по умолчанию", () => {
  it("все встроенные инструменты включены", async () => {
    const manager = await hub()

    // call_tool в том числе: выключать его незачем — он не расширяет доступ,
    // а лишь позволяет позвать инструмент, не тратя токены на его описание.
    for (const t of SYSTEM_TOOL_NAMES) {
      expect(manager.isToolEnabled(SYSTEM_SERVER_NAME, t)).toBe(true)
    }
  })
})

describe("SYSTEM: галочка убирает инструмент из tools/list", () => {
  it("выключенный нативный инструмент не публикуется", async () => {
    const manager = await hub()

    const before = manager.getExposedTools().map((t) => t.name)
    expect(before).toContain("grep_files")

    manager.setToolSettings(SYSTEM_SERVER_NAME, {
      enabledTools: SYSTEM_TOOL_NAMES.filter((n) => n !== "grep_files"),
    })

    expect(manager.getExposedTools().map((t) => t.name)).not.toContain("grep_files")
  })

  it("снятая галочка убирает call_tool из гибридного режима", async () => {
    const manager = await hub()
    const { writeToolExposureMode } = await import("@/lib/mcp-hub/config")
    writeToolExposureMode("hybrid")

    const names = manager.getExposedTools().map((t) => t.name)
    expect(names).toContain("call_tool")

    manager.setToolSettings(SYSTEM_SERVER_NAME, {
      enabledTools: SYSTEM_TOOL_NAMES.filter((n) => n !== "call_tool"),
    })

    // Наличие search_tools здесь не проверяем: он публикуется только когда есть
    // что искать (скрытые инструменты живых серверов), а в стенде их нет.
    expect(manager.getExposedTools().map((t) => t.name)).not.toContain("call_tool")
  })
})

describe("call_tool не обходит галочки", () => {
  it("выключенный инструмент сервера недостижим через обёртку", async () => {
    const manager = await hub()
    const client = attachFakeServer(manager, "probe-srv", ["safe_read", "danger_write"])
    manager.setToolSettings("probe-srv", { enabledTools: ["safe_read"] })

    await expect(
      manager.callFromEndpoint("call_tool", {
        name: "probe-srv__danger_write",
        arguments: { x: 1 },
      }),
    ).rejects.toThrow(/выключен/)

    // Главное — факт недоставки: до целевого сервера вызов не дошёл.
    expect(client.calls).toEqual([])
  })

  it("включённый инструмент через обёртку доходит (контроль стенда)", async () => {
    const manager = await hub()
    const client = attachFakeServer(manager, "probe-srv", ["safe_read", "danger_write"])
    manager.setToolSettings("probe-srv", { enabledTools: ["safe_read"] })

    await manager.callFromEndpoint("call_tool", { name: "probe-srv__safe_read", arguments: { x: 1 } })

    // Без этого теста предыдущий ничего не значит: отказ мог бы приходить по
    // любой другой причине, а не из-за снятой галочки.
    expect(client.calls.map((c) => c.name)).toEqual(["safe_read"])
  })

  it("выключенный встроенный инструмент недостижим через обёртку", async () => {
    const manager = await hub()
    manager.setToolSettings(SYSTEM_SERVER_NAME, {
      enabledTools: SYSTEM_TOOL_NAMES.filter((n) => n !== "grep_files"),
    })

    // Имя без префикса server__: раньше такой вызов уходил в callTool и падал
    // на разборе имени, не проверив галочку. Теперь встроенные имена
    // разбираются в обёртке и уважают настройки SYSTEM.
    const res = await manager.callFromEndpoint("call_tool", {
      name: "grep_files",
      arguments: { pattern: "тест", path: tmpDir },
    })

    expect((res as CallResult).isError).toBe(true)
    expect(textOf(res)).toMatch(/выключен/)
  })

  it("консоль недостижима через обёртку при снятой галочке", async () => {
    const manager = await hub()
    const { writeBashEnabled } = await import("@/lib/mcp-hub/config")
    writeBashEnabled(false)

    const res = await manager.callFromEndpoint("call_tool", {
      name: "run_command",
      arguments: { command: "echo МАРКЕР-ОБХОДА" },
    })

    expect((res as CallResult).isError).toBe(true)
    expect(textOf(res)).not.toMatch(/МАРКЕР-ОБХОДА/)
  })

  it("call_tool нельзя завернуть в call_tool", async () => {
    const manager = await hub()

    // Защита от рекурсии: иначе вложенные обёртки дали бы бесконечный спуск.
    const res = await manager.callFromEndpoint("call_tool", {
      name: "call_tool",
      arguments: { name: "grep_files", arguments: {} },
    })

    expect((res as CallResult).isError).toBe(true)
  })
})

describe("SYSTEM: выключенный инструмент нельзя вызвать напрямую", () => {
  it("выключенный нативный инструмент отклонён на диспетчере, а не только скрыт", async () => {
    const manager = await hub()
    manager.setToolSettings(SYSTEM_SERVER_NAME, {
      enabledTools: SYSTEM_TOOL_NAMES.filter((n) => n !== "grep_files"),
    })

    const res = await manager.callFromEndpoint("grep_files", { pattern: "тест", path: tmpDir })

    expect((res as CallResult).isError).toBe(true)
    expect(textOf(res)).toMatch(/выключен/)
    // Ответ обязан быть отказом, а не результатом поиска.
    expect(textOf(res)).not.toMatch(/совпаден|найдено/i)
  })
})

describe("SYSTEM: карточка в снимке", () => {
  it("виден отдельным сервером с пометкой virtual", async () => {
    const manager = await hub()

    const snap = manager.getSnapshot()
    const sys = snap.servers.find((s) => s.name === SYSTEM_SERVER_NAME)

    expect(sys).toBeDefined()
    expect(sys?.virtual).toBe(true)
    expect(sys?.tools.map((t) => t.name)).toEqual(SYSTEM_TOOL_NAMES)
    expect(sys?.tools.every((t) => t.enabled)).toBe(true)
  })

  it("не увеличивает счётчик серверов: процесса за ним нет", async () => {
    const manager = await hub()
    attachFakeServer(manager, "probe-srv", ["safe_read"])

    const snap = manager.getSnapshot()

    // В списке SYSTEM есть, в счётчике «серверов» — нет: иначе пользователь
    // увидел бы лишний «подключённый сервер», которого не существует.
    expect(snap.servers.some((s) => s.name === SYSTEM_SERVER_NAME)).toBe(true)
    expect(snap.totals.servers).toBe(snap.servers.length - 1)
  })

  it("настройки SYSTEM сохраняются, хотя такого процесса не существует", async () => {
    const manager = await hub()

    // Обычный сервер обязан отвергаться — проверка существования не потеряна.
    expect(() => manager.setToolSettings("нет-такого-сервера", { enabledTools: [] })).toThrow(/не найден/)
    expect(() => manager.setToolSettings(SYSTEM_SERVER_NAME, { enabledTools: ["read_result"] })).not.toThrow()
    expect(manager.isToolEnabled(SYSTEM_SERVER_NAME, "read_result")).toBe(true)
    expect(manager.isToolEnabled(SYSTEM_SERVER_NAME, "grep_files")).toBe(false)
  })
})
