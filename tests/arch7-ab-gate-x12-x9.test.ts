/**
 * Регрессия dahl 2026-12-05 (очередь ab-dahl, X12 и X9-phase-checkpoint):
 *  1. X12: стенд ждал контекст economy только при MCP_BENCH_MODE="E", а конфиги
 *     X12 задают "quality"/"economy" (клиент hub-agent.mjs: tokenEconomy =
 *     MODE !== "quality") → рука B ложно config-invalid (Д16) после 2 прогонов.
 *  2. X9: health-gate (--smoke, 1 задача без long) падал на Д6 «≥ 6 long» →
 *     gate не проходил никогда; в основном прогоне правило должно остаться.
 */
import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import path from "node:path"
import { expectedContextMode, scopeTaskCountCheck } from "../scripts/arch7-ab-lib.mjs"
import { taskDefinitions } from "../bench/fixtures.mjs"

const root = path.resolve(__dirname, "..")
const readJson = (rel: string) => JSON.parse(readFileSync(path.join(root, rel), "utf8"))
type Task = { id: string; group: string }
const tasksById = (ids: string[]) => ids.map(id => (taskDefinitions as Task[]).find(t => t.id === id)!)

describe("Д16 X12: ожидаемый контекст руки = правило клиента hub-agent.mjs", () => {
  it("quality → quality, economy/иное → economy, нет режима → null", () => {
    expect(expectedContextMode("quality")).toBe("quality")
    expect(expectedContextMode("economy")).toBe("economy")
    expect(expectedContextMode("E")).toBe("economy")
    expect(expectedContextMode(null)).toBeNull()
    expect(expectedContextMode(undefined)).toBeNull()
  })
  it("совпадает с клиентом: tokenEconomy = MODE !== 'quality'", () => {
    const src = readFileSync(path.join(root, "bench/hub-agent.mjs"), "utf8")
    expect(src).toMatch(/tokenEconomy:\s*process\.env\.MCP_BENCH_MODE\s*!==\s*'quality'/)
    for (const mode of ["quality", "economy", "E", "Q"]) {
      const tokenEconomy = mode !== "quality"
      expect(expectedContextMode(mode)).toBe(tokenEconomy ? "economy" : "quality")
    }
  })
  for (const cfg of ["X12.json", "X12.sandbase.json", "X12.dahl.json"]) {
    it(`конфиг ${cfg}: A ждёт quality, B ждёт economy (руки различаются)`, () => {
      const c = readJson(`bench/arch7-ab.config.${cfg}`)
      expect(expectedContextMode(c.arms.A.env.MCP_BENCH_MODE)).toBe("quality")
      expect(expectedContextMode(c.arms.B.env.MCP_BENCH_MODE)).toBe("economy")
    })
  }
})

describe("Д6 X9: health-gate (--smoke) не падает, основной прогон — падает", () => {
  const smokeSet = tasksById(["context-cache"])
  it("smoke без long → предупреждение, не ошибка", () => {
    expect(scopeTaskCountCheck("X9", smokeSet, { smoke: true })?.level).toBe("warn")
  })
  it("основной прогон без 6 long → ошибка", () => {
    expect(scopeTaskCountCheck("X9", smokeSet, {})?.level).toBe("error")
    expect(scopeTaskCountCheck("X9", tasksById(["long-1", "long-2", "long-3", "long-4", "short-1"]), {})?.level).toBe("error")
  })
  it("recompute → предупреждение; не-X9 → без проверки", () => {
    expect(scopeTaskCountCheck("X9", smokeSet, { recompute: true })?.level).toBe("warn")
    expect(scopeTaskCountCheck("X12", smokeSet, {})).toBeNull()
  })
  it("основной набор X9-* (EXPERIMENT_TASK_SETS) содержит ≥ 6 long", () => {
    const src = readFileSync(path.join(root, "scripts/arch7-live-ab.mjs"), "utf8")
    for (const key of ["X9-explore-scout", "X9-phase-checkpoint"]) {
      const m = src.match(new RegExp(`"${key}":\\s*\\[([^\\]]*)\\]`))
      expect(m, key).toBeTruthy()
      const ids = [...m![1].matchAll(/"([^"]+)"/g)].map(x => x[1])
      const tasks = tasksById(ids)
      expect(tasks.every(Boolean)).toBe(true)
      expect(scopeTaskCountCheck("X9", tasks, {})).toBeNull()
    }
  })
  it("конфиги X9-phase-checkpoint не переопределяют набор задач", () => {
    for (const cfg of ["json", "sandbase.json", "dahl.json"]) {
      const c = readJson(`bench/arch7-ab.config.X9-phase-checkpoint.${cfg}`)
      expect(c.tasks, cfg).toBeUndefined()
    }
  })
})
