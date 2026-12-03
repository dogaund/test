/**
 * Источник типа `cli` (ТЗ п.1.1a): декларативные обёртки над системными
 * командами. Один источник = набор инструментов, каждый — команда + args с
 * {плейсхолдерами} + схема параметров. Модель видит обычный tool.
 *
 * Правила безопасности (обязательные, не настройки):
 * - Никакого shell: spawn(command, args) с массивом аргументов, подстановка
 *   {param} — в элементы массива, строка никогда не склеивается. Исключение
 *   win32 (.cmd-шимы): shell:true + экранирование каждого аргумента, а
 *   pattern-валидация происходит ДО подстановки.
 * - Валидация параметров по схеме до запуска; ошибка — текст модели, процесс
 *   не стартует.
 * - timeoutMs (дефолт 10 с) — по истечении убивается ДЕРЕВО процессов.
 * - stdout+stderr обрезаются до maxOutputChars (дефолт 20 000).
 */

import { spawn } from "node:child_process"
import path from "node:path"
import pidtree from "pidtree"

import { getHubHome } from "../cache-dir"
import type { CliParamSpec, CliToolConfig, ToolInfo } from "../types"

const CLI_DEFAULT_TIMEOUT_MS = 10_000
const CLI_DEFAULT_MAX_OUTPUT_CHARS = 20_000

/** Строит JSON-схему инструмента из декларативных params — то, что видит модель. */
function buildCliToolSchema(tool: CliToolConfig): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, spec] of Object.entries(tool.params ?? {})) {
    const prop: Record<string, unknown> = { type: spec.type }
    if (spec.description) prop.description = spec.description
    if (spec.default !== undefined) prop.default = spec.default
    if (spec.min !== undefined) prop.minimum = spec.min
    if (spec.max !== undefined) prop.maximum = spec.max
    if (spec.pattern) prop.pattern = spec.pattern
    if (spec.enum) prop.enum = spec.enum
    properties[name] = prop
    if (spec.required === true || (spec.required === undefined && spec.default === undefined)) {
      required.push(name)
    }
  }
  const schema: Record<string, unknown> = { type: "object", properties }
  if (required.length > 0) schema.required = required
  return schema
}

/** Список ToolInfo cli-источника — подаётся в manager тем же путём, что тулы MCP. */
export function buildCliTools(tools: CliToolConfig[]): ToolInfo[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: buildCliToolSchema(t),
  }))
}

export class CliValidationError extends Error {}

/**
 * Валидирует и нормализует аргументы вызова по схеме params (ТЗ: до запуска).
 * Возвращает карту параметр → строковое значение для подстановки.
 */
export function validateCliArgs(
  tool: CliToolConfig,
  args: Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, spec] of Object.entries(tool.params ?? {})) {
    let value = args?.[name]
    if (value === undefined || value === null || value === "") {
      if (spec.default !== undefined) value = spec.default
      else if (spec.required === false) continue
      else throw new CliValidationError(`Параметр "${name}" обязателен`)
    }
    out[name] = validateParamValue(name, spec, value)
  }
  // Неизвестные параметры отбрасываются молча: модель могла передать лишнее.
  return out
}

function validateParamValue(name: string, spec: CliParamSpec, value: unknown): string {
  if (spec.type === "number") {
    const num = typeof value === "number" ? value : Number(value)
    if (!Number.isFinite(num)) throw new CliValidationError(`Параметр "${name}": ожидается число`)
    if (spec.min !== undefined && num < spec.min) {
      throw new CliValidationError(`Параметр "${name}": минимум ${spec.min}, получено ${num}`)
    }
    if (spec.max !== undefined && num > spec.max) {
      throw new CliValidationError(`Параметр "${name}": максимум ${spec.max}, получено ${num}`)
    }
    if (spec.enum && !spec.enum.some((e) => Number(e) === num)) {
      throw new CliValidationError(`Параметр "${name}": допустимые значения ${spec.enum.join(", ")}`)
    }
    return String(num)
  }
  if (spec.type === "boolean") {
    if (typeof value === "boolean") return value ? "true" : "false"
    if (value === "true" || value === "false") return String(value)
    throw new CliValidationError(`Параметр "${name}": ожидается true/false`)
  }
  // string
  if (typeof value !== "string" && typeof value !== "number") {
    throw new CliValidationError(`Параметр "${name}": ожидается строка`)
  }
  const str = String(value)
  // pattern-валидация ДО любой подстановки (ТЗ) — инъекция вида "; rm -rf"
  // отклоняется здесь, а без pattern уходит безопасным ЛИТЕРАЛЬНЫМ аргументом
  // (spawn без shell не интерпретирует её).
  if (spec.pattern) {
    const re = new RegExp(spec.pattern)
    if (!re.test(str)) {
      throw new CliValidationError(`Параметр "${name}": значение не соответствует шаблону ${spec.pattern}`)
    }
  }
  if (spec.enum && !spec.enum.some((e) => String(e) === str)) {
    throw new CliValidationError(`Параметр "${name}": допустимые значения ${spec.enum.join(", ")}`)
  }
  if (spec.min !== undefined && str.length < spec.min) {
    throw new CliValidationError(`Параметр "${name}": минимум ${spec.min} символов`)
  }
  if (spec.max !== undefined && str.length > spec.max) {
    throw new CliValidationError(`Параметр "${name}": максимум ${spec.max} символов`)
  }
  return str
}

/** Подстановка {param}/{projectDir}/{hubDir} в один элемент массива аргументов. */
function substitutePlaceholders(template: string, values: Record<string, string>): string {
  return template.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (whole, key: string) => {
    if (key === "projectDir") return process.cwd()
    if (key === "hubDir") return getHubHome()
    if (key in values) return values[key]
    return whole
  })
}

/** Экранирование аргумента для win32 shell:true (cmd.exe): кавычки + удвоение внутренних. */
function escapeWinArg(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`
}

export interface CliRunResult {
  ok: boolean
  exitCode: number | null
  output: string
  truncated: boolean
  durationMs: number
  timedOut: boolean
}

/** Убивает всё дерево процессов (npx/cmd спавнят обёртку — убить только ребёнка мало). */
async function killProcessTree(pid: number): Promise<void> {
  try {
    const pids = await pidtree(pid, { root: true })
    for (const p of pids.reverse()) {
      try {
        process.kill(p, "SIGKILL")
      } catch {
        // процесс уже умер
      }
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // ignore
    }
  }
}

/**
 * Выполняет один cli-инструмент: валидация уже сделана вызывающим
 * (validateCliArgs). Возвращает объединённый stdout+stderr с обрезкой.
 */
export async function runCliTool(tool: CliToolConfig, values: Record<string, string>, signal?: AbortSignal): Promise<CliRunResult> {
  signal?.throwIfAborted()
  const argv = (tool.args ?? []).map((a) => substitutePlaceholders(a, values))
  const cwd = tool.cwd ? substitutePlaceholders(tool.cwd, values) : process.cwd()
  const timeoutMs = tool.timeoutMs && tool.timeoutMs > 0 ? tool.timeoutMs : CLI_DEFAULT_TIMEOUT_MS
  const maxChars = tool.maxOutputChars && tool.maxOutputChars > 0 ? tool.maxOutputChars : CLI_DEFAULT_MAX_OUTPUT_CHARS
  const startedAt = Date.now()

  return new Promise<CliRunResult>((resolve) => {
    const isWin = process.platform === "win32"
    // win32: .cmd-шимы (npx, git из части установок) не запускаются без shell.
    // Тогда каждый аргумент экранируется вручную (ТЗ п.1.1a).
    const child = isWin
      ? spawn(tool.command, argv.map(escapeWinArg), { cwd, shell: true, windowsVerbatimArguments: true })
      : spawn(tool.command, argv, { cwd, shell: false })

    let output = ""
    let truncated = false
    let settled = false
    let timedOut = false

    const append = (chunk: Buffer | string) => {
      if (output.length >= maxChars) {
        truncated = true
        return
      }
      output += String(chunk)
      if (output.length > maxChars) {
        output = output.slice(0, maxChars)
        truncated = true
      }
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)

    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) void killProcessTree(child.pid)
    }, timeoutMs)
    timer.unref?.()

    const finish = (exitCode: number | null, ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve({
        ok,
        exitCode,
        output,
        truncated,
        durationMs: Date.now() - startedAt,
        timedOut,
      })
    }

    const onAbort = () => {
      if (settled) return
      if (child.pid) void killProcessTree(child.pid)
      append("\n[команда остановлена пользователем]")
      finish(null, false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()

    child.on("error", (err) => {
      append(`\n[запуск не удался: ${err.message}]`)
      finish(null, false)
    })
    child.on("close", (code) => {
      if (timedOut) {
        append(`\n[превышен таймаут ${timeoutMs} мс — дерево процессов остановлено]`)
        finish(code, false)
      } else {
        finish(code, code === 0)
      }
    })
  })
}

/** Проверка «command существует в PATH» для теста подключения cli (ТЗ п.1.1a). */
export async function checkCommandExists(command: string): Promise<boolean> {
  // Абсолютный/относительный путь — просто проверяем файл.
  if (command.includes("/") || command.includes("\\")) {
    try {
      const fs = await import("node:fs")
      return fs.existsSync(path.resolve(command))
    } catch {
      return false
    }
  }
  const isWin = process.platform === "win32"
  const probe = isWin ? "where" : "which"
  return new Promise((resolve) => {
    const child = spawn(probe, [command], { shell: false })
    child.on("error", () => resolve(false))
    child.on("close", (code) => resolve(code === 0))
  })
}
