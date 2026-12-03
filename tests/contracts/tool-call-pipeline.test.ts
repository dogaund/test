/**
 * ARCH7 §5.6 (этап 7.2): контрактные тесты ToolCallPipeline на три профиля
 * потребителя (chat, worker, external). Один набор сценариев; различия
 * допустимы только там, где их задаёт ConsumerProfile:
 *  - cleanup: чат чистит сам (хаб отдаёт сырой текст), воркер/внешний — хаб;
 *  - caps: режет хаб только внешнему клиенту;
 *  - confirm: правило ask — чат (человек, спросил водитель) и внешний (клиент)
 *    проходят, воркер (dontAsk) получает отказ.
 * Порт хаба — фейк: стадии не знают о McpHubManager.
 */
import { beforeEach, describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { consumerProfileOf, type ConsumerProfile } from "@/lib/mcp-hub/pipeline/profile"
import { type CallToolClient, type HubPipelinePort, type PipelineGate, type PipelineServerView, type PipelineState } from "@/lib/mcp-hub/pipeline/types"
import { pipelineTelemetry, resetPipelineTelemetry } from "@/lib/mcp-hub/pipeline/telemetry"
import { recentCalls } from "@/lib/mcp-hub/pipeline/call-journal"
import { isPreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import type { PermissionRules } from "@/lib/mcp-hub/pipeline/permissions"

const PROJECT = "/work/proj"

type Call = { name: string; arguments?: Record<string, unknown> }
type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean }

interface FakeHub {
  port: HubPipelinePort
  calls: Call[]
  native: Array<{ name: string; args: Record<string, unknown> }>
  flags: { failDedup: boolean; failSchema: boolean }
}

const isTextResult = (value: unknown): value is TextResult =>
  !!value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)

const textOf = (result: unknown): string => (isTextResult(result) ? result.content.map(block => block.text).join("\n") : "")

function fakeHub(): FakeHub {
  const calls: Call[] = []
  const native: Array<{ name: string; args: Record<string, unknown> }> = []
  const flags = { failDedup: false, failSchema: false }
  const client: CallToolClient = {
    async callTool(params) {
      calls.push({ name: params.name, ...(params.arguments ? { arguments: params.arguments } : {}) })
      return { content: [{ type: "text", text: `RAW ${params.name} ${JSON.stringify(params.arguments ?? {})}` }] }
    },
  }
  const view: PipelineServerView = { name: "fs", transport: "stdio", status: "connected", client, playwrightPanel: false, launchLine: "npx fs" }
  const gate: PipelineGate = { run: task => task() }
  const mapText = <T,>(result: T, fn: (text: string, i: number) => string): T => {
    const copy = Object.assign({}, result)
    const view: unknown = copy
    if (isTextResult(view)) view.content = view.content.map((block, i) => (block.type === "text" ? { ...block, text: fn(block.text, i) } : block))
    return copy
  }
  const schemas: Record<string, Record<string, unknown>> = {
    read_text_file: { type: "object", properties: { path: { type: "string" }, head: { type: "number" } } },
    // ARCH7 7.6b (AGENT_READER_ALIASES): fs__read_text_file у чата/воркера
    // уходит в native-исполнитель read_file_range и не доходит до клиента
    // MCP. Для контракта серверного пути конвейера (все 12 стадий + вызов
    // клиента) нужен инструмент без алиаса читателя: read_text_ex — та же
    // схема (path + head), но не в AGENT_READER_ALIASES.
    read_text_ex: { type: "object", properties: { path: { type: "string" }, head: { type: "number" } } },
    list_directory: { type: "object", properties: { path: { type: "string" }, paths: { type: "array", items: { type: "string" } } } },
    write_file: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
    take_snapshot: { type: "object", properties: {} },
  }
  const port: HubPipelinePort = {
    logger: { info() {}, warn() {}, error() {} },
    usageStats: { record() {}, recordRule() {}, recordSearchMiss() {} },
    classifier: {
      isConsole: () => false, isNetwork: () => false, isScreenshot: () => false, isList: () => false,
      isObservation: (_server, tool) => tool === "take_snapshot",
    },
    dedup: { process: (_s, _t, _k, text) => { if (flags.failDedup) throw new Error("dedup boom"); return { action: "full", text } } },
    ttlCache: { get: () => undefined, set() {} },
    lastToolCallAt: new Map(),
    backupBusy: () => false,
    resolvePrefix: prefix => prefix,
    server: name => (name === "fs" ? view : undefined),
    bareNameCandidates: bare => (bare === "list_directory" ? ["fs__list_directory"] : []),
    isToolAllowedInContext: () => true,
    noteCallToolTarget() {},
    inputSchemaOf: (_server, tool) => { if (flags.failSchema) throw new Error("schema boom"); return schemas[tool] },
    isToolEnabled: () => true,
    bashEnabled: () => true,
    delegateExternalEnabled: () => true,
    guardSettings: () => ({ allowedDirectories: [], dirsEnforced: false, allowedOrigins: [], originsEnforced: false }),
    lazyStart: () => false,
    ensureConnected: async () => {},
    connectServer: async () => {},
    markActivity() {},
    callTimeout: () => 1000,
    settings: () => ({ logSinceAuto: false, dedupResults: true, noiseFilter: false, cleanResults: true, listMaxRows: null, screenshots: false, screenshotMaxWidth: null, screenshotJpegQuality: 60 }),
    inFlight() {},
    heavyServerGate: () => gate,
    heavyGate: () => gate,
    callCliTool: async () => ({ content: [] }),
    callPluginTool: async () => ({ content: [] }),
    callBashTool: async args => { native.push({ name: "run_command", args }); return { content: [{ type: "text", text: "bash ok" }] } },
    callNativeTool: async (name, args) => { native.push({ name, args }); return { content: [{ type: "text", text: `native ${name}` }] } },
    callBatch: async () => ({ content: [] }),
    callDelegateTool: async () => ({ content: [] }),
    callSearchTools: async () => ({ content: [] }),
    retryEditWithWhitespaceTolerance: async () => null,
    markCodeIndexFilesDirty() {},
    cleanResult: result => mapText(result, text => text.replace(/^RAW/, "CLEAN")),
    mapTextBlocks: mapText,
    processScreenshots: (_s, _t, _k, result) => ({ result, unchangedHit: false, cropHit: false, downscaleHit: false }),
    applyListCap: (_s, _t, result) => result,
    truncateResult: (_s, _t, result) => mapText(result, text => `${text} [CAP]`),
    archiveText: () => null,
  }
  return { port, calls, native, flags }
}

const PROFILES: Record<"chat" | "worker" | "external", (permissions?: PermissionRules) => ConsumerProfile> = {
  chat: permissions => consumerProfileOf({ chatId: "c1", caller: "agent", projectDir: PROJECT, ...(permissions ? { permissions } : {}) }),
  worker: permissions => consumerProfileOf({ caller: "worker", dedupScope: "task-1", projectDir: PROJECT, ...(permissions ? { permissions } : {}) }),
  external: permissions => consumerProfileOf({ projectDir: PROJECT, ...(permissions ? { permissions } : {}) }),
}

async function run(hub: FakeHub, profile: ConsumerProfile, name: string, args?: Record<string, unknown>) {
  let state: PipelineState | undefined
  const result = await new ToolCallPipeline(hub.port).run({ name, args, external: profile.kind === "external", entry: "endpoint" }, { profile, onState: s => { state = s } })
  return { result, state: state! }
}

async function denial(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    expect(isPreExecutionError(error)).toBe(true)
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("ожидался отказ PreExecutionError")
}

beforeEach(() => resetPipelineTelemetry())

describe("ToolCallPipeline: контракт на три профиля", () => {
  for (const kind of ["chat", "worker", "external"] as const) {
    describe(kind, () => {
      it("server__tool проходит все стадии конвейера по порядку, клиент MCP вызывается ровно один раз", async () => {
        const hub = fakeHub()
        // ARCH7 7.6b: fs__read_text_file у чата/воркера уходит в native-исполнитель
        // (AGENT_READER_ALIASES → read_file_range) и до клиента MCP не доходит;
        // для контракта серверного пути берём инструмент без алиаса читателя.
        const { result, state } = await run(hub, PROFILES[kind](), "fs__list_directory", { path: "/work/proj" })
        expect(state.trace).toEqual(["resolve", "normalize-args", "pre-tool-use", "access", "guards", "confirm", "journal", "execute", "post", "post-tool-use", "ingest", "record"])
        expect(hub.calls).toEqual([{ name: "list_directory", arguments: { path: "/work/proj" } }])
        // Различия только по профилю: чистит хаб воркеру и внешнему, режет — только внешнему.
        const text = textOf(result)
        expect(text.startsWith(kind === "chat" ? "RAW" : "CLEAN")).toBe(true)
        expect(text.endsWith("[CAP]")).toBe(kind === "external")
        expect(recentCalls(1)[0]).toMatchObject({ consumer: kind, name: "fs__list_directory", outcome: "ok" })
      })

      it("правило deny отклоняет вызов до исполнения при любом профиле; разрешение его не снимает", async () => {
        const hub = fakeHub()
        const rules: PermissionRules = { deny: ["fs__write_file(*.env)"], allow: ["fs__write_file"] }
        const journalBefore = recentCalls(500).length
        const message = await denial(run(hub, PROFILES[kind](rules), "fs__write_file", { path: ".env", content: "x" }))
        expect(message).toContain("fs__write_file(*.env)")
        expect(hub.calls).toEqual([])
        // Отказ стадии access — до журнала: запись вызова не открывается.
        expect(recentCalls(500).length).toBe(journalBefore)
      })

      it("жёсткий запрет (.git, корень, rm -rf за пределами проекта) не настраивается и действует везде", async () => {
        const hub = fakeHub()
        expect(await denial(run(hub, PROFILES[kind]({ allow: ["fs__write_file"] }), "fs__write_file", { path: ".git/config", content: "x" }))).toContain("Жёсткий запрет")
        expect(await denial(run(hub, PROFILES[kind](), "run_command", { command: "cd /tmp && rm -rf /" }))).toContain("корень диска")
        expect(await denial(run(hub, PROFILES[kind](), "run_command", { command: "rm -rf ../other" }))).toContain("за пределами проекта")
        expect(hub.calls).toEqual([])
        expect(hub.native).toEqual([])
        // Удаление внутри проекта — не жёсткий запрет.
        await run(hub, PROFILES[kind](), "run_command", { command: "rm -rf build" })
        expect(hub.native.map(n => n.name)).toEqual(["run_command"])
      })

      it("правило ask: человек (чат) и клиент (внешний) подтверждают сами, у воркера dontAsk — отказ", async () => {
        const hub = fakeHub()
        const rules: PermissionRules = { ask: ["bash(git push *)"] }
        const call = run(hub, PROFILES[kind](rules), "run_command", { command: "git add . && git push origin main" })
        if (kind === "worker") {
          expect(await denial(call)).toContain("dontAsk")
          expect(hub.native).toEqual([])
        } else {
          await call
          expect(hub.native.map(n => n.name)).toEqual(["run_command"])
        }
      })

      it("normalize-args: строка → число, синоним file → path, относительный путь → от проекта", async () => {
        const hub = fakeHub()
        // ARCH7 7.6b: fs__read_text_file у чата/воркера уходит в native-исполнитель
        // (аргументы нормализуются по схеме исходного инструмента, но до клиента
        // MCP вызов не доходит); для контракта нормализации аргументов серверного
        // вызова берём read_text_ex — ту же схему без алиаса читателя.
        const { state } = await run(hub, PROFILES[kind](), "fs__read_text_ex", { file: "src/a.ts", head: "5" })
        expect(hub.calls[0]?.arguments).toEqual({ path: "/work/proj/src/a.ts", head: 5 })
        expect(state.normalized).toEqual(expect.arrayContaining(["file:synonym→path", "head:string→number", "path:relative→project"]))
        expect(pipelineTelemetry().normalized["fs__read_text_ex:head:string→number"]).toBe(1)
      })

      it("normalize-args не трогает опасные инструменты (класс write)", async () => {
        const hub = fakeHub()
        await run(hub, PROFILES[kind](), "fs__write_file", { file: "a.ts", content: "x" })
        expect(hub.calls[0]?.arguments).toEqual({ file: "a.ts", content: "x" })
      })

      it("мягкий отказ: сбой normalize-args и dedup не роняет вызов, пишется stage_failed", async () => {
        const hub = fakeHub()
        hub.flags.failSchema = true
        // fs__read_text_ex — серверная цель без алиаса читателя (7.6b): сбой
        // мягкой стадии normalize-args оставляет исходные аргументы, вызов
        // доходит до клиента MCP у всех трёх профилей.
        await run(hub, PROFILES[kind](), "fs__read_text_ex", { path: "/work/proj/a.ts" })
        expect(hub.calls).toHaveLength(1)
        expect(pipelineTelemetry().stageFailed["normalize-args"]).toBe(1)
        hub.flags.failSchema = false
        hub.flags.failDedup = true
        const { result } = await run(hub, PROFILES[kind](), "fs__take_snapshot", {})
        expect(textOf(result)).toContain("take_snapshot")
        // Дедуп хаба работает только там, где чистит хаб (у чата — сессия).
        expect(pipelineTelemetry().stageFailed.dedup ?? 0).toBe(kind === "chat" ? 0 : 1)
      })

      it("resolve: алиас read_result → recall, развёртка call_tool с голым именем", async () => {
        const hub = fakeHub()
        await run(hub, PROFILES[kind](), "read_result", { id: "r1" })
        await run(hub, PROFILES[kind](), "hub__read_result", { id: "r2" })
        expect(hub.native).toEqual([{ name: "recall", args: { id: "r1" } }, { name: "recall", args: { id: "r2" } }])
        expect(pipelineTelemetry().aliases["read_result→recall"]).toBe(1)
        const { state } = await run(hub, PROFILES[kind](), "call_tool", { name: "list_directory", arguments: { path: "/work/proj" } })
        expect(state.name).toBe("fs__list_directory")
        expect(hub.calls.at(-1)).toEqual({ name: "list_directory", arguments: { path: "/work/proj" } })
      })

      it("неизвестный сервер и некорректное имя — отказ до исполнения с подсказкой", async () => {
        const hub = fakeHub()
        expect(await denial(run(hub, PROFILES[kind](), "nope__tool", {}))).toContain('Сервер "nope" не найден')
        expect(await denial(run(hub, PROFILES[kind](), "list_directory", {}))).toContain('Используйте "fs__list_directory"')
      })
    })
  }
})

describe("ConsumerProfile: определение потребителя (c14, дефект 1)", () => {
  it("chatId без caller — чат; caller worker — воркер; mcp и пустой контекст — внешний клиент", () => {
    expect(consumerProfileOf({ chatId: "x" }).kind).toBe("chat")
    expect(consumerProfileOf({ chatId: "x", caller: "worker" }).kind).toBe("worker")
    expect(consumerProfileOf({ chatId: "x", caller: "mcp" }).kind).toBe("external")
    expect(consumerProfileOf(undefined).kind).toBe("external")
  })

  it("изоляция наблюдений: чат — по чату (и задаче), воркер с задачей — по dedupScope", () => {
    expect(consumerProfileOf({ chatId: "c", caller: "agent", dedupScope: "t" }).observationScope).toBe("#chat=c#worker=t")
    const worker = consumerProfileOf({ caller: "worker", dedupScope: "t" })
    expect(worker.observationScope).toBe("")
    expect(worker.dedupScope).toBe("#t")
  })
})
