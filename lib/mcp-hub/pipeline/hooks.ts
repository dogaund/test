/**
 * ARCH7 §2.6 (этап 7.6): хуки проекта по образцу Claude Code — стадии конвейера
 * вызова инструмента, одинаковые для трёх водителей (чат, воркер, внешний клиент).
 *
 *  - PreToolUse    — до проверки доступа: запретить вызов или изменить аргументы.
 *                    «Разрешить» из хука не снимает ни жёсткий запрет, ни deny,
 *                    ни ask: изменённые аргументы проходят стадию access заново;
 *  - PostToolUse   — после исполнения: форматтер/линтер после правки, вывод
 *                    дописывается в результат (и учитывается в его бюджете);
 *  - PostToolBatch — один прогон проверок после пачки параллельных вызовов
 *                    (вывод — к последнему результату пачки);
 *  - SessionStart  — с matcher "compact": после компакции контекста вернуть
 *                    ключевой контекст (вывод попадает в <state>).
 *
 * Формат и проверка настроек — pipeline/hooks-format.ts (без Node: им пользуется
 * и редактор хуков в UI). Формат настроек проекта (project.settings.hooks) повторяет Claude Code:
 *   { "PostToolUse": [ { "matcher": "apply_patch|fs__write_file",
 *       "hooks": [ { "type": "command", "command": "pnpm prettier --write $FILE", "timeout": 30 } ] } ] }
 * matcher — регулярное выражение по полному имени инструмента ("*" или пусто —
 * все). Команда получает JSON события на stdin (hook_event_name, tool_name,
 * tool_input, tool_response, cwd) и переменные MCP_HUB_HOOK_EVENT /
 * MCP_HUB_TOOL_NAME / MCP_HUB_PROJECT_DIR. Код выхода 2 — блокирующая ошибка
 * (PreToolUse: отказ с текстом stderr; Post*: stderr показывается модели);
 * stdout с JSON { "decision": "block", "reason" } / { "hookSpecificOutput":
 * { "permissionDecision": "deny", "permissionDecisionReason", "updatedInput",
 * "additionalContext" } } разбирается как у Claude Code; иначе stdout — текст.
 *
 * Хуки — мягкие стадии (§5.5): сбой запуска (нет оболочки, таймаут) не роняет
 * вызов, а пишется в телеметрию stage_failed.
 */
import { spawn } from "node:child_process"
import { HOOK_DEFAULT_TIMEOUT_S, HOOK_MAX_TIMEOUT_S, type HookCommand, type HookEventName, type ProjectHooks } from "./hooks-format"

export type { HookCommand, HookEventName, HookMatcherGroup, ProjectHooks } from "./hooks-format"

/** Результат прогона одной команды хука. */
export interface HookRun {
  command: string
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Решение по событию: отказ, новые аргументы, текст для модели. */
export interface HookOutcome {
  deny?: string
  updatedInput?: Record<string, unknown>
  context: string[]
}

/** Вывод хука в результате/контексте — не больше стольких символов на команду. */
const HOOK_OUTPUT_MAX_CHARS = 4000

/** Группы события, чей matcher подходит к имени (инструмента или источника). */
export function matchingHooks(hooks: ProjectHooks | undefined, event: HookEventName, subject: string): HookCommand[] {
  const out: HookCommand[] = []
  for (const group of hooks?.[event] ?? []) {
    const matcher = group.matcher?.trim()
    let matched = !matcher || matcher === "*"
    if (!matched) {
      try { matched = new RegExp(`^(?:${matcher})$`).test(subject) } catch { matched = false }
    }
    if (matched) out.push(...group.hooks)
  }
  return out
}

/** Запуск одной команды: JSON события на stdin, сбор вывода, таймаут. */
export function runHookCommand(hook: HookCommand, payload: Record<string, unknown>, cwd: string | undefined, signal?: AbortSignal): Promise<HookRun> {
  return new Promise(resolve => {
    const timeoutMs = Math.min(HOOK_MAX_TIMEOUT_S, hook.timeout ?? HOOK_DEFAULT_TIMEOUT_S) * 1000
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const child = spawn(hook.command, {
      shell: true,
      cwd,
      env: { ...process.env, MCP_HUB_HOOK_EVENT: String(payload.hook_event_name ?? ""), MCP_HUB_TOOL_NAME: String(payload.tool_name ?? ""), MCP_HUB_PROJECT_DIR: cwd ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const cap = (text: string, chunk: Buffer) => (text.length > HOOK_OUTPUT_MAX_CHARS * 2 ? text : text + chunk.toString("utf8"))
    child.stdout?.on("data", (chunk: Buffer) => { stdout = cap(stdout, chunk) })
    child.stderr?.on("data", (chunk: Buffer) => { stderr = cap(stderr, chunk) })
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    const onAbort = () => child.kill()
    signal?.addEventListener("abort", onAbort, { once: true })
    const done = (exitCode: number | null) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolve({ command: hook.command, exitCode, stdout: stdout.trim(), stderr: stderr.trim(), timedOut })
    }
    child.on("error", error => { stderr += String(error); done(null) })
    child.on("close", code => done(code))
    child.stdin?.on("error", () => { /* хук не читает stdin — не ошибка */ })
    child.stdin?.end(JSON.stringify(payload))
  })
}

function clip(text: string): string {
  return text.length > HOOK_OUTPUT_MAX_CHARS ? `${text.slice(0, HOOK_OUTPUT_MAX_CHARS)}…[вывод хука обрезан]` : text
}

/** Разбор вывода команд события в решение (формат Claude Code + простой текст). */
export function hookOutcomeOf(event: HookEventName, runs: readonly HookRun[]): HookOutcome {
  const outcome: HookOutcome = { context: [] }
  for (const run of runs) {
    const label = `[хук ${event}: ${run.command.length > 60 ? `${run.command.slice(0, 60)}…` : run.command}]`
    let parsed: Record<string, unknown> | null = null
    if (run.stdout.startsWith("{")) {
      try { const value: unknown = JSON.parse(run.stdout); parsed = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null } catch { parsed = null }
    }
    const specific = parsed?.hookSpecificOutput && typeof parsed.hookSpecificOutput === "object" ? parsed.hookSpecificOutput as Record<string, unknown> : null
    if (run.timedOut) { outcome.context.push(`${label} превышен таймаут — результат хука не учтён`); continue }
    if (run.exitCode === 2) {
      const reason = clip(run.stderr || run.stdout || "хук вернул код 2")
      if (event === "PreToolUse") outcome.deny ??= `${label} ${reason}`
      else outcome.context.push(`${label} ${reason}`)
      continue
    }
    if (parsed) {
      if (event === "PreToolUse") {
        const decision = specific?.permissionDecision ?? (parsed.decision === "block" ? "deny" : undefined)
        if (decision === "deny") outcome.deny ??= `${label} ${String(specific?.permissionDecisionReason ?? parsed.reason ?? "вызов запрещён хуком")}`
        const updated = specific?.updatedInput
        if (updated && typeof updated === "object" && !Array.isArray(updated)) outcome.updatedInput = updated as Record<string, unknown>
      } else if (parsed.decision === "block" && typeof parsed.reason === "string") outcome.context.push(`${label} ${clip(parsed.reason)}`)
      const extra = specific?.additionalContext ?? parsed.additionalContext
      if (typeof extra === "string" && extra.trim()) outcome.context.push(`${label} ${clip(extra.trim())}`)
      continue
    }
    if (run.exitCode !== 0 && run.exitCode !== null) {
      // Неблокирующая ошибка: модели показываем только в Post-событиях (линтер упал — это диагностика).
      if (event !== "PreToolUse" && (run.stderr || run.stdout)) outcome.context.push(`${label} код ${run.exitCode}: ${clip(run.stderr || run.stdout)}`)
      continue
    }
    if (event !== "PreToolUse" && run.stdout) outcome.context.push(`${label} ${clip(run.stdout)}`)
  }
  return outcome
}

/** ARCH7 7.6b: сбой команды хука для показа в настройках проекта (UI «Хуки проекта»). */
export interface HookFailure {
  at: number
  event: HookEventName
  command: string
  /** Каталог проекта, в котором запускалась команда. */
  cwd?: string
  exitCode: number | null
  timedOut: boolean
  /** Начало stderr (или stdout), до 300 символов. */
  message: string
}

const HOOK_FAILURES_LIMIT = 50
const hookFailures: HookFailure[] = []

/** Последние сбои хуков проекта (код выхода ≠ 0, таймаут, ошибка запуска), новые в конце. */
export function recentHookFailures(projectDir?: string, limit = 20): HookFailure[] {
  return hookFailures.filter(item => projectDir === undefined || item.cwd === projectDir).slice(-limit).map(item => ({ ...item }))
}

function noteHookFailures(event: HookEventName, runs: readonly HookRun[], cwd: string | undefined): void {
  for (const run of runs) {
    if (!run.timedOut && run.exitCode === 0) continue
    hookFailures.push({ at: Date.now(), event, command: run.command, ...(cwd ? { cwd } : {}), exitCode: run.exitCode, timedOut: run.timedOut, message: (run.stderr || run.stdout).slice(0, 300) })
  }
  if (hookFailures.length > HOOK_FAILURES_LIMIT) hookFailures.splice(0, hookFailures.length - HOOK_FAILURES_LIMIT)
}

/** Прогон всех подходящих команд события по очереди (порядок настроек). */
export async function runHooks(hooks: ProjectHooks | undefined, event: HookEventName, subject: string, payload: Record<string, unknown>, cwd: string | undefined, signal?: AbortSignal): Promise<HookOutcome | null> {
  const commands = matchingHooks(hooks, event, subject)
  if (!commands.length) return null
  const runs: HookRun[] = []
  for (const command of commands) {
    signal?.throwIfAborted()
    runs.push(await runHookCommand(command, { hook_event_name: event, cwd, ...payload }, cwd, signal))
  }
  noteHookFailures(event, runs, cwd)
  return hookOutcomeOf(event, runs)
}

/**
 * PostToolBatch: один прогон после пачки параллельных вызовов (§2.6).
 * `calls` — имена и аргументы пачки; matcher сравнивается с каждым именем.
 * Возвращает текст для модели (дописывается к последнему результату) или null.
 */
export async function runPostToolBatchHooks(hooks: ProjectHooks | undefined, calls: ReadonlyArray<{ name: string; arguments?: Record<string, unknown> }>, cwd: string | undefined, signal?: AbortSignal): Promise<string | null> {
  if (!hooks?.PostToolBatch?.length || !calls.length) return null
  const subject = calls.find(call => matchingHooks(hooks, "PostToolBatch", call.name).length)?.name
  if (!subject) return null
  const outcome = await runHooks(hooks, "PostToolBatch", subject, { tool_calls: calls.map(call => ({ tool_name: call.name, tool_input: call.arguments ?? {} })) }, cwd, signal)
  return outcome?.context.length ? outcome.context.join("\n") : null
}

/** SessionStart:compact — ключевой контекст после компакции (текст для <state>) или null. */
export async function runSessionStartCompactHooks(hooks: ProjectHooks | undefined, cwd: string | undefined, signal?: AbortSignal): Promise<string | null> {
  const outcome = await runHooks(hooks, "SessionStart", "compact", { source: "compact" }, cwd, signal)
  return outcome?.context.length ? outcome.context.join("\n") : null
}
