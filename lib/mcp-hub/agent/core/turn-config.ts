import type { AgentChat, AgentProject, ConfirmMode, PoolMode } from "../types"
import type { LedgerLimits } from "./usage-ledger"
import type { UserSettings } from "../../types"
import { DEFAULT_AGENT_MAX_ITERATIONS, MARATHON_HINT_ITERATIONS, ROUTER_DIRECT_BUDGET_CALLS, ROUTER_DIRECT_BUDGET_TOKENS } from "../../defaults/agent-limits"
import { buildPolicy, type TurnPolicy } from "./policy/build"
import { modeOf } from "./policy/mode"
import { snapshotFromSettings, type SettingsSnapshot } from "./policy/settings-snapshot"

/**
 * ARCH5 §3.1 / §3.2.1 + ARCH6 §4: TurnConfig — ЗАМОРОЖЕННЫЙ конфиг хода.
 *
 * Строится РОВНО один раз (buildTurnConfig) на входе в ход (INIT) и
 * передаётся вниз как Readonly. Внутри ядра (core/**, кроме core/policy) нет
 * ни одного чтения настроек — гарды R8/R8+. Динамика хода (стоп, тумблер
 * продолжения, ответы confirm/ask_user/review) приходит ТОЛЬКО
 * типизированными событиями TurnInputEvent.
 *
 * Различия режимов — ТОЛЬКО в `policy` (ARCH6 §4.2): контекст (Q/E),
 * окончание (single/persist), доступ (normal/plan). Ядро читает поля
 * политики, а не режим (гард R16).
 */

/** Статическая часть плана доступа (ось 1); живой ToolAccessPlan строится от неё. */
export interface TurnToolAccessPlan {
  readonly poolMode: PoolMode
  readonly allowedServers: readonly string[]
  readonly requestExclusions: readonly string[]
  readonly restrictToPublished: boolean
  readonly workerScoutAvailable: boolean
}

/** ARCH6: общие замороженные параметры ролей = снимок настроек (core/policy/settings-snapshot). */
export type SharedRuntimeSettings = SettingsSnapshot

export interface TurnRuntimeSettings extends SharedRuntimeSettings {
  readonly maxIterations: number
  readonly turnTimeoutMs: number
  readonly marathonAt: number
  readonly routerReadFirewall: boolean
  readonly routerDirectTokens: number
  readonly routerDirectCalls: number
  /** Владелец явно задал недефолтный бюджет прямых чтений ROUTER. */
  readonly routerBudgetCustomized: boolean
}

export interface TurnConfig {
  readonly runId: string
  readonly chatId: string
  readonly projectId: string
  readonly projectDir: string
  readonly turnKind: "user" | "auto-continue" | "transient-retry" | "subagent"
  readonly claimId: string
  /** ARCH6 §4.2: ЕДИНСТВЕННОЕ место различия режимов (контекст / окончание / доступ). */
  readonly policy: TurnPolicy
  /** Роль исполнения: главный агент или дочерний воркер. */
  readonly role: "worker" | "router" | "supervisor" | "subagent"
  /** Ось 1: единый план доступа и подтверждений. */
  readonly toolAccessPlan: TurnToolAccessPlan
  readonly confirmMode: ConfirmMode
  /** Ось 4: жёсткие лимиты цели. */
  readonly limits: LedgerLimits
  /** Инъекции для детерминизма и тестов. */
  readonly warmupCodeIndex: boolean
  readonly runtime: TurnRuntimeSettings
}

const positiveInt = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback

export interface BuildTurnConfigRuntime {
  runId: string
  turnKind: TurnConfig["turnKind"]
  claimId: string
  warmupCodeIndex: boolean
  hubMaxIterations?: number | null
  workerScoutAvailable: boolean
  restrictToPublished: boolean
}

/** ЕДИНСТВЕННОЕ место чтения настроек хода (INIT). */
export function buildTurnConfig(chat: AgentChat, project: AgentProject, userSettings: UserSettings | undefined, runtime: BuildTurnConfigRuntime): TurnConfig {
  // ARCH6 §4.5: сбой чтения настроек → документированные дефолты (как у снимка роли).
  const settings: Partial<UserSettings> = userSettings ?? {}
  const ps = project.settings
  // S21, Д16: методики проекта (живой A/B) переопределяют env/пользователя
  // на уровне этого хода — приоритет «проект → env → пользователь».
  const shared = snapshotFromSettings(userSettings, undefined, ps?.experiments ? { list: ps.experiments.list, exclusive: ps.experiments.exclusive } : undefined)
  const directTokensSetting = settings.routerDirectBudgetTokens
  const directCallsSetting = settings.routerDirectBudgetCalls
  const marathonSetting = settings.marathonHintIterations ?? MARATHON_HINT_ITERATIONS
  return {
    runId: runtime.runId,
    chatId: chat.id,
    projectId: project.id,
    projectDir: project.dir,
    turnKind: runtime.turnKind,
    claimId: runtime.claimId,
    policy: buildPolicy(modeOf(chat), shared),
    role: runtime.turnKind === "subagent" ? "subagent" : ps.poolMode,
    toolAccessPlan: {
      poolMode: ps.poolMode,
      allowedServers: [...(ps.toolServers ?? [])],
      requestExclusions: [...(chat.requestExclusions ?? [])],
      restrictToPublished: runtime.restrictToPublished,
      workerScoutAvailable: runtime.workerScoutAvailable,
    },
    confirmMode: ps.confirmMode,
    limits: {
      inputTokens: typeof ps.turnInputBudget === "number" && ps.turnInputBudget > 0 ? ps.turnInputBudget : null,
      cost: typeof ps.goalCostLimit === "number" && ps.goalCostLimit > 0 ? ps.goalCostLimit : null,
    },
    warmupCodeIndex: runtime.warmupCodeIndex,
    runtime: {
      ...shared,
      maxIterations: ps.maxIterations ?? runtime.hubMaxIterations ?? DEFAULT_AGENT_MAX_ITERATIONS,
      turnTimeoutMs: (settings.agentTurnTimeoutMinutes ?? 15) * 60_000,
      marathonAt: typeof marathonSetting === "number" && Number.isFinite(marathonSetting) && marathonSetting >= 0 ? Math.floor(marathonSetting) : MARATHON_HINT_ITERATIONS,
      routerReadFirewall: settings.routerReadFirewall !== false,
      routerDirectTokens: positiveInt(directTokensSetting, ROUTER_DIRECT_BUDGET_TOKENS),
      routerDirectCalls: positiveInt(directCallsSetting, ROUTER_DIRECT_BUDGET_CALLS),
      routerBudgetCustomized: directTokensSetting !== undefined && directTokensSetting !== ROUTER_DIRECT_BUDGET_TOKENS
        || directCallsSetting !== undefined && directCallsSetting !== ROUTER_DIRECT_BUDGET_CALLS,
    },
  }
}
