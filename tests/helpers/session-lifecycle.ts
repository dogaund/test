/**
 * ARCH5 §4.3: жизненный цикл тестовых AgentSessionService — БЕЗ runtime-импорта
 * сессии. Нужен файлам, которые импортируют сессию динамически (после
 * настройки env / vi.doMock): статический импорт изменил бы порядок загрузки.
 *
 *   const { AgentSessionService } = await import("@/lib/mcp-hub/agent/session")
 *   const svc = trackSessionService(new AgentSessionService(deps, TEST_SESSION_DEFAULTS))
 *
 * Остальные файлы используют createTestSessionService (session-harness.ts).
 */
import { afterAll, onTestFinished } from "vitest"
import type { AgentSessionOptions } from "@/lib/mcp-hub/agent/session"

/** Дефолты unit-харнеса: ни таймеров планировщика, ни фоновых SQLite-воркеров. */
export const TEST_SESSION_DEFAULTS: AgentSessionOptions = Object.freeze({ schedulerAutoStart: false, warmupCodeIndex: false })

interface Disposable { dispose(): void }

const fileScoped = new Set<Disposable>()

afterAll(() => {
  for (const svc of fileScoped) disposeQuietly(svc)
  fileScoped.clear()
})

function disposeQuietly(svc: Disposable): void {
  try { svc.dispose() } catch { /* повторный dispose безопасен */ }
}

/** Зарегистрировать сервис на автоматический dispose(): по завершении теста,
 *  если создан внутри теста (или его beforeEach), иначе — по завершении файла. */
export function trackSessionService<T extends Disposable>(svc: T): T {
  try {
    onTestFinished(() => disposeQuietly(svc))
  } catch {
    fileScoped.add(svc)
  }
  return svc
}

/** Явный барьер (замена wall-clock `setTimeout` в тестах гонок). */
export interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Отдать управление очереди микрозадач N раз (без привязки к wall-clock). */
export async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve()
}
