/**
 * ТЗ V39-02 (P0): структурированный исход процесса команды.
 *
 * Раньше код возврата/таймаут/сигнал жили только в человекочитаемой строке
 * («[код возврата 1, …]»), а приёмка искала английские маркеры («failed»,
 * «error») в выводе: `pnpm test` без вывода с кодом 1 считался пройденным, а
 * `lint` с «0 errors, 1 warning» и кодом 0 — проваленным. Теперь исход
 * процесса передаётся СТРУКТУРОЙ до дайджеста и обрезки и доезжает до записи
 * хода (`ToolCallRecord.processes`) через `_meta["mcp-hub/process"]` прямого
 * вызова и `callOutcomes[].process` развёрнутого (batch_call/call_tool).
 *
 * `isError` MCP — отдельный признак «вызов инструмента не удался»; он НЕ
 * смешивается с результатом процесса.
 */

import type { ProcessOutcome } from "./protocol"
export type { ProcessOutcome } from "./protocol"

export const PROCESS_META_KEY = "mcp-hub/process"

export function normalizeCwd(cwd: string): string {
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "") || "/"
}

/** Процесс завершился успехом: ровно код 0, без сигнала, таймаута и прерывания. */
export function processSucceeded(p: ProcessOutcome): boolean {
  return p.exitCode === 0 && !p.signal && !p.timedOut && !p.aborted
}

/** Валидация структуры, пришедшей через `_meta` (внешние/старые данные). */
export function parseProcessOutcome(raw: unknown): ProcessOutcome | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.command !== "string" || typeof r.cwd !== "string") return null
  const exitCode = typeof r.exitCode === "number" && Number.isFinite(r.exitCode) ? r.exitCode : null
  const signal = typeof r.signal === "string" && r.signal ? r.signal : null
  return {
    command: r.command,
    cwd: normalizeCwd(r.cwd),
    exitCode,
    signal,
    timedOut: r.timedOut === true,
    aborted: r.aborted === true,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : 0,
    ...(typeof r.logRef === "string" ? { logRef: r.logRef } : {}),
    ...(r.outputTruncated === true ? { outputTruncated: true } : {}),
    startedAt: typeof r.startedAt === "number" ? r.startedAt : 0,
  }
}
