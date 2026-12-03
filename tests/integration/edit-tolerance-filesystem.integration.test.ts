/**
 * ИНТЕГРАЦИОННЫЙ профиль (аудит тестов ARCH4 §4): РЕАЛЬНЫЙ
 * @modelcontextprotocol/server-filesystem ЗАКРЕПЛЁННОЙ версии (devDependency,
 * без непинованного npx -y). Оба контракта сохранены:
 *  - допуск правки по пробелам на живом сервере (этот файл);
 *  - изменение roots без рестарта (roots-list-changed.integration.test.ts).
 * Запуск: pnpm test:integration (профиль «Интеграция / nightly»).
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { writeAllowedDirectories, writeDirsEnforced } from "@/lib/mcp-hub/config"

/** Закреплённая dev-зависимость: файл пакета напрямую, БЕЗ npx -y. */
const pinnedEntry = path.resolve("node_modules/@modelcontextprotocol/server-filesystem/dist/index.js")
const launch = (dir: string) => ({ command: process.execPath, args: [pinnedEntry, dir] })

let client: Client
let root: string

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "c6-edit-tolerance-"))
  client = new Client({ name: "mcp-hub-test", version: "1.0.0" })
  const transport = new StdioClientTransport(launch(root))
  await client.connect(transport)
}, 120_000)

afterAll(async () => {
  try { await client.close() } catch { /* уже закрыт */ }
  fs.rmSync(root, { recursive: true, force: true })
})

async function attachServer() {
  const manager = getHubManager()
  const listed = await client.listTools()
  const editTool = listed.tools.find((t: { name: string }) => t.name === "edit_file") as { name: string; description?: string; inputSchema?: Record<string, unknown> }
  (manager as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { servers: Map<string, unknown> }).servers.set("filesystem", {
    state: {
      name: "filesystem",
      status: "connected",
      config: { command: "server-filesystem", args: [root] },
      tools: [{ name: editTool.name, description: editTool.description ?? "", inputSchema: (editTool.inputSchema ?? { type: "object" }) as Record<string, unknown> }],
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
  } /* contract-cast: частичный стенд аргумента set: заполнены только поля, которые читает сценарий */ as never)
  // ARCH7 7.5: каталоги — в настройки (хаб читает снимок; сеттеров-зеркал нет).
  writeAllowedDirectories([root])
  writeDirsEnforced(true)
  return manager as import("../../lib/mcp-hub/hub").McpHubManager
}

describe("ТЗ-3 (B2): edit-tolerance на реальном server-filesystem", () => {
  it("CRLF-файл с 4 пробелами правится вызовом edits:[{oldText c LF и 2 пробелами}] с одной попытки, без удвоения отступа", async () => {
    const manager = await attachServer()
    const target = path.join(root, "module.py")
    // Файл с CRLF и 4-пробельной индентацией.
    fs.writeFileSync(target, "def f():\r\n    const = 1\r\n    return const\r\n")
    // Модель присылает oldText с LF и 2 пробелами (типичное расхождение):
    // правка обязана примениться за ОДИН вызов — либо серверным нечётким
    // сопоставлением, либо прозрачным допуском хаба; ошибка «Could not find
    // exact match» наружу не просачивается.
    const result = (await manager.callTool("filesystem__edit_file", {
      path: target,
      edits: [{ oldText: "  const = 1\n  return const", newText: "  value = 2\n  return value" }],
      dryRun: false,
    })) as { isError?: boolean; content?: Array<{ text?: string }> }
    const text = (result.content ?? []).map(c => c.text ?? "").join("")
    expect(result.isError).toBeFalsy()
    expect(text).not.toContain("Could not find exact match")
    // Правка применена; ведущий отступ НЕ удвоен (ни 6, ни 8 пробелов).
    const after = fs.readFileSync(target, "utf8")
    expect(after).toContain("value = 2")
    expect(after).toContain("return value")
    expect(after).not.toMatch(/ {6}value/)   // отступ файла + отступ newText не склеились
    expect(after).not.toMatch(/ {8}value/)
    expect(after.startsWith("def f():")).toBe(true)
  })

  it("точное совпадение по-прежнему применяется без допуска", async () => {
    const manager = await attachServer()
    const target = path.join(root, "exact.ts")
    fs.writeFileSync(target, "alpha\nbeta\n")
    const result = (await manager.callTool("filesystem__edit_file", {
      path: target,
      edits: [{ oldText: "beta", newText: "BETA" }],
    })) as { isError?: boolean }
    expect(result.isError).toBeFalsy()
    expect(fs.readFileSync(target, "utf8")).toBe("alpha\nBETA\n")
  })

  it("действительно отсутствующий текст — ошибка сервера остаётся (допуск не выдумывает совпадений)", async () => {
    const manager = await attachServer()
    const target = path.join(root, "missing.txt")
    fs.writeFileSync(target, "one\ntwo\n")
    const result = (await manager.callTool("filesystem__edit_file", {
      path: target,
      edits: [{ oldText: "такой строки точно нет", newText: "x" }],
    })) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBe(true)
    const text = (result.content ?? []).map(c => c.text ?? "").join("")
    expect(text).toContain("Could not find exact match")
  })
})
