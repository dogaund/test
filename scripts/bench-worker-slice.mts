/**
 * ARCH7 7.3 (§2.4, §8.2): срез W офлайн-бенча — воркер (роль subagent) на
 * общем движке контекста.
 *
 * Критерий 7.3 — «срез воркера Δ ≤ +2 % токенов». Срез проигрывает
 * детерминированные задачи через ПУБЛИЧНЫЙ API WorkerSession (как эталоны
 * tests/golden/worker-context.golden.test.ts): модель — сценарий без сети,
 * размер запроса — детерминированная оценка. Метрика — сумма оценок входа
 * ВСЕХ запросов воркера (основные + служебная выжимка), то есть ровно то,
 * что воркер отправил бы провайдеру; это не счёт провайдера.
 *
 * Задачи: рост истории до порогов в окне 12k (физическая ступень + выжимка),
 * отклонённая выжимка (скриптовая), остаток квоты 9k (Д76), дочитка после
 * сжатия, задача без сжатия в широком окне.
 */
import type { ToolCall, ToolDef, WorkerCompletion, WorkerLLMClient } from "../lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "../lib/mcp-hub/delegate/host"
import { WorkerSession, RECALL_TOOL_NAME } from "../lib/mcp-hub/delegate/worker"
import { estimateTextTokens } from "../lib/mcp-hub/agent/token-estimate"
import { testProvider } from "../tests/helpers/builders"

export interface WorkerSliceMetrics {
  /** Оценка входа всех запросов воркера (основные + служебные), токены. */
  estimatedInputTokens: number
  /** Число запросов к модели (основные + служебные). */
  requests: number
  /** Служебные запросы (выжимка середины). */
  internalRequests: number
  /** Прогонов сжатия, завершившихся уменьшением истории. */
  compressions: number
  /** Задач, завершившихся валидным отчётом. */
  reports: number
}

const READ: ToolDef = { name: "fs__read_text_file", description: "читает текстовый файл", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }
const REPORT = JSON.stringify({ status: "done", summary: "Задача выполнена: изменения внесены и проверены.", files: ["/p/src/b.ts"] })
const SUMMARY_OK = JSON.stringify({ goal: [{ text: "Изучены модули и найдена причина: смещение считается от отфильтрованного массива.", sources: ["s1"], status: "unknown" }], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] })

interface Step { text?: string; toolCalls?: ToolCall[] }
interface WorkerTask { id: string; contextTokens: number; script: Step[]; summary?: string; budget?: number }

const source = (name: string, lines: number) => Array.from({ length: lines }, (_, i) => `export function ${name}_${i}(value: number): number { return value * ${i} + ${name.length} } // строка ${i}`).join("\n")
const reads = (n: number, prefix: string): Step[] => Array.from({ length: n }, (_, i) => ({ toolCalls: [{ id: `${prefix}${i}`, name: READ.name, arguments: { path: `/p/src/${prefix}${i}.ts` } }] }))

const TASKS: WorkerTask[] = [
  { id: "w-grow", contextTokens: 12000, script: [...reads(9, "g"), { text: REPORT }] },
  { id: "w-summary-rejected", contextTokens: 12000, summary: "нет", script: [...reads(9, "r"), { text: REPORT }] },
  { id: "w-quota", contextTokens: 32768, budget: 9000, script: [...reads(6, "b"), { text: REPORT }] },
  { id: "w-recall", contextTokens: 12000, script: [...reads(8, "k"), { toolCalls: [{ id: "rc", name: RECALL_TOOL_NAME, arguments: { query: "k1" } }] }, { text: REPORT }] },
  { id: "w-wide", contextTokens: 131072, script: [...reads(6, "w"), { text: REPORT }] },
]

async function runWorkerTask(task: WorkerTask): Promise<WorkerSliceMetrics> {
  let estimatedInputTokens = 0, requests = 0, internalRequests = 0, i = 0
  const completion = (step: Step, inputTokens: number): WorkerCompletion => ({ text: step.text ?? "", toolCalls: step.toolCalls ?? [], usage: { inputTokens, outputTokens: 50 }, finishReason: step.toolCalls?.length ? "tool_calls" : "stop", timing: { ttftMs: null, genMs: null } })
  const client: WorkerLLMClient = {
    provider: testProvider({ id: "bench-worker", label: "bench-worker", baseUrl: "https://bench.invalid/v1", capabilities: { maxContextTokens: task.contextTokens, maxOutputTokens: 4096 } }),
    async complete(opts) {
      const internal = opts.contextPolicy === undefined
      const estimate = estimateTextTokens(JSON.stringify(opts.messages) + (opts.ephemeralState ?? "") + JSON.stringify(opts.tools ?? []))
      estimatedInputTokens += estimate
      requests++
      // usage провайдера — та же оценка: калибровка окна по факту не смещается (стенд без токенизатора).
      const inputTokens = estimate
      if (internal) { internalRequests++; return completion({ text: task.summary ?? SUMMARY_OK }, inputTokens) }
      const step = task.script[Math.min(i, task.script.length - 1)]!
      i++
      return completion(step, inputTokens)
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
  const host: DelegateHost = {
    async runTool(name, args): Promise<HostToolResult> { return { content: [{ type: "text", text: name === READ.name ? source(String(args.path ?? "x").replace(/\W/g, "_"), 60) : "ok" }], isError: false } },
    resolveToolDefs: names => [READ].filter(t => names.includes(t.name)),
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const session = new WorkerSession(client, host, {
    request: { task: "Починить пагинацию в списке заказов и не сломать фильтры", context: "монорепозиторий, Next.js", tools: [READ.name] },
    visionMode: "none", toolCalling: "native", maxIterations: 16, maxOutputTokens: 1024, autoCompressHistory: true,
    contextTokens: task.contextTokens, signal: new AbortController().signal,
    ...(task.budget !== undefined ? { resolveTokenBudget: () => task.budget! } : {}),
  })
  const attempt = await session.run().catch(() => null)
  return { estimatedInputTokens, requests, internalRequests, compressions: session.compressions, reports: attempt?.report ? 1 : 0 }
}

/** Срез W: сумма по задачам. */
export async function runWorkerSlice(): Promise<WorkerSliceMetrics & { tasks: Array<WorkerSliceMetrics & { id: string }> }> {
  const tasks: Array<WorkerSliceMetrics & { id: string }> = []
  for (const task of TASKS) tasks.push({ id: task.id, ...await runWorkerTask(task) })
  const sum = (key: keyof WorkerSliceMetrics) => tasks.reduce((total, t) => total + t[key], 0)
  return { estimatedInputTokens: sum("estimatedInputTokens"), requests: sum("requests"), internalRequests: sum("internalRequests"), compressions: sum("compressions"), reports: sum("reports"), tasks }
}
