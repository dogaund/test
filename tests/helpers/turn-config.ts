/**
 * ARCH5 §3.2.1: замороженный TurnConfig для unit-тестов исполнителя
 * инструментов (ToolBatchContext.config). Строится ТЕМ ЖЕ buildTurnConfig,
 * что INIT хода, — из настроек изолированного hub-home и env экспериментов
 * на момент вызова (тест, включающий методику через MCP_HUB_EXPERIMENT,
 * должен сделать это ДО построения контекста).
 */
import { buildTurnConfig, type BuildTurnConfigRuntime, type TurnConfig } from "@/lib/mcp-hub/agent/core/turn-config"
import { readSettings } from "@/lib/mcp-hub/config"
import type { AgentChat, AgentProject } from "@/lib/mcp-hub/agent/types"
import { accessSpecOf, type AccessSpec, type TurnPolicy } from "@/lib/mcp-hub/agent/core/policy/build"
import { modeOf } from "@/lib/mcp-hub/agent/core/policy/mode"
import { livePolicy } from "@/lib/mcp-hub/agent/core/policy/live"
import { readExperimentFlags } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"

export function testTurnConfig(chat: AgentChat, project: AgentProject, runtime: Partial<BuildTurnConfigRuntime> = {}): TurnConfig {
  return buildTurnConfig(chat, project, readSettings(), {
    runId: "run-test",
    turnKind: "user",
    claimId: "claim-test",
    warmupCodeIndex: false,
    workerScoutAvailable: false,
    restrictToPublished: false,
    ...runtime,
  })
}

/** Флаги режима в тестах (прежняя форма planMode/tokenEconomy/persistMode). */
export interface TestModeFlags { plan?: boolean; economy?: boolean; persist?: boolean }

const testMode = (o: TestModeFlags) => modeOf(null, { access: o.plan ? "plan" : "normal", context: o.economy ? "economy" : "quality", completion: o.persist ? "persist" : "single" })

/** ARCH6 §4.2: ось доступа политики для тестов ToolCatalog (методики — по env на момент вызова). */
export function testAccess(o: TestModeFlags = {}): AccessSpec {
  return accessSpecOf(testMode(o), readExperimentFlags())
}

/** ARCH6 §4.2: политика хода для тестов (тот же buildPolicy, свежий снимок настроек). */
export function testPolicy(o: TestModeFlags = {}): TurnPolicy {
  return livePolicy(null, testMode(o))
}

/** Прежний тестовый контекст видимости {planMode, tokenEconomy, …} → {access, …}. */
export function visibilityOf<T extends { planMode?: boolean; tokenEconomy?: boolean }>(o: T): Omit<T, "planMode" | "tokenEconomy"> & { access: AccessSpec } {
  const { planMode, tokenEconomy, ...rest } = o
  return { ...rest, access: testAccess({ plan: planMode === true, economy: tokenEconomy === true }) }
}
