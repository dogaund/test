import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { getHubHome } from "../cache-dir"

export interface ToolAction {
  runId: string
  callId: string
  name: string
  args?: unknown
  /** c16 (аудит c15, P2-8): компактные пути завершённой записи (вместо полных args). */
  paths?: string[]
  verification?: { outcome: "completed" | "not_performed"; evidence: string; at: number }
  argsHash: string
  /**
   * ARCH7 7.6 (долг 7.4): cancelled — вызов прерван кнопкой «Стоп» (отмена от
   * пользователя, как «отменено» в журнале конвейера). Исход для записи всё
   * равно не подтверждён, поэтому cancelled, как и uncertain, требует сверки
   * (recovery__resolve), но причина видна модели и UI.
   */
  status: "started" | "completed" | "uncertain" | "cancelled"
  at: number
  /** ТЗ V39-07: идентификатор операции (стабилен для повтора того же вызова). */
  opId?: string
  /** ТЗ V39-07: проект и область записи (абс. пути); пустая область — весь проект. */
  projectId?: string
  scope?: string[]
  /** ТЗ V39-07: поколение — номер операции в журнале чата (монотонный). */
  generation?: number
}

/** ТЗ V39-07: конфликт с незавершённой операцией другого чата проекта. */
export class ToolActionConflictError extends Error {
  readonly conflicts: Array<{ chatId: string; name: string; opId?: string; scope?: string[] }>
  constructor(message: string, conflicts: ToolActionConflictError["conflicts"]) {
    super(message)
    Object.defineProperty(this, "name", { value: "ToolActionConflictError", configurable: true, writable: true })
    this.conflicts = conflicts
  }
}

function normScope(paths: readonly string[] | undefined): string[] {
  return [...new Set((paths ?? []).map(p => path.resolve(p).replace(/\\/g, "/")))]
}

function scopesOverlap(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  // Неизвестная область (пусто) — пересекается со всем проектом.
  if (!a?.length || !b?.length) return true
  return a.some(x => b.some(y => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)))
}

/**
 * ТЗ V39-07: незавершённые (started/uncertain) операции ДРУГИХ чатов того же
 * проекта, пересекающиеся по области. Пока они не сверены, конфликтующая
 * запись не допускается — исход прежней операции неизвестен.
 */
export function projectWriteConflicts(projectId: string, scope: readonly string[] | undefined, excludeChatId: string): ToolActionConflictError["conflicts"] {
  const dir = path.join(getHubHome(), "agent", "actions")
  let names: string[] = []
  try { names = fs.readdirSync(dir).filter(n => n.endsWith(".json")).slice(0, 500) } catch { return [] }
  const own = normScope(scope)
  const out: ToolActionConflictError["conflicts"] = []
  for (const name of names) {
    const chatId = name.slice(0, -5)
    if (chatId === excludeChatId) continue
    let entries: ToolAction[] = []
    try { entries = read(chatId) } catch { continue }
    for (const entry of entries) {
      if (entry.status === "completed" || entry.projectId !== projectId) continue
      if (scopesOverlap(own, entry.scope)) out.push({ chatId, name: entry.name, opId: entry.opId, scope: entry.scope })
    }
  }
  return out
}

function file(chatId: string): string {
  if (!/^[a-z0-9_-]+$/i.test(chatId)) throw new Error("Некорректный чат")
  return path.join(getHubHome(), "agent", "actions", `${chatId}.json`)
}
function read(chatId: string): ToolAction[] {
  const target = file(chatId)
  try {
    const value = JSON.parse(fs.readFileSync(target, "utf8")) as unknown
    if (!Array.isArray(value) || value.some((entry) => !entry || typeof entry !== "object" || typeof entry.runId !== "string" || typeof entry.callId !== "string" || typeof entry.name !== "string" || !["started", "completed", "uncertain", "cancelled"].includes(entry.status))) throw new Error("Журнал действий повреждён")
    return value as ToolAction[]
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}
/**
 * c16 (аудит c15, P2-8): журнал не растёт бесконечно. Раньше файл
 * agent/actions/<chatId>.json хранил полные args ВСЕХ завершённых записей
 * (включая целые файлы fs__write_file и большие патчи apply_patch) и
 * переписывался целиком с fsync на каждый пишущий инструмент.
 */
const MAX_COMPLETED_ACTIONS = 25
const MAX_EVIDENCE_CHARS = 2000

/** Пути из аргументов действия — компактная метка завершённой записи. */
function actionPaths(args: unknown): string[] | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined
  const bag = args as Record<string, unknown>
  const paths = new Set<string>()
  for (const key of ["path", "file", "filePath", "file_path", "target", "destination"]) {
    const value = bag[key]
    if (typeof value === "string" && value) paths.add(value)
  }
  if (Array.isArray(bag.paths)) for (const value of bag.paths) if (typeof value === "string" && value) paths.add(value)
  return paths.size ? [...paths] : undefined
}

/**
 * c16 (аудит c15, P2-8): завершённые записи модели не видны (recoveryContext
 * показывает только незавершённые) — args заменяются на paths + argsHash,
 * записи старше последних MAX_COMPLETED_ACTIONS удаляются; started/uncertain
 * хранятся все. Вызывается из write(): каждая мутация журнала заодно ужимает
 * его, файл перестаёт расти линейно по числу правок за всю жизнь чата.
 */
function compactEntries(entries: ToolAction[]): ToolAction[] {
  const completedIndexes: number[] = []
  entries.forEach((entry, index) => { if (entry.status === "completed") completedIndexes.push(index) })
  const keepFrom = completedIndexes.length > MAX_COMPLETED_ACTIONS
    ? completedIndexes[completedIndexes.length - MAX_COMPLETED_ACTIONS]
    : -1
  return entries
    .filter((entry, index) => entry.status !== "completed" || index >= keepFrom)
    .map(entry => {
      if (entry.status !== "completed") return entry
      const evidence = entry.verification?.evidence
      const needsArgsStrip = entry.args !== undefined
      const needsEvidenceCap = evidence !== undefined && evidence.length > MAX_EVIDENCE_CHARS
      if (!needsArgsStrip && !needsEvidenceCap) return entry
      return {
        ...entry,
        args: undefined,
        paths: entry.paths ?? actionPaths(entry.args),
        verification: needsEvidenceCap && entry.verification
          ? { ...entry.verification, evidence: entry.verification.evidence.slice(0, MAX_EVIDENCE_CHARS) + "…" }
          : entry.verification,
      }
    })
}

function write(chatId: string, entries: ToolAction[]): void {
  const target = file(chatId)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${crypto.randomUUID()}.tmp`
  try {
    const fd = fs.openSync(tmp, "wx")
    try { fs.writeFileSync(fd, JSON.stringify(compactEntries(entries))); fs.fsyncSync(fd) }
    finally { fs.closeSync(fd) }
    fs.renameSync(tmp, target)
    // На системах с поддержкой fsync каталога фиксируем и сам rename.
    try {
      const dirFd = fs.openSync(path.dirname(target), "r")
      try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
    } catch { /* Windows и некоторые файловые системы не позволяют fsync каталога. */ }
  } finally { fs.rmSync(tmp, { force: true }) }
}

/** Write ahead of an external call. A repeated call ID in one run cannot execute again. */
export function beginToolAction(chatId: string, runId: string, callId: string, name: string, args: unknown, meta?: { projectId?: string; scope?: readonly string[] }): boolean {
  const entries = read(chatId)
  if (entries.some((entry) => entry.runId === runId && entry.callId === callId)) return false
  if (entries.some(entry => entry.status !== "completed")) throw new Error("Сначала проверьте результат прерванного действия через recovery__resolve")
  // ТЗ V39-07: барьер на уровне ПРОЕКТА — незавершённая операция другого чата
  // с пересекающейся областью блокирует запись до сверки.
  if (meta?.projectId) {
    const conflicts = projectWriteConflicts(meta.projectId, meta.scope, chatId)
    if (conflicts.length) throw new ToolActionConflictError(`Запись не выполнена: в другом чате этого проекта есть действие с неизвестным исходом (${conflicts.slice(0, 3).map(c => c.name).join(", ")}), область пересекается. Сначала сверьте его результат в том чате; чтения допустимы.`, conflicts)
  }
  const kept = entries
  const argsHash = crypto.createHash("sha256").update(JSON.stringify(args ?? null)).digest("hex")
  const generation = entries.reduce((n, e) => Math.max(n, e.generation ?? 0), 0) + 1
  kept.push({ runId, callId, name, args, argsHash, status: "started", at: Date.now(), opId: `op_${argsHash.slice(0, 12)}_${generation}`, ...(meta?.projectId ? { projectId: meta.projectId, scope: normScope(meta.scope) } : {}), generation })
  write(chatId, kept)
  return true
}

export function finishToolAction(chatId: string, runId: string, callId: string, status: "completed" | "uncertain" | "cancelled"): void {
  const entries = read(chatId)
  const entry = entries.find((item) => item.runId === runId && item.callId === callId)
  if (!entry || entry.status !== "started") return
  entry.status = status
  write(chatId, entries)
}

/** Drops a started action whose call never reached its target (pre-execution error). */
export function discardToolAction(chatId: string, runId: string, callId: string): void {
  const entries = read(chatId)
  const index = entries.findIndex((item) => item.runId === runId && item.callId === callId && item.status === "started")
  if (index === -1) return
  entries.splice(index, 1)
  write(chatId, entries)
}

export function recoverToolActions(chatId: string, runId?: string): ToolAction[] {
  const entries = read(chatId)
  const selectedRun = runId ?? entries.at(-1)?.runId
  const related = entries.filter((entry) => entry.runId === selectedRun)
  if (related.some((entry) => entry.status === "started")) {
    for (const entry of related) if (entry.status === "started") entry.status = "uncertain"
    write(chatId, entries)
  }
  return related
}

export function removeToolActions(chatId: string): void { fs.rmSync(file(chatId), { force: true }) }

/** Unresolved actions across all turns, including an older crashed turn. */
export function unresolvedToolActions(chatId: string): ToolAction[] {
  return read(chatId).filter(entry => entry.status !== "completed")
}

export function resolveToolAction(chatId: string, runId: string, callId: string, outcome: "completed" | "not_performed", evidence: string): void {
  const entries = read(chatId)
  const entry = entries.find(item => item.runId === runId && item.callId === callId)
  if (!entry || entry.status === "completed") throw new Error("Прерванное действие не найдено или уже проверено")
  entry.status = "completed"
  entry.verification = {outcome, evidence, at: Date.now()}
  write(chatId, entries)
}

export function requireToolActionVerification(chatId: string, runId: string, callId: string): void {
  const entries = read(chatId)
  const entry = entries.find(item => item.runId === runId && item.callId === callId)
  if (entry && !entry.verification) { entry.status = "uncertain"; write(chatId, entries) }
}
