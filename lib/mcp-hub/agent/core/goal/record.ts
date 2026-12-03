import type { GoalDecision } from "../goal-decision"
import type { GoalSpec } from "../goal-spec"

/**
 * ARCH6 §3.1: ЕДИНСТВЕННОЕ хранимое состояние цели — поле `chat.goal`.
 *
 * До v42 цель описывали семь полей чата (goal, goalDecision, continuation,
 * persistKicks, persistSatisfied, persistUserResolution, lastCommittedClaim);
 * их согласованность держалась на ручной синхронизации и терялась на стыках
 * (сброс persistKicks при resolve). Теперь:
 *  - статус цели — ТОЛЬКО `phase.status` (в том числе "done");
 *  - всё производное (бейдж, баннер, «ждёт ли продолжения») — функции
 *    core/goal/derive.ts, хранить их запрещено (гард R16);
 *  - переходы — ТОЛЬКО reduceGoal (core/goal/machine.ts).
 *
 * Модуль чистый и клиент-безопасный: только типы и функции над данными.
 */

export type GoalPhaseStatus = "idle" | "waiting_retry" | "waiting_continue" | "blocked" | "stopped" | "done"

/** Межходовая фаза цели: статус + данные серии автопродолжений. */
export interface GoalPhase {
  status: GoalPhaseStatus
  reason?: string
  /** Момент следующей попытки (waiting_*). */
  nextAt?: number
  /** Сбоев хода подряд. */
  failures?: number
  /** Ходов подряд без реального продвижения. */
  stagnant?: number
  /** Хеш последнего реального продвижения (сравнение «был ли прогресс»). */
  progressKey?: string
  /** Модели серии без продвижения (эскалация без пинг-понга). */
  stagnantModels?: string[]
  /** Следующий ход — повтор после transient-сбоя (без нового пинка). */
  resumeAfterError?: boolean
  /** Остановок бюджетом хода подряд. */
  budgetStops?: number
  /** Авто-пинков с последнего настоящего сообщения пользователя. */
  kicks: number
}

/** Решение пользователя по заблокированному автопродолжению. */
export interface GoalResolution {
  decision: "continue" | "satisfied"
  at: number
}

export interface GoalRecord {
  readonly v: 2
  /** Что считаем целью (по последнему настоящему сообщению пользователя). */
  spec?: GoalSpec
  /** Последнее решение по фактам (acceptedAt — момент приёмки, для отображения). */
  decision?: GoalDecision
  phase: GoalPhase
  resolution?: GoalResolution
  /** Последний закоммиченный claim хода (идемпотентность запуска). */
  lastClaim?: string
}

export const IDLE_PHASE: Readonly<GoalPhase> = Object.freeze({ status: "idle", kicks: 0 })

export function emptyGoalRecord(): GoalRecord {
  return { v: 2, phase: { status: "idle", kicks: 0 } }
}

export function isGoalRecord(value: unknown): value is GoalRecord {
  return !!value && typeof value === "object" && (value as { v?: unknown }).v === 2 && typeof (value as { phase?: unknown }).phase === "object"
}

/** Носитель записи цели (AgentChat и его метаданные). */
export interface GoalHolder { goal?: GoalRecord }

/** Запись цели чата (пустая idle-запись, если цели ещё нет). Чтение мигрирует формат на границе хранения. */
export function goalOf(holder: GoalHolder | null | undefined): GoalRecord {
  const value = holder?.goal
  return isGoalRecord(value) ? value : emptyGoalRecord()
}

/** Есть ли у чата значимое состояние цели (иначе запись не создаётся). */
function hasGoalState(record: GoalRecord): boolean {
  return !!record.spec || !!record.decision || !!record.resolution || !!record.lastClaim || record.phase.status !== "idle" || record.phase.kicks > 0
}

/** Записать цель в чат; пустую idle-запись без данных не создаём. */
export function setGoal(holder: GoalHolder, record: GoalRecord): void {
  if (holder.goal === undefined && !hasGoalState(record)) return
  holder.goal = record
}

/* ------------------------------------------------------------------------- *
 * Владение частями записи (ChatRepository).
 *
 * «Продолженческая» часть (phase, resolution) принадлежит пользователю и
 * планировщику; «ходовая» (spec, decision, lastClaim) — ходу. Прежде это были
 * разные поля чата (CONTINUATION_FIELDS); теперь — разные части одной записи.
 * ------------------------------------------------------------------------- */

/**
 * Коммит хода поверх свежего состояния диска.
 *  - "live": ход законно пишет фазу (finishRun, пинок, стоп); решение
 *    пользователя (resolution) берётся с диска;
 *  - "disk": фаза и решение пользователя — с диска (их пишут пользователь и
 *    планировщик), ходовая часть — из хода.
 */
export function mergeGoalForCommit(turn: GoalRecord | undefined, disk: GoalRecord | undefined, source: "disk" | "live"): GoalRecord | undefined {
  if (!turn && !disk) return undefined
  const base = turn ?? emptyGoalRecord()
  const merged: GoalRecord = source === "live"
    ? { ...base, resolution: disk?.resolution }
    : { ...base, phase: disk ? structuredClone(disk.phase) : { ...IDLE_PHASE }, resolution: disk?.resolution }
  if (merged.resolution === undefined) delete merged.resolution
  return hasGoalState(merged) || turn || disk ? merged : undefined
}

/** Владелец "continuation": переносит в целевой чат только продолженческую часть. */
export function withContinuationPart(target: GoalRecord | undefined, source: GoalRecord | undefined): GoalRecord | undefined {
  if (!source) {
    if (!target) return undefined
    const { resolution, ...rest } = target
    void resolution
    return { ...rest, phase: { ...IDLE_PHASE } }
  }
  const next: GoalRecord = { ...(target ?? emptyGoalRecord()), phase: structuredClone(source.phase), resolution: source.resolution ? { ...source.resolution } : undefined }
  if (next.resolution === undefined) delete next.resolution
  return next
}

/** Входы claim-ключа запуска (ТЗ V39-07): у idle/done серии нет. */
export function claimInputsOf(record: GoalRecord): { continuation?: { nextAt?: number; failures?: number }; persistKicks: number } {
  const phase = record.phase
  const active = phase.status !== "idle" && phase.status !== "done"
  return { continuation: active ? { nextAt: phase.nextAt ?? 0, failures: phase.failures ?? 0 } : undefined, persistKicks: phase.kicks }
}
