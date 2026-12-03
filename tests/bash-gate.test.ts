import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Галочка «Доступ к консоли» на уровне конфига и менеджера.
 *
 * Проверяется главное требование: по умолчанию доступа к консоли нет вообще.
 * Это две независимые линии — инструмент не публикуется в tools/list И вызов по
 * имени отклоняется. Одной публикации недостаточно: MCP не запрещает клиенту
 * позвать имя, которого он в списке не видел.
 */

/**
 * callFromEndpoint отдаёт широкий MCP-результат (там возможны и картинки), поэтому
 * для проверок сужаем его до текстовых блоков вместо россыпи приведений по месту.
 */
type CallResult = { isError?: boolean; content: Array<{ type: string; text?: string }> }

const asResult = (res: unknown): CallResult => res as CallResult
const textOf = (res: unknown): string =>
  asResult(res)
    .content.map((c) => c.text ?? "")
    .join("")

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-bash-gate-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("конфиг: галочка консоли", () => {
  it("по умолчанию консоль выключена", async () => {
    const { readConfig } = await import("@/lib/mcp-hub/config")

    expect(readConfig().bashEnabled).toBe(false)
  })

  it("отсутствие поля в старом файле настроек = консоль выключена", async () => {
    // Обратная логика к dirsEnforced/originsEnforced (там отсутствие = ВКЛЮЧЕНО):
    // апгрейд хаба не должен молча открывать оболочку.
    fs.writeFileSync(
      path.join(tmpDir, "user-settings.json"),
      JSON.stringify({ allowedDirectories: ["/work"], dirsEnforced: true }),
    )
    const { readConfig } = await import("@/lib/mcp-hub/config")

    expect(readConfig().bashEnabled).toBe(false)
  })

  it("только явная true включает консоль", async () => {
    const { readConfig, writeBashEnabled } = await import("@/lib/mcp-hub/config")

    writeBashEnabled(true)
    expect(readConfig().bashEnabled).toBe(true)

    writeBashEnabled(false)
    expect(readConfig().bashEnabled).toBe(false)
  })

  it("мусор вместо boolean не считается включением", async () => {
    fs.writeFileSync(path.join(tmpDir, "user-settings.json"), JSON.stringify({ bashEnabled: "yes" }))
    const { readConfig } = await import("@/lib/mcp-hub/config")

    expect(readConfig().bashEnabled).toBe(false)
  })
})

describe("менеджер: выдача и вызов", () => {
  it("по умолчанию run_command не публикуется в tools/list", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const manager = getHubManager()

    const names = manager.getExposedTools().map((t) => t.name)
    expect(names).not.toContain(BASH_TOOL_NAME)
  })

  it("по умолчанию прямой вызов run_command отклоняется с подсказкой", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const manager = getHubManager()

    const res = await manager.callFromEndpoint(BASH_TOOL_NAME, { command: "echo should-not-run" })

    expect(asResult(res).isError).toBe(true)
    const text = textOf(res)
    expect(text).toContain("Доступ к консоли выключен")
    expect(text).not.toContain("should-not-run")
  })

  it("после включения инструмент появляется и выполняет команду", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const { writeBashEnabled } = await import("@/lib/mcp-hub/config")
    const manager = getHubManager()

    // ARCH7 7.5: сеттера-зеркала нет — галочка пишется в настройки, хаб читает снимок.
    writeBashEnabled(true)
    try {
      expect(manager.getExposedTools().map((t) => t.name)).toContain(BASH_TOOL_NAME)

      const res = await manager.callFromEndpoint(BASH_TOOL_NAME, { command: "echo gate-open" })
      const text = textOf(res)
      expect(text).toContain("gate-open")
    } finally {
      writeBashEnabled(false)
    }
  })

  it("выключение снова закрывает и выдачу, и вызов", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { BASH_TOOL_NAME } = await import("@/lib/mcp-hub/bash-tool")
    const { writeBashEnabled } = await import("@/lib/mcp-hub/config")
    const manager = getHubManager()

    writeBashEnabled(true)
    writeBashEnabled(false)

    expect(manager.getExposedTools().map((t) => t.name)).not.toContain(BASH_TOOL_NAME)
    const res = await manager.callFromEndpoint(BASH_TOOL_NAME, { command: "echo nope" })
    expect(asResult(res).isError).toBe(true)
  })

  it("снапшот отдаёт состояние галочки в UI", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { writeBashEnabled } = await import("@/lib/mcp-hub/config")
    const manager = getHubManager()

    writeBashEnabled(true)
    try {
      expect(manager.getSnapshot().bashEnabled).toBe(true)
    } finally {
      writeBashEnabled(false)
    }
    expect(manager.getSnapshot().bashEnabled).toBe(false)
  })

  it("ARCH7 7.5: ревизия tools/list следует галочке консоли (ключ — снимок настроек)", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const { writeBashEnabled } = await import("@/lib/mcp-hub/config")
    const manager = getHubManager()

    const closed = manager.listToolsForClient(null).revision
    writeBashEnabled(true)
    try {
      const open = manager.listToolsForClient(null).revision
      expect(open).not.toBe(closed)
      // Клиент с прежней ревизией получает полный список, а не сокращённый.
      expect(manager.listToolsForClient(closed).shortened).toBe(false)
    } finally {
      writeBashEnabled(false)
    }
    expect(manager.listToolsForClient(null).revision).toBe(closed)
  })
})
