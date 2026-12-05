/**
 * ARCH7 §3.4 п.4, §6, §8.3 X4 (этап 7.6b): «код вызывает инструменты» —
 * инструмент run_script для цепочек из 3+ чтений одним вызовом модели
 * (Anthropic PTC / Code execution with MCP, Hermes RPC). Методика
 * `script-tools`, по умолчанию выключена (решение — живой A/B X4, 7.7).
 *
 * Требования ТЗ (§6): только песочница node:vm с лимитами, а инструменты —
 * через тот же ToolCallPipeline. Поэтому:
 *  - скрипт получает только `tools.call(name, args)` (→ полный конвейер хаба
 *    с профилем вызывающего: правила deny/ask/allow, guards каталогов и сайтов,
 *    журнал вызовов), `print(...)` и стандартные встроенные объекты JS; нет
 *    require/import/process/eval/new Function (codeGeneration выключен);
 *  - только чтения: вызов проверяется классификацией оси access = plan
 *    (readOnlyCallAllowed) ДО конвейера; запись, консоль, делегирование,
 *    вложенные run_script/batch_call — отказ, который скрипт видит как исключение;
 *  - лимиты: синхронная часть ≤ 1 с (vm timeout), весь скрипт ≤ 30 с, ≤ 30
 *    вызовов инструментов, вывод ≤ 20 000 символов.
 *
 * Ограничение песочницы node:vm (честно): vm timeout прерывает только
 * синхронный участок до первого await; бесконечный синхронный цикл ПОСЛЕ
 * await им не прерывается (продолжения выполняются вне evaluate). Поэтому
 * методика выключена по умолчанию, а в 7.7 решение принимается вместе с
 * вопросом изоляции (worker_threads с resourceLimits).
 */
import vm from "node:vm"
import type { ExposedTool } from "./meta-tools"
import { readOnlyCallAllowed } from "./pipeline/read-only"

export const RUN_SCRIPT_TOOL_NAME = "run_script"

/** Лимиты песочницы. */
export interface ScriptLimits {
  syncTimeoutMs: number
  wallTimeoutMs: number
  maxCalls: number
  maxOutputChars: number
}

const DEFAULT_LIMITS: ScriptLimits = { syncTimeoutMs: 1_000, wallTimeoutMs: 30_000, maxCalls: 30, maxOutputChars: 20_000 }

/** Инструменты, которые скрипт не зовёт никогда (обёртки и исполнители с побочными эффектами). */
const SCRIPT_FORBIDDEN = new Set([RUN_SCRIPT_TOOL_NAME, "batch_call", "call_tool", "run_command", "apply_patch", "rollback_edits"])

export function buildRunScriptTool(): ExposedTool {
  return {
    name: RUN_SCRIPT_TOOL_NAME,
    description:
      "Run a short async JavaScript snippet that chains READ-ONLY tool calls in a sandbox and returns only what you print. " +
      "Prefer it over reading files one by one whenever you need only a summary of several files or searches — totals, counts, " +
      "per-key sums, conflicts, matching lines: read and parse the files inside the script and print just the result. " +
      "Do not use it when you need to see the contents yourself or to edit files. " +
      "API: `await tools.read(path)` → raw file text (no line numbers; parse with JSON.parse or split('\\n')); " +
      "`await tools.call(name, args)` → tool result text (e.g. grep_files, code_outline); `print(...)`. " +
      "No require/process/eval; writes and shell are rejected; ≤ 30 calls, 30 s.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "Body of an async function, e.g. const r = await tools.call(\"grep_files\", {path: \".\", pattern: \"foo\"}); print(r.split(\"\\n\")[0])" } },
      required: ["code"],
    },
  }
}

/** Исполнитель вызова: конвейер хаба с профилем вызывающего. */
export interface ScriptToolHost {
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>
}

/** Отказ вызова из скрипта (запись, консоль, вложенные обёртки) или null. */
function scriptCallDenial(name: string, args: Record<string, unknown>): string | null {
  if (SCRIPT_FORBIDDEN.has(name)) return `run_script: ${name} нельзя вызывать из скрипта`
  if (!readOnlyCallAllowed(name, args)) return `run_script: ${name} — не чтение (из скрипта доступны только инструменты чтения и поиска)`
  return null
}

/** Текст ошибки (в том числе из другой области vm: instanceof Error там ложен). */
function messageOf(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message)
  return String(error)
}

export interface ScriptOutcome {
  text: string
  calls: number
  isError: boolean
}

/** Страница read_file_range → текст без номеров строк и offset следующей страницы (null — конец файла). */
function splitReadPage(text: string): { body: string; next: number | null } {
  const footer = /\n\n\[(?:Показаны строки|Файл длиннее)[^\n]*\]$/.exec(text)
  const head = footer ? text.slice(0, footer.index) : text
  const next = footer ? /offset=(\d+)/.exec(footer[0]) : null
  const body = head.split("\n").map(line => line.replace(/^ *\d+[: ] /, "")).join("\n")
  return { body, next: next ? Number(next[1]) : null }
}

/** Выполнить скрипт модели. Ошибки скрипта — текст результата (isError), а не исключение хаба. */
export async function runToolScript(code: string, host: ScriptToolHost, limits: ScriptLimits = DEFAULT_LIMITS): Promise<ScriptOutcome> {
  const output: string[] = []
  let outputChars = 0
  let calls = 0
  const deadline = Date.now() + limits.wallTimeoutMs
  const print = (...parts: unknown[]) => {
    const line = parts.map(part => (typeof part === "string" ? part : JSON.stringify(part))).join(" ")
    if (outputChars >= limits.maxOutputChars) return
    const room = limits.maxOutputChars - outputChars
    output.push(line.length > room ? `${line.slice(0, room)}…[вывод скрипта обрезан]` : line)
    outputChars += Math.min(line.length, room)
  }
  const call = async (name: unknown, args: unknown): Promise<string> => {
    if (typeof name !== "string" || !name) throw new Error("tools.call: первый аргумент — имя инструмента")
    const callArgs = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
    if (Date.now() > deadline) throw new Error(`run_script: превышено время ${limits.wallTimeoutMs / 1000} с`)
    if (++calls > limits.maxCalls) throw new Error(`run_script: больше ${limits.maxCalls} вызовов инструментов`)
    const denial = scriptCallDenial(name, callArgs)
    if (denial) throw new Error(denial)
    const result = await host.call(name, callArgs)
    if (result.isError) throw new Error(result.text || `${name}: ошибка инструмента`)
    return result.text
  }
  // tools.read(path): файл целиком без нумерации строк и служебного хвоста read_file_range
  // (ревизия X4 2026-12-05: иначе JSON.parse по результату чтения падал, и агрегация
  // в скрипте требовала ручной чистки текста). Каждая страница — обычный вызов (лимиты те же).
  const read = async (path: unknown): Promise<string> => {
    if (typeof path !== "string" || !path) throw new Error("tools.read: первый аргумент — путь к файлу")
    const parts: string[] = []
    for (let offset = 1; ; ) {
      const page = splitReadPage(await call("read_file_range", { path, offset, limit: 500 }))
      parts.push(page.body)
      if (page.next === null || page.next <= offset) break
      offset = page.next
    }
    return parts.join("\n")
  }
  const sandbox = Object.create(null) as Record<string, unknown>
  sandbox.tools = Object.freeze({ call, read })
  sandbox.print = print
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, name: "run_script" })
  let running: Promise<unknown>
  try {
    const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: "run_script.js" })
    running = Promise.resolve(script.runInContext(context, { timeout: limits.syncTimeoutMs, breakOnSigint: false }))
  } catch (error) {
    return { text: `Ошибка скрипта: ${messageOf(error)}`, calls, isError: true }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const value = await Promise.race([
      running,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`run_script: превышено время ${limits.wallTimeoutMs / 1000} с`)), Math.max(0, deadline - Date.now())) }),
    ])
    if (value !== undefined) print(value)
    return { text: output.length ? output.join("\n") : "(скрипт ничего не вывел — используйте print(...) или return)", calls, isError: false }
  } catch (error) {
    const message = messageOf(error)
    return { text: `${output.length ? `${output.join("\n")}\n\n` : ""}Ошибка скрипта: ${message}`, calls, isError: true }
  } finally {
    if (timer) clearTimeout(timer)
  }
}
