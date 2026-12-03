/**
 * ARCH7 этап 7.3 (§2.4, §8.2): эталонные протоколы воркера (роль subagent).
 *
 * Этап 7.3 переводит воркер с лестницы К1–К5 (delegate/context-manager.ts,
 * delegate/worker-context.ts) на общий ContextEngine с профилем `worker` из
 * CONTEXT_TABLE. Критерий приёмки — эталоны воркера совпадают; допустимы
 * только расхождения порогов, перечисленные заранее в
 * tests/golden/ALLOWED-DIFFS.md (раздел 7.3).
 *
 * Тест пользуется ТОЛЬКО публичным API WorkerSession (конструктор, run,
 * addFeedback, setClient, runLadder, compressForOverflow, historySnapshot,
 * счётчики), поэтому один и тот же файл снимает эталон на архиве s2 и сверяет
 * его на s3:
 *   1) положить файл в tests/golden/ сборки s2 и выполнить
 *      `node scripts/arch6-golden.mjs record`;
 *   2) скопировать tests/golden/__golden__/worker-*.json в сборку s3 и
 *      выполнить `node scripts/arch6-golden.mjs verify`.
 *
 * Протокол — то, что видит внешний мир воркера: запросы к модели (служебные
 * и основные), оценки пейсера (onRequestStart), журнал задачи, исход попытки,
 * счётчики и метрики контекста, итоговая история. Пороги К4
 * (contextThresholds) в протокол не входят: их форма — внутреннее устройство
 * лестницы, которое этап и меняет.
 */
import { describe, it } from "vitest"
import type { ChatMessage, ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import type { WorkerLogEntry } from "@/lib/mcp-hub/delegate/types"
import { WorkerSession, RECALL_TOOL_NAME } from "@/lib/mcp-hub/delegate/worker"
import { testProvider } from "../helpers/builders"
import { contentText, digest, makeScrubber, matchGolden, normalize } from "./golden-recorder"

type Options = ConstructorParameters<typeof WorkerSession>[2]

const READ: ToolDef = { name: "fs__read_text_file", description: "читает текстовый файл", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }
const GREP: ToolDef = { name: "fs__search_files", description: "ищет по файлам", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } }
const WRITE: ToolDef = { name: "fs__write_file", description: "пишет файл", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } }
const TOOLS = [READ, GREP, WRITE]

/** Детерминированный «исходник» заданного размера (строки различаются, дедупа нет). */
function source(name: string, lines: number): string {
  return Array.from({ length: lines }, (_, i) => `export function ${name}_${i}(value: number): number { return value * ${i} + ${name.length} } // строка ${i}`).join("\n")
}

const REPORT = JSON.stringify({ status: "done", summary: "Задача выполнена: изменения внесены и проверены.", files: ["/p/src/b.ts"] })

/** Ответ модели на служебную выжимку: валидный JSON секций (как в tests/ladder-head-preserved). */
const SUMMARY_OK = JSON.stringify({ goal: [{ text: "Изучены модули и найдена причина: смещение считается от отфильтрованного массива.", sources: ["s1"], status: "unknown" }], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] })

interface Step { text?: string; toolCalls?: ToolCall[] }
interface RecordedRequest { kind: "main" | "internal"; tools: string[] | null; maxOutputTokens?: number; state: unknown; messages: unknown[] }

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ id, name, arguments: args })

/** usage — детерминированная оценка размера запроса (≈3 символа на токен), чтобы калибровка окна по факту не «сжимала» историю. */
function completionOf(step: Step, inputTokens: number): WorkerCompletion {
  return {
    text: step.text ?? "",
    toolCalls: step.toolCalls ?? [],
    usage: { inputTokens, outputTokens: 50 },
    finishReason: step.toolCalls?.length ? "tool_calls" : "stop",
    timing: { ttftMs: null, genMs: null },
  }
}

/** Клиент по сценарию: основные запросы несут политику контекста, служебные (выжимка) — нет. */
function recordingClient(script: Step[], summary: () => string, scrub: (t: string) => string, contextTokens: number, exactCount = false): WorkerLLMClient & { requests: RecordedRequest[]; counted: number[] } {
  const requests: RecordedRequest[] = []
  const counted: number[] = []
  let i = 0
  return {
    requests,
    counted,
    provider: testProvider({ id: "golden", label: "Golden", baseUrl: exactCount ? "https://api.openai.com/v1" : "https://golden.invalid/v1", capabilities: { maxContextTokens: contextTokens, maxOutputTokens: 4096 } }),
    ...(exactCount ? {
      async countTokens(opts: { messages: ChatMessage[] }) {
        const tokens = Math.ceil(JSON.stringify(opts.messages).length / 3)
        counted.push(tokens)
        return tokens
      },
    } : {}),
    async complete(opts) {
      // Служебная выжимка идёт без политики контекста; основной запрос — с ней (и в json-prompt без схем).
      const internal = opts.contextPolicy === undefined
      const inputTokens = Math.ceil((JSON.stringify(opts.messages).length + (opts.ephemeralState?.length ?? 0)) / 3)
      requests.push({
        kind: internal ? "internal" : "main",
        tools: opts.tools ? opts.tools.map(t => t.name) : null,
        maxOutputTokens: opts.maxOutputTokens,
        state: opts.ephemeralState === undefined ? null : digest(opts.ephemeralState, scrub),
        messages: opts.messages.map(m => messageView(m, scrub)),
      })
      if (internal) return completionOf({ text: summary() }, inputTokens)
      const step = script[Math.min(i, script.length - 1)]!
      i++
      return completionOf(step, inputTokens)
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}

function messageView(m: Readonly<ChatMessage>, scrub: (t: string) => string) {
  return {
    role: m.role,
    text: digest(contentText(m.content), scrub),
    toolCalls: m.toolCalls?.map(c => ({ name: c.name, args: normalize(c.arguments, scrub) })),
    toolName: m.toolName,
    marks: Object.entries(m).filter(([k, v]) => k.startsWith("economy") && v !== undefined && v !== false).map(([k]) => k).sort(),
  }
}

/** Хост: ответы инструментов по сценарию; без ФС и без журнала правок. */
function fakeHost(results: Record<string, (args: Record<string, unknown>) => string>): DelegateHost & { ran: string[] } {
  const ran: string[] = []
  return {
    ran,
    async runTool(name, args): Promise<HostToolResult> {
      ran.push(name)
      const make = results[name]
      return make ? { content: [{ type: "text", text: make(args) }], isError: false } : { content: [{ type: "text", text: `нет инструмента ${name}` }], isError: true }
    },
    resolveToolDefs: names => TOOLS.filter(t => names.includes(t.name)),
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

interface Scenario {
  name: string
  contextTokens: number
  /** Точный подсчёт токенов провайдером (count_tokens) и официальный хост — путь уточнения окна. */
  exactCount?: boolean
  script: Step[]
  summary?: () => string
  options?: Partial<Options>
  results?: Record<string, (args: Record<string, unknown>) => string>
  /** Действия после конструктора и между попытками (публичный API). */
  drive?: (s: WorkerSession, run: () => Promise<unknown>) => Promise<unknown[]>
}

const files: Record<string, (args: Record<string, unknown>) => string> = {
  [READ.name]: args => source(String(args.path ?? "x").replace(/\W/g, "_"), 60),
  [GREP.name]: args => Array.from({ length: 40 }, (_, i) => `/p/src/m${i}.ts:${i + 1}: ${String(args.pattern)} найдено в функции f${i}`).join("\n"),
  [WRITE.name]: () => "записано",
}

const readMany = (n: number, prefix: string): Step[] => Array.from({ length: n }, (_, i) => ({ toolCalls: [call(`${prefix}${i}`, READ.name, { path: `/p/src/${prefix}${i}.ts` })] }))

const SCENARIOS: Scenario[] = [
  { name: "plain", contextTokens: 32768, script: [{ toolCalls: [call("c1", READ.name, { path: "/p/src/a.ts" })] }, { toolCalls: [call("c2", WRITE.name, { path: "/p/src/b.ts", content: "export const b = 2\n" })] }, { text: REPORT }] },
  { name: "large-result", contextTokens: 32768, results: { ...files, [READ.name]: () => source("big", 900) }, script: [{ toolCalls: [call("c1", READ.name, { path: "/p/src/big.ts" })] }, { text: REPORT }] },
  { name: "grow-soft", contextTokens: 12000, script: [...readMany(9, "g"), { text: REPORT }] },
  { name: "grow-summary-rejected", contextTokens: 12000, summary: () => "нет", script: [...readMany(9, "r"), { text: REPORT }] },
  { name: "grow-no-compress", contextTokens: 12000, options: { autoCompressHistory: false }, script: [...readMany(9, "n"), { text: REPORT }] },
  { name: "recall-after-compaction", contextTokens: 12000, script: [...readMany(8, "k"), { toolCalls: [call("rc", RECALL_TOOL_NAME, { query: "k1" })] }, { text: REPORT }] },
  { name: "budget-limited", contextTokens: 32768, options: { resolveTokenBudget: () => 9000 }, script: [...readMany(5, "b"), { text: REPORT }] },
  { name: "budget-below-floor", contextTokens: 32768, options: { resolveTokenBudget: () => 200 }, script: [...readMany(3, "f"), { text: REPORT }] },
  { name: "budget-restored", contextTokens: 32768, options: { resolveTokenBudget: (() => { let n = 0; return () => (n++ < 3 ? 9000 : Number.POSITIVE_INFINITY) })() }, script: [...readMany(5, "q"), { text: REPORT }] },
  { name: "exact-count", contextTokens: 12000, exactCount: true, script: [...readMany(8, "x"), { text: REPORT }] },
  {
    name: "ladder-direct",
    contextTokens: 32768,
    script: [{ text: REPORT }],
    drive: async s => {
      const out: unknown[] = []
      for (let i = 0; i < 14; i++) s.addFeedback(`шаг ${i}: ` + "подробный отчёт об изменениях и наблюдениях. ".repeat(40))
      out.push({ ladder: await s.runLadder("context-400") })
      for (let i = 0; i < 14; i++) s.addFeedback(`ещё шаг ${i}: ` + "подробный отчёт об изменениях и наблюдениях. ".repeat(40))
      out.push({ overflow: await s.compressForOverflow() })
      out.push({ nothing: await s.runLadder("preflight-soft") })
      return out
    },
  },
  {
    name: "retry-and-switch",
    contextTokens: 16000,
    script: [...readMany(4, "s"), { text: "не JSON" }, ...readMany(2, "t"), { text: REPORT }],
    drive: async (s, run) => {
      const out: unknown[] = [await run()]
      s.addFeedback("Верификация не пройдена: верни JSON-отчёт.")
      s.setClient(s.client, 24000, 2048)
      out.push(await run())
      return out
    },
  },
  { name: "overflow", contextTokens: 3000, options: { request: { task: "Большая постановка: " + "контекст задачи без возможности сжатия. ".repeat(400), tools: TOOLS.map(t => t.name) } }, script: [{ text: REPORT }] },
]

function attemptView(value: unknown, scrub: (t: string) => string): unknown {
  if (value instanceof Error) return { error: value.name, message: scrub(value.message) }
  return normalize(value, scrub)
}

describe("ARCH7 golden: воркер (роль subagent) на движке контекста", () => {
  for (const scenario of SCENARIOS) {
    it(scenario.name, async ctx => {
      const scrub = makeScrubber([])
      const client = recordingClient(scenario.script, scenario.summary ?? (() => SUMMARY_OK), scrub, scenario.contextTokens, scenario.exactCount)
      const host = fakeHost(scenario.results ?? files)
      const logs: WorkerLogEntry[] = []
      const paced: Array<{ neededPromptTokens: number; maxOutputTokens: number }> = []
      const session = new WorkerSession(client, host, {
        request: { task: "Починить пагинацию в списке заказов и не сломать фильтры", context: "монорепозиторий, Next.js", tools: TOOLS.map(t => t.name) },
        visionMode: "none",
        toolCalling: "native",
        maxIterations: 16,
        maxOutputTokens: 1024,
        autoCompressHistory: true,
        contextTokens: scenario.contextTokens,
        signal: new AbortController().signal,
        onLog: entry => { logs.push(entry) },
        onRequestStart: estimate => { paced.push(estimate) },
        ...scenario.options,
      })
      const run = () => session.run().catch((error: unknown) => error)
      const outcomes = scenario.drive ? await scenario.drive(session, run) : [await run()]
      const protocol = {
        scenario: scenario.name,
        outcomes: outcomes.map(o => attemptView(o, scrub)),
        requests: client.requests,
        paced,
        counted: client.counted,
        host: host.ran,
        logs: logs.map(e => ({ role: e.role, tool: e.tool, text: digest(e.text, scrub), fullChars: e.fullChars, args: e.args === undefined ? undefined : digest(e.args, scrub) })),
        counters: {
          iterations: session.iterations, tokensIn: session.tokensIn, tokensOut: session.tokensOut, compressions: session.compressions,
          toolResultChars: session.toolResultChars, toolResultTokens: session.toolResultTokens, artifacts: Object.keys(session.artifacts).length,
          historyTokens: session.historyTokens(), historyChars: session.historyChars(), archived: session.historyArchive.size,
        },
        metrics: normalize(session.contextMetrics, scrub),
        note: normalize(session.stateNote, scrub),
        history: session.historySnapshot().map(m => messageView(m, scrub)),
      }
      if (!matchGolden(`worker-${scenario.name}`, protocol)) ctx.skip("эталон не записан: node scripts/arch6-golden.mjs record на базовой сборке")
    })
  }
})
