/**
 * ARCH6 §4.4 / ARCH7 7.6b: свёртка настроек экономии в пресет.
 *
 * Пресет задаёт стадии сжатия (rules, summary, compactionEngine), пользователь
 * правит не больше 6 тонких ручек. Миграция сохранённых settings.json — без
 * потери значений: профиль без пресета получает пресет, выведенный из его
 * стадий (или custom), прочие поля (в том числе не читаемые рантаймом
 * deduplicate/collapseErrors/shortenResults/minGainPercent) сохраняются как были.
 * Роуты UI — через policy/settings-view (economySettingsView, applyEconomyPatch).
 */
import { describe, expect, it } from "vitest"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { ECONOMY_KNOBS, ECONOMY_PRESETS, presetOfStages } from "@/lib/mcp-hub/defaults/economy-presets"
import { applyEconomyPatch, economyProfileOf, economySettingsView, EconomyPatchError } from "@/lib/mcp-hub/agent/core/policy/settings-view"

const stagesOf = (p: { rules: boolean; summary: boolean; compactionEngine?: string }) => ({ rules: p.rules, summary: p.summary, compactionEngine: p.compactionEngine })

describe("пресеты стадий", () => {
  it("умолчание — standard, его стадии = прежние значения по умолчанию", () => {
    expect(resolveTokenEconomy().preset).toBe("standard")
    expect(stagesOf(resolveTokenEconomy())).toEqual(ECONOMY_PRESETS.standard.stages)
  })

  it("тонких ручек не больше шести (ARCH6 §4.4)", () => {
    expect(ECONOMY_KNOBS.length).toBeLessThanOrEqual(6)
    expect(economySettingsView().knobs.map(knob => knob.key)).toEqual([...ECONOMY_KNOBS])
  })

  it("каждая комбинация стадий: совпала с пресетом — пресет, иначе custom", () => {
    for (const rules of [true, false]) for (const summary of [true, false]) for (const compactionEngine of ["provider", "local"] as const) {
      const id = presetOfStages({ rules, summary, compactionEngine })
      if (id !== "custom") expect(ECONOMY_PRESETS[id].stages).toEqual({ rules, summary, compactionEngine })
    }
    expect(presetOfStages({ rules: false, summary: true, compactionEngine: "provider" })).toBe("custom")
  })
})

describe("миграция settings.json без потери значений", () => {
  const LEGACY = [
    { revision: 4, rules: true, summary: false, compactionEngine: "local" as const, keepExchanges: 3, maxRequests: 5 },
    { revision: 4, rules: true, summary: true, compactionEngine: "local" as const, timeoutSeconds: 90, cache: false },
    { revision: 4, rules: true, summary: false, compactionEngine: "provider" as const, resultTokens: 2000 },
    { revision: 4, rules: false, summary: false, compactionEngine: "local" as const, defaultEnabled: true },
    { revision: 4, rules: false, summary: true, compactionEngine: "provider" as const, thresholdMode: "manual" as const, triggerPercent: 70, targetPercent: 40 },
    { revision: 9, rules: true, summary: true, compactionEngine: "provider" as const, collapseErrors: true, shortenResults: true, minGainPercent: 20, deduplicate: false },
  ]

  it.each(LEGACY)("профиль без пресета: стадии и прочие поля сохраняются, пресет выведен (%o)", (stored: (typeof LEGACY)[number]) => {
    const resolved = resolveTokenEconomy(stored)
    for (const [key, value] of Object.entries(stored)) expect(resolved[key as keyof typeof resolved]).toEqual(value)
    expect(resolved.preset).toBe(presetOfStages({ rules: stored.rules, summary: stored.summary, compactionEngine: stored.compactionEngine }))
    // Повторное чтение записанного профиля — тождество (миграция идемпотентна).
    expect(resolveTokenEconomy(resolved)).toEqual(resolved)
  })

  it("custom сохраняет свои стадии; сохранённый пресет задаёт стадии сам", () => {
    expect(resolveTokenEconomy({ revision: 4, rules: false, summary: true, compactionEngine: "provider" }).preset).toBe("custom")
    expect(stagesOf(resolveTokenEconomy({ revision: 4, preset: "custom", rules: false, summary: true, compactionEngine: "provider" }))).toEqual({ rules: false, summary: true, compactionEngine: "provider" })
    expect(stagesOf(resolveTokenEconomy({ revision: 4, preset: "provider", rules: false, summary: true, compactionEngine: "local" }))).toEqual(ECONOMY_PRESETS.provider.stages)
    // Значение вне типа (ручная правка settings.json) — как профиль без пресета.
    expect(resolveTokenEconomy(JSON.parse('{"revision":4,"preset":"bogus","rules":true,"summary":true,"compactionEngine":"local"}')).preset).toBe("summary")
  })

  it("economyProfileOf = резолвер (роут чата не зовёт resolveTokenEconomy сам)", () => {
    const stored = { revision: 4, rules: true, summary: true, compactionEngine: "local" as const }
    expect(economyProfileOf(stored)).toEqual(resolveTokenEconomy(stored))
  })
})

describe("applyEconomyPatch (PATCH /api/agent/token-economy)", () => {
  const stored = resolveTokenEconomy({ revision: 6, keepExchanges: 2 })

  it("выбор пресета задаёт стадии и поднимает ревизию", () => {
    const next = applyEconomyPatch(stored, { revision: 6, patch: { preset: "summary" } })
    expect(next).toMatchObject({ preset: "summary", revision: 7, keepExchanges: 2, ...ECONOMY_PRESETS.summary.stages })
  })

  it("ручная правка стадии — «своя настройка» (или пресет, если стадии с ним совпали)", () => {
    expect(applyEconomyPatch(stored, { revision: 6, patch: { compactionEngine: "provider", summary: true } })).toMatchObject({ preset: "custom", compactionEngine: "provider", summary: true })
    expect(applyEconomyPatch(stored, { revision: 6, patch: { compactionEngine: "provider" } }).preset).toBe("provider")
  })

  it("ручки — с проверкой типа и диапазона; порог «цель < запуск» при ручном режиме", () => {
    expect(applyEconomyPatch(stored, { revision: 6, patch: { keepExchanges: 4 } })).toMatchObject({ keepExchanges: 4, preset: "standard" })
    expect(() => applyEconomyPatch(stored, { revision: 6, patch: { triggerPercent: 150 } })).toThrow(/triggerPercent должно быть 0–100/)
    expect(() => applyEconomyPatch(stored, { revision: 6, patch: { keepExchanges: "4" } })).toThrow(/Неверный тип/)
    expect(() => applyEconomyPatch(stored, { revision: 6, patch: { thresholdMode: "manual", triggerPercent: 40, targetPercent: 60 } })).toThrow(/Цель должна быть меньше/)
  })

  it("отказы: другая вкладка — 409; неизвестный ключ/пресет и «пресет + стадии» — 400", () => {
    const status = (body: unknown) => { try { applyEconomyPatch(stored, body); return 200 } catch (error) { return error instanceof EconomyPatchError ? error.status : -1 } }
    expect(status({ revision: 5, patch: { preset: "off" } })).toBe(409)
    expect(status({ revision: 6, patch: { unknownKnob: 1 } })).toBe(400)
    expect(status({ revision: 6, patch: { preset: "turbo" } })).toBe(400)
    expect(status({ revision: 6, patch: { preset: "off", rules: true } })).toBe(400)
    expect(status("not an object")).toBe(400)
  })

  it("вид настроек: пресет, список пресетов с «своей настройкой» и ручки с диапазонами", () => {
    const view = economySettingsView({ revision: 4, rules: false, summary: true, compactionEngine: "provider", resultTokens: 900 })
    expect(view.preset).toBe("custom")
    expect(view.presets.map(item => item.id)).toEqual(["standard", "provider", "summary", "off", "custom"])
    expect(view.presets.find(item => item.id === "custom")?.stages).toEqual({ rules: false, summary: true, compactionEngine: "provider" })
    expect(view.knobs.find(knob => knob.key === "resultTokens")).toMatchObject({ value: 900, range: [0, Infinity] })
  })
})
