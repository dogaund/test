/**
 * ARCH7 §2.3 (этап 7.4): внешние сессии /api/mcp — журнал вызовов, а не чат.
 *
 * У сессии внешнего клиента нет машины цели, автопродолжения и `<state>`:
 * это ключ, журнал вызовов (кольцо), незавершённые вызовы с их
 * AbortController и отпечаток последнего вызова для loop-guard.
 *
 * Ключ сессии — по приоритету (§2.3): заголовок транспорта `Mcp-Session-Id`
 * (ревизии 2025-06-18, 2025-11-25) → `_meta["mcp-hub/session"]` (основной путь
 * stateless-ревизии 2026-07-28) → токен + проект. Ключ всегда в пространстве
 * токена: чужой токен не может ни продолжить, ни остановить сессию.
 *
 * Остановка из UI отзывает ключ (следующий вызов с ним получает отказ) и
 * отменяет незавершённые вызовы: сигнал → SDK шлёт downstream
 * notifications/cancelled с причиной, журнал конвейера пишет «отменено».
 */
import type { ExternalAccessProfile } from "../types"
import type { CallProgress } from "../pipeline/types"

const SESSION_META_KEY = "mcp-hub/session"

export type ExternalSessionKeySource = "header" | "meta" | "token"

export interface ExternalSessionKeyInput {
  header?: string | null
  meta?: Record<string, unknown> | null
  tokenId: string
  projectId?: string | null
}

const SAFE_ID = /^[\w.:@/+=-]{1,200}$/

/** Ключ сессии по приоритету §2.3; некорректные значения пропускаются. */
export function externalSessionKey(input: ExternalSessionKeyInput): { key: string; source: ExternalSessionKeySource } {
  const header = typeof input.header === "string" ? input.header.trim() : ""
  if (header && SAFE_ID.test(header)) return { key: `${input.tokenId}|h:${header}`, source: "header" }
  const meta = input.meta?.[SESSION_META_KEY]
  if (typeof meta === "string" && SAFE_ID.test(meta.trim())) return { key: `${input.tokenId}|m:${meta.trim()}`, source: "meta" }
  return { key: `${input.tokenId}|t:${input.projectId ?? "-"}`, source: "token" }
}

export type ExternalCallOutcome = "ok" | "error" | "denied" | "thrown" | "cancelled" | "repeat" | "input-required" | "task"

export interface ExternalCallRecord {
  id: number
  name: string
  argsDigest: string
  requestId?: string
  startedAt: number
  finishedAt?: number
  outcome?: ExternalCallOutcome
  message?: string
  progress?: CallProgress
}

export interface ExternalSessionInfo {
  key: string
  source: ExternalSessionKeySource
  tokenId: string
  tokenLabel: string
  access: ExternalAccessProfile
  projectId?: string
}

export interface ExternalSessionSummary extends ExternalSessionInfo {
  startedAt: number
  lastActivityAt: number
  revoked: boolean
  inFlight: number
  calls: ExternalCallRecord[]
}

interface InFlight { controller: AbortController; requestId?: string; record: ExternalCallRecord }

interface SessionState extends ExternalSessionInfo {
  startedAt: number
  lastActivityAt: number
  revoked: boolean
  calls: ExternalCallRecord[]
  inflight: Map<number, InFlight>
  last?: { name: string; argsDigest: string; resultDigest: string }
  archive: Set<string>
}

export interface ExternalCallHandle {
  readonly record: ExternalCallRecord
  readonly signal: AbortSignal
  progress(progress: CallProgress): void
  finish(outcome: ExternalCallOutcome, message?: string): void
}

/** Отказ: ключ сессии отозван остановкой в UI хаба. */
export class ExternalSessionRevokedError extends Error {
  constructor(readonly sessionKey: string) {
    super("Сессия остановлена в хабе (раздел «Внешние сессии»): ключ отозван. Начните новую сессию.")
  }
}

const CALLS_PER_SESSION = 100
const MAX_SESSIONS = 200

export class ExternalSessionRegistry {
  private readonly sessions = new Map<string, SessionState>()
  private readonly revoked = new Set<string>()
  private nextId = 1

  /** Сессия по ключу (создаётся при первом вызове); отозванный ключ — ExternalSessionRevokedError. */
  open(info: ExternalSessionInfo): ExternalSessionInfo {
    if (this.revoked.has(info.key)) throw new ExternalSessionRevokedError(info.key)
    let session = this.sessions.get(info.key)
    if (!session) {
      session = { ...info, startedAt: Date.now(), lastActivityAt: Date.now(), revoked: false, calls: [], inflight: new Map(), archive: new Set() }
      this.sessions.set(info.key, session)
      this.evict()
    }
    session.lastActivityAt = Date.now()
    return info
  }

  begin(key: string, call: { name: string; argsDigest: string; requestId?: string; parentSignal?: AbortSignal }): ExternalCallHandle {
    const session = this.require(key)
    const record: ExternalCallRecord = { id: this.nextId++, name: call.name, argsDigest: call.argsDigest, startedAt: Date.now(), ...(call.requestId !== undefined ? { requestId: call.requestId } : {}) }
    session.calls.push(record)
    if (session.calls.length > CALLS_PER_SESSION) session.calls.splice(0, session.calls.length - CALLS_PER_SESSION)
    const controller = new AbortController()
    const parent = call.parentSignal
    const onParentAbort = () => controller.abort(parent?.reason ?? new Error("Вызов отменён клиентом"))
    if (parent?.aborted) onParentAbort()
    else parent?.addEventListener("abort", onParentAbort, { once: true })
    session.inflight.set(record.id, { controller, record, ...(call.requestId !== undefined ? { requestId: call.requestId } : {}) })
    return {
      record,
      signal: controller.signal,
      progress: progress => { record.progress = { ...progress } },
      finish: (outcome, message) => {
        parent?.removeEventListener("abort", onParentAbort)
        session.inflight.delete(record.id)
        session.lastActivityAt = Date.now()
        if (record.finishedAt !== undefined) return
        record.finishedAt = Date.now()
        record.outcome = controller.signal.aborted && outcome !== "ok" ? "cancelled" : outcome
        if (message) record.message = message.slice(0, 300)
      },
    }
  }

  /** notifications/cancelled: отмена незавершённого вызова по requestId в пространстве токена. */
  cancelRequest(tokenId: string, requestId: string, reason?: string): boolean {
    let cancelled = false
    for (const session of this.sessions.values()) {
      if (session.tokenId !== tokenId) continue
      for (const flight of session.inflight.values()) {
        if (flight.requestId !== requestId) continue
        flight.controller.abort(new Error(reason ? `Отменено клиентом: ${reason}` : "Отменено клиентом"))
        cancelled = true
      }
    }
    return cancelled
  }

  /** Остановка из UI: отзыв ключа и отмена незавершённых вызовов. */
  stop(key: string, reason = "Сессия остановлена человеком в UI хаба"): boolean {
    const session = this.sessions.get(key)
    this.revoked.add(key)
    if (this.revoked.size > MAX_SESSIONS * 5) this.revoked.delete(this.revoked.values().next().value!)
    if (!session) return false
    session.revoked = true
    for (const flight of session.inflight.values()) flight.controller.abort(new Error(reason))
    return true
  }

  /** Убрать сессию из списка и снять отзыв ключа. */
  forget(key: string): boolean {
    const known = this.sessions.delete(key)
    return this.revoked.delete(key) || known
  }

  /**
   * Loop-guard внешнего клиента (§2.3): хода нет, поэтому ход не прерывается —
   * вызов, совпавший с предыдущим вызовом сессии по имени, аргументам и
   * результату, получает ошибку «повтор без изменений». true — повтор.
   */
  checkRepeat(key: string, name: string, argsDigest: string, resultDigest: string): boolean {
    const session = this.require(key)
    const last = session.last
    session.last = { name, argsDigest, resultDigest }
    return !!last && last.name === name && last.argsDigest === argsDigest && last.resultDigest === resultDigest
  }

  noteArchive(key: string, ids: readonly string[]): void {
    const session = this.sessions.get(key)
    if (!session) return
    for (const id of ids) session.archive.add(id)
    if (session.archive.size > 500) session.archive.delete(session.archive.values().next().value!)
  }

  ownsArchive(key: string, id: string): boolean {
    return this.sessions.get(key)?.archive.has(id) ?? false
  }

  list(): ExternalSessionSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      .map(session => ({
        key: session.key, source: session.source, tokenId: session.tokenId, tokenLabel: session.tokenLabel, access: session.access,
        ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
        startedAt: session.startedAt, lastActivityAt: session.lastActivityAt, revoked: session.revoked,
        inFlight: session.inflight.size, calls: session.calls.map(call => ({ ...call })),
      }))
  }

  private require(key: string): SessionState {
    const session = this.sessions.get(key)
    if (!session) throw new Error(`Внешняя сессия ${key} не открыта`)
    if (session.revoked) throw new ExternalSessionRevokedError(key)
    return session
  }

  private evict(): void {
    if (this.sessions.size <= MAX_SESSIONS) return
    const idle = [...this.sessions.values()].filter(s => s.inflight.size === 0).sort((a, b) => a.lastActivityAt - b.lastActivityAt)
    for (const session of idle.slice(0, this.sessions.size - MAX_SESSIONS)) this.sessions.delete(session.key)
  }
}

const holder = globalThis as typeof globalThis & { __hubExternalSessions?: ExternalSessionRegistry }

/** Реестр процесса (переживает перезагрузку модулей dev-сервера). */
export function externalSessions(): ExternalSessionRegistry {
  return (holder.__hubExternalSessions ??= new ExternalSessionRegistry())
}
