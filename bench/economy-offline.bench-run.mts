import { describe, expect, it } from "vitest"
import { runEconomyBench } from "../scripts/bench-c22-ab.mts"

/**
 * ТЗ V39-08: офлайн-бенч экономии. Красное обязательное условие → провал
 * прогона (ненулевой код процесса), отчёт сохраняется и при провале.
 * Числа — оценки (estimated), не счёт провайдера.
 */
describe("bench:economy (offline, estimated)", () => {
  it("все обязательные офлайн-условия пройдены, срезы изолированы", async () => {
    const result = await runEconomyBench({ reportDir: process.env.MCP_HUB_BENCH_REPORT_DIR })
    expect(result.failures).toEqual([])
    expect(result.manifest.A).not.toContain("delta-read")
    expect(result.manifest.C).toContain("delta-read")
  })
})
