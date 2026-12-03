/**
 * Тестовое подключение (ТЗ п.2.2): принимает ЕЩЁ НЕ СОХРАНЁННЫЙ конфиг,
 * поднимает источник во временном режиме и возвращает пошаговый результат:
 *
 * 1. spawn/connect — процесс запустился / URL ответил (опечатки, битые токены);
 * 2. handshake — MCP initialize прошёл, версия протокола;
 * 3. tools/list — список инструментов;
 * 4. стоимость — токены на весь набор («сервер добавит ~4 200 ток./ход»).
 *
 * Таймаут 30 с; временный процесс убивается всегда (finally).
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

import { buildRemoteTransport } from "../http-transport"
import { listAllTools } from "../list-all-tools"
import { estimateToolTokens } from "../tokens"
import type { CliToolConfig, ServerConfig, ToolInfo } from "../types"
import { buildCliTools, checkCommandExists, runCliTool, validateCliArgs } from "./cli-source"
import { buildPluginTools, loadPlugin } from "./plugin-source"
import { substituteEnvRecord } from "./user-servers"

const TEST_TIMEOUT_MS = 30_000

export interface TestStage {
  id: "spawn" | "handshake" | "tools" | "tokens"
  title: string
  ok: boolean
  detail?: string
  error?: string
}

export interface TestConnectionResult {
  ok: boolean
  stages: TestStage[]
  tools?: Array<{ name: string; description?: string; tokens: number }>
  totalTokens?: number
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>
}

function tokensStage(tools: ToolInfo[]): { stage: TestStage; list: Array<{ name: string; description?: string; tokens: number }>; total: number } {
  const list = tools.map((t) => ({
    name: t.name,
    description: t.description,
    tokens: estimateToolTokens(t.name, t.description ?? "", t.inputSchema),
  }))
  const total = list.reduce((sum, t) => sum + t.tokens, 0)
  return {
    stage: {
      id: "tokens",
      title: "Стоимость набора",
      ok: true,
      detail: `Сервер добавит ~${total.toLocaleString("ru-RU")} ток./ход (${list.length} инстр.)`,
    },
    list,
    total,
  }
}

/** Тест stdio/http/sse: временный клиент MCP, 4 стадии, kill в finally. */
async function testMcpConnection(config: ServerConfig): Promise<TestConnectionResult> {
  const stages: TestStage[] = []
  const transportKind = config.transport ?? "stdio"
  let client: Client | null = null
  let stderrTail = ""

  try {
    // Стадия 1: spawn / URL. Ошибки подстановки ${env:X} тоже ловятся здесь.
    let transport
    try {
      if (transportKind === "http" || transportKind === "sse") {
        transport = buildRemoteTransport(config)
      } else {
        const env = substituteEnvRecord(config.env)
        transport = new StdioClientTransport({
          command: config.command,
          args: config.args ?? [],
          env: { ...(process.env as Record<string, string>), ...(env ?? {}) },
          cwd: config.cwd ?? undefined,
          stderr: "pipe",
        })
        transport.stderr?.on("data", (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-2000)
        })
      }
    } catch (err) {
      stages.push({
        id: "spawn",
        title: transportKind === "stdio" ? "Запуск процесса" : "Подключение к URL",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, stages }
    }

    // Стадия 2: handshake (initialize). connect() SDK объединяет запуск и
    // рукопожатие, поэтому раскладываем сбой по стадиям по тексту ошибки.
    client = new Client({ name: "mcp-hub-test", version: "1.0.0" })
    try {
      await withTimeout(client.connect(transport), TEST_TIMEOUT_MS, "Таймаут подключения (30с)")
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err)
      const detail = stderrTail.trim() ? `${base} | stderr: ${stderrTail.trim().slice(-500)}` : base
      stages.push({
        id: "spawn",
        title: transportKind === "stdio" ? "Запуск процесса" : "Подключение к URL",
        ok: false,
        error: detail,
      })
      return { ok: false, stages }
    }
    stages.push({
      id: "spawn",
      title: transportKind === "stdio" ? "Запуск процесса" : "Подключение к URL",
      ok: true,
      detail: transportKind === "stdio" ? "Процесс запустился" : "URL ответил",
    })
    const serverVersion = client.getServerVersion()
    stages.push({
      id: "handshake",
      title: "MCP handshake",
      ok: true,
      detail: serverVersion
        ? `Сервер: ${serverVersion.name} ${serverVersion.version}`
        : "initialize прошёл",
    })

    // Стадия 3: tools/list.
    let tools: ToolInfo[]
    try {
      // ARCH7 §7.1 (этап 7.4): список дочитывается по nextCursor до конца.
      const result = await withTimeout(listAllTools(client), TEST_TIMEOUT_MS, "Таймаут tools/list (30с)")
      tools = result.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.inputSchema ?? { type: "object" }) as Record<string, unknown>,
      }))
    } catch (err) {
      stages.push({
        id: "tools",
        title: "Список инструментов",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, stages }
    }
    stages.push({
      id: "tools",
      title: "Список инструментов",
      ok: true,
      detail: `Инструментов: ${tools.length}`,
    })

    // Стадия 4: стоимость.
    const { stage, list, total } = tokensStage(tools)
    stages.push(stage)
    return { ok: true, stages, tools: list, totalTokens: total }
  } finally {
    // Временный процесс убивается ВСЕГДА (ТЗ п.2.2).
    if (client) {
      try {
        await withTimeout(client.close(), 5_000, "Таймаут закрытия")
      } catch {
        // ignore
      }
    }
  }
}

/** Тест cli-источника: command в PATH → пробный запуск с дефолтами → токены. */
async function testCliConnection(config: ServerConfig): Promise<TestConnectionResult> {
  const stages: TestStage[] = []
  const tools = config.tools ?? []

  // Стадия 1: команды существуют.
  const missing: string[] = []
  for (const tool of tools) {
    if (!(await checkCommandExists(tool.command))) missing.push(`${tool.name}: ${tool.command}`)
  }
  if (missing.length > 0) {
    stages.push({
      id: "spawn",
      title: "Команды в PATH",
      ok: false,
      error: `Не найдены: ${missing.join("; ")}`,
    })
    return { ok: false, stages }
  }
  stages.push({
    id: "spawn",
    title: "Команды в PATH",
    ok: true,
    detail: [...new Set(tools.map((t) => t.command))].join(", "),
  })

  // Стадия 2 (аналог handshake): пробный запуск каждого инструмента с дефолтами.
  const failures: string[] = []
  const outputs: string[] = []
  for (const tool of tools) {
    try {
      const values = validateCliArgs(tool, {})
      const result = await runCliTool(tool, values)
      if (!result.ok) {
        failures.push(`${tool.name}: код выхода ${result.exitCode ?? "—"}${result.timedOut ? " (таймаут)" : ""}`)
      } else {
        outputs.push(`${tool.name}: ok за ${result.durationMs} мс`)
      }
    } catch (err) {
      // Обязательный параметр без default — пробный запуск невозможен; это не
      // ошибка конфига, помечаем как «пропущен».
      outputs.push(`${tool.name}: пропущен (${err instanceof Error ? err.message : String(err)})`)
    }
  }
  stages.push({
    id: "handshake",
    title: "Пробный запуск",
    ok: failures.length === 0,
    detail: outputs.join("; ") || undefined,
    error: failures.length > 0 ? failures.join("; ") : undefined,
  })

  // Стадия 3: сборка списка инструментов из деклараций.
  const toolInfos = buildCliTools(tools)
  stages.push({ id: "tools", title: "Список инструментов", ok: true, detail: `Инструментов: ${toolInfos.length}` })

  const { stage, list, total } = tokensStage(toolInfos)
  stages.push(stage)
  return { ok: failures.length === 0, stages, tools: list, totalTokens: total }
}

/** Тест plugin-источника: загрузка модуля → валидация контракта → токены. */
async function testPluginConnection(config: ServerConfig): Promise<TestConnectionResult> {
  const stages: TestStage[] = []
  try {
    const plugin = await loadPlugin(config.pluginPath ?? "")
    stages.push({ id: "spawn", title: "Загрузка модуля", ok: true, detail: plugin.dir })
    stages.push({
      id: "handshake",
      title: "Контракт definePlugin",
      ok: true,
      detail: `Плагин "${plugin.definition.name}"${plugin.manifest.version ? ` v${plugin.manifest.version}` : ""}`,
    })
    const toolInfos = buildPluginTools(plugin)
    stages.push({ id: "tools", title: "Список инструментов", ok: true, detail: `Инструментов: ${toolInfos.length}` })
    const { stage, list, total } = tokensStage(toolInfos)
    stages.push(stage)
    // dispose, если плагин что-то успел инициализировать — здесь init не звался, но на всякий случай.
    return { ok: true, stages, tools: list, totalTokens: total }
  } catch (err) {
    stages.push({
      id: "spawn",
      title: "Загрузка модуля",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: false, stages }
  }
}

/** Точка входа: тест источника любого типа по несохранённому конфигу. */
export async function testConnection(config: ServerConfig): Promise<TestConnectionResult> {
  const transport = config.transport ?? "stdio"
  if (transport === "cli") return testCliConnection(config)
  if (transport === "plugin") return testPluginConnection(config)
  return testMcpConnection(config)
}

/** Пробный запуск ОДНОГО cli-инструмента с произвольными аргументами (кнопка «попробовать» в форме). */
export async function tryCliTool(
  tool: CliToolConfig,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; output: string; durationMs: number; error?: string }> {
  try {
    const values = validateCliArgs(tool, args)
    const result = await runCliTool(tool, values)
    return {
      ok: result.ok,
      output: result.output + (result.truncated ? "\n[вывод обрезан]" : ""),
      durationMs: result.durationMs,
      error: result.ok ? undefined : result.timedOut ? "Таймаут" : `Код выхода ${result.exitCode ?? "—"}`,
    }
  } catch (err) {
    return { ok: false, output: "", durationMs: 0, error: err instanceof Error ? err.message : String(err) }
  }
}
