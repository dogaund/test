/**
 * [mcp] Менеджер хаба на in-memory MCP-серверах: хвосты manager.ts, выводы воркера без чужого recall-указателя, скриншоты (даунскейл/JPEG), Myers-diff, удаление edit_symbol, алиас read_file.
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, expect, it, afterEach, beforeEach, beforeAll, afterAll, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildNativeTools, NATIVE_TOOL_NAMES } from "../lib/mcp-hub/native-tools"
import { McpHubManager } from "../lib/mcp-hub/hub"
import { classifyWriteCall } from "../lib/mcp-hub/delegate/file-edits"
import { isPreExecutionError } from "../lib/mcp-hub/pre-execution-error"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import { AGENT_TTL_SAFE_TOOLS, getToolTtl } from "@/lib/mcp-hub/result-cache"
import sharp from "sharp"

/*
 * ARCH5 §4.2: ДИСПЕТЧЕР модульных моков для всех describe файла (прежде —
 * копии в 4 файлах). По умолчанию — настоящее поведение: StdioClientTransport
 * создаётся настоящим, readConfig() возвращается без изменений. describe,
 * которому нужен in-memory MCP, задаёт fixture.spawn / fixture.servers в своём
 * beforeAll/beforeEach; afterAll обёртки сбрасывает их.
 */
const fixture = vi.hoisted(() => ({
  spawn: null as null | ((options: unknown) => InMemoryTransport),
  servers: null as null | ((config: Record<string, unknown> & { mcpServers: Record<string, object> }) => Record<string, object>),
  calls: [] as Array<{ server: string; name: string; args: Record<string, unknown> }>,
  snapshotCounter: 0,
  snapshotTexts: [] as string[],
}))

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", async (original) => {
  const actual = await original<typeof import("@modelcontextprotocol/sdk/client/stdio.js")>()
  return { ...actual, StdioClientTransport: class {
    constructor(options: unknown) { return fixture.spawn ? fixture.spawn(options) : new actual.StdioClientTransport(options /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as never) }
  } }
})
vi.mock("@/lib/mcp-hub/system-memory", async (original) => ({ ...(await original<typeof import("@/lib/mcp-hub/system-memory")>()), availableMemoryMb: () => 16_384 }))
vi.mock("@/lib/mcp-hub/config", async (original) => {
  const actual = await original<typeof import("@/lib/mcp-hub/config")>()
  return { ...actual, readConfig: () => {
    const config = actual.readConfig()
    if (!fixture.servers) return config
    return {
      ...config,
      lazyStart: false,
      search: { ...config.search!, semanticEnabled: false },
      mcpServers: fixture.servers(config /* contract-cast: частичный мок/шпион: стенд реализует только используемые тестом члены */ as never),
    }
  } }
})

describe("из arch4-audit-acceptance", () => {
  beforeAll(() => { fixture.servers = null })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


/**
 * ТЗ-АРХ-4-АУДИТ (coding-agent-arch4-audit-spec.md): обязательная матрица
 * приёмки §10.2 — офлайн-исполнимые сценарии G/T/C/I/B. Каждый тест
 * привязан к пункту реестра дефектов §4; отрицательный контроль описан в
 * comments (какая строка фиксирует именно аудитный дефект).
 */

describe("P0-03 → ARCH7 7.2: edit_symbol удалён", () => {
  it("нет ни схемы, ни маршрута, ни классификации записи", () => {
    // Отрицательный контроль: возврат edit_symbol в buildNativeTools/NATIVE_TOOL_NAMES роняет тест.
    expect(buildNativeTools().map(t => t.name)).not.toContain("edit_symbol")
    expect(NATIVE_TOOL_NAMES.has("edit_symbol")).toBe(false)
    expect(classifyWriteCall("edit_symbol", { path: "/a.ts", symbol: "foo", newText: "x" })).toBeNull()
  })

  it("вызов из старой истории получает отказ ДО исполнения (PreExecutionError), а не правку", async () => {
    const manager = new McpHubManager()
    await expect(manager.callFromEndpoint("edit_symbol", { path: "/project/src/app.ts", symbol: "handleSubmit", newText: "x" })).rejects.toSatisfy(isPreExecutionError)
  })
})
})

describe("из tz13-c13-manager-tails", () => {
  beforeAll(() => { fixture.servers = (config) => ({
      "chrome-devtools": { ...config.mcpServers["chrome-devtools" as keyof typeof config.mcpServers] as object, command: "npx", args: ["chrome-devtools"], enabled: true },
      context7: { ...(config.mcpServers as Record<string, object>).context7 ?? {}, command: "npx", args: ["context7"], enabled: true },
      git: { ...(config.mcpServers as Record<string, object>).git ?? {}, command: "npx", args: ["git-mcp"], enabled: true },
    }) })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


function spawnServer(server: string, tools: Array<{ name: string }>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const impl = new Server({ name: `${server}-fixture`, version: "1" }, { capabilities: { tools: {} } })
  impl.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(tool => ({ name: tool.name, inputSchema: { type: "object" } })) }))
  impl.setRequestHandler(CallToolRequestSchema, async request => {
    fixture.calls.push({ server, name: request.params.name, args: (request.params.arguments ?? {}) as Record<string, unknown> })
    return { content: [{ type: "text", text: `ok:${server}/${request.params.name}` }] }
  })
  void impl.connect(serverTransport)
  return clientTransport
}

function spawnFor(options: unknown): InMemoryTransport {
  const { command = "", args = [] } = (options ?? {}) as { command?: string; args?: string[] }
  const signature = `${command} ${(args ?? []).join(" ")}`
  if (signature.includes("chrome")) return spawnServer("chrome-devtools", [{ name: "take_screenshot" }])
  if (signature.includes("context7")) return spawnServer("context7", [{ name: "get-library-docs" }])
  return spawnServer("git", [{ name: "git_log" }])
}

let manager: McpHubManager | null = null
afterEach(async () => {
  manager?.getDelegateService().dispose()
  await manager?.dispose()
  manager = null
  fixture.calls.length = 0
})

describe("c13 · хвосты manager.ts (M-1/M-2)", () => {
  it("подготовка: TTL-инструменты и агент-безопасный набор", () => {
    expect(getToolTtl("context7", "get-library-docs")).toBe(600_000)
    expect(getToolTtl("git", "git_log")).toBe(30_000)
    expect(AGENT_TTL_SAFE_TOOLS.has("context7__get-library-docs")).toBe(true)
    expect(AGENT_TTL_SAFE_TOOLS.has("git__git_log")).toBe(false)
  })

  it("M-1: агентский вызов take_screenshot получает дефолты jpeg@60 (как чат UI)", async () => {
    fixture.spawn = spawnFor
    manager = new McpHubManager()
    await manager.ensureInitialized()
    expect(manager.getAggregatedTools().some(tool => tool.name === "take_screenshot" || tool.name.endsWith("__take_screenshot"))).toBe(true)
    // Вызов в КОНТЕКСТЕ агентского чата (browserPanelContext) — как из цикла хода.
    await browserPanelContext.run({ chatId: "ac_c13m1" }, () =>
      manager!.getDelegateHost().runTool("chrome-devtools__take_screenshot", {}, undefined, { chatId: "ac_c13m1" }))
    const shot = fixture.calls.find(call => call.name === "take_screenshot")
    expect(shot).toBeTruthy()
    expect(shot!.args).toMatchObject({ format: "jpeg", quality: 60 })
  })

  it("M-2: context7 в агентском контексте кэшируется (второй вызов — из TTL-кэша), git_log — нет", async () => {
    fixture.spawn = spawnFor
    manager = new McpHubManager()
    await manager.ensureInitialized()
    const inAgent = <T>(work: () => Promise<T>) => browserPanelContext.run({ chatId: "ac_c13m2" }, work)
    await inAgent(() => manager!.getDelegateHost().runTool("context7__get-library-docs", { topic: "react" }, undefined, { chatId: "ac_c13m2" }))
    await inAgent(() => manager!.getDelegateHost().runTool("context7__get-library-docs", { topic: "react" }, undefined, { chatId: "ac_c13m2" }))
    expect(fixture.calls.filter(call => call.name === "get-library-docs").length).toBe(1)
    await inAgent(() => manager!.getDelegateHost().runTool("git__git_log", { max_count: 5 }, undefined, { chatId: "ac_c13m2" }))
    await inAgent(() => manager!.getDelegateHost().runTool("git__git_log", { max_count: 5 }, undefined, { chatId: "ac_c13m2" }))
    // git-историю агент меняет командами — кэш ей запрещён и в агентском ходе.
    expect(fixture.calls.filter(call => call.name === "git_log").length).toBe(2)
  })
})
})

describe("из tz13-c15-followup", () => {
  beforeAll(() => { fixture.servers = (config) => ({
      git: { ...(config.mcpServers as Record<string, object>).git ?? {}, command: "npx", args: ["git-mcp"], enabled: true },
    }) })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


const BIG_OUTPUT = ("строка данных большого вывода инструмента. ".repeat(600))

function spawnGitServer(): InMemoryTransport {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const impl = new Server({ name: "git-fixture", version: "1" }, { capabilities: { tools: {} } })
  impl.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "big_output" }, { name: "git_log" }].map(tool => ({ name: tool.name, inputSchema: { type: "object" } })) }))
  impl.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: BIG_OUTPUT }] }))
  void impl.connect(serverTransport)
  return clientTransport
}

describe("c15 · C14-3: выводы воркера менеджер не режет чужим read_result", () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let manager: McpHubManager | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c15-"))
    prevEnv = process.env.MCP_HUB_HOME
    process.env.MCP_HUB_HOME = tmpDir
    // Символьный кап менеджера включён явно (дефолт null = не резать) и белый
    // список инструментов перекрывает базовый mcp-servers.json проекта
    // (там git-инструменты ограничены заводским набором без big_output).
    fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({
      maxResultChars: 4000,
      toolSettings: { git: { enabledTools: ["big_output", "git_log"] } },
    }))
    fixture.spawn = () => spawnGitServer()
  })

  afterEach(async () => {
    manager?.getDelegateService().dispose()
    await manager?.dispose()
    manager = null
    if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prevEnv
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it("внешний контур (/api/mcp): кап с указателем recall (ARCH7 7.2: единый инструмент дочитки)", async () => {
    manager = new McpHubManager()
    await manager.ensureInitialized()
    const res = await manager.getDelegateHost().runTool("git__big_output", {})
    const text = res.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n")
    expect(text).toContain("Обрезано хабом")
    expect(text).toContain("recall {id:")
    expect(text).not.toContain("read_result")
    expect(text.length).toBeLessThan(BIG_OUTPUT.length)
  })

  it("воркер (caller='worker'): полный вывод без read_result — усечение делает сам WorkerSession", async () => {
    manager = new McpHubManager()
    await manager.ensureInitialized()
    // Контекст воркера — как ставит runSessionInPanelContext (C14-3, дыра 2):
    // ЯВНЫЙ стор {caller:'worker'} без chatId.
    const res = await browserPanelContext.run({ caller: "worker", dedupScope: "c15w1" }, () =>
      manager!.getDelegateHost().runTool("git__big_output", {}, undefined, { caller: "worker", dedupScope: "c15w1" }))
    const text = res.content.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n")
    // В c14 воркер шёл по внешнему пути: вывод резался символным капом
    // менеджера с указателем read_result, которого у WorkerSession нет.
    expect(text).not.toContain("read_result")
    expect(text).not.toContain("recall {id:")
    expect(text).not.toContain("Обрезано хабом")
    expect(text.length).toBeGreaterThanOrEqual(BIG_OUTPUT.length - 100)
  })
})
})

describe("из tz13-c16-audit-fixes", () => {
  beforeAll(() => { fixture.servers = (config) => ({
      "chrome-devtools": { ...(config.mcpServers as Record<string, object>)["chrome-devtools"] ?? { command: "npx" }, command: "npx", args: ["chrome-devtools-mcp"], enabled: true },
    }) })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


describe("c16 · P1-3: скриншоты агента даунскейлятся и перекодируются в JPEG", () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let manager: McpHubManager | null = null
  let bigPngBase64: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c16-shot-"))
    prevEnv = process.env.MCP_HUB_HOME
    process.env.MCP_HUB_HOME = tmpDir
    fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({
      screenshotMaxWidth: 640,
      toolSettings: { "chrome-devtools": { enabledTools: ["take_screenshot"] } },
    }))
    const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#c0ffee" } }).png().toBuffer()
    bigPngBase64 = png.toString("base64")
    fixture.spawn = () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const impl = new Server({ name: "cdt-fixture", version: "1" }, { capabilities: { tools: {} } })
      impl.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "take_screenshot", inputSchema: { type: "object" } }] }))
      impl.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "image", data: bigPngBase64, mimeType: "image/png" }] }))
      void impl.connect(serverTransport)
      return clientTransport
    }
  })

  afterEach(async () => {
    manager?.getDelegateService().dispose()
    await manager?.dispose()
    manager = null
    if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prevEnv
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it("agentRaw: полный PNG 1600px → JPEG шириной ≤ 640 (в c15 уходил как есть)", async () => {
    manager = new McpHubManager()
    await manager.ensureInitialized()
    const res = await browserPanelContext.run({ chatId: "c16-shot", caller: "agent" }, () =>
      manager!.getDelegateHost().runTool("chrome-devtools__take_screenshot", {}))
    const image = res.content.find(b => b.type === "image") as { type: string; data: string; mimeType?: string } | undefined
    expect(image).toBeTruthy()
    // Даунскейл + JPEG-перекодирование: экономия vision-токенов гарантирована.
    expect(image!.mimeType).toBe("image/jpeg")
    const meta = await sharp(Buffer.from(image!.data, "base64")).metadata()
    expect(meta.width).toBeLessThanOrEqual(640)
    expect(image!.data.length).toBeLessThan(bigPngBase64.length)
  })
})
})

describe("из tz13-c17-audit-fixes", () => {
  beforeAll(() => { fixture.servers = (config) => ({
      "chrome-devtools": { ...(config.mcpServers as Record<string, object>)["chrome-devtools"] ?? { command: "npx" }, command: "npx", args: ["chrome-devtools-mcp"], enabled: true },
    }) })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


function bigSnapshot(mutate: number): string {
  const lines: string[] = []
  for (let i = 0; i < 60; i++) lines.push(`- node ${i}: ${i === mutate ? `ИЗМЕНЕНО на шаге ${mutate}` : `кнопка "btn-${i}" [ref=e${i}]`}`)
  return lines.join("\n")
}

describe("c17 · D-08 (P2): agentRaw получает Myers-diff и чистку", () => {
  let tmpDir: string
  let prevEnv: string | undefined
  let manager: McpHubManager | null = null

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c17-dedup-"))
    prevEnv = process.env.MCP_HUB_HOME
    process.env.MCP_HUB_HOME = tmpDir
    fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({
      toolSettings: { "chrome-devtools": { enabledTools: ["take_snapshot"] } },
    }))
    fixture.snapshotCounter = 0
    fixture.snapshotTexts = [bigSnapshot(-1), bigSnapshot(30)]
    fixture.spawn = () => {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const impl = new Server({ name: "cdt-fixture", version: "1" }, { capabilities: { tools: {} } })
      impl.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "take_snapshot", inputSchema: { type: "object" } }] }))
      impl.setRequestHandler(CallToolRequestSchema, async () => {
        const text = fixture.snapshotTexts[Math.min(fixture.snapshotCounter++, fixture.snapshotTexts.length - 1)]
        return { content: [{ type: "text", text }] }
      })
      void impl.connect(serverTransport)
      return clientTransport
    }
  })

  afterEach(async () => {
    manager?.getDelegateService().dispose()
    await manager?.dispose()
    manager = null
    if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prevEnv
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const textOf = (res: { content: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> }) =>
    (res.content.find(b => b.type === "text") as { text?: string } | undefined)?.text ?? ""

  it("повторный take_snapshot: полный СВЕЖИЙ текст (дедуп менеджера отключён для агента — аудит c22 P1-1)", async () => {
    manager = new McpHubManager()
    await manager.ensureInitialized()
    const call = () => browserPanelContext.run({ chatId: "c17-dedup", caller: "agent", projectDir: tmpDir }, () =>
      manager!.getDelegateHost().runTool("chrome-devtools__take_snapshot", {}))
    const first = await call()
    expect(textOf(first)).toContain("node 0")
    const second = await call()
    // Аудит c22 (P1-1) + ARCH7 7.2: in-memory ObservationDedup менеджера не
    // работает для чата (профиль cleanup: consumer) — его базлайны
    // переживали компакцию сессии и создавали read-lock (diff/«unchanged»
    // относительно уже невидимого текста). Дедуп агента — только сессионный
    // (ingestToolResult по ЖИВОМУ окну); изменённый снапшот приходит целиком.
    expect(textOf(second)).toContain("ИЗМЕНЕНО на шаге 30")
    expect(textOf(second)).not.toContain("Diff с прошлого вызова")
    expect(textOf(second)).not.toContain("Без изменений")
  })

  it("базлайны не протекают между чатами: тот же вызов в другом чате — полный текст", async () => {
    manager = new McpHubManager()
    await manager.ensureInitialized()
    const a = await browserPanelContext.run({ chatId: "chat-A", caller: "agent", projectDir: tmpDir }, () =>
      manager!.getDelegateHost().runTool("chrome-devtools__take_snapshot", {}))
    const b = await browserPanelContext.run({ chatId: "chat-B", caller: "agent", projectDir: tmpDir }, () =>
      manager!.getDelegateHost().runTool("chrome-devtools__take_snapshot", {}))
    expect(textOf(b)).toContain("node 0")
    expect(textOf(b)).not.toContain("Diff с прошлого вызова")
    expect(textOf(b)).not.toContain("Без изменений")
    void a
  })
})
})

describe("из tz13-c7-audit-fixes", () => {
  beforeAll(() => { fixture.servers = null })
  afterAll(() => { fixture.servers = null; fixture.spawn = null })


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

describe("ТЗ-4 идея 1: алиас read_file → read_text_file в manager.callTool", () => {
  it("выключенный read_file прозрачно превращается в read_text_file", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    const calls: string[] = []
    const servers = (manager as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { servers: Map<string, unknown> }).servers
    servers.set("filesystem", {
      state: {
        name: "filesystem", status: "connected", config: { command: "noop", args: [] },
        tools: ["read_text_file", "read_file", "write_file"].map(n => ({ name: n, description: n, inputSchema: { type: "object" } })),
        lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(),
        retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
      },
      client: { async callTool(request: { name: string }) { calls.push(request.name); return { content: [{ type: "text", text: "ok" }] } } },
      retryTimer: null, stabilityTimer: null, downSinceConnect: false,
    })
    // Настройки: read_file выключен, read_text_file включён.
    manager.setToolSettings("filesystem", { enabledTools: ["read_text_file", "write_file"] })
    await manager.callTool("filesystem__read_file", { path: "a.txt" })
    expect(calls).toEqual(["read_text_file"])
    // Явно включённый read_file вызывается как есть.
    manager.setToolSettings("filesystem", { enabledTools: ["read_text_file", "read_file", "write_file"] })
    calls.length = 0
    await manager.callTool("filesystem__read_file", { path: "a.txt" })
    expect(calls).toEqual(["read_file"])
  })
})
})
