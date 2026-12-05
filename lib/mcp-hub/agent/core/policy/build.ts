/**
 * ARCH6 §4.2: TurnPolicy — неизменяемая политика хода, строится ОДИН раз
 * (INIT хода агента, создание сессии воркера, предпросмотр запроса UI).
 *
 * Правило «Q и E — один код» (§4.3): оси не знают друг о друге.
 *   context    → только ContextSpec;
 *   completion → только CompletionSpec;
 *   access     → только AccessSpec (+ подсказка плана в PromptSpec).
 * Единственное перекрёстное поле — отказ Phase Checkpoint (инструмент
 * экономии, недоступный в плане): его порядок проверок зафиксирован здесь.
 */
import { CONTEXT_TABLE, GOAL_LIMITS, PHASE_CHECKPOINT_DENIALS, type ContextRow, type GoalLimits, type WorkerContextRow } from "./table"
import type { ContextMode, ModeSelection } from "./mode"
import type { ExperimentFlags, PromptSettings, SettingsSnapshot } from "./settings-snapshot"

/** X13–X16: флаги автоматических методик сборки контекста (agent/context-methods.ts). */
export interface ContextMethodFlags {
  readonly relevanceRetrieval?: boolean
  readonly cheapModelSummary?: boolean
  readonly mergeRepeatReads?: boolean
  readonly truncateExpand?: boolean
}

/** Контекстная ось с наложенными методиками и настройками индекса. */
export interface ContextSpec extends ContextRow, ContextMethodFlags {
  /** Delta-Read повторных чтений (E-02): методика delta-read при нормализации поступления. */
  readonly deltaRead: boolean
  /** Large-File Skeleton Guard (индекс включён и задан порог строк). */
  readonly skeletonGuard: boolean
  /**
   * ARCH7 7.1: скелеты компакции берутся из того же провайдера, что и
   * Skeleton Guard (кодовый индекс), всегда при включённом индексе — бывшая
   * методика ast-skeleton слита в провайдер.
   */
  readonly indexSkeletons: boolean
}

export interface CompletionSpec {
  /** Цель добивается автопродолжениями между ходами (Persist). */
  readonly continueAcrossTurns: boolean
  /** Ход выдаёт план вместо правок: отчёт-план, исход «plan-ready», режим плана снимается после хода. */
  readonly planTurn: boolean
  /** Лимиты машины цели (одинаковы во всех режимах; см. GOAL_LIMITS). */
  readonly limits: GoalLimits
}

export interface AccessSpec {
  /** Только инструменты чтения (схемы, вызовы, батчи записи). */
  readonly readOnly: boolean
  /** null — Phase Checkpoint доступен; иначе причина отказа (порядок проверок B-05). */
  readonly phaseCheckpointDenial: string | null
}

export interface PromptSpec extends PromptSettings {
  /** Системная подсказка режима плана (вместо подсказок «нет пишущих/shell-инструментов»). */
  readonly planPrompt: boolean
  /** Подсказка-изолятор delegate_explore (методика explore-scout). */
  readonly exploreScoutHint: boolean
}

export interface TurnPolicy {
  readonly mode: ModeSelection
  readonly context: ContextSpec
  readonly completion: CompletionSpec
  readonly access: AccessSpec
  readonly prompt: PromptSpec
}

type IndexSettings = { enabled: boolean; skeletonReadThresholdLines: number }

function contextSpecOf(mode: ContextMode, experiments: Pick<ExperimentFlags, "deltaRead" | "phaseCheckpoint" | "maskBatches"> & Partial<Pick<ExperimentFlags, "relevanceRetrieval" | "cheapModelSummary" | "mergeRepeatReads" | "truncateExpand">>, codeIndex: IndexSettings): ContextSpec {
  const row = CONTEXT_TABLE[mode]
  return Object.freeze({
    ...row,
    deltaRead: experiments.deltaRead,
    skeletonGuard: codeIndex.enabled && codeIndex.skeletonReadThresholdLines > 0,
    indexSkeletons: codeIndex.enabled,
    phaseCheckpoint: row.phaseCheckpoint && experiments.phaseCheckpoint,
    // ARCH7 7.6 (X1): пачки маскирования — под методикой mask-batches.
    clearAtLeast: experiments.maskBatches ? row.clearAtLeast : 0,
    // X13–X16: автоматические методики сборки контекста (agent/context-methods.ts).
    relevanceRetrieval: experiments.relevanceRetrieval === true,
    cheapModelSummary: experiments.cheapModelSummary === true,
    mergeRepeatReads: experiments.mergeRepeatReads === true,
    truncateExpand: experiments.truncateExpand === true,
  })
}

export function completionSpecOf(mode: ModeSelection): CompletionSpec {
  return Object.freeze({ continueAcrossTurns: mode.completion === "persist", planTurn: mode.access === "plan", limits: GOAL_LIMITS })
}

export function accessSpecOf(mode: ModeSelection, experiments: Pick<ExperimentFlags, "phaseCheckpoint">): AccessSpec {
  const readOnly = mode.access === "plan"
  const phaseCheckpointDenial = !experiments.phaseCheckpoint ? PHASE_CHECKPOINT_DENIALS.experimentOff
    : !CONTEXT_TABLE[mode.context].phaseCheckpoint ? PHASE_CHECKPOINT_DENIALS.needsEconomy
      : readOnly ? PHASE_CHECKPOINT_DENIALS.planTurn
        : null
  return Object.freeze({ readOnly, phaseCheckpointDenial })
}

/**
 * Доступ роли subagent: сессионные инструменты агента (Phase Checkpoint) у
 * воркера отсутствуют — отказ с той же причиной, что вне экономии (прежнее
 * поведение видимости воркера: tokenEconomy=false, planMode=false).
 */
export function workerAccessSpecOf(experiments: Pick<ExperimentFlags, "phaseCheckpoint">): AccessSpec {
  return accessSpecOf(Object.freeze({ context: "quality", completion: "single", access: "normal" } as const), experiments)
}

function promptSpecOf(mode: ModeSelection, snapshot: Pick<SettingsSnapshot, "prompt" | "experiments">): PromptSpec {
  return Object.freeze({ ...snapshot.prompt, planPrompt: mode.access === "plan", exploreScoutHint: snapshot.experiments.exploreScout })
}

/** Контекстная ось роли subagent: строка режима (кривая) + профиль worker таблицы (капы, окно, заметка, выжимка). */
export interface WorkerContextSpec extends ContextSpec {
  readonly worker: WorkerContextRow
}

/** Политика роли subagent (ARCH7 7.3): контекст — с профилем worker, доступ — workerAccessSpecOf. */
export interface WorkerTurnPolicy extends TurnPolicy {
  readonly context: WorkerContextSpec
}

/**
 * Политика воркера строится тем же buildPolicy; отличия роли — только поля
 * профиля CONTEXT_TABLE.worker (капы поступления, окно, заметка, выжимка) и
 * доступ без сессионных инструментов агента.
 */
export function buildWorkerPolicy(mode: ModeSelection, snapshot: Pick<SettingsSnapshot, "experiments" | "codeIndex" | "prompt">): WorkerTurnPolicy {
  const base = buildPolicy(mode, snapshot)
  const worker = CONTEXT_TABLE.worker
  return Object.freeze({
    ...base,
    context: Object.freeze({ ...base.context, arrivalCaps: worker.arrivalCaps, worker }),
    access: workerAccessSpecOf(snapshot.experiments),
  })
}

/** ЕДИНСТВЕННОЕ построение политики из режима и снимка настроек. */
export function buildPolicy(mode: ModeSelection, snapshot: Pick<SettingsSnapshot, "experiments" | "codeIndex" | "prompt">): TurnPolicy {
  return Object.freeze({
    mode,
    context: contextSpecOf(mode.context, snapshot.experiments, snapshot.codeIndex),
    completion: completionSpecOf(mode),
    access: accessSpecOf(mode, snapshot.experiments),
    prompt: promptSpecOf(mode, snapshot),
  })
}
