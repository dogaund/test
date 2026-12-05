/**
 * X18 «lazy-code-index» (редизайн 2026-12-05): рука A — X0-базис (схемы
 * инструментов кодового индекса в каждом запросе), рука B — базис +
 * lazy-code-index (схемы индекса за search_tools, группа code-index).
 * Механизм — tests/lazy-tools.test.ts и tests/contracts/core-tools.test.ts;
 * здесь — реестр стенда, конфиг klio и сводка по рукам.
 */
import fs from "node:fs"
import { describe, expect, it } from "vitest"
import { EXPERIMENTS, armTokenSummary } from "../scripts/arch7-ab-lib.mjs"

const CONFIG = "bench/arch7-ab.config.X18.klio.json"
const list = (env: Record<string, string>) => env.MCP_HUB_EXPERIMENT!.split(",").map(s => s.trim())

describe("X18: реестр и конфиг", () => {
  it("EXPERIMENTS: методика lazy-code-index, срабатывание lazy-code-index, без особой доставки руки", () => {
    const x18 = EXPERIMENTS.find(e => e.id === "X18")!
    expect(x18).toMatchObject({ methodology: "lazy-code-index", activation: { names: ["lazy-code-index"] }, rule: { kind: "pairedPercent", scope: "all" } })
    expect(x18).not.toHaveProperty("armDelivery")
    expect(x18).not.toHaveProperty("status")
  })

  it("конфиг: B = A + lazy-code-index, остальное одинаково; старый дизайн (MCP_BENCH_PERMISSIONS) убран", () => {
    const c = JSON.parse(fs.readFileSync(CONFIG, "utf8"))
    const a = c.arms.A.env, b = c.arms.B.env
    expect(list(a)).not.toContain("lazy-code-index")
    expect(list(b)).toEqual([...list(a), "lazy-code-index"])
    for (const env of [a, b]) {
      expect(env.MCP_HUB_EXPERIMENT_EXCLUSIVE).toBe("1")
      expect(env).not.toHaveProperty("MCP_BENCH_PERMISSIONS")
      expect(env).not.toHaveProperty("MCP_BENCH_PROMPT_NO_CODE_INDEX")
    }
    expect(c.arms.A.model).toBe(c.arms.B.model)
  })

  it("armTokenSummary: доля успеха и totalTokensPerSolvedTask по рукам", () => {
    const s = armTokenSummary([
      { arm: "A", success: true, failureClass: "ok", metrics: { inputTokens: 900, outputTokens: 100 } },
      { arm: "A", success: false, failureClass: "model", metrics: { inputTokens: 1900, outputTokens: 100 } },
      { arm: "B", success: true, failureClass: "ok", metrics: { inputTokens: 700, outputTokens: 100 } },
      { arm: "B", success: true, failureClass: "timeout", metrics: { inputTokens: 1, outputTokens: 1 } },
    ])
    expect(s.A).toMatchObject({ runs: 2, solved: 1, successRate: 0.5, totalTokensPerSolvedTask: 3000 })
    expect(s.B).toMatchObject({ runs: 1, solved: 1, successRate: 1, totalTokensPerSolvedTask: 800 })
  })
})
