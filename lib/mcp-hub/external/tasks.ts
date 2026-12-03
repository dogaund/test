/**
 * ARCH7 §7.1 (этап 7.4): tasks для долгих операций внешнего клиента.
 *
 * Вместо висящего запроса с таймаутом 300 с вызов исполняется как задача с
 * опросом (ревизия 2025-11-25: `tools/call` с `params.task` → CreateTaskResult,
 * затем `tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`). Без запроса
 * задачи клиент получает обычный блокирующий ответ — как до этапа.
 * Владелец задачи — ключ внешней сессии: чужая сессия задачу не видит.
 */
import crypto from "node:crypto"

export type ExternalTaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled"

export interface ExternalTaskView {
  taskId: string
  status: ExternalTaskStatus
  ttl: number
  createdAt: string
  lastUpdatedAt: string
  pollInterval: number
  statusMessage?: string
}

interface TaskEntry {
  owner: string
  view: ExternalTaskView
  controller: AbortController
  done: Promise<unknown>
  expiresAt: number
}

const TASK_DEFAULT_TTL_MS = 10 * 60_000
const TASK_MAX_TTL_MS = 60 * 60_000
const POLL_INTERVAL_MS = 1000

/** Долгие вызовы (§7.1: тесты, сборка, делегирование) — кандидаты на задачу, если клиент поддерживает tasks. */
export function isLongRunningCall(name: string, args: Record<string, unknown> | undefined): boolean {
  if (/(^|__)(delegate|delegate_explore)$/.test(name)) return true
  if (!/(^|__)(run_command|bash|exec_command|execute_command)$/.test(name)) return false
  const command = typeof args?.command === "string" ? args.command : ""
  return /\b(?:test|tests|vitest|jest|pytest|mocha|build|tsc|make|cargo|gradle|mvn|go\s+test|npm\s+run|pnpm\s+(?:run\s+)?(?:test|build)|yarn\s+(?:test|build))\b/i.test(command)
}

export class ExternalTaskRegistry {
  private readonly tasks = new Map<string, TaskEntry>()

  create(owner: string, run: (signal: AbortSignal) => Promise<unknown>, opts: { ttl?: number; parentSignal?: AbortSignal } = {}): ExternalTaskView {
    this.sweep()
    const ttl = Math.min(Math.max(1000, Math.floor(opts.ttl ?? TASK_DEFAULT_TTL_MS)), TASK_MAX_TTL_MS)
    const now = new Date().toISOString()
    const view: ExternalTaskView = { taskId: `task_${crypto.randomBytes(8).toString("hex")}`, status: "working", ttl, createdAt: now, lastUpdatedAt: now, pollInterval: POLL_INTERVAL_MS }
    const controller = new AbortController()
    opts.parentSignal?.addEventListener("abort", () => controller.abort(opts.parentSignal?.reason), { once: true })
    const update = (status: ExternalTaskStatus, message?: string) => {
      if (view.status === "cancelled") return
      view.status = status
      view.lastUpdatedAt = new Date().toISOString()
      if (message) view.statusMessage = message.slice(0, 300)
    }
    const done = run(controller.signal).then(
      result => { update(isError(result) ? "failed" : "completed"); return result },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        update(controller.signal.aborted ? "cancelled" : "failed", message)
        return { content: [{ type: "text", text: `Ошибка: ${message}` }], isError: true }
      },
    )
    this.tasks.set(view.taskId, { owner, view, controller, done, expiresAt: Date.now() + ttl })
    return { ...view }
  }

  get(owner: string, taskId: string): ExternalTaskView | null {
    const entry = this.entry(owner, taskId)
    return entry ? { ...entry.view } : null
  }

  /** tasks/result: ждёт завершения и отдаёт исходный результат вызова. */
  result(owner: string, taskId: string): Promise<unknown> | null {
    return this.entry(owner, taskId)?.done ?? null
  }

  cancel(owner: string, taskId: string, reason = "Задача отменена клиентом"): ExternalTaskView | null {
    const entry = this.entry(owner, taskId)
    if (!entry) return null
    if (entry.view.status === "working" || entry.view.status === "input_required") {
      entry.controller.abort(new Error(reason))
      entry.view.status = "cancelled"
      entry.view.statusMessage = reason
      entry.view.lastUpdatedAt = new Date().toISOString()
    }
    return { ...entry.view }
  }

  list(owner: string): ExternalTaskView[] {
    this.sweep()
    return [...this.tasks.values()].filter(t => t.owner === owner).map(t => ({ ...t.view }))
  }

  private entry(owner: string, taskId: string): TaskEntry | null {
    this.sweep()
    const entry = this.tasks.get(taskId)
    return entry && entry.owner === owner ? entry : null
  }

  private sweep(): void {
    const now = Date.now()
    for (const [id, entry] of this.tasks) if (entry.expiresAt < now && entry.view.status !== "working") this.tasks.delete(id)
  }
}

const isError = (result: unknown): boolean => !!result && typeof result === "object" && (result as { isError?: unknown }).isError === true

const holder = globalThis as typeof globalThis & { __hubExternalTasks?: ExternalTaskRegistry }

export function externalTasks(): ExternalTaskRegistry {
  return (holder.__hubExternalTasks ??= new ExternalTaskRegistry())
}
