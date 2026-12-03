/**
 * ДЕТЕРМИНИРОВАННАЯ часть edit-tolerance (аудит тестов ARCH4 §4): контракты
 * хаба на ФИКТИРОВАННОМ клиенте — без реального MCP-процесса (он живёт в
 * tests/integration/edit-tolerance-filesystem.integration.test.ts,
 * профиль «Интеграция / nightly»). Оба контракта сохранены.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it, expect } from "vitest"

describe("ТЗ-3 (B2): нормализация плоской формы при Zod-ошибке edits: expected array (живая находка long-1)", () => {
  it("первый вызов с {oldText,newText} падает валидацией — хаб повторяет с edits[0]", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c6-flat-"))
    const target = path.join(dir, "flat.py")
    fs.writeFileSync(target, "def f():\n    alpha = 1\n    return alpha\n")
    const calls: Array<Record<string, unknown>> = [];
    (manager as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { servers: Map<string, unknown> }).servers.set("filesystem", {
      state: {
        name: "filesystem", status: "connected", config: { command: "fake", args: [] },
        tools: [{ name: "edit_file", description: "правка", inputSchema: { type: "object" } }],
        lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(),
        retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
      },
      client: {
        async callTool(request: { name: string; arguments?: Record<string, unknown> }) {
          calls.push(structuredClone(request.arguments ?? {}))
          const args = request.arguments as { edits?: Array<{ oldText: string }> }
          // Реальный server-filesystem: БЕЗ edits-массива — Zod-ошибка;
          // с массивом, но неточным oldText — Could not find exact match.
          if (!Array.isArray(args.edits)) {
            return { content: [{ type: "text" as const, text: "Input validation error: Invalid arguments for tool edit_file: edits: Invalid input: expected array, received undefined" }], isError: true }
          }
          const first = args.edits[0]?.oldText ?? ""
          if (first !== "    alpha = 1\n    return alpha") {
            return { content: [{ type: "text" as const, text: `Error: Could not find exact match for edit:\n${first}\n` }], isError: true }
          }
          return { content: [{ type: "text" as const, text: "ok" }] }
        },
        async sendRootsListChanged() {},
      },
      retryTimer: null, stabilityTimer: null, downSinceConnect: false,
    } /* contract-cast: частичный стенд аргумента set: заполнены только поля, которые читает сценарий */ as never)
    // ARCH7 7.5: каталоги — в настройки (хаб читает снимок; сеттеров-зеркал нет).
    const { writeAllowedDirectories, writeDirsEnforced } = await import("@/lib/mcp-hub/config")
    writeAllowedDirectories([dir])
    writeDirsEnforced(true)
    // Модель шлёт ПЛОСКУЮ форму (как nemotron в живом прогоне long-1),
    // да ещё с неточной индентацией — нормализация + допуск по пробелам.
    const result = (await manager.callTool("filesystem__edit_file", {
      path: target,
      oldText: "  alpha = 1\n  return alpha",
      newText: "  beta = 2\n  return beta",
    })) as { isError?: boolean }
    expect(result.isError).toBeFalsy()
    expect(calls.length).toBe(3)
    // 1: исходная плоская форма как есть
    expect(calls[0]).toEqual({ path: target, oldText: "  alpha = 1\n  return alpha", newText: "  beta = 2\n  return beta" })
    // 2: нормализованная edits[0] с исходным (неточным) oldText
    expect(calls[1]).toEqual({ path: target, edits: [{ oldText: "  alpha = 1\n  return alpha", newText: "  beta = 2\n  return beta" }] })
    // 3: допуск по пробелам — ТОЧНЫЙ текст файла в edits[0].oldText
    expect(calls[2]).toEqual({ path: target, edits: [{ oldText: "    alpha = 1\n    return alpha", newText: "  beta = 2\n  return beta" }] })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe("ТЗ-3 (B2): перехват хабом ошибки Could not find exact match (детерминированный прогон)", () => {
  it("первый вызов возвращает ошибку сервера — хаб корректирует edits[0].oldText и повторяет", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c6-retry-"))
    const target = path.join(dir, "app.py")
    fs.writeFileSync(target, "def f():\n    alpha = 1\n    return alpha\n")
    const calls: Array<Record<string, unknown>> = [];
    (manager as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { servers: Map<string, unknown> }).servers.set("filesystem", {
      state: {
        name: "filesystem", status: "connected", config: { command: "fake", args: [] },
        tools: [{ name: "edit_file", description: "правка", inputSchema: { type: "object" } }],
        lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(),
        retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
      },
      client: {
        async callTool(request: { name: string; arguments?: Record<string, unknown> }) {
          calls.push(request.arguments ?? {})
          const args = request.arguments as { edits?: Array<{ oldText: string }> }
          const first = args.edits?.[0]?.oldText ?? ""
          // Реальный сервер точен: файл содержит "    alpha = 1\n    return alpha".
          if (first !== "    alpha = 1\n    return alpha") {
            return { content: [{ type: "text" as const, text: `Error: Could not find exact match for edit:\n${first}\n` }], isError: true }
          }
          return { content: [{ type: "text" as const, text: "ok" }] }
        },
        async sendRootsListChanged() {},
      },
      retryTimer: null, stabilityTimer: null, downSinceConnect: false,
    } /* contract-cast: частичный стенд аргумента set: заполнены только поля, которые читает сценарий */ as never)
    // ARCH7 7.5: каталоги — в настройки (хаб читает снимок; сеттеров-зеркал нет).
    const { writeAllowedDirectories, writeDirsEnforced } = await import("@/lib/mcp-hub/config")
    writeAllowedDirectories([dir])
    writeDirsEnforced(true)
    const result = (await manager.callTool("filesystem__edit_file", {
      path: target,
      edits: [{ oldText: "  alpha = 1\n  return alpha", newText: "  beta = 2\n  return beta" }],
      dryRun: false,
    })) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(result.isError).toBeFalsy()
    expect(calls.length).toBe(2)
    // Первый вызов — исходные аргументы модели (2 пробела, dryRun сохранён).
    expect(calls[0]).toEqual({ path: target, edits: [{ oldText: "  alpha = 1\n  return alpha", newText: "  beta = 2\n  return beta" }], dryRun: false })
    // Повтор — ТОЧНЫЙ текст из файла в edits[0].oldText, уровень вложенности и dryRun сохранены.
    expect(calls[1]).toEqual({ path: target, edits: [{ oldText: "    alpha = 1\n    return alpha", newText: "  beta = 2\n  return beta" }], dryRun: false })
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
