/**
 * ARCH7 §5.6 (этап 7.4): фейковый порт хаба для контрактных и
 * интеграционных тестов водителей конвейера (чат / внешний клиент). Стадии
 * конвейера не знают о McpHubManager: всё, что им нужно, — здесь.
 *
 * Сервер `fs`: read_text_file, list_directory, write_file, take_snapshot
 * (наблюдение: dedup считает вызовы), fail_tool (ошибка инструмента),
 * slow_tool (ждёт отмены, шлёт прогресс). Кап хаба дописывает указатель
 * `recall {id:"r-…", offset:0}` при тексте длиннее 200 символов; archiveText
 * кладёт полный текст (снимок страницы для дайджеста, 7.6b) в тот же архив.
 */
import type { CallToolClient, HubPipelinePort, PipelineGate, PipelineServerView } from "@/lib/mcp-hub/pipeline/types"

export interface FakeHubCall { name: string; arguments?: Record<string, unknown>; progress: boolean }

export interface FakeHub {
  port: HubPipelinePort
  calls: FakeHubCall[]
  native: Array<{ name: string; args: Record<string, unknown> }>
  dedupCalls: number
  screenshotDiff: boolean[]
  archive: Map<string, string>
  /** Текст ответа сервера по имени инструмента (по умолчанию — эхо аргументов). */
  replies: Map<string, string>
}

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean }

const isTextResult = (value: unknown): value is TextResult =>
  !!value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)

export const textOf = (result: unknown): string =>
  isTextResult(result) ? result.content.filter(block => block.type === "text").map(block => block.text).join("\n") : ""

export function fakeHubPort(): FakeHub {
  const hub: FakeHub = { port: undefined!, calls: [], native: [], dedupCalls: 0, screenshotDiff: [], archive: new Map(), replies: new Map() }
  const client: CallToolClient = {
    async callTool(params, _schema, options) {
      hub.calls.push({ name: params.name, ...(params.arguments ? { arguments: params.arguments } : {}), progress: !!options?.onprogress })
      if (params.name === "fail_tool") return { content: [{ type: "text", text: "boom" }], isError: true }
      if (params.name === "slow_tool") {
        options?.onprogress?.({ progress: 1, total: 4 })
        options?.onprogress?.({ progress: 1, total: 4 }) // не монотонно — водитель отбросит
        options?.onprogress?.({ progress: 4, total: 4 })
        await new Promise<void>((resolve, reject) => {
          if (params.arguments?.wait !== true) { resolve(); return }
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new Error("aborted")), { once: true })
        })
      }
      const reply = hub.replies.get(params.name)
      return { content: [{ type: "text", text: reply ?? `RAW ${params.name} ${JSON.stringify(params.arguments ?? {})}` }] }
    },
  }
  const view: PipelineServerView = { name: "fs", transport: "stdio", status: "connected", client, playwrightPanel: false, launchLine: "npx fs" }
  const gate: PipelineGate = { run: task => task() }
  const mapText = <T,>(result: T, fn: (text: string, i: number) => string): T => {
    const copy = Object.assign({}, result)
    const value: unknown = copy
    if (isTextResult(value)) value.content = value.content.map((block, i) => (block.type === "text" ? { ...block, text: fn(block.text, i) } : block))
    return copy
  }
  let archiveId = 0
  hub.port = {
    logger: { info() {}, warn() {}, error() {} },
    usageStats: { record() {}, recordRule() {}, recordSearchMiss() {} },
    classifier: {
      isConsole: () => false, isNetwork: () => false, isList: () => false,
      isScreenshot: (_server, tool) => tool === "take_screenshot",
      isObservation: (_server, tool) => tool === "take_snapshot",
    },
    dedup: { process: (_s, _t, _k, text) => { hub.dedupCalls++; return { action: "full", text } } },
    ttlCache: { get: () => undefined, set() {} },
    lastToolCallAt: new Map(),
    backupBusy: () => false,
    resolvePrefix: prefix => prefix,
    server: name => (name === "fs" ? view : undefined),
    bareNameCandidates: () => [],
    isToolAllowedInContext: () => true,
    noteCallToolTarget() {},
    inputSchemaOf: () => undefined,
    isToolEnabled: () => true,
    bashEnabled: () => true,
    delegateExternalEnabled: () => true,
    guardSettings: () => ({ allowedDirectories: [], dirsEnforced: false, allowedOrigins: [], originsEnforced: false }),
    lazyStart: () => false,
    ensureConnected: async () => {},
    connectServer: async () => {},
    markActivity() {},
    callTimeout: () => 1000,
    settings: () => ({ logSinceAuto: true, dedupResults: true, noiseFilter: false, cleanResults: true, listMaxRows: null, screenshots: true, screenshotMaxWidth: null, screenshotJpegQuality: 60 }),
    inFlight() {},
    heavyServerGate: () => gate,
    heavyGate: () => gate,
    callCliTool: async () => ({ content: [] }),
    callPluginTool: async () => ({ content: [] }),
    callBashTool: async args => { hub.native.push({ name: "run_command", args }); return { content: [{ type: "text", text: "bash ok" }] } },
    callNativeTool: async (name, args) => {
      hub.native.push({ name, args })
      if (name === "recall") return { content: [{ type: "text", text: hub.archive.get(String(args.id)) ?? "(нет)" }] }
      return { content: [{ type: "text", text: `native ${name}` }] }
    },
    callBatch: async () => ({ content: [] }),
    callDelegateTool: async () => ({ content: [] }),
    callSearchTools: async () => ({ content: [] }),
    retryEditWithWhitespaceTolerance: async () => null,
    markCodeIndexFilesDirty() {},
    cleanResult: result => mapText(result, text => text.replace(/^RAW/, "CLEAN")),
    mapTextBlocks: mapText,
    processScreenshots: (_s, _t, _k, result, opts) => { hub.screenshotDiff.push(opts?.diff !== false); return { result, unchangedHit: false, cropHit: false, downscaleHit: false } },
    applyListCap: (_s, _t, result) => result,
    truncateResult: (_s, _t, result) => mapText(result, text => {
      if (text.length <= 200) return text
      const id = `r-${++archiveId}`
      hub.archive.set(id, text)
      return `${text.slice(0, 200)}\n\n[Показаны символы 0–200 из ${text.length}. Дальше: recall {id:"${id}", offset:200}.]`
    }),
    // ARCH7 7.6b: полный снимок страницы для дайджеста (внешний guarded/read-only с economy).
    archiveText: (_s, _t, text) => {
      const id = `r-${++archiveId}`
      hub.archive.set(id, text)
      return id
    },
  }
  return hub
}
