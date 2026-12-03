/**
 * ARCH7 этап 7.1 (§3.1): удаление полей абляции ТЗ(12) этапа F и мёртвых
 * полей сводки с миграцией сохранённых профилей.
 *
 * Заменяет tests/economy-ablation-flags.test.ts: флаги smallArrivalCaps /
 * existingEconomy / economyThreshold удалены (по умолчанию true — поведение
 * режимов не меняется), поэтому проверяется: (1) эквивалентность умолчаниям,
 * (2) миграция файла настроек, (3) сохранение единственного поля с эффектом
 * (costMode=true → thresholdMode='manual').
 */
import { describe, expect, it } from "vitest"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { migrateStoredTokenEconomy } from "@/lib/mcp-hub/defaults/token-economy-migration"
import { arrivalCap, ContextPolicy } from "@/lib/mcp-hub/agent/context-policy"
import type { BudgetSnapshot } from "@/lib/mcp-hub/agent/context-budget"

const snapshot = (inputLimit: number, estimatedInput = 1000): BudgetSnapshot => ({
  W: inputLimit, Omax: 0, Oneed: 0, epsilon: 0, inputLimit, estimatedInput, growth: 0, deficit: 0, free: inputLimit - estimatedInput,
  maxOutputTokens: 0, byteDeficit: 0, imageViolations: [], fits: true,
})
const capabilities: Parameters<typeof ContextPolicy>[1] = {}
const policy = (mode: "economy" | "quality") => ContextPolicy(snapshot(1_000_000), capabilities, mode)

const LEGACY = { revision: 7, rules: true, summary: false, costMode: false, summaryOutputTokens: 1000, maxInputTokens: 20000, maxOutputTokens: 3000, smallArrivalCaps: false, existingEconomy: false, economyThreshold: false, maxRequests: 4, timeoutSeconds: 120 }

describe("ARCH7 7.1: профиль экономии без полей абляции", () => {
  it("умолчания и резолвер не содержат удалённых полей", () => {
    for (const key of ["costMode", "summaryOutputTokens", "maxInputTokens", "maxOutputTokens", "smallArrivalCaps", "existingEconomy", "economyThreshold"]) {
      expect(key in resolveTokenEconomy()).toBe(false)
      expect(key in resolveTokenEconomy(LEGACY)).toBe(false)
    }
  })

  it("сохранённые значения прочих полей переживают миграцию", () => {
    const resolved = resolveTokenEconomy(LEGACY)
    expect(resolved).toMatchObject({ revision: 7, maxRequests: 4, timeoutSeconds: 120, summary: false })
  })

  it("migrateStoredTokenEconomy: убирает поля, чистый профиль не трогает", () => {
    const migrated = migrateStoredTokenEconomy(LEGACY)
    expect(migrated).not.toBeNull()
    for (const key of ["costMode", "summaryOutputTokens", "maxInputTokens", "maxOutputTokens", "smallArrivalCaps", "existingEconomy", "economyThreshold"]) expect(key in (migrated ?? {})).toBe(false)
    expect(migrated).toMatchObject({ revision: 7, maxRequests: 4 })
    expect(migrateStoredTokenEconomy(resolveTokenEconomy())).toBeNull()
    expect(migrateStoredTokenEconomy(null)).toBeNull()
  })

  it("costMode=true без thresholdMode → ручной порог (как читала ревизия 4)", () => {
    expect(migrateStoredTokenEconomy({ revision: 4, costMode: true })).toMatchObject({ thresholdMode: "manual" })
    expect(resolveTokenEconomy({ revision: 4, costMode: true }).thresholdMode).toBe("manual")
    // Явный выбор пользователя важнее легаси-поля.
    expect(resolveTokenEconomy({ revision: 4, costMode: true, thresholdMode: "auto" }).thresholdMode).toBe("auto")
    expect(resolveTokenEconomy({ revision: 4, costMode: false }).thresholdMode).toBe("auto")
  })

  it("бывшие «выключенные» флаги абляции не меняют капы и порог (поведение = умолчание true)", () => {
    const p = policy("economy")
    // Капы economy (ТЗ-3 B9): file 18000, command 4500 — независимо от сохранённого smallArrivalCaps.
    expect(arrivalCap(p, "file", "economy", resolveTokenEconomy(LEGACY))).toBe(Math.min(p.C, 18_000))
    expect(arrivalCap(p, "command", "economy", resolveTokenEconomy(LEGACY))).toBe(Math.min(p.C, 4_500))
    expect(ContextPolicy(snapshot(1_000_000), capabilities, "economy", { settings: resolveTokenEconomy(LEGACY) }).T).toBe(p.T)
  })

  it("E и Q различаются: порог сжатия T в economy ниже", () => {
    expect(policy("economy").T).toBeLessThan(policy("quality").T)
  })
})
