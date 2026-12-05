/**
 * Правка 1 ревью tz13-c3 (H3): ленивая выдача схем агенту.
 * ТЗ-3 (B4, дефект D-04): каталог содержит ТОЛЬКО скрытые инструменты и только
 * их точные вызываемые имена с префиксом server__tool; call_tool безопасно
 * разрешает однозначное bare-имя. ТЗ-3 (B10): фильтр серверов проекта
 * соблюдается в search_tools и call_tool.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { browserPanelContext } from "../lib/mcp-hub/agent/browser-panel-context"
import { PreExecutionError } from "../lib/mcp-hub/pre-execution-error"
import { TEST_SESSION_DEFAULTS, trackSessionService, deferred } from "./helpers/session-lifecycle"

function attachFakeServer(manager: unknown, name: string, tools: string[]) {
  const servers = (manager as { servers: Map<string, unknown> }).servers
  servers.set(name, {
    state: {
      name,
      status: "connected",
      config: { command: "noop", args: [] },
      tools: tools.map((t) => ({ name: t, description: `описание ${t}`, inputSchema: { type: "object", properties: { p: { type: "string" } }, required: ["p"] } })),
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-lazy-tools-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
  // Пустой MCP_HUB_HOME ≠ чистый лист: без settings.json readSettings()
  // проваливается в migrateFromBase(mcp-servers.json), и allowlist'ы этого
  // файла (у filesystem в ENABLED_TOOLS нет move_file/get_file_info)
  // вырезают инструменты фикстуры ещё до агрегации. Пишем явный settings.json
  // с пустыми toolSettings — как «настройки есть, галочек нет», все
  // инструменты серверов включены.
  fs.writeFileSync(path.join(tmpDir, "settings.json"), JSON.stringify({ toolSettings: {} }))
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("ленивая выдача схем агенту (правка 1, H3 + ТЗ-3 B4)", () => {
  async function setup() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    attachFakeServer(manager, "filesystem", ["read_text_file", "write_file", "edit_file", "list_directory", "move_file", "search_files", "get_file_info"])
    attachFakeServer(manager, "git", ["git_status", "git_diff", "git_commit", "git_log"])
    return manager as import("../lib/mcp-hub/hub").McpHubManager
  }

  // ARCH7 §4.2 (этап 7.6): агенту — ядро инструментов вместо гибрида HYBRID_CORE_TOOLS.
  // Дубли функций ядра скрыты по TOOL_OVERLAPS (read_text_file → read_file_range,
  // list_directory → code_outline, search_files → grep_files, edit_file → apply_patch),
  // у серверов ядра прямо видны только fs__write_file и git status/diff (консоль выключена).
  it("каталог называет отложенные ГРУППЫ с числом инструментов (§3.2), а не все имена", async () => {
    const manager = await setup()
    const catalog = manager.getAgentToolCatalog([])
    expect(catalog).toBeTruthy()
    expect(catalog).toContain("- filesystem: 6 (edit_file, get_file_info, list_directory, move_file, …)")
    expect(catalog).toContain("- git: 2 (git_commit, git_log)")
    expect(catalog).toContain("server__tool")
    // Прямые инструменты ядра в каталог не попадают.
    expect(catalog).not.toContain("write_file")
    expect(catalog).not.toContain("git_status")
    expect(catalog!.indexOf("filesystem:")).toBeLessThan(catalog!.indexOf("git:"))
  })

  it("X18 lazy-code-index: схемы индекса за search_tools (группа code-index, голые имена); срабатывание видно в agentToolDeferrals", async () => {
    const manager = await setup()
    const { withProjectExperiments } = await import("@/lib/mcp-hub/agent/core/policy/settings-snapshot")
    const { DEFAULT_EXPERIMENTS } = await import("@/lib/mcp-hub/defaults/experiments")
    const off = { list: [...DEFAULT_EXPERIMENTS], exclusive: true }
    const on = { list: [...DEFAULT_EXPERIMENTS, "lazy-code-index"], exclusive: true }
    const INDEX = ["code_outline", "code_refs", "code_search", "code_symbol"]
    const offNames = withProjectExperiments(off, () => manager.getAgentTools().map(t => t.name))
    for (const name of INDEX) expect(offNames).toContain(name)
    expect(withProjectExperiments(off, () => manager.agentToolDeferrals().codeIndexDeferred)).toBe(0)
    const onNames = withProjectExperiments(on, () => manager.getAgentTools().map(t => t.name))
    for (const name of INDEX) expect(onNames).not.toContain(name)
    expect(withProjectExperiments(on, () => manager.agentToolDeferrals().codeIndexDeferred)).toBe(INDEX.length)
    expect(withProjectExperiments(on, () => manager.getAgentToolCatalog([]))).toContain("- code-index: 4 (code_outline, code_refs, code_search, code_symbol)")
    const group = await withProjectExperiments(on, () => manager.callFromEndpoint("search_tools", { server: "code-index" }))
    const groupText = (group.content as Array<{ text?: string }>).map(c => c.text).join("\n")
    for (const name of INDEX) expect(groupText).toContain(name)
    const byQuery = await withProjectExperiments(on, () => manager.callFromEndpoint("search_tools", { query: "code_outline структура файла" }))
    expect((byQuery.content as Array<{ text?: string }>).map(c => c.text).join("\n")).toContain("code_outline")
    // Вызов отложенного инструмента индекса — call_tool голым именем (resolve: native), не «server__tool».
    const outlineCall = await withProjectExperiments(on, () => manager.callFromEndpoint("call_tool", { name: "code_outline", arguments: { path: "no-such-dir-x18" } }).then(r => JSON.stringify(r), e => String(e)))
    expect(outlineCall).not.toContain("Некорректное имя инструмента")
    // Без методики группа code-index не существует.
    const offGroup = await withProjectExperiments(off, () => manager.callFromEndpoint("search_tools", { server: "code-index" }))
    expect((offGroup.content as Array<{ text?: string }>).map(c => c.text).join("\n")).toContain("не найден")
  })

  it("matchCodeIndexTools: совпадение по словам имени/описания (≥ 3 символов), сильнейшее первым", async () => {
    const { matchCodeIndexTools } = await import("@/lib/mcp-hub/code-index-match")
    const t = (name: string, description: string) => ({ server: "code-index", name, prefixedName: name, description, inputSchema: { type: "object" } })
    const tools = [t("code_outline", "структура файла: символы"), t("code_refs", "ссылки на символ"), t("code_search", "поиск по коду")]
    expect(matchCodeIndexTools(tools, "outline").map(x => x.name)).toEqual(["code_outline"])
    expect(matchCodeIndexTools(tools, "ссылки символ").map(x => x.name)).toEqual(["code_refs", "code_outline"])
    expect(matchCodeIndexTools(tools, "a b")).toEqual([])
    expect(matchCodeIndexTools(tools, "browser")).toEqual([])
  })

  it("каталог уважает фильтр серверов проекта (toolServers)", async () => {
    const manager = await setup()
    const catalog = manager.getAgentToolCatalog(["filesystem"])
    expect(catalog).toContain("move_file")
    expect(catalog).not.toContain("git_status")
    expect(catalog).not.toContain("git_commit")
  })

  it("дубли ядра отложены даже у сервера из одних «прямых» имён (TOOL_OVERLAPS)", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    attachFakeServer(manager, "filesystem", ["read_text_file", "write_file", "list_directory"])
    const catalog = manager.getAgentToolCatalog(["filesystem"])
    expect(catalog).toContain("- filesystem: 2 (list_directory, read_text_file)")
    const names = manager.getAgentTools(["filesystem"]).map(t => t.name)
    expect(names).toContain("filesystem__write_file")
    expect(names).not.toContain("filesystem__read_text_file")
  })

  it("набор ядра: meta-tools + встроенные + прямые; хвост и дубли скрыты; полный — все схемы", async () => {
    const manager = await setup()
    const lazy = manager.getExposedTools(false, true, true)
    const names = lazy.map((t) => t.name)
    expect(names).toContain("search_tools")
    expect(names).toContain("call_tool")
    for (const core of ["read_file_range", "grep_files", "apply_patch", "batch_call", "filesystem__write_file", "git__git_status", "git__git_diff"]) expect(names).toContain(core)
    // repo_map — в <state> (§4.3), хабовый recall — у сессии свой.
    expect(names).not.toContain("repo_map")
    expect(names).not.toContain("recall")
    for (const hidden of ["filesystem__read_text_file", "filesystem__list_directory", "filesystem__edit_file", "filesystem__move_file", "filesystem__search_files", "git__git_commit"]) expect(names).not.toContain(hidden)
    expect(lazy).toEqual(manager.getAgentTools())
    // полный набор (lazy=false, «доступность по исполнению») содержит всё
    const full = manager.getExposedTools(false, true, false)
    expect(full.map((t) => t.name)).toContain("filesystem__move_file")
    expect(full.length).toBeGreaterThan(lazy.length)
    // описание search_tools называет отложенные группы — модель знает, что искать
    const search = lazy.find((t) => t.name === "search_tools")!
    expect(search.description).toContain("filesystem (6 more)")
    expect(search.description).toContain("git (2 more)")
  })

  it("каталог детерминирован: повторная сборка байт-в-байт совпадает", async () => {
    const manager = await setup()
    expect(manager.getAgentToolCatalog([])).toBe(manager.getAgentToolCatalog([]))
  })

  it("ТЗ-3 (B4): call_tool разрешает однозначное bare-имя в префиксованное", async () => {
    const manager = await setup()
    const result = (await manager.callFromEndpoint("call_tool", { name: "move_file", arguments: { path: "a", destination: "b" } })) as { content?: Array<{ text?: string }>; isError?: boolean }
    expect(result.isError).toBeFalsy()
    expect((result.content ?? []).map(c => c.text ?? "").join("")).toContain("ok")
  })

  it("ТЗ-3 (B4): неоднозначное bare-имя — PreExecutionError с перечислением точных имён", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    attachFakeServer(manager, "filesystem", ["git_status", "read_file"])
    attachFakeServer(manager, "git", ["git_status", "git_log"])
    await expect(manager.callFromEndpoint("call_tool", { name: "git_status", arguments: {} })).rejects.toThrow(PreExecutionError)
    await expect(manager.callFromEndpoint("call_tool", { name: "git_status", arguments: {} })).rejects.toThrow(/filesystem__git_status.*git__git_status|git__git_status.*filesystem__git_status/s)
  })

  it("ТЗ-3 (B4): несуществующее bare-имя — отказ с подсказкой search_tools", async () => {
    const manager = await setup()
    await expect(manager.callFromEndpoint("call_tool", { name: "no_such_tool", arguments: {} })).rejects.toThrow(/search_tools/)
  })

  it("ТЗ-3 (B4) + ARCH7 7.6: сервер с именем-алиасом fs — тоже сервер ядра (canonicalCoreServer)", async () => {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    attachFakeServer(manager, "fs", ["read_text_file", "write_file", "edit_file", "list_directory", "move_file"])
    const names = manager.getExposedTools(false, true, true).map((t) => t.name)
    expect(names).toContain("fs__write_file")
    for (const hidden of ["fs__read_text_file", "fs__list_directory", "fs__edit_file", "fs__move_file"]) expect(names).not.toContain(hidden)
    const catalog = manager.getAgentToolCatalog([])
    expect(catalog).toContain("edit_file")
    expect(catalog).toContain("move_file")
  })
})

describe("ТЗ-3 (B10): фильтр project.settings.toolServers в search_tools и call_tool", () => {
  async function setup() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    attachFakeServer(manager, "filesystem", ["read_text_file", "write_file", "edit_file", "list_directory", "move_file"])
    attachFakeServer(manager, "git", ["git_status", "git_diff", "git_commit"])
    return manager as import("../lib/mcp-hub/hub").McpHubManager
  }

  it("search_tools.description упоминает только разрешённые серверы проекта", async () => {
    const manager = await setup()
    const tools = manager.getExposedTools(false, true, true, ["filesystem"])
    const search = tools.find(t => t.name === "search_tools")!
    expect(search.description).toContain("filesystem")
    expect(search.description).not.toContain("git (")
  })

  it("search_tools({ server: 'git' }) внутри контекста проекта — отказ «отключён в проекте»", async () => {
    const manager = await setup()
    const result = await browserPanelContext.run({ chatId: "chat_b10", allowedServers: ["filesystem"] }, () =>
      manager.callFromEndpoint("search_tools", { server: "git" }) as Promise<{ content?: Array<{ text?: string }> }>)
    const text = (result.content ?? []).map(c => c.text ?? "").join("")
    expect(text).toContain("отключён в проекте")
  })

  it("search_tools({ query }) не возвращает инструменты git__*", async () => {
    const manager = await setup()
    const result = await browserPanelContext.run({ chatId: "chat_b10", allowedServers: ["filesystem"] }, () =>
      manager.callFromEndpoint("search_tools", { query: "git commit status", limit: 10 }) as Promise<{ content?: Array<{ text?: string }> }>)
    const text = (result.content ?? []).map(c => c.text ?? "").join("")
    expect(text).not.toContain("git__git_commit")
    expect(text).not.toContain("git__git_status")
  })

  it("call_tool({ name: 'git__git_status' }) — PreExecutionError до исполнения", async () => {
    const manager = await setup()
    await expect(browserPanelContext.run({ chatId: "chat_b10", allowedServers: ["filesystem"] }, () =>
      manager.callFromEndpoint("call_tool", { name: "git__git_status", arguments: {} }))).rejects.toThrow(/отключён в настройках текущего проекта/)
    // Без фильтра тот же вызов исполняется (undefined/[] = все серверы разрешены).
    const ok = await browserPanelContext.run({ chatId: "chat_b10", allowedServers: [] }, () =>
      manager.callFromEndpoint("call_tool", { name: "git__git_status", arguments: {} }) as Promise<{ isError?: boolean }>)
    expect(ok.isError).toBeFalsy()
  })
})

describe("каталог в системном сообщении (правка 1: интеграция с session)", () => {
  it("deps.toolCatalog попадает в системный промпт между базовым текстом и правилами", async () => {
    const { AgentSessionService } = await import("../lib/mcp-hub/agent/session")
    const { createProject, createChat, appendMessage } = await import("../lib/mcp-hub/agent/store")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lazy-"))
    const project = createProject({ name: "Ленивый", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)

    const calls: string[][] = []
    // ARCH5 §4.3: барьер «первый запрос к модели» вместо поллинга по 50 мс.
    const firstRequest = deferred()
    const client = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete(opts: { messages: Array<{ role: string; content: string }> }) {
        calls.push(opts.messages.map((m) => m.content))
        firstRequest.resolve()
        return { text: "готово", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 1 }, timing: { ttftMs: 1, genMs: 1 } } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      },
      async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never },
    }
    const lease = {
      client, providerId: "p", model: "m", keyId: "k", contextTokens: 100_000, maxOutputTokens: 4_000, requestTimeoutMs: 60_000,
      noteStart: () => {}, success: () => {}, failure: () => {},
    }
    const host = {
      async runTool() { return { content: [], isError: false } },
      resolveToolDefs: () => [], isScreenshotTool: () => false,
      storeArtifact: () => "art_1", readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const svc = trackSessionService(new AgentSessionService({
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [{ name: "search_tools", description: "поиск", inputSchema: { type: "object" } }],
      toolCatalog: (servers?: string[]) => (servers && servers.length === 0 || servers === undefined)
        ? "Дополнительные скрытые инструменты хаба (полные схемы — через search_tools, вызов — через call_tool с точным именем server__tool):\n- fs: fs__read_file, fs__write_file"
        : null,
      acquire: () => lease /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
    }, TEST_SESSION_DEFAULTS))
    appendMessage(chat.id, { role: "user", text: "сделай", at: Date.now() })
    svc.startTurn(chat.id)
    // ждём первого запроса к модели (системное сообщение уже собрано)
    await firstRequest.promise
    expect(calls.length).toBeGreaterThan(0)
    const system = calls[0][0]
    expect(system).toContain("Дополнительные скрытые инструменты хаба")
    expect(system).toContain("- fs: fs__read_file, fs__write_file")
    // каталог идёт ПОСЛЕ базового промпта и ДО правил режима плана/запретов
    expect(system.indexOf("Coding Agent")).toBeLessThan(system.indexOf("Дополнительные скрытые инструменты"))
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
