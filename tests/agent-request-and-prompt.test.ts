/**
 * [unit] Состав запроса и подсказки агенту: методики (MCP_HUB_EXPERIMENT), состав запроса из блоков, <state>-напоминания, каталог ленивых инструментов, сжатые схемы агентского контура, провайдерский tool_search, allowedDirectories и подсказка об отсутствии исполнителя команд.
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { experimentEnabled, enabledExperiments } from "../lib/mcp-hub/agent/experiments"
import { ensureDirAllowed, removeDirAllowed, type DirSyncManager } from "@/lib/mcp-hub/agent/dir-sync"
import { readConfig, writeAllowedDirectories } from "@/lib/mcp-hub/config"
import { fileSettingsPort } from "@/lib/mcp-hub/settings-port"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"
import { hasShellTool, NO_SHELL_PROMPT } from "@/lib/mcp-hub/agent/session"
import { currentContextState, appendEphemeralState } from "@/lib/mcp-hub/agent/context-state"
import { browserPanelContext } from "../lib/mcp-hub/agent/browser-panel-context"
import { applyToolSearch } from "../lib/mcp-hub/delegate/capabilities/tool-search"
import { validateProvider } from "../lib/mcp-hub/delegate/providers-config"
import type { ToolDef, ChatMessage } from "../lib/mcp-hub/delegate/llm-client"
import type { AgentChat, ToolCallRecord } from "../lib/mcp-hub/agent/types"
import { requestCompositionFromBlocks, emptyRequestComposition } from "../lib/mcp-hub/agent/request-metrics"
import { requestBlocks } from "../lib/mcp-hub/agent/request-preview"
import { TurnUsageMeter, aggregateTurnUsage } from "../lib/mcp-hub/agent/turn-usage"

describe("из arch4-audit-acceptance", () => {

describe("V39-08: изолированный срез флагов (эффективный манифест)", () => {
  it("MCP_HUB_EXPERIMENT_EXCLUSIVE=1: только флаги среза, без DEFAULT_EXPERIMENTS/настроек", () => {
    const saved = { exp: process.env.MCP_HUB_EXPERIMENT, ex: process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE }
    try {
      process.env.MCP_HUB_EXPERIMENT = "loop-guard"
      process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE = "1"
      expect(experimentEnabled("delta-read")).toBe(false) // есть в DEFAULT_EXPERIMENTS — но срез изолирован
      expect(enabledExperiments()).toEqual(["loop-guard"])
      delete process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE
      expect(experimentEnabled("delta-read")).toBe(true) // неизолированный режим: дефолты по ИЛИ (как раньше)
    } finally {
      if (saved.exp === undefined) delete process.env.MCP_HUB_EXPERIMENT; else process.env.MCP_HUB_EXPERIMENT = saved.exp
      if (saved.ex === undefined) delete process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE; else process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE = saved.ex
    }
  })
})
})

describe("из defects-d5-d9", () => {

beforeEach(() => {
  fs.rmSync(path.join(getHubHome(), "agent"), { recursive: true, force: true })
})

describe("Д6: папка проекта — первой в allowedDirectories", () => {
  const fakeManager = () => {
    const calls: { set: string[][]; restarts: string[] } = { set: [], restarts: [] }
    const m: DirSyncManager = {
      // ARCH7 7.5: сеттера-зеркала нет — список пишется в настройки, реакция фиксирует записанное.
      settings: () => fileSettingsPort.snapshot(),
      async applySettingsChange(keys) { if (keys.includes("allowedDirectories")) calls.set.push([...readConfig().allowedDirectories]) },
      async restartServersUsingPlaceholders(_p, reason) { calls.restarts.push(reason); return [] },
    }
    return { m, calls }
  }
  it("новая папка становится ALLOWED_DIR_0 — git получит репозиторий рабочей папки", async () => {
    // Оба каталога реальные: readSettings выбрасывает несуществующие пути
    // (настройки путешествуют с ZIP между машинами).
    const hubRoot = fs.mkdtempSync(path.join(os.tmpdir(), "d6-hub-"))
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "d6-ws-"))
    writeAllowedDirectories([hubRoot])
    const { m, calls } = fakeManager()
    await ensureDirAllowed(workspace, m)
    // Установленный менеджер получает список, в котором рабочая папка первая:
    // именно по нему раскрывается {{ALLOWED_DIR_0}} при перезапуске серверов
    // (git-сервер завода: --repository {{ALLOWED_DIR_0}}).
    expect(calls.set[0][0]).toBe(workspace)
    expect(calls.set[0]).toContain(hubRoot)
    expect(readConfig().allowedDirectories[0]).toBe(workspace)
    expect(readConfig().allowedDirectories).toContain(hubRoot)
  })
  it("повторное добавление той же папки ничего не меняет и не перезапускает серверы", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "d6-ws2-"))
    writeAllowedDirectories([workspace])
    const { m, calls } = fakeManager()
    const { wasPreexisting } = await ensureDirAllowed(workspace, m)
    expect(wasPreexisting).toBe(true)
    expect(calls.set).toHaveLength(0)
    expect(calls.restarts).toHaveLength(0)
  })
  it("removeDirAllowed убирает папку и возвращает корень хаба на первое место", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "d6-ws3-"))
    const hubRoot = fs.mkdtempSync(path.join(os.tmpdir(), "d6-hub3-"))
    writeAllowedDirectories([workspace, hubRoot])
    const { m } = fakeManager()
    await removeDirAllowed(workspace, m)
    expect(readConfig().allowedDirectories).toEqual([hubRoot])
  })
})

describe("Д7: подсказка при отсутствии инструмента исполнения команд", () => {
  it("hasShellTool распознаёт встроенный и серверные shell-инструменты", () => {
    expect(hasShellTool([{ name: "run_command" }])).toBe(true)
    expect(hasShellTool([{ name: "srv__bash" }])).toBe(true)
    expect(hasShellTool([{ name: "srv__exec_command" }])).toBe(true)
    expect(hasShellTool([{ name: "srv__execute_command" }])).toBe(true)
    expect(hasShellTool([{ name: "fs__read_file" }, { name: "fs__write_file" }])).toBe(false)
    expect(hasShellTool([{ name: "fs__read_file_range" }])).toBe(false)
    // bash_command — НЕ shell-инструмент: такого имени не существует ни у одного
    // источника, модель его выдумывает; подсказка призвана это прекратить.
    expect(hasShellTool([{ name: "bash_command" }])).toBe(false)
  })
  it("текст подсказки называет причину и замену (проверка чтением файлов)", () => {
    expect(NO_SHELL_PROMPT).toContain("bash")
    expect(NO_SHELL_PROMPT).toContain("чтением файлов")
  })
})
})

describe("из tz13-c14-audit-fixes", () => {

// ---------------------------------------------------------------------------
// V2 фаза A: tombstone-предупреждение в <state>
// ---------------------------------------------------------------------------

describe("V2-A: tombstone-предупреждение в <state>", () => {
  it("устаревшие чтения запрещают использовать старые номера строк", () => {
    const chat = { id: "c1", messages: [], tasks: [] } /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as never
    const state = currentContextState(chat, [], "/p", undefined, { stale: ["src/foo.ts (чтение в [msg:abc])] (foo.ts)"] })
    expect(state).toContain("файлы изменены ПОСЛЕ этих чтений")
    expect(state).toContain("НЕ используй для правок")
  })
})
})

describe("из tz13-c6-fixes", () => {

function attachFakeServer(manager: unknown, name: string, tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>) {
  const servers = (manager as { servers: Map<string, unknown> }).servers
  servers.set(name, {
    state: {
      name,
      status: "connected",
      config: { command: "noop", args: [] },
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      lastError: null,
      connectedAt: Date.now(),
      lastCheckedAt: Date.now(),
      retryCount: 0,
      autoRestarts: 0,
      consecutiveFailures: 0,
      lazyPending: false,
    },
    client: { async callTool() { return { content: [{ type: "text", text: "ok" }] } } },
    retryTimer: null,
    stabilityTimer: null,
    downSinceConnect: false,
  })
}

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c6-a1-"))
  // ТЗ-5: изоляция через MCP_HUB_HOME (MCP_HUB_HOME кодом не читался).
  // agent-compact-tools теперь в дефолте и сознательно меняет контракт A.1 —
  // тест проверяет исходную изоляцию, фиксируем методики БЕЗ него.
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
  fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({ bashEnabled: true, experiments: ["bash-filter", "loop-guard", "lazy-tools", "ingest-normalization"] }))
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("ТЗ-3 (A.1): изоляция агентского контура от compactDescription/compactSchema", () => {
  async function setup() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    // Сервер acme без CURATED_DESCRIPTIONS: заводское описание проходит как есть.
    attachFakeServer(manager, "acme", [
      {
        name: "edit_widget",
        description: "Edit a widget with an array of edits: [{ oldText, newText }], dryRun optional — полное заводское описание для модели",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "путь к файлу" },
            edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"] } },
            dryRun: { type: "boolean" },
          },
          required: ["path", "edits"],
        },
      },
      { name: "write_widget", description: "Write a widget creating or overwriting it", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
      {
        name: "verbose_tool",
        description: "Заводское описание без кураторской замены",
        // Схема, которую compactSchema реально ужимает: шумовые ключи и
        // длинные (> 100 симв.) описания параметров.
        inputSchema: {
          $schema: "https://json-schema.org/draft-07/schema#",
          title: "Verbose tool schema",
          examples: [{ path: "x" }],
          type: "object",
          properties: {
            path: { type: "string", description: "Очень длинное описание параметра пути, которое компактный режим обязан укоротить до первого предложения и уложить в сто символов, иначе тест не отличит компактную схему от полной" },
            mode: { type: "string", enum: ["read", "read"] },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    ])
    return manager as import("../lib/mcp-hub/hub").McpHubManager
  }

  it("toolsForTurn побайтно совпадает между Q и E в обоих состояниях lazy-tools", async () => {
    const manager = await setup()
    for (const lazy of [true, false]) {
      const quality = JSON.stringify(manager.getExposedTools(false, true, lazy))
      const economy = JSON.stringify(manager.getExposedTools(true, true, lazy))
      expect(economy).toBe(quality)
    }
  })

  it("агрегированный список для агента не зависит от economy (описания и схемы без компакции)", async () => {
    const manager = await setup()
    const quality = JSON.stringify(manager.getAggregatedTools(false, true))
    const economy = JSON.stringify(manager.getAggregatedTools(true, true))
    expect(economy).toBe(quality)
    // Заводское описание без кураторской записи проходит целиком.
    const aggregated = manager.getAggregatedTools(false, true)
    const edit = aggregated.find(t => t.name === "edit_widget")!
    expect(edit.description).toContain("[{ oldText, newText }]")
    // Вложенные поля схемы не искажаются (edits: [{ oldText, newText }] видны целиком).
    expect(JSON.stringify(edit.inputSchema)).toContain("oldText")
    expect(JSON.stringify(edit.inputSchema)).toContain("newText")
  })

  it("getDetailSchema в агентском чате отдаёт ПОЛНУЮ схему, вне чата — компактную", async () => {
    const manager = await setup()
    const verbose = manager.getAggregatedTools(false, true).find(t => t.name === "verbose_tool")!
    const original = verbose.inputSchema as Record<string, unknown>
    // Внешний контур /api/mcp: компактная схема (шумовые ключи и длинные
    // описания параметров убраны) — отличается от исходной.
    const compacted = manager.getDetailSchema(original)
    expect(JSON.stringify(compacted)).not.toBe(JSON.stringify(original))
    expect(compacted).not.toHaveProperty("$schema")
    // Агентский чат: побайтно исходная схема — модель видит точные вложенные поля.
    const inAgentChat = browserPanelContext.run({ chatId: "chat_a1" }, () => manager.getDetailSchema(original))
    expect(inAgentChat).toEqual(original)
  })

  it("search_tools при detail:true из агентского чата не искажает схему edit_widget", async () => {
    const manager = await setup()
    const result = await browserPanelContext.run({ chatId: "chat_a1" }, () =>
      manager.callFromEndpoint("search_tools", { server: "acme" }) as Promise<{ content?: Array<{ text?: string }> }>)
    const text = (result.content ?? []).map(c => c.text ?? "").join("")
    expect(text).toContain("oldText")
    expect(text).toContain("newText")
    expect(text).toContain("edits")
  })
})
})

describe("из tz13-c7-audit-fixes", () => {

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c7-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("ТЗ-4 N-04: <state> — префикс везде и приклейка к tool-результату", () => {
  it("Chat Completions: state дописывается в последний role:tool, user-сообщение не вставляется", () => {
    const messages = [
      { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "result text" },
    ]
    const before = JSON.stringify(messages)
    const body: Record<string, unknown> = { messages: structuredClone(messages) }
    appendEphemeralState(body, "<state>files:a.ts</state>", "openai")
    const out = body.messages as typeof messages
    expect(out).toHaveLength(2)
    expect(out[1].role).toBe("tool")
    expect(out[1].content).toContain('[Напоминание системы о состоянии, не новый запрос пользователя]')
    expect(out[1].content).toContain("<state>files:a.ts</state>")
    expect(out[1].content).toContain("result text")
    // сохранённые сообщения сессии не мутированы
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("Responses API (ТЗ-АРХ-1 B-04): ОТДЕЛЬНЫЙ trailing developer-элемент, function_call_output байт-в-байт", () => {
    const input = [{ type: "function_call_output", call_id: "1", output: "ok" }]
    const body: Record<string, unknown> = { input: [...input] }
    appendEphemeralState(body, "<state>st</state>", "openai")
    const out = body.input as Array<{ type?: string; role?: string; content?: unknown; output?: string }>
    expect(out).toHaveLength(2)
    // Префикс не тронут: прежний fc_out остался байт-в-байт (сохранность кэша).
    expect(JSON.stringify(out[0])).toBe(JSON.stringify(input[0]))
    expect(out[0].output).toBe("ok")
    // Новый хвост — developer-элемент с напоминанием.
    expect(out[1].role).toBe("developer")
    expect(JSON.stringify(out[1].content)).toContain('[Напоминание системы о состоянии, не новый запрос пользователя]')
    expect(JSON.stringify(out[1].content)).toContain("<state>st</state>")
    expect(input[0].output).toBe("ok")
  })

  it("Responses API (ТЗ-АРХ-1 B-04): user с изображениями тоже не мутируется — trailing developer", () => {
    const input = [
      { type: "function_call_output", call_id: "1", output: "ok" },
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,x" }] },
    ]
    const body: Record<string, unknown> = { input: structuredClone(input) }
    appendEphemeralState(body, "<state>img</state>", "openai")
    const out = body.input as Array<{ role?: string; content: Array<Record<string, unknown>> }>
    expect(out).toHaveLength(3)
    expect(JSON.stringify(out[1])).toBe(JSON.stringify(input[1]))
    expect(out[2].role).toBe("developer")
    expect(JSON.stringify(out[2].content)).toContain('[Напоминание системы о состоянии, не новый запрос пользователя]')
  })

  it("Anthropic: state — отдельным text-блоком в последнем user-сообщении (tool_result-ход) с префиксом", () => {
    const messages = [
      { role: "assistant", content: [{ type: "tool_use", id: "1" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "ok" }] },
    ]
    const before = JSON.stringify(messages)
    const body: Record<string, unknown> = { messages: structuredClone(messages) }
    appendEphemeralState(body, "<state>anthropic</state>", "anthropic")
    const out = body.messages as typeof messages
    expect(out).toHaveLength(2)
    const last = out[1].content as Array<Record<string, unknown>>
    expect(last.at(-1)!.type).toBe("text")
    expect(String(last.at(-1)!.text)).toContain('[Напоминание системы о состоянии, не новый запрос пользователя]')
    expect(JSON.stringify(messages)).toBe(before)
  })

  it("Chat Completions: хвост — user → отдельное user-сообщение С префиксом", () => {
    const body: Record<string, unknown> = { messages: [{ role: "user", content: "привет" }] }
    appendEphemeralState(body, "<state>q</state>", "openai")
    const out = body.messages as Array<{ role: string; content: string }>
    expect(out).toHaveLength(2)
    expect(out[1].role).toBe("user")
    expect(out[1].content).toContain('[Напоминание системы о состоянии, не новый запрос пользователя]')
    expect(out[1].content).toContain("<state>q</state>")
  })

  it("«Изменено в этом ходе» видит правки через call_tool/batch_call и apply_patch", () => {
    const chat = { tasks: [] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
    const records: ToolCallRecord[] = [
      { name: "call_tool", args: JSON.stringify({ name: "fs__write_file", arguments: { path: "src/a.ts" } }), callId: "a", result: "ok", isError: false, durationMs: 0, at: 1 },
      { name: "batch_call", args: JSON.stringify({ calls: [{ name: "fs__write_file", arguments: { path: "src/b.ts" } }] }), callId: "b", result: "ok", isError: false, durationMs: 0, at: 2 },
      { name: "apply_patch", args: JSON.stringify({ patch: "*** Begin Patch\n*** Update File: c.ts\n@@\n-x\n+y\n*** End Patch" }), callId: "c", result: "ok", isError: false, durationMs: 0, at: 3 },
    ]
    const state = currentContextState(chat, records, "/project", "goal")
    expect(state).toContain("src/a.ts")
    expect(state).toContain("src/b.ts")
    expect(state).toContain("c.ts")
  })
})

describe("ТЗ-4 N-05: провайдерский tool_search не дублирует гибридный lazy-tools хаба", () => {
  const provider = validateProvider({
    id: "c7-defer", protocol: "anthropic", baseUrl: "https://api.anthropic.com",
    model: "claude-opus-5-5", apiKeyEnv: "TEST_C7_KEY", promptCaching: "5m",
    capabilities: { maxContextTokens: 200000, maxOutputTokens: 16000 },
  } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
  const tools: ToolDef[] = ["a", "b", "c", "d", "e", "f"].map(s => ({ serverId: s, name: s + "__lookup", description: s, inputSchema: { type: "object" } }))
  const hubHybrid: ToolDef[] = [...tools, { name: "search_tools", description: "hub meta", inputSchema: { type: "object" } }]

  it("при search_tools в выдаче хаба defer_loading не навешивается и tool_search не добавляется", () => {
    const native = hubHybrid.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
    const body: Record<string, unknown> = { tools: structuredClone(native) }
    applyToolSearch(body, provider, { messages: [], tools: hubHybrid })
    const out = body.tools as Array<Record<string, unknown>>
    expect(out.some(t => t.defer_loading)).toBe(false)
    expect(out).toHaveLength(native.length)
  })

  it("без search_tools (lazy-tools выключен) прежнее поведение сохраняется", () => {
    const native = tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
    const body: Record<string, unknown> = { tools: structuredClone(native) }
    applyToolSearch(body, provider, { messages: [], tools })
    const out = body.tools as Array<Record<string, unknown>>
    expect(out.filter(t => t.defer_loading)).toHaveLength(6)
    expect(out.at(-1)!.type).toBe("tool_search_tool_regex_20251119")
  })
})
})

describe("из tz13-c9-ingest-epoch", () => {

describe("S5: напоминание ROUTER о делегировании разведки", () => {
  it("delegateHint добавляет строку в <state>", () => {
    const chat = { id: "c9s5", messages: [{ role: "user", text: "сделай", at: 1 }] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
    const state = currentContextState(chat, [], "/p", undefined, { delegateHint: true, limit: 150_000 })
    // c10 (S5-полная): напоминание ведёт на read-only субагента delegate_explore,
    // правки — по-прежнему на hub__delegate.
    expect(state).toContain("delegate_explore")
    expect(state).toContain("hub__delegate")
  })
})

describe("agent-compact-tools: сокращённые описания схем в агенте (ТЗ-5)", () => {
  const LONG_DESCRIPTION = "Читает текстовый файл целиком и возвращает его содержимое. Поддерживает разные кодировки. Второе предложение с подробностями, которые модели не нужны для вызова."
  let tmpDir: string
  let prevEnvConfig: string | undefined
  let prevEnvExperiment: string | undefined

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c9-compact-"))
    prevEnvConfig = process.env.MCP_HUB_HOME
    prevEnvExperiment = process.env.MCP_HUB_EXPERIMENT
    process.env.MCP_HUB_HOME = tmpDir
    // Явный список без agent-compact-tools: дефолт теперь включает его,
    // а этот случай проверяет именно ВЫКЛЮЧЕННОЕ состояние.
    fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({ bashEnabled: true, experiments: ["bash-filter", "loop-guard", "lazy-tools", "ingest-normalization"] }))
  })

  afterEach(() => {
    if (prevEnvConfig === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prevEnvConfig
    if (prevEnvExperiment === undefined) delete process.env.MCP_HUB_EXPERIMENT
    else process.env.MCP_HUB_EXPERIMENT = prevEnvExperiment
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function attachFakeServer(manager: unknown, name: string, tools: string[]) {
    const servers = (manager as { servers: Map<string, unknown> }).servers
    servers.set(name, {
      state: {
        name, status: "connected", config: { command: "noop", args: [] },
        tools: tools.map(t => ({ name: t, description: LONG_DESCRIPTION, inputSchema: { type: "object", $schema: "https://json-schema.org/draft/2020-12/schema", title: t, properties: { p: { type: "string", description: "Путь к файлу, который нужно прочитать с диска. Второе предложение." } }, required: ["p"] } })),
        lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(), retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
      },
      client: { async callTool() { return { content: [{ type: "text", text: "ok" }] } } },
      retryTimer: null, stabilityTimer: null, downSinceConnect: false,
    })
  }

  async function setupManager() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    // Сервер и тул без кураторского описания — чтобы OFF-ветка отдала заводской текст
    attachFakeServer(manager, "mytool", ["custom_probe_tool"])
    return manager as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as import("../lib/mcp-hub/hub").McpHubManager
  }

  it("эксперимент выключен: агент получает полные заводские описания и схемы", async () => {
    delete process.env.MCP_HUB_EXPERIMENT
    const manager = await setupManager()
    const tools = manager.getExposedTools(false, true, false)
    const read = tools.find(t => t.name.includes("custom_probe_tool"))!
    expect(read.description).toBe(LONG_DESCRIPTION)
    expect((read.inputSchema as { $schema?: string }).$schema).toBeDefined()
    expect((read.inputSchema as { title?: string }).title).toBeDefined()
  })

  it("эксперимент включен: описания сжаты до первого предложения, схемы без шума — в ОБОИХ режимах (Q=E побайтово)", async () => {
    process.env.MCP_HUB_EXPERIMENT = "agent-compact-tools"
    const manager = await setupManager()
    const quality = manager.getExposedTools(false, true, false)
    const economy = manager.getExposedTools(true, true, false)
    expect(JSON.stringify(quality)).toBe(JSON.stringify(economy))
    const read = quality.find(t => t.name.includes("custom_probe_tool"))!
    expect(read.description.length).toBeLessThan(LONG_DESCRIPTION.length)
    expect(read.description).not.toContain("Второе предложение")
    expect((read.inputSchema as { $schema?: string }).$schema).toBeUndefined()
    expect((read.inputSchema as { title?: string }).title).toBeUndefined()
    const param = (read.inputSchema as { properties: { p: { description?: string } } }).properties.p.description!
    expect(param).not.toContain("Второе предложение")
  })
})
})

describe("из tz13-methods", () => {

const withEnv = (name: string, value: string | undefined) => {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous }
}

/* ----------------------------- Флаги H0-pre ----------------------------- */

describe("MCP_HUB_EXPERIMENT (ТЗ13)", () => {
  it("без env и без поля experiments включены методики по умолчанию (правка 3 ревью + ТЗ-5 + ТЗ-c22 + ARCH7 7.1)", () => {
    const restore = withEnv("MCP_HUB_EXPERIMENT", undefined)
    try {
      expect(experimentEnabled("bash-filter")).toBe(true)
      expect(experimentEnabled("loop-guard")).toBe(true)
      expect(experimentEnabled("lazy-tools")).toBe(true)
      expect(experimentEnabled("anchors")).toBe(false)
      expect(experimentEnabled("delta-read")).toBe(true)
      // ARCH7 7.1: заморожены до живого A/B X9 — по умолчанию выключены.
      expect(experimentEnabled("explore-scout")).toBe(false)
      expect(experimentEnabled("phase-checkpoint")).toBe(false)
      // ARCH7 7.6: в дефолт вошли механизмы ядра X1/X2/X6/X8 (mask-batches,
      // lazy-threshold, patch-syntax-check, ttl-continuation) — актуальный
      // список DEFAULT_EXPERIMENTS (см. experiments-settings.test.ts).
      expect(enabledExperiments().sort()).toEqual(["agent-compact-tools", "bash-filter", "delta-read", "lazy-threshold", "lazy-tools", "loop-guard", "mask-batches", "patch-syntax-check", "ttl-continuation"])
    } finally { restore() }
  })
  it("включение одной и нескольких через запятую, с пробелами", () => {
    const restore = withEnv("MCP_HUB_EXPERIMENT", " bash-filter , loop-guard ")
    try {
      expect(experimentEnabled("bash-filter")).toBe(true)
      expect(experimentEnabled("loop-guard")).toBe(true)
      expect(experimentEnabled("anchors")).toBe(false)
      // env объединяется с дефолтом настроек (нет поля experiments —
      // DEFAULT_EXPERIMENTS 7.6) по ИЛИ.
      expect(enabledExperiments().sort()).toEqual(["agent-compact-tools", "bash-filter", "delta-read", "lazy-threshold", "lazy-tools", "loop-guard", "mask-batches", "patch-syntax-check", "ttl-continuation"])
    } finally { restore() }
  })
})

/* ------------------------------- H0: состав ------------------------------ */

describe("requestCompositionFromBlocks (ТЗ13 H0)", () => {
  const tools: ToolDef[] = [
    { name: "fs__read_file", description: "Читает файл целиком", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
    { name: "fs__write_file", description: "Записывает файл", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
  ]
  const messages: ChatMessage[] = [
    { role: "system", content: "Ты аккуратный ассистент. Следуй инструкциям." },
    { role: "user", content: "Сделай работу" },
    { role: "assistant", content: "Читаю файл", toolCalls: [{ id: "c1", name: "fs__read_file", arguments: { path: "/tmp/a.txt" } }] },
    { role: "tool", content: "x".repeat(4000), toolCallId: "c1" },
    { role: "assistant", content: "Готово" },
    { role: "user", content: "Теперь исправь ошибку в выводе" },
  ]

  it("разделяет системный промпт, схемы, историю, результаты инструментов и задачу", () => {
    const blocks = requestBlocks(messages, tools, messages.length - 1)
    const composition = requestCompositionFromBlocks(blocks)
    expect(composition.requests).toBe(1)
    expect(composition.toolCount).toBe(2)
    expect(composition.toolSchemaTokens).toBeGreaterThan(0)
    expect(composition.systemTokens).toBeGreaterThan(0)
    expect(composition.toolResultTokens).toBeGreaterThan(0)
    // Текущее сообщение задачи — последний user-блок, не история.
    expect(composition.taskTokens).toBeGreaterThan(0)
    expect(composition.historyTokens).toBeGreaterThan(0)
    // Схемы инструментов и системный промпт не смешиваются с историей.
    const total = composition.systemTokens + composition.toolSchemaTokens + composition.historyTokens + composition.toolResultTokens + composition.taskTokens
    expect(total).toBeGreaterThan(0)
  })

  it("TurnUsageMeter копит состав по запросам и aggregateTurnUsage суммирует по ходам", () => {
    const meter = new TurnUsageMeter()
    const blocks = requestBlocks(messages, tools, messages.length - 1)
    meter.observeComposition(requestCompositionFromBlocks(blocks))
    meter.observeComposition(requestCompositionFromBlocks(blocks))
    const snapshot = meter.snapshot()
    expect(snapshot.requestComposition?.requests).toBe(2)
    expect(snapshot.requestComposition?.toolCount).toBe(4)
    const aggregated = aggregateTurnUsage([meter.snapshot(), meter.snapshot()])
    expect(aggregated.requestComposition?.requests).toBe(4)
    expect(aggregated.requestComposition?.toolCount).toBe(8)
  })

  it("пустой состав обнулен", () => {
    const empty = emptyRequestComposition()
    expect(empty.requests).toBe(0)
    expect(Object.values(empty).every(v => v === 0)).toBe(true)
  })
})

/* --------------------- Правки ревью tz13-c3: H3 lazy-tools --------------- */

// ARCH7 7.6b: formatToolCatalog удалён (в проде не вызывался с 7.6 — каталог групп
// отложенных инструментов строит formatDeferredGroups, tests/contracts/core-tools.test.ts).
})
