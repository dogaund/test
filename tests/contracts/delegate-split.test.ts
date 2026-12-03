/**
 * ARCH7 §8.2, этап 7.8 (Р): разбор делегирования не меняет контракт классов.
 *
 * DelegateService и PoolRotator разделены на части (delegate/service-*.ts,
 * delegate/rotation-*.ts): методы стали функциями «(svc | rotator, …)», а у класса
 * остались обёртки публичных методов. Тест фиксирует, что публичная поверхность
 * обоих классов прежняя (как в s6b), что методы, которые тесты подменяют на
 * экземпляре (vi.spyOn / присваивание), по-прежнему есть на прототипе, и что
 * части импортируют класс только как тип (нет рёбер импорта значений назад).
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { DelegateService } from "@/lib/mcp-hub/delegate/service"
import { PoolRotator } from "@/lib/mcp-hub/delegate/rotation"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const DELEGATE = path.join(ROOT, "lib", "mcp-hub", "delegate")

/** Публичные методы DelegateService в s6b (до разделения). */
const SERVICE_PUBLIC = [
    "acquireAgentEndpoint", "agentModelVision", "agentPoolDisabledMessage", "callDelegate", "cancelTask",
    "deleteProvider", "discoverModelsFromDraft", "discoverProviderLimits", "discoverProviderModels",
    "dispose", "ensureTasksLoaded", "explainAgentAcquire", "flushStatesForTest", "getBenchRunner",
    "getConfig", "getDelegateStats", "getEndpointCatalog", "getLowMemoryRefusals", "getPersistence",
    "getRotatorForTest", "getTask", "getTaskStatus", "hardResetLimits", "hasEnabledPool", "initialLimitProbe",
    "listAgentModels", "listPools", "listPoolsPublic", "listProvidersPublic", "listTasks",
    "modelSpeedTimeline", "noteToolsUnsupported", "notifyConfigChanged", "prepareStateBackup",
    "previewAgentModel", "probeProvider", "reloadStateFromDb", "renameProvider", "resetLimitsBySource",
    "rollbackTask", "rollbackTaskEdits", "runActiveProbesForTest", "runMaintenanceForTest",
    "summaryContextWindow", "unblockProvider", "updatePool", "upsertProvider", "workerPoolEconomics",
]
/** Приватные методы, которые тесты подменяют или зовут на экземпляре. */
const SERVICE_INSTANCE_HOOKS = ["schedule", "scheduleSoon", "acquireRpm"]
/** Публичные методы PoolRotator в s6b (до разделения). */
const ROTATOR_PUBLIC = [
    "activeStateKeys", "applyRateLimitHeaders", "archivedBadge", "backgroundSpendAllowed", "badgeAxesFor",
    "badgeFor", "clearHoldsByLiveProbe", "dropProvider", "earliestAvailability", "effectiveMaxOut",
    "effectiveMaxOutFor", "exportBadges", "forgetStaleLimits", "hasDirty", "hasFitting", "hasFittingBudget",
    "hasUsable", "importBadges", "isBenching", "isPairHeld", "learnedTpsFor", "migrateLegacyQuotaLimits",
    "nextRequestDelay", "noteRequestEnd", "noteRequestStart", "noteUsage", "pacedUntil", "profileSnapshot",
    "providerLastActivityAt", "providerRanking", "prune", "publicStatsForProvider", "quotaResumeAt",
    "recordFailure", "recordSuccess", "remainingTokenBudget", "reserveTokens", "resetLearnedLimits",
    "resetLimitsBySource", "resetLocalBlocks", "restore", "restoreDirty", "restoreDirtyProfiles",
    "restoreProfiles", "seedDeclaredFor", "select", "setBadge", "setBadgeSink", "setBenching",
    "setProbeResult", "setQuotaConfigResolver", "snapshot", "staleEndpoints", "takeDirtyProfileRows",
    "takeDirtyRows", "takeLimitObservations", "usabilityOf", "whyLastPick",
]

function protoMethods(proto: object): Set<string> {
  return new Set(Object.getOwnPropertyNames(proto).filter(n => n !== "constructor"))
}

describe("ARCH7 7.8: разделение DelegateService / PoolRotator", () => {
  it("публичная поверхность DelegateService прежняя", () => {
    const own = protoMethods(DelegateService.prototype)
    for (const name of [...SERVICE_PUBLIC, ...SERVICE_INSTANCE_HOOKS]) expect(own.has(name), name).toBe(true)
  })

  it("публичная поверхность PoolRotator прежняя", () => {
    const own = protoMethods(PoolRotator.prototype)
    for (const name of ROTATOR_PUBLIC) expect(own.has(name), name).toBe(true)
  })

  it("части импортируют класс только как тип", () => {
    const parts = fs.readdirSync(DELEGATE).filter(f => /^(service|rotation)-[a-z]+\.ts$/.test(f))
    expect(parts.length).toBeGreaterThanOrEqual(12)
    for (const file of parts) {
      const text = fs.readFileSync(path.join(DELEGATE, file), "utf8")
      for (const m of text.matchAll(/^import\s+(type\s+)?[^\n]*from\s+"\.\/(service|rotation)"/gm)) {
        expect(m[1], `${file}: импорт ./${m[2]} должен быть import type`).toBeTruthy()
      }
    }
  })

  it("бюджеты строк 7.8: service.ts ≤ 2500, rotation.ts ≤ 2000", () => {
    const lines = (f: string) => fs.readFileSync(path.join(DELEGATE, f), "utf8").split("\n").length
    expect(lines("service.ts")).toBeLessThanOrEqual(2500)
    expect(lines("rotation.ts")).toBeLessThanOrEqual(2000)
  })
})
