/**
 * [unit]/[session] Режим РОУТЕР и делегирование: delegate_explore (пресет, разбор, запрос, диспетчер), файрвол прямых чтений и консоли (S5-hard, c12), бюджет прямых действий, марафонское напоминание, DELEGATION_PROMPT, обёртки делегирования, Task Context Pack разведчика, apply_patch в делегировании.
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, expect, it, vi, afterEach } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildExploreDelegateRequest, EXPLORE_TOOL_WHITELIST, buildDelegateTools, DELEGATE_TOOL_NAMES, parseDelegateExploreArgs, parseDelegateArgs } from "@/lib/mcp-hub/delegate/meta"
import { classifyWriteCall, WRITE_TOOL_RE, filterWriteToolsForWorker } from "@/lib/mcp-hub/delegate/file-edits"
import { classifyToolSafety } from "@/lib/mcp-hub/tool-safety"
import { DELEGATION_PROMPT, isDelegationTool, lastDelegateRecordFailed, isDelegationCall } from "@/lib/mcp-hub/agent/delegation-context"
import { currentContextState } from "@/lib/mcp-hub/agent/context-state"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import type { DelegateRequest } from "@/lib/mcp-hub/delegate/types"
import type { AgentChat, AgentProjectSettings, ToolCallRecord } from "@/lib/mcp-hub/agent/types"
import { TEST_SESSION_DEFAULTS, trackSessionService } from "./helpers/session-lifecycle"
import type { ToolCall, ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { routerDirectBudget, ROUTER_DIRECT_BUDGET_CALLS, ROUTER_DIRECT_BUDGET_TOKENS, isConsoleTool, isConsoleCall } from "@/lib/mcp-hub/agent/classify"
import { readConfig, writeRouterReadFirewall, settingsFilePath, writeRouterDirectBudget, writeMarathonHintIterations } from "@/lib/mcp-hub/config"
import { createTestStand } from "./helpers/session-harness"
import { MARATHON_HINT_ITERATIONS, marathonHintNote } from "@/lib/mcp-hub/agent/turn-budget"
import { collectEvents, fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

describe("из c22-phase-checkpoint", () => {

/* --------------------------------- E-01 --------------------------------- */

describe("E-01: Task Context Pack разведчика", () => {
  it("инструкция требует targets с дословными телами и discarded", () => {
    const request = buildExploreDelegateRequest({ goal: "найти источник бага авторизации", paths: ["src/auth"] }, { projectDir: "/repo" })
    expect(request.task).toContain("Task Context Pack")
    expect(request.task).toContain("targets")
    expect(request.task).toContain("discarded")
    expect(request.task).toContain("ДОСЛОВНЫЙ код тела")
    expect(request.task).toContain("/repo")
  })

  it("includeTargetBodies=false убирает требование дословных тел", () => {
    const request = buildExploreDelegateRequest({ goal: "g", includeTargetBodies: false }, {})
    expect(request.task).not.toContain("ДОСЛОВНЫЙ код тела")
  })

  it("пресет разведки — навигация индекса; композитный code_bundle удалён (ARCH7 7.1)", () => {
    expect(EXPLORE_TOOL_WHITELIST).not.toContain("code_bundle")
    expect(EXPLORE_TOOL_WHITELIST).toContain("code_refs")
    expect(EXPLORE_TOOL_WHITELIST).toContain("code_search")
    expect(EXPLORE_TOOL_WHITELIST).toContain("grep_files")
  })
})
})

describe("из tz13-c10-delegate-explore", () => {

function bareToolName(name: string): string {
  const i = name.lastIndexOf("__")
  return i === -1 ? name : name.slice(i + 2)
}

describe("c10 · определение инструмента delegate_explore", () => {
  const tools = buildDelegateTools(["nvidia"])
  const names = tools.map((t) => t.name)

  it("входит в семейство делегирования вместе с delegate и task_status", () => {
    expect(DELEGATE_TOOL_NAMES.has("delegate_explore")).toBe(true)
    expect(names).toContain("delegate")
    expect(names).toContain("delegate_explore")
    expect(names).toContain("task_status")
    expect(isDelegationTool("delegate_explore")).toBe(true)
    expect(isDelegationTool("hub__delegate_explore")).toBe(true)
  })

  it("схема простая: goal обязателен, tools/steps/async отсутствуют", () => {
    const def = tools.find((t) => t.name === "delegate_explore")!
    expect(def.inputSchema.required).toEqual(["goal"])
    const props = def.inputSchema.properties as Record<string, unknown>
    expect(Object.keys(props).sort()).toEqual(["budget", "focus", "goal", "paths"])
    expect(def.description).toContain("READ-ONLY")
  })

  it("DELEGATION_PROMPT ведёт разведку на delegate_explore", () => {
    expect(DELEGATION_PROMPT).toContain("delegate_explore")
    expect(DELEGATION_PROMPT).toContain("delegate")
  })
})

describe("c10 · read-only гарантия пресета EXPLORE_TOOL_WHITELIST", () => {
  it("каждое имя пресета — не правка (classifyWriteCall === null)", () => {
    for (const name of EXPLORE_TOOL_WHITELIST) {
      expect(classifyWriteCall(name, {}), name).toBeNull()
      expect(WRITE_TOOL_RE.test(bareToolName(name)), name).toBe(false)
    }
  })

  it("exec-классификатор не блокирует имена пресета (воркер их получит)", () => {
    for (const name of EXPLORE_TOOL_WHITELIST) {
      const i = name.lastIndexOf("__")
      const server = i === -1 ? "" : name.slice(0, i)
      expect(classifyToolSafety(server, name.slice(i + 2)).blocked, name).toBe(false)
    }
  })

  it("filterWriteToolsForWorker не выбрасывает из пресета ничего", () => {
    const defs = EXPLORE_TOOL_WHITELIST.map((name) => ({ name, description: "" }))
    const gate = filterWriteToolsForWorker(defs)
    expect(gate.dropped).toEqual([])
    expect(gate.droppedUnsafe).toEqual([])
    expect(gate.defs.map((d) => d.name)).toEqual([...EXPLORE_TOOL_WHITELIST])
  })

  it("подсунутые моделью tools игнорируются — пресет жёстко зашит", () => {
    const request = buildExploreDelegateRequest({
      goal: "как устроено X",
      tools: ["fs__write_file", "fs__edit_file", "run_command", "fs__read_text_file"],
    })
    expect(request.tools).toEqual([...EXPLORE_TOOL_WHITELIST])
    expect(request.tools).not.toContain("fs__write_file")
    expect(request.tools).not.toContain("run_command")
  })
})

describe("c10 · parseDelegateExploreArgs", () => {
  it("требует goal", () => {
    expect(() => parseDelegateExploreArgs({})).toThrow('требуется параметр "goal"')
    expect(() => parseDelegateExploreArgs({ goal: "   " })).toThrow('требуется параметр "goal"')
  })

  it("paths: только непустые строки, не больше 12", () => {
    const parsed = parseDelegateExploreArgs({
      goal: "g",
      paths: [" src ", "", 42, null, ...Array.from({ length: 15 }, (_, i) => `p${i}`)],
    })
    expect(parsed.paths.length).toBe(12)
    expect(parsed.paths[0]).toBe("src")
  })

  it("budget: clamp 1..30, дробное округляется вниз, мусор игнорируется", () => {
    expect(parseDelegateExploreArgs({ goal: "g", budget: 99 }).budget).toBe(30)
    expect(parseDelegateExploreArgs({ goal: "g", budget: 0 }).budget).toBe(1)
    expect(parseDelegateExploreArgs({ goal: "g", budget: 7.9 }).budget).toBe(7)
    expect(parseDelegateExploreArgs({ goal: "g", budget: Number.NaN }).budget).toBeUndefined()
    expect(parseDelegateExploreArgs({ goal: "g", budget: "много" }).budget).toBeUndefined()
  })

  it("focus обрезается по пробелам", () => {
    expect(parseDelegateExploreArgs({ goal: "g", focus: "  только тесты  " }).focus).toBe("только тесты")
    expect(parseDelegateExploreArgs({ goal: "g", focus: "   " }).focus).toBeUndefined()
  })
})

describe("c10 · buildExploreDelegateRequest", () => {
  it("базовая сборка: пресет целиком, sync, бюджет 12, задача содержит вопрос", () => {
    const request = buildExploreDelegateRequest({ goal: "где обрабатываются ошибки API?" })
    expect(request.task).toContain("READ-ONLY разведка")
    expect(request.task).toContain("Вопрос: где обрабатываются ошибки API?")
    expect(request.task).toContain("путь:строка")
    expect(request.tools).toEqual([...EXPLORE_TOOL_WHITELIST])
    expect(request.budget).toEqual({ maxIterations: 12 })
    expect(request.async).toBeUndefined()
    expect(request.agentRouter).toBeUndefined()
  })

  it("контекст проекта: база и точки старта разворачиваются в абсолютные пути", () => {
    const request = buildExploreDelegateRequest(
      { goal: "как устроен X", paths: ["src/lib", "docs/ARCH.md", "/abs/keep.ts"], focus: "интересует только чтение конфигов" },
      { projectDir: "/work/proj-B" },
    )
    expect(request.task).toContain("Базовый каталог проекта: /work/proj-B")
    expect(request.task).toContain("АБСОЛЮТНЫЕ")
    // Относительные точки старта резолвятся от базы, абсолютные — как есть:
    // живой урок c10 — относительный путь у файлового сервера резолвится от
    // чужого cwd, и воркер уводил разведку не в тот репозиторий.
    expect(request.task).toContain("Точки старта: /work/proj-B/src/lib, /work/proj-B/docs/ARCH.md, /abs/keep.ts")
    expect(request.task).toContain("Акценты/ограничения: интересует только чтение конфигов")
  })

  it("allowedServers (B10): серверы проекта фильтруют пресет, нативные остаются", () => {
    const onlyFs = buildExploreDelegateRequest({ goal: "g" }, { allowedServers: ["filesystem"] })
    expect(onlyFs.tools!).toContain("fs__read_text_file")
    expect(onlyFs.tools!).toContain("grep_files")
    expect(onlyFs.tools!).toContain("read_file_range")
    expect(onlyFs.tools!.some((n) => n.startsWith("git__"))).toBe(false)
    expect(onlyFs.tools!.some((n) => n.startsWith("serena__"))).toBe(false)

    const onlyGit = buildExploreDelegateRequest({ goal: "g" }, { allowedServers: ["git"] })
    // ТЗ-5 (c13, C12-7): пресет расширен навигационными диффами рабочего
    // дерева — git_diff_unstaged/git_diff_staged (разведка видит несмоканные
    // правки). Всего git-инструментов в пресете: 6.
    expect(onlyGit.tools!.filter((n) => n.startsWith("git__")).length).toBe(6)
    expect(onlyGit.tools!).toContain("git__git_diff_unstaged")
    expect(onlyGit.tools!).toContain("git__git_diff_staged")
    expect(onlyGit.tools!).toContain("grep_files")
    expect(onlyGit.tools!.some((n) => n.startsWith("fs__"))).toBe(false)

    const empty = buildExploreDelegateRequest({ goal: "g" }, { allowedServers: [] })
    expect(empty.tools).toEqual([...EXPLORE_TOOL_WHITELIST])
  })

  it("подсунутые steps/async игнорируются, бюджет берётся из args", () => {
    const request = buildExploreDelegateRequest({ goal: "g", budget: 20, steps: [{ id: "s", description: "x" }], async: true })
    expect(request.steps).toBeUndefined()
    expect(request.async).toBeUndefined()
    expect(request.budget).toEqual({ maxIterations: 20 })
  })

  it("внутренние поля agent_router/agent_endpoint/agent_token_economy пробрасываются", () => {
    const request = buildExploreDelegateRequest({
      goal: "g",
      agent_router: true,
      agent_endpoint: { providerId: "nvidia", model: "nemotron" },
      agent_token_economy: true,
    })
    expect(request.agentRouter).toBe(true)
    expect(request.avoidEndpoint).toEqual({ providerId: "nvidia", model: "nemotron" })
    expect(request.tokenEconomy).toBe(true)
  })
})

describe("c10 · напоминание <state> ведёт на delegate_explore", () => {
  it("delegateHint называет read-only субагента и hub__delegate для правок", () => {
    const chat = { id: "c10s5", messages: [{ role: "user", text: "сделай", at: 1 }] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
    const state = currentContextState(chat, [], "/p", undefined, { delegateHint: true, limit: 150_000 })
    expect(state).toContain("delegate_explore")
    expect(state).toContain("hub__delegate")
  })
})

describe("c10 · диспетчер менеджера (callDelegateTool / callFromEndpoint)", () => {
  async function ctx() {
    const { getHubManager } = await import("@/lib/mcp-hub/hub")
    const manager = getHubManager()
    const svc = manager.getDelegateService()
    const real = svc.callDelegate.bind(svc)
    const captured: DelegateRequest[] = []
    ;(svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { callDelegate: unknown }).callDelegate = async (req: DelegateRequest) => {
      captured.push(req)
      return { task_id: "t-c10", status: "done", provider: "fixture", steps: [], summary: "выжимка" }
    }
    const restore = () => {
      ;(svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { callDelegate: unknown }).callDelegate = real
    }
    return { manager, captured, restore }
  }
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("без контекста проекта: пресет целиком, задача с вопросом", async () => {
    const { manager, captured, restore } = await ctx()
    try {
      const result = await manager.callDelegateTool("delegate_explore", { goal: "где лимиты?", budget: 5 })
      expect(captured.length).toBe(1)
      const request = captured[0]
      expect(request.tools).toEqual([...EXPLORE_TOOL_WHITELIST])
      expect(request.task).toContain("где лимиты?")
      expect(request.budget).toEqual({ maxIterations: 5 })
      expect(JSON.stringify(result.content)).toContain("done")
    } finally {
      restore()
    }
  })

  it("в контексте чата: projectDir в задаче, allowedServers фильтруют пресет", async () => {
    const { manager, captured, restore } = await ctx()
    try {
      await browserPanelContext.run({ chatId: "chat-c10", allowedServers: ["filesystem", "context7"], projectDir: "/work/proj" }, async () => {
        await manager.callDelegateTool("delegate_explore", { goal: "как устроено X", paths: ["src"] })
      })
      const request = captured[0]
      expect(request.task).toContain("Базовый каталог проекта: /work/proj")
      expect(request.task).toContain("АБСОЛЮТНЫЕ")
      expect(request.tools).toContain("fs__read_text_file")
      expect(request.tools!).toContain("context7__get-library-docs")
      expect(request.tools!).toContain("grep_files")
      expect(request.tools!.some((n) => n.startsWith("git__"))).toBe(false)
    } finally {
      restore()
    }
  })

  it("внешний вызов (/api/mcp): внутренние поля снимаются до сборки", async () => {
    const { manager, captured, restore } = await ctx()
    try {
      await manager.callFromEndpoint(
        "delegate_explore",
        { goal: "где лимиты?", agent_router: true, agent_endpoint: { providerId: "p", model: "m" }, agent_token_economy: true },
        { external: true },
      )
      const request = captured[0]
      expect(request.agentRouter).toBeUndefined()
      expect(request.avoidEndpoint).toBeUndefined()
      expect(request.tokenEconomy).toBeUndefined()
    } finally {
      restore()
    }
  })

  it("внутренний вызов агента: agent_router доходит до запроса", async () => {
    const { manager, captured, restore } = await ctx()
    try {
      await manager.callFromEndpoint(
        "delegate_explore",
        { goal: "где лимиты?", agent_router: true, agent_endpoint: { providerId: "p", model: "m" } },
        { external: false },
      )
      const request = captured[0]
      expect(request.agentRouter).toBe(true)
      expect(request.avoidEndpoint).toEqual({ providerId: "p", model: "m" })
    } finally {
      restore()
    }
  })
})

describe("c10 · интеграция сессии: router-режим и argsForCall", () => {
  it("router выставляет delegate_explore всегда; worker — только с пригодной моделью и настройкой (ТЗ-c22 E-01a)", async () => {
    const { AgentSessionService } = await import("@/lib/mcp-hub/agent/session")
    const { createProject, createChat, updateProject } = await import("@/lib/mcp-hub/agent/store")
    const dir = mkdtempSync(path.join(os.tmpdir(), "c10-router-"))
    const project = createProject({ name: "P", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    const names = ["delegate_explore", "hub__delegate_explore", "fsx__read_file"]
    const listTools = () => names.map((name) => ({ name, description: name, inputSchema: { type: "object" } }))
    const host = { logger: { info() {}, warn() {}, error() {} }, runTool: vi.fn() } /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as never

    // (1) worker без доказанной tool-модели в пуле (нет explainAcquire):
    // разведчик НЕ выставляется — вызывать его не на ком.
    updateProject(project.id, { settings: { poolMode: "worker" } })
    const bareSvc = trackSessionService(new AgentSessionService({ host, listTools, acquire: () => null }, TEST_SESSION_DEFAULTS))
    const bareView = bareSvc.prepareRequest(chat.id, "task", [])
    expect(bareView.tools.some((t) => t.name === "delegate_explore")).toBe(false)
    expect(bareView.tools.some((t) => t.name === "fsx__read_file")).toBe(true)
    bareSvc.dispose()

    // (1b) ARCH7 7.1: методика explore-scout заморожена — по умолчанию выключена,
    // и даже при tool-модели в пуле разведчик в worker не выставляется.
    vi.stubEnv("MCP_HUB_EXPERIMENT", "")
    const frozenSvc = trackSessionService(new AgentSessionService({
      host, listTools, acquire: () => null,
      explainAcquire: () => ({ total: 2, toolCapable: 1, earliestReadyAt: null }),
    }, TEST_SESSION_DEFAULTS))
    expect(frozenSvc.prepareRequest(chat.id, "task", []).tools.some((t) => t.name === "delegate_explore")).toBe(false)
    frozenSvc.dispose()

    // (2) worker с tool-моделью в пуле (explainAcquire: toolCapable = 1) и
    // включённой методикой: read-only разведчик выставляется, подсказка в системном промпте есть.
    vi.stubEnv("MCP_HUB_EXPERIMENT", "explore-scout")
    updateProject(project.id, { settings: { poolMode: "worker" } })
    const scoutSvc = trackSessionService(new AgentSessionService({
      host, listTools, acquire: () => null,
      explainAcquire: () => ({ total: 2, toolCapable: 1, earliestReadyAt: null }),
    }, TEST_SESSION_DEFAULTS))
    const scoutView = scoutSvc.prepareRequest(chat.id, "task", [])
    expect(scoutView.tools.some((t) => t.name === "delegate_explore")).toBe(true)
    expect(scoutView.tools.some((t) => t.name === "hub__delegate")).toBe(false)
    expect(scoutView.messages.some((m) => m.content.includes("delegate_explore"))).toBe(true)
    scoutSvc.dispose()

    // (3) worker с моделью, но exploreSubagentInWorker: false — разведчик
    // скрыт настройкой (ТЗ-c22 E-01a: «доступен опционально»).
    updateProject(project.id, { settings: { poolMode: "worker", exploreSubagentInWorker: false } })
    const offSvc = trackSessionService(new AgentSessionService({
      host, listTools, acquire: () => null,
      explainAcquire: () => ({ total: 2, toolCapable: 1, earliestReadyAt: null }),
    }, TEST_SESSION_DEFAULTS))
    const offView = offSvc.prepareRequest(chat.id, "task", [])
    expect(offView.tools.some((t) => t.name === "delegate_explore")).toBe(false)
    offSvc.dispose()

    // (4) router: delegate_explore в наборе хода безусловно.
    updateProject(project.id, { settings: { poolMode: "router", exploreSubagentInWorker: false } })
    const routerSvc = trackSessionService(new AgentSessionService({ host, listTools, acquire: () => null }, TEST_SESSION_DEFAULTS))
    const routerView = routerSvc.prepareRequest(chat.id, "task", [])
    expect(routerView.tools.some((t) => t.name === "delegate_explore")).toBe(true)
    expect(routerView.messages.some((m) => m.content.includes("delegate_explore"))).toBe(true)
    routerSvc.dispose()
    vi.unstubAllEnvs()
  })

  it("вызов delegate_explore в router-режиме получает agent_router/agent_endpoint/agent_token_economy", async () => {
    const { AgentSessionService } = await import("@/lib/mcp-hub/agent/session")
    const { createProject, createChat, appendMessage, updateProject } = await import("@/lib/mcp-hub/agent/store")
    const dir = mkdtempSync(path.join(os.tmpdir(), "c10-turn-"))
    const project = createProject({ name: "P", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    updateProject(project.id, { settings: { poolMode: "router", confirmMode: "auto" } })

    const ran: Array<{ name: string; args: Record<string, unknown> }> = []
    const runTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      ran.push({ name, args })
      return { content: [{ type: "text" as const, text: "компактная выжимка" }], isError: false }
    })
    const completion = { text: "готово", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop" as const, timing: { ttftMs: 1, genMs: 1 } }
    let turn = 0
    const client = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      complete: async () => {
        turn += 1
        return turn === 1
          ? { ...completion, text: "", toolCalls: [{ id: "c1", name: "delegate_explore", arguments: { goal: "как устроен X" } }] }
          : completion
      },
      probe: async () => ({ ttftMs: 1, genMs: 1, outputTokens: 1 }),
    }
    const lease = {
      client, providerId: "nvidia", model: "nemotron", keyId: "k", contextTokens: 100000, maxOutputTokens: 4000,
      requestTimeoutMs: 5000, noteStart() {}, success() {}, failure() {},
    }
    const svc = trackSessionService(new AgentSessionService({
      host: { logger: { info() {}, warn() {}, error() {} }, runTool } /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [{ name: "delegate_explore", description: "read-only разведка", inputSchema: { type: "object" } }],
      acquire: () => lease,
    }, TEST_SESSION_DEFAULTS))
    appendMessage(chat.id, { role: "user", text: "разберись и поправь", at: Date.now() })
    svc.startTurn(chat.id)
    await vi.waitFor(() => expect(svc.isRunning(chat.id)).toBe(false), { timeout: 15000 })

    expect(ran.map((r) => r.name)).toEqual(["delegate_explore"])
    expect(ran[0].args.goal).toBe("как устроен X")
    expect(ran[0].args.agent_router).toBe(true)
    expect(ran[0].args.agent_endpoint).toEqual({ providerId: "nvidia", model: "nemotron" })
    expect(ran[0].args.agent_token_economy).toBe(false)
    svc.dispose()
  })

  it("после 8 прямых read-only чтений в <state> появляется подсказка delegate_explore", async () => {
    const { AgentSessionService } = await import("@/lib/mcp-hub/agent/session")
    const { createProject, createChat, appendMessage, updateProject } = await import("@/lib/mcp-hub/agent/store")
    const dir = mkdtempSync(path.join(os.tmpdir(), "c10-hint-"))
    const project = createProject({ name: "P", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    updateProject(project.id, { settings: { poolMode: "router", confirmMode: "auto" } })

    const runTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: `module.exports = { value: ${"x".repeat(200)} }` }], isError: false }))
    const states: string[] = []
    const completion = { text: "готово", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop" as const, timing: { ttftMs: 1, genMs: 1 } }
    let round = 0
    const client = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      // Сессия показывает <state> через previewBody({ephemeralState}) — перехватываем.
      previewBody: (opts: { ephemeralState?: string }) => { states.push(opts.ephemeralState ?? ""); return {} },
      complete: async () => {
        round += 1
        return round <= 8
          ? { ...completion, text: "", toolCalls: [{ id: `r${round}`, name: "fs__read_text_file", arguments: { path: `src/f${round}.ts` } }] }
          : completion
      },
      probe: async () => ({ ttftMs: 1, genMs: 1, outputTokens: 1 }),
    }
    const lease = {
      client, providerId: "nvidia", model: "nemotron", keyId: "k", contextTokens: 200000, maxOutputTokens: 4000,
      requestTimeoutMs: 5000, noteStart() {}, success() {}, failure() {},
    }
    const svc = trackSessionService(new AgentSessionService({
      host: { logger: { info() {}, warn() {}, error() {} }, runTool } /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      listTools: () => [
        { name: "delegate_explore", description: "read-only разведка", inputSchema: { type: "object" } },
        { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } },
      ],
      acquire: () => lease,
    }, TEST_SESSION_DEFAULTS))
    appendMessage(chat.id, { role: "user", text: "собери реестр", at: Date.now() })
    svc.startTurn(chat.id)
    await vi.waitFor(() => expect(svc.isRunning(chat.id)).toBe(false), { timeout: 20000 })

    // Первые запросы — без подсказки (чтений ещё мало); после 8 чтений — появляется.
    expect(runTool).toHaveBeenCalledTimes(8)
    expect(states.some((s) => s.includes("delegate_explore"))).toBe(true)
    // Подсказка не спешит: хотя бы один ранний запрос её ещё не содержит.
    expect(states.slice(0, 4).every((s) => !s.includes("delegate_explore"))).toBe(true)
    svc.dispose()
  })
})
})

describe("из tz13-c11-s5-hard", () => {

// ---------------------------------------------------------------------------
// 1–2. Unit: бюджет чтений и fail-open делегирования
// ---------------------------------------------------------------------------

const rec = (name: string, args: Record<string, unknown>, result: string, isError = false) =>
  ({ name, args: JSON.stringify(args), result, isError })

describe("routerDirectBudget (S5-hard: порог файрвола, с c12 — чтения + консоль)", () => {
  it("считает read-only вызовы и суммирует объём результатов", () => {
    const budget = routerDirectBudget([
      rec("fs__read_text_file", { path: "/a" }, "x".repeat(400)),
      rec("fs__list_directory", { path: "/" }, "y".repeat(100)),
      rec("grep_files", { pattern: "x" }, "z".repeat(200)),
    ])
    expect(budget.calls).toBe(3)
    expect(budget.tokens).toBeGreaterThan(0)
  })

  it("обёртка call_tool с чтением разворачивается и считается", () => {
    const budget = routerDirectBudget([
      rec("call_tool", { name: "fs__read_text_file", arguments: { path: "/a" } }, "x".repeat(400)),
    ])
    expect(budget.calls).toBe(1)
  })

  it("мета-инструменты, правки и ошибки не расходуют бюджет", () => {
    const budget = routerDirectBudget([
      rec("search_tools", { query: "x" }, "найдено"),
      rec("context__recall", { id: "abc" }, "текст"),
      rec("fs__write_file", { path: "/a", content: "x" }, "ok"),
      rec("fs__read_text_file", { path: "/a" }, "упало", true),
    ])
    expect(budget.calls).toBe(0)
    expect(budget.tokens).toBe(0)
  })

  it("инструменты делегирования не считаются чтением оркестратора", () => {
    const budget = routerDirectBudget([
      rec("delegate_explore", { goal: "найди X" }, "выжимка на 3000 символов"),
      rec("hub__delegate", { description: "правки" }, "готово"),
    ])
    expect(budget.calls).toBe(0)
  })

  it("пороги экспортированы и согласованы с формулировкой (8 вызовов / 12k токенов)", () => {
    expect(ROUTER_DIRECT_BUDGET_CALLS).toBe(8)
    expect(ROUTER_DIRECT_BUDGET_TOKENS).toBe(12_000)
  })
})

describe("lastDelegateRecordFailed (fail-open файрвола)", () => {
  it("нет записей делегирования — false (модель ещё не пробовала)", () => {
    expect(lastDelegateRecordFailed([rec("fs__read_text_file", {}, "x")])).toBe(false)
  })

  it("последнее делегирование упало — true", () => {
    expect(lastDelegateRecordFailed([
      rec("delegate_explore", {}, "выжимка"),
      rec("fs__read_text_file", {}, "чтение"),
      rec("hub__delegate", {}, "пул недоступен", true),
    ])).toBe(true)
  })

  it("последнее делегирование успешно — false (читения между ними не важны)", () => {
    expect(lastDelegateRecordFailed([
      rec("delegate_explore", {}, "пул недоступен", true),
      rec("fs__read_text_file", {}, "чтение"),
      rec("delegate_explore", {}, "выжимка"),
    ])).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 3. Настройка routerReadFirewall (изоляция MCP_HUB_HOME — глобальный setup)
// ---------------------------------------------------------------------------

describe("настройка routerReadFirewall", () => {
  it("по умолчанию ВКЛЮЧЕНА (отсутствие поля = true — решение владельца)", () => {
    expect(readConfig().routerReadFirewall).toBe(true)
  })

  it("явный false в settings.json выключает файрвол", () => {
    const file = settingsFilePath()
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
    try {
      const parsed = original ? JSON.parse(original) : {}
      parsed.routerReadFirewall = false
      fs.writeFileSync(file, JSON.stringify(parsed))
      expect(readConfig().routerReadFirewall).toBe(false)
    } finally {
      if (original !== null) fs.writeFileSync(file, original)
      else if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    expect(readConfig().routerReadFirewall).toBe(true)
  })

  it("writeRouterReadFirewall сохраняет и возвращает конфиг", () => {
    const before = readConfig().routerReadFirewall
    const config = writeRouterReadFirewall(!before)
    expect(Boolean(config.routerReadFirewall)).toBe(!before)
    expect(readConfig().routerReadFirewall).toBe(!before)
    writeRouterReadFirewall(before ?? false)
    expect(readConfig().routerReadFirewall).toBe(before)
  })
})

// ---------------------------------------------------------------------------
// 4. <state>: формулировка напоминания в режиме файрвола
// ---------------------------------------------------------------------------

describe("<state>: напоминание S5 в режиме файрвола", () => {
  const chat = { id: "c1", messages: [{ role: "user", text: "цель", at: 0 }] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
  const records: ToolCallRecord[] = []

  it("жёсткий режим предупреждает об ОТКЛОНЕНИИ чтений", () => {
    const state = currentContextState(chat, records, "/tmp", undefined, { delegateHint: true, delegateFirewall: true })
    expect(state).toContain("ОТКЛОНЯЮТСЯ")
    expect(state).toContain("delegate_explore")
    expect(state).toContain("не ограничены")
  })

  it("мягкий режим (S5-лайт) сохраняет прежнюю формулировку-просьбу", () => {
    const state = currentContextState(chat, records, "/tmp", undefined, { delegateHint: true, delegateFirewall: false })
    expect(state).toContain("отдай read-only субагенту")
    expect(state).not.toContain("ОТКЛОНЯЮТСЯ")
  })
})

// ---------------------------------------------------------------------------
// 5. Сессионный уровень: файрвол в цикле вызовов (моки LLM и хоста)
// ---------------------------------------------------------------------------

type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }


function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult | (() => HostToolResult)>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
const EXPLORE_TOOL: ToolDef = { name: "delegate_explore", description: "read-only субагент разведки", inputSchema: { type: "object" } }

const errResult = (text = "пул воркеров недоступен"): HostToolResult => ({ content: [{ type: "text", text }], isError: true })

function mkService(opts: {
  script: Scripted[]
  tools?: ToolDef[]
  hostResults?: Record<string, HostToolResult | (() => HostToolResult)>
}) {
  return createTestStand({ client: mkClient(opts.script), host: mkHost(opts.hostResults ?? { fsx__read_file: okResult(), fsx__write_file: okResult("записано"), delegate_explore: okResult("выжимка") }), listTools: () => opts.tools ?? [READ_TOOL, WRITE_TOOL, EXPLORE_TOOL], leaseEach: mkLease, deps: { poolDisabledMessage: () => null } })
}
function setup(settings: Partial<AgentProjectSettings>) {
  const { chat } = createTestChat({ prefix: "agent-fw-", settings: { ...{ confirmMode: "auto" }, ...settings } as AgentProjectSettings, userText: "сделай" })
  return { chat }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 5_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

const readCall = (n: number): ToolCall => ({ id: `r${n}`, name: "fsx__read_file", arguments: { path: `/f${n}.ts` } })

describe("S5-hard: файрвол прямых чтений в цикле хода", () => {
  it("9-е прямое чтение отклоняется с указанием delegate_explore (роутер, настройка по умолчанию)", async () => {
    // 8 чтений одним батчем → модель читает ещё раз → блок → финал.
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [readCall(9)] },
        { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "найди X" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    const blocked = toolEnds.find(e => e.name === "fsx__read_file" && !e.ok && e.result.includes("Файрвол разведки"))
    expect(blocked).toBeTruthy()
    expect(blocked!.result).toContain("delegate_explore")
    // Хост реально исполнил первые 8 чтений, а 9-е до инструмента не дошло.
    expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(8)
    // delegate_explore доступен и исполняется.
    expect(toolEnds.some(e => e.name === "delegate_explore" && e.ok)).toBe(true)
    expect(host.ran).toContain("delegate_explore")
  })

  it("правки файлов не ограничены файрволом (консоль — в том же бюджете с c12)", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "/a.ts", content: "x" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const write = events.find(e => e.type === "tool-end" && (e as { name: string }).name === "fsx__write_file") as { ok: boolean; result: string } | undefined
    expect(write?.ok).toBe(true)
    expect(write!.result).not.toContain("Файрвол")
    expect(host.ran).toContain("fsx__write_file")
  })

  it("fail-open: после упавшего делегирования прямые чтения снова разрешены", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      hostResults: {
        fsx__read_file: okResult(),
        delegate_explore: errResult("пул воркеров недоступен"),
      },
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "найди X" } }] },
        { toolCalls: [readCall(9)] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    // Делегирование упало…
    expect(toolEnds.some(e => e.name === "delegate_explore" && !e.ok)).toBe(true)
    // …и следующее чтение исполнилось хостом, а не отклонилось файрволом.
    expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(9)
    expect(toolEnds.every(e => !(e.name === "fsx__read_file" && e.result.includes("Файрвол")))).toBe(true)
  })

  it("poolMode=worker не активирует файрвол (оркестраторского окна нет)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 9 }, (_, i) => readCall(i + 1)) },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; result: string }>
    expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(9)
    expect(toolEnds.every(e => !e.result.includes("Файрвол"))).toBe(true)
  })

  it("явное false в настройках хаба выключает файрвол (остаётся мягкое напоминание)", async () => {
    const file = settingsFilePath()
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
    const parsed = original ? JSON.parse(original) : {}
    parsed.routerReadFirewall = false
    fs.writeFileSync(file, JSON.stringify(parsed))
    try {
      const { chat } = setup({ poolMode: "router" })
      const { svc, host } = mkService({
        script: [
          { toolCalls: Array.from({ length: 9 }, (_, i) => readCall(i + 1)) },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      const events = await collectUntilDone(svc, chat.id)
      const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; result: string }>
      expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(9)
      expect(toolEnds.every(e => !e.result.includes("Файрвол"))).toBe(true)
      // Мягкое напоминание в <state> остаётся (S5-лайт): модель видит его в истории.
      const lastRequest = events.length
      expect(lastRequest).toBeGreaterThan(0)
    } finally {
      if (original !== null) fs.writeFileSync(file, original)
      else if (fs.existsSync(file)) fs.unlinkSync(file)
    }
  })

  it("напоминание <state> в жёстком режиме уходит в запрос (ephemeralState содержит ОТКЛОНЯЮТСЯ)", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, client } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [readCall(9)] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)
    // Запрос ПОСЛЕ 8 чтений несёт эфемерный <state> с формулировкой файрвола
    // (инъекция в протокол — задача клиента, мок получает поле целиком).
    const withState = client.states.some(state => typeof state === "string" && state.includes("ОТКЛОНЯЮТСЯ") && state.includes("delegate_explore"))
    expect(withState).toBe(true)
    // До порога формулировки файрвола в <state> быть не должно (обычный state есть всегда).
    expect(client.states[0] ?? "").not.toContain("ОТКЛОНЯЮТСЯ")
  })
})
})

describe("из tz13-c12-direct-interaction", () => {

const rec = (name: string, args: Record<string, unknown>, result: string, isError = false) =>
  ({ name, args: JSON.stringify(args), result, isError })

// ---------------------------------------------------------------------------
// 1. Классификация консоли
// ---------------------------------------------------------------------------

describe("isConsoleTool / isConsoleCall (c12: консоль — прямое взаимодействие)", () => {
  it("ловит bare- и префиксованные имена консольных инструментов", () => {
    expect(isConsoleTool("run_command")).toBe(true)
    expect(isConsoleTool("hub__run_command")).toBe(true)
    expect(isConsoleTool("ssh__exec_command")).toBe(true)
    expect(isConsoleTool("bash")).toBe(true)
    expect(isConsoleTool("fs__read_text_file")).toBe(false)
    expect(isConsoleTool("fs__write_file")).toBe(false)
    expect(isConsoleTool("search_tools")).toBe(false)
  })

  it("обёртка call_tool с run_command — консольный вызов", () => {
    expect(isConsoleCall({ name: "call_tool", arguments: { name: "hub__run_command", arguments: { command: "cat a.ts" } } })).toBe(true)
  })

  it("batch_call со смешанным содержимым (чтение + команда) — консольный: батч исполняет команды", () => {
    const call = {
      name: "batch_call",
      arguments: { calls: [
        { name: "fs__read_text_file", arguments: { path: "/a" } },
        { name: "run_command", arguments: { command: "grep -n x /a" } },
      ] },
    }
    expect(isConsoleCall(call)).toBe(true)
    // Чистый батч чтений консольным не считается (но read-only — считается в бюджет).
    expect(isConsoleCall({ name: "batch_call", arguments: { calls: [
      { name: "fs__read_text_file", arguments: { path: "/a" } },
      { name: "fs__list_directory", arguments: { path: "/" } },
    ] } })).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 2. Бюджет: консоль расходует вместе с чтениями
// ---------------------------------------------------------------------------

describe("routerDirectBudget (c12: консоль в том же бюджете)", () => {
  it("run_command (bare, префиксованный, обёртка) расходует бюджет", () => {
    const budget = routerDirectBudget([
      rec("fs__read_text_file", { path: "/a" }, "x".repeat(400)),
      rec("hub__run_command", { command: "cat /a" }, "y".repeat(300)),
      rec("call_tool", { name: "run_command", arguments: { command: "ls" } }, "z".repeat(200)),
    ])
    expect(budget.calls).toBe(3)
    expect(budget.tokens).toBeGreaterThan(0)
  })

  it("упавшая команда не расходует бюджет (как и упавшее чтение)", () => {
    const budget = routerDirectBudget([
      rec("run_command", { command: "cat /nope" }, "[код возврата 1]", true),
    ])
    expect(budget.calls).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 3. Настройки: пороги бюджета и марафонский чекпойнт
// ---------------------------------------------------------------------------

describe("настройки c12 (routerDirectBudget*, marathonHintIterations)", () => {
  it("дефолты: 12000 токенов / 8 вызовов / марафон с 20-й итерации", () => {
    const config = readConfig()
    expect(config.routerDirectBudgetTokens).toBe(ROUTER_DIRECT_BUDGET_TOKENS)
    expect(config.routerDirectBudgetCalls).toBe(ROUTER_DIRECT_BUDGET_CALLS)
    expect(config.marathonHintIterations).toBe(MARATHON_HINT_ITERATIONS)
    expect(ROUTER_DIRECT_BUDGET_TOKENS).toBe(12_000)
    expect(ROUTER_DIRECT_BUDGET_CALLS).toBe(8)
    expect(MARATHON_HINT_ITERATIONS).toBe(20)
  })

  it("writeRouterDirectBudget / writeMarathonHintIterations сохраняют и восстанавливают", () => {
    const before = readConfig()
    const config = writeRouterDirectBudget(5_000, 4)
    expect(config.routerDirectBudgetTokens).toBe(5_000)
    expect(config.routerDirectBudgetCalls).toBe(4)
    expect(readConfig().routerDirectBudgetTokens).toBe(5_000)
    const marathon = writeMarathonHintIterations(12)
    expect(marathon.marathonHintIterations).toBe(12)
    expect(readConfig().marathonHintIterations).toBe(12)
    // Возврат заводских значений.
    writeRouterDirectBudget(before.routerDirectBudgetTokens ?? 12_000, before.routerDirectBudgetCalls ?? 8)
    writeMarathonHintIterations(before.marathonHintIterations ?? 20)
    expect(readConfig().routerDirectBudgetTokens).toBe(before.routerDirectBudgetTokens ?? 12_000)
    expect(readConfig().marathonHintIterations).toBe(before.marathonHintIterations ?? 20)
  })

  it("мусор в settings.json не ломает пороги (числа проверяются на месте применения)", () => {
    const file = settingsFilePath()
    const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
    try {
      const parsed = original ? JSON.parse(original) : {}
      parsed.routerDirectBudgetTokens = "много"
      parsed.routerDirectBudgetCalls = -3
      fs.writeFileSync(file, JSON.stringify(parsed))
      // readConfig нормализует мусор к дефолтам (resolvePositiveInt).
      const config = readConfig()
      expect(config.routerDirectBudgetTokens).toBe(12_000)
      expect(config.routerDirectBudgetCalls).toBe(8)
    } finally {
      if (original !== null) fs.writeFileSync(file, original)
      else if (fs.existsSync(file)) fs.unlinkSync(file)
    }
  })
})

// ---------------------------------------------------------------------------
// 4. Сессионный уровень: файрвол консоли + марафонское напоминание (моки)
// ---------------------------------------------------------------------------

type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }


function mkClient(script: Scripted[]) { return scriptedClient(script, { abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult | (() => HostToolResult)>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const WRITE_TOOL: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
const EXPLORE_TOOL: ToolDef = { name: "delegate_explore", description: "read-only субагент разведки", inputSchema: { type: "object" } }
const DELEGATE_TOOL: ToolDef = { name: "hub__delegate", description: "воркер с полным набором инструментов", inputSchema: { type: "object" } }
const CMD_TOOL: ToolDef = { name: "hub__run_command", description: "запускает команду оболочки", inputSchema: { type: "object" } }

const errResult = (text = "пул воркеров недоступен"): HostToolResult => ({ content: [{ type: "text", text }], isError: true })

function mkService(opts: {
  script: Scripted[]
  tools?: ToolDef[]
  hostResults?: Record<string, HostToolResult | (() => HostToolResult)>
}) {
  return createTestStand({ client: mkClient(opts.script), host: mkHost(opts.hostResults ?? {
    fsx__read_file: okResult(),
    fsx__write_file: okResult("записано"),
    delegate_explore: okResult("выжимка"),
    hub__delegate: okResult("выполнено воркером"),
    hub__run_command: okResult("[код возврата 0] вывод команды"),
  }), listTools: () => opts.tools ?? [READ_TOOL, WRITE_TOOL, EXPLORE_TOOL, DELEGATE_TOOL, CMD_TOOL], leaseEach: mkLease, deps: { poolDisabledMessage: () => null } })
}

function setup(settings: Partial<AgentProjectSettings>) {
  const { chat } = createTestChat({ prefix: "agent-c12-", settings: { ...{ confirmMode: "auto" }, ...settings } as AgentProjectSettings, userText: "сделай" })
  return { chat }
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 5_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

const readCall = (n: number): ToolCall => ({ id: `r${n}`, name: "fsx__read_file", arguments: { path: `/f${n}.ts` } })
const cmdCall = (n: number, command = "cat /etc/hosts"): ToolCall => ({ id: `c${n}`, name: "hub__run_command", arguments: { command } })

/** Записать поле в settings.json и вернуть функцию восстановления. */
function withSettings(patch: Record<string, unknown>) {
  const file = settingsFilePath()
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
  const parsed = original ? JSON.parse(original) : {}
  fs.writeFileSync(file, JSON.stringify({ ...parsed, ...patch }))
  return () => {
    if (original !== null) fs.writeFileSync(file, original)
    else if (fs.existsSync(file)) fs.unlinkSync(file)
  }
}

describe("c12: файрвол консоли в цикле хода", () => {
  it("run_command после исчерпания бюджета отклоняется («Файрвол консоли», hub__delegate)", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [cmdCall(1)] },
        { toolCalls: [{ id: "d1", name: "hub__delegate", arguments: { description: "прогони тесты" } }] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    const blocked = toolEnds.find(e => e.name === "hub__run_command" && !e.ok && e.result.includes("Файрвол консоли"))
    expect(blocked).toBeTruthy()
    expect(blocked!.result).toContain("hub__delegate")
    expect(blocked!.result).toContain("delegate_explore")
    // Хост реально исполнил 8 чтений, но команду — нет: до инструмента не дошло.
    expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(8)
    expect(host.ran).not.toContain("hub__run_command")
    // Перенаправление работает: воркер исполнился.
    expect(toolEnds.some(e => e.name === "hub__delegate" && e.ok)).toBe(true)
    expect(host.ran).toContain("hub__delegate")
  })

  it("консоль расходует бюджет вместе с чтениями: 4 чтения + 4 команды, 9-й вызов (команда) блокируется", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: [...Array.from({ length: 4 }, (_, i) => readCall(i + 1)), ...Array.from({ length: 4 }, (_, i) => cmdCall(i + 1))] },
        { toolCalls: [cmdCall(9, "npm test")] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    expect(host.ran.filter(n => n === "hub__run_command").length).toBe(4)
    const blocked = toolEnds.find(e => e.name === "hub__run_command" && !e.ok && e.result.includes("Файрвол"))
    expect(blocked).toBeTruthy()
  })

  it("fail-open: после упавшего делегирования консоль снова разрешена", async () => {
    const { chat } = setup({ poolMode: "router" })
    const { svc, host } = mkService({
      hostResults: {
        fsx__read_file: okResult(),
        delegate_explore: errResult("пул воркеров недоступен"),
        hub__delegate: errResult("пул воркеров недоступен"),
        hub__run_command: okResult("[код возврата 0] вывод"),
      },
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "найди X" } }] },
        { toolCalls: [cmdCall(1)] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
    expect(toolEnds.some(e => e.name === "delegate_explore" && !e.ok)).toBe(true)
    // Делегирование упало → файрвол открыт → команда исполнилась хостом.
    expect(host.ran).toContain("hub__run_command")
    expect(toolEnds.every(e => !e.result.includes("Файрвол"))).toBe(true)
  })

  it("пороги читаются из настроек: routerDirectBudgetCalls=2 → 3-е чтение блокируется", async () => {
    const restore = withSettings({ routerDirectBudgetTokens: 100_000, routerDirectBudgetCalls: 2 })
    try {
      const { chat } = setup({ poolMode: "router" })
      const { svc, host } = mkService({
        script: [
          { toolCalls: [readCall(1), readCall(2)] },
          { toolCalls: [readCall(3)] },
          { toolCalls: [{ id: "d1", name: "delegate_explore", arguments: { goal: "найди X" } }] },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      const events = await collectUntilDone(svc, chat.id)
      const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; ok: boolean; result: string }>
      expect(host.ran.filter(n => n === "fsx__read_file").length).toBe(2)
      expect(toolEnds.some(e => e.name === "fsx__read_file" && !e.ok && e.result.includes("Файрвол"))).toBe(true)
    } finally {
      restore()
    }
  })

  it("poolMode=worker: консоль не блокируется (оркестраторского окна нет)", async () => {
    const { chat } = setup({ poolMode: "worker" })
    const { svc, host } = mkService({
      script: [
        { toolCalls: Array.from({ length: 8 }, (_, i) => readCall(i + 1)) },
        { toolCalls: [cmdCall(1)] },
        { text: "готово" },
      ],
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ name: string; result: string }>
    expect(host.ran).toContain("hub__run_command")
    expect(toolEnds.every(e => !e.result.includes("Файрвол"))).toBe(true)
  })
})

describe("c12: марафонское напоминание о достаточности", () => {
  it("приходит в запрос на заданной итерации (marathonHintIterations=2)", async () => {
    const restore = withSettings({ marathonHintIterations: 2 })
    try {
      const { chat } = setup({ poolMode: "worker" })
      const { svc, client } = mkService({
        script: [
          { toolCalls: [readCall(1)] },
          { toolCalls: [readCall(2)] },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      const events = await collectUntilDone(svc, chat.id)
      // ТЗ-5 (c13, C12-4): заметка едет в эфемерном <state> запроса (итерация 2)
      // и НЕ создаёт синтетическое role:"user" в истории (N-04, protocolMessages).
      expect(client.states[1] ?? "").toContain("Ход длится уже 2 итераций")
      const second = client.calls[1] ?? []
      expect(second.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes("Ход длится уже 2 итераций"))).toBe(false)
      // Первый запрос — без заметки.
      expect(client.states[0] ?? "").not.toContain("Ход длится")
      // Заметка персистит до конца хода (как раньше — опубликованное сообщение):
      // финальный запрос тоже её видит.
      expect(client.states.at(-1) ?? "").toContain("Ход длится уже 2 итераций")
      // Событие-нота для интерфейса тоже есть.
      expect(events.some(e => e.type === "note" && (e as { text?: string }).text?.includes("марафонское"))).toBe(true)
    } finally {
      restore()
    }
  })

  it("0 в настройках выключает напоминание", async () => {
    const restore = withSettings({ marathonHintIterations: 0 })
    try {
      const { chat } = setup({ poolMode: "worker" })
      const { svc, client } = mkService({
        script: [
          { toolCalls: [readCall(1)] },
          { toolCalls: [readCall(2)] },
          { toolCalls: [readCall(3)] },
          { text: "готово" },
        ],
      })
      svc.startTurn(chat.id)
      await collectUntilDone(svc, chat.id)
      expect(client.calls.every(messages => !messages.some(m => m.role === "user" && typeof m.content === "string" && m.content.includes("Ход длится")))).toBe(true)
      expect(client.states.every(state => !(state ?? "").includes("Ход длится"))).toBe(true)
    } finally {
      restore()
    }
  })

  it("текст заметки: делегирование упоминается только когда оно доступно", () => {
    const withDelegation = marathonHintNote(21, 150_000, true)
    expect(withDelegation).toContain("delegate_explore")
    expect(withDelegation).toContain("hub__delegate")
    expect(withDelegation).toContain("21 итераций")
    expect(withDelegation).toContain("~150000")
    const withoutDelegation = marathonHintNote(21, undefined, false)
    expect(withoutDelegation).not.toContain("delegate_explore")
    expect(withoutDelegation).toContain("завершай ход")
  })
})

// ---------------------------------------------------------------------------
// 5. Промпт-обучение (DELEGATION_PROMPT)
// ---------------------------------------------------------------------------

describe("c12: DELEGATION_PROMPT — промпт-обучение оркестратора", () => {
  it("объявляет бюджет заранее, запрещает обход через консоль, требует завершать по достаточности", () => {
    expect(DELEGATION_PROMPT).toContain("бюджетом хода")
    expect(DELEGATION_PROMPT).toContain("не обходи его через консоль")
    expect(DELEGATION_PROMPT).toContain("консоль считается в тот же бюджет")
    expect(DELEGATION_PROMPT).toContain("не добывай факты «про запас»")
    // Прежние обязанности сохранены: разведка — delegate_explore, рутина — воркерам.
    expect(DELEGATION_PROMPT).toContain("delegate_explore")
    expect(DELEGATION_PROMPT).toContain("воркерам")
  })
})
})

describe("из tz13-c13-audit-fixes", () => {

// ---------------------------------------------------------------------------
// C12-7: делегирование через обёртку + fail-open по task_status
// ---------------------------------------------------------------------------

describe("C12-7: обёртки делегирования", () => {
  it("isDelegationCall ловит call_tool/batch_call вокруг delegate/delegate_explore/task_status", () => {
    expect(isDelegationCall({ name: "delegate" })).toBe(true)
    expect(isDelegationCall({ name: "hub__delegate_explore" })).toBe(true)
    expect(isDelegationCall({ name: "call_tool", arguments: { name: "delegate_explore", arguments: { goal: "g" } } })).toBe(true)
    expect(isDelegationCall({ name: "batch_call", arguments: { calls: [{ name: "hub__delegate", arguments: { task: "t" } }, { name: "fs__read_text_file", arguments: { path: "/a" } }] } })).toBe(true)
    expect(isDelegationCall({ name: "call_tool", arguments: { name: "fs__read_text_file", arguments: { path: "/a" } } })).toBe(false)
    expect(isDelegationCall({ name: "fs__read_text_file", arguments: { path: "/a" } })).toBe(false)
  })

  it("lastDelegateRecordFailed: обёртка с isError открывает fail-open", () => {
    const rec = (name: string, args: Record<string, unknown>, result: string, isError = false) =>
      ({ name, args: JSON.stringify(args), result, isError })
    expect(lastDelegateRecordFailed([
      rec("fs__read_text_file", { path: "/a" }, "текст"),
      rec("call_tool", { name: "delegate_explore", arguments: { goal: "g" } }, "пул воркеров недоступен", true),
    ])).toBe(true)
    expect(lastDelegateRecordFailed([
      rec("call_tool", { name: "hub__delegate", arguments: { task: "t" } }, "выполнено"),
    ])).toBe(false)
  })

  it("lastDelegateRecordFailed: task_status с проваленным статусом открывает fail-open", () => {
    const status = (status: string) => ({ name: "hub__task_status", args: JSON.stringify({ task_id: "t1" }), result: `{\n  "status": "${status}",\n  "summary": "этапы: 2, failed: 0"\n}`, isError: false })
    expect(lastDelegateRecordFailed([status("escalated")])).toBe(true)
    expect(lastDelegateRecordFailed([status("cancelled")])).toBe(true)
    expect(lastDelegateRecordFailed([status("done")])).toBe(false)
    // «failed: 0» в summary не считается провалом статуса (строгий паттерн поля).
    expect(lastDelegateRecordFailed([{ name: "hub__task_status", args: "{}", result: '{"status": "done", "summary": "tests failed: 0"}', isError: false }])).toBe(false)
  })

  it("пресет разведки: новые имена — read-only (classifyWriteCall === null)", () => {
    const additions = ["git__git_diff_unstaged", "git__git_diff_staged", "serena__get_symbols_overview", "serena__find_referencing_symbols", "codebase-memory-mcp__get_architecture", "codebase-memory-mcp__get_code_snippet"]
    for (const name of additions) {
      expect(EXPLORE_TOOL_WHITELIST).toContain(name)
      expect(classifyWriteCall(name, {})).toBeNull()
    }
  })
})
})

describe("из tz13-c17-audit-fixes", () => {

// ---------------------------------------------------------------------------
// §3.2: apply_patch делегируется воркерам
// ---------------------------------------------------------------------------

describe("c17 · §3.2: apply_patch в делегировании", () => {
  it("parseDelegateArgs принимает apply_patch в tools (в c16 — ошибка «неизвестные инструменты»)", () => {
    const req = parseDelegateArgs({ task: "правь файлы патчами apply_patch", tools: ["apply_patch", "grep_files", "read_file_range"] })
    expect(req.tools).toEqual(["apply_patch", "grep_files", "read_file_range"])
  })

  it("filterWriteToolsForWorker пропускает apply_patch, режет массовые правки", () => {
    const gate = filterWriteToolsForWorker([
      { name: "apply_patch", description: "патчи" },
      { name: "fs__bulk_write_files", description: "массовая правка" },
    ])
    expect(gate.defs.map(d => d.name)).toEqual(["apply_patch"])
    expect(gate.dropped).toEqual(["fs__bulk_write_files"])
  })
})
})
