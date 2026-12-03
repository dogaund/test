import type { ExposedTool } from "./meta-tools"
import { PreExecutionError } from "./pre-execution-error"

/**
 * batch_call — hub-side pipelining of dependent tool chains.
 *
 * The most expensive interaction pattern is a dependent chain where each step
 * is trivially known in advance but still costs a full model turn:
 *   "move camera → screenshot → move camera → screenshot → …"
 * With batch_call the model submits the WHOLE chain as one tool call; the hub
 * executes the steps server-side (sequentially by default, preserving order
 * for stateful targets like a browser page) and returns one combined result.
 * Six turns become one.
 *
 * Semantics:
 * - `calls`: 2..10 steps, each { name, arguments? }. `name` is any tool name
 *   the endpoint accepts (prefixed downstream tools, hub-native tools,
 *   call_tool). Nested batch_call is rejected.
 * - `mode`: "sequential" (default) runs in order — REQUIRED for browser /
 *   stateful chains. "parallel" runs all at once — only for independent
 *   read-only calls (e.g. read three files).
 * - `stop_on_error` (default true, sequential only): a failed step marks all
 *   remaining steps as skipped instead of executing them against a broken
 *   state.
 * - Result: one combined result. Each step contributes a one-line text header
 *   `[i/N] name — ok|error|skipped` followed by its original content blocks
 *   (text AND images — screenshots survive batching). Per-tool size caps have
 *   already been applied to each step individually by the hub.
 */

const MAX_BATCH_CALLS = 10

export function buildBatchCallTool(): ExposedTool {
  return {
    name: "batch_call",
    description:
      "Execute a SEQUENCE of tool calls in one request and get one combined result. " +
      "Use for known-in-advance chains (e.g. navigate → screenshot → click → screenshot) instead of separate calls — " +
      "much cheaper. mode=sequential (default, ordered, required for browser/stateful chains) or parallel (independent reads only). " +
      `2-${MAX_BATCH_CALLS} calls. Steps after a failed step are skipped unless stop_on_error=false. No nested batch_call. ` +
      "Tip: after a code change chain [apply_patch, run_command] (patch → run tests) in ONE sequential batch_call — " +
      "stop_on_error=true (default) skips the test run if the patch fails.",
    inputSchema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          minItems: 2,
          maxItems: MAX_BATCH_CALLS,
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              arguments: { type: "object" },
            },
            required: ["name"],
          },
        },
        mode: {
          type: "string",
          enum: ["sequential", "parallel"],
          description: "sequential (default) or parallel (independent calls only)",
        },
        stop_on_error: {
          type: "boolean",
          description: "Skip remaining steps after a failure (default true)",
        },
      },
      required: ["calls"],
    },
  }
}

export interface BatchStep {
  name: string
  arguments?: Record<string, unknown>
}

export interface ParsedBatchArgs {
  calls: BatchStep[]
  mode: "sequential" | "parallel"
  stopOnError: boolean
}

/** Validates raw args from the model into a well-formed batch. Throws with actionable messages. */
export function parseBatchArgs(args: Record<string, unknown>): ParsedBatchArgs {
  let rawCalls: unknown = args.calls
  if (typeof rawCalls === "string") {
    try { rawCalls = JSON.parse(rawCalls) } catch { /* ниже будет понятная ошибка */ }
  }
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
    throw new PreExecutionError('batch_call: требуется непустой массив "calls" из объектов { name, arguments? }')
  }
  if (rawCalls.length > MAX_BATCH_CALLS) {
    throw new PreExecutionError(`batch_call: максимум ${MAX_BATCH_CALLS} вызовов за раз (передано ${rawCalls.length})`)
  }

  const calls: BatchStep[] = rawCalls.map((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PreExecutionError(`batch_call: calls[${i}] должен быть объектом { name, arguments? }`)
    }
    const step = raw as Record<string, unknown>
    const name = typeof step.name === "string" ? step.name.trim() : ""
    if (!name) throw new PreExecutionError(`batch_call: calls[${i}] — требуется строковое поле "name"`)
    if (name === "batch_call") throw new PreExecutionError(`batch_call: calls[${i}] — вложенный batch_call запрещён`)
    const argsOk = step.arguments && typeof step.arguments === "object" && !Array.isArray(step.arguments)
    return { name, arguments: argsOk ? (step.arguments as Record<string, unknown>) : undefined }
  })

  const mode = args.mode === "parallel" ? "parallel" : "sequential"
  const stopOnError = args.stop_on_error !== false

  return { calls, mode, stopOnError }
}

type ContentBlock = Record<string, unknown> & { type?: string; text?: string }

export interface BatchStepOutcome {
  name: string
  status: "ok" | "error" | "skipped"
  /** Original content blocks from the (already cleaned + truncated) step result */
  content: ContentBlock[]
  error?: string
  /** ТЗ V39-02: структурированный исход процесса шага (run_command). */
  process?: import("./process-outcome").ProcessOutcome
}

/**
 * Combines per-step outcomes into a single MCP result. Text headers keep the
 * model oriented; original content blocks (including images) pass through.
 */
export function combineBatchResults(outcomes: BatchStepOutcome[]): {
  content: ContentBlock[]
  isError?: boolean
} {
  const total = outcomes.length
  const failed = outcomes.filter((o) => o.status === "error").length
  const skipped = outcomes.filter((o) => o.status === "skipped").length

  const content: ContentBlock[] = []
  const summary =
    `batch_call: ${total} step(s), ${total - failed - skipped} ok` +
    (failed ? `, ${failed} failed` : "") +
    (skipped ? `, ${skipped} skipped` : "")
  content.push({ type: "text", text: summary })

  outcomes.forEach((o, i) => {
    const header = `--- [${i + 1}/${total}] ${o.name} — ${o.status}${o.error ? `: ${o.error}` : ""} ---`
    // Merge the header with the first text block of the step to avoid paying
    // per-block overhead; non-text blocks (images) are appended untouched.
    const [first, ...rest] = o.content
    if (first && first.type === "text" && typeof first.text === "string") {
      content.push({ type: "text", text: `${header}\n${first.text}` })
      content.push(...rest)
    } else {
      content.push({ type: "text", text: header })
      content.push(...o.content)
    }
  })

  return failed > 0 ? { content, isError: true } : { content }
}
