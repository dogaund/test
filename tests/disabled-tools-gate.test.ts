import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Выключенный инструмент нельзя вызвать НИ ОДНИМ маршрутом.
 *
 * Скрытия из tools/list недостаточно: MCP не запрещает клиенту позвать имя,
 * которого он в списке не видел. Поэтому проверяется именно исполнение, причём
 * по всем входам сразу — прямой вызов, мета-обёртка call_tool и batch_call.
 * Последние два опасны тем, что имя инструмента приезжает в АРГУМЕНТАХ, а не в
 * поле name запроса: маршрут, который смотрит только на name, такой вызов
 * пропустит.
 *
 * Критерий — не текст ошибки, а факт недоставки: поддельный клиент считает
 * обращения, и счётчик обязан остаться нулевым. Ошибка в ответе сама по себе
 * ничего не доказывает (её мог бы вернуть и сервер уже после исполнения).
 */

type FakeCall = { name: string; arguments: unknown }

/** Поддельный MCP-клиент: ничего не делает, только протоколирует обращения. */
class RecordingClient {
  readonly calls: FakeCall[] = []

  async callTool(req: { name: string; arguments: unknown }) {
    this.calls.push({ name: req.name, arguments: req.arguments })
    return { content: [{ type: "text", text: "ВЫПОЛНЕНО-НЕ-ДОЛЖНО-БЫЛО" }] }
  }
}

/**
 * Регистрирует «подключённый» сервер в менеджере.
 *
 * Живой MCP-сервер поднимать нельзя: в тестовой среде они выключены, а вызов
 * упал бы на проверке статуса — то есть по другой причине, и защита осталась бы
 * непроверенной. Поле servers приватное, поэтому доступ через каст: тест
 * намеренно залезает во внутренности, чтобы проверить реальный путь вызова.
 */
function attachFakeServer(manager: unknown, name: string, tools: string[]) {
  const client = new RecordingClient()
  const servers = (manager as { servers: Map<string, unknown> }).servers
  servers.set(name, {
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
const textOf = (res: unknown): string =>
  ((res as CallResult).content ?? []).map((c) => c.text ?? "").join(" ")

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-disabled-gate-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("выключенный инструмент MCP-сервера", () => {
  /** Готовит сервер с двумя инструментами, из которых включён только safe_read. */
  async function setup() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    const srv = "probe-srv"
    const client = attachFakeServer(manager, srv, ["safe_read", "danger_write"])
    manager.setToolSettings(srv, { enabledTools: ["safe_read"] })
    return { manager, client, srv }
  }

  it("контроль: включённый инструмент доходит до сервера", async () => {
    const { manager, client, srv } = await setup()

    await manager.callTool(`${srv}__safe_read`, { x: 1 })

    // Без этого теста остальные ничего не значат: они могли бы «проходить»
    // просто потому, что стенд не работает.
    expect(client.calls.map((c) => c.name)).toEqual(["safe_read"])
  })

  it("прямой вызов выключенного инструмента не доходит до сервера", async () => {
    const { manager, client, srv } = await setup()

    await expect(manager.callTool(`${srv}__danger_write`, { x: 1 })).rejects.toThrow(/выключен/)
    expect(client.calls).toEqual([])
  })

  it("обёртка call_tool не обходит запрет", async () => {
    const { manager, client, srv } = await setup()

    // call_tool включён и привилегий не даёт: цель проходит ту же проверку
    // галочки, что и при прямом вызове.
    await expect(
      manager.callFromEndpoint("call_tool", {
        name: `${srv}__danger_write`,
        arguments: { x: 1 },
      }),
    ).rejects.toThrow(/выключен/)

    expect(client.calls).toEqual([])
  })

  it("batch_call не обходит запрет", async () => {
    const { manager, client, srv } = await setup()

    const res = await manager.callFromEndpoint("batch_call", {
      calls: [{ name: `${srv}__danger_write`, arguments: { x: 1 } }],
    })

    expect(textOf(res)).toMatch(/выключен/)
    expect(client.calls).toEqual([])
  })

  it("внешнее подключение не получает поблажки", async () => {
    const { manager, client, srv } = await setup()

    const res = await manager.callFromEndpoint(
      "batch_call",
      { calls: [{ name: `${srv}__danger_write`, arguments: { x: 1 } }] },
      { external: true },
    )

    expect(textOf(res)).toMatch(/выключен/)
    expect(client.calls).toEqual([])
  })

  it("выключенный инструмент не публикуется в tools/list", async () => {
    const { manager, srv } = await setup()

    const names = manager.getExposedTools().map((t) => t.name)
    expect(names).not.toContain(`${srv}__danger_write`)
  })
})

describe("консоль: маршруты в обход прямого вызова", () => {
  it("call_tool не может позвать run_command при снятой галочке", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const manager = getHubManager()

    // Запрет на консоль стоит отдельно от галочки обёртки: call_tool включён,
    // но команда всё равно не исполняется.
    const res = await manager.callFromEndpoint("call_tool", {
      name: BASH_TOOL_NAME,
      arguments: { command: "echo MARKER-CALL-TOOL" },
    })

    expect((res as CallResult).isError).toBe(true)
    expect(textOf(res)).not.toMatch(/MARKER-CALL-TOOL/)
  })

  it("batch_call не может позвать run_command при снятой галочке", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const manager = getHubManager()

    const res = await manager.callFromEndpoint("batch_call", {
      calls: [{ name: BASH_TOOL_NAME, arguments: { command: "echo MARKER-BATCH" } }],
    })

    const text = textOf(res)
    expect(text).toContain("Доступ к консоли выключен")
    expect(text).not.toContain("MARKER-BATCH")
  })
})
