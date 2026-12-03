/**
 * ARCH7 §2.2 (этап 7.2): журнал вызовов конвейера — запись до исполнения
 * (стадия journal) и закрытие с исходом (стадия record). Кольцевой буфер
 * процесса, общий для трёх водителей.
 *
 * Этап 7.4: на нём строится журнал «Внешние сессии» (поле session — ключ
 * внешней сессии) и сверка водителей: один сценарий через чат и через
 * /api/mcp с профилем trusted даёт одинаковые записи (имя, отпечаток
 * аргументов, исход) — tests/integration/external-driver-journal.integration.test.ts.
 * Отмена (notifications/cancelled, остановка сессии, «Стоп») закрывает запись
 * исходом cancelled, а не thrown (ARCH7 §7.1).
 * Этап 7.6b: запись — логический вызов (имя и аргументы, как их дал водитель);
 * исполнитель, отличный от него у агента, — поле executedAs.
 */
import { createHash } from "node:crypto"
import { stableArgsKey } from "../result-cache"

export type CallJournalOutcome = "ok" | "error" | "denied" | "thrown" | "cancelled"

export interface CallJournalEntry {
  id: number
  consumer: "chat" | "worker" | "external"
  name: string
  /** Отпечаток аргументов после нормализации (sha1 стабильного JSON, 16 hex). */
  argsDigest?: string
  /**
   * ARCH7 7.6b: исполнитель, если он отличается от логического вызова у этого
   * потребителя (читатель fs у агента → read_file_range). Имя и отпечаток
   * записи — логического вызова, одинаковые у всех водителей (критерий 7.4).
   */
  executedAs?: string
  chatId?: string
  /** Ключ внешней сессии (только внешний клиент через водителя). */
  session?: string
  startedAt: number
  finishedAt?: number
  outcome?: CallJournalOutcome
}

const LIMIT = 500
const entries: CallJournalEntry[] = []
let nextId = 1

/** Отпечаток аргументов для журнала (порядок ключей не важен). */
export function argsDigestOf(args: Record<string, unknown> | undefined): string {
  return createHash("sha1").update(stableArgsKey(args ?? {})).digest("hex").slice(0, 16)
}

export function beginCall(entry: { consumer: CallJournalEntry["consumer"]; name: string; argsDigest?: string; executedAs?: string; chatId?: string; session?: string }): number {
  const id = nextId++
  entries.push({ id, ...entry, startedAt: Date.now() })
  if (entries.length > LIMIT) entries.splice(0, entries.length - LIMIT)
  return id
}

export function finishCall(id: number | undefined, outcome: CallJournalOutcome): void {
  if (id === undefined) return
  const entry = entries.find(item => item.id === id)
  if (entry && entry.finishedAt === undefined) { entry.finishedAt = Date.now(); entry.outcome = outcome }
}

/** Последние записи журнала (новые в конце). */
export function recentCalls(limit = 50): CallJournalEntry[] {
  return entries.slice(-limit).map(entry => ({ ...entry }))
}
