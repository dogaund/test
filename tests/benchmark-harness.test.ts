import { afterEach, describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { report } from "../bench/report.mjs"
import { tmpdir } from "node:os"
import path from "node:path"
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function measuredRuns() {
  return ["context-cache", "context-diagnostics", "context-revisions"].flatMap(task =>
    ["baseline", "quality", "economy"].map(agent => ({
      runId: `${task}-${agent}`, stage: "final", agent, task, group: "context", configuration: "one", repetition: 0,
      revision: agent === "baseline" ? "before" : "after", dry: false, success: true,
      iterations: 60, filesTouched: 30, weighted_input_cost: agent === "baseline" ? 10 : agent === "quality" ? 7 : 5,
      cache_hit_ratio: .9, overflow_errors: 0, physical_fail: 0, rereads: agent === "baseline" ? 10 : 4,
      cost: 1, inputTokens: 100, cacheReadInputTokens: 90, versions: {},
    })))
}
async function billedReport(runs: ReturnType<typeof measuredRuns>, billed?: Record<string, number>) {
  const directory = mkdtempSync(path.join(tmpdir(), "bench-billing-test-")); directories.push(directory)
  writeFileSync(path.join(directory, "runs.json"), JSON.stringify(runs))
  if (billed) writeFileSync(path.join(directory, "billing.json"), JSON.stringify(billed))
  return report(directory, billed ? path.join(directory, "billing.json") : undefined)
}
describe("complete billing acceptance", () => {
  it("does not certify context savings without billing", async () => {
    const result = await billedReport(measuredRuns())
    expect(result.billingVerified).toBe(false)
    expect(result.acceptance).toMatchObject({ status: "blocked" })
  })
  it("requires reconciliation for every run, not just one matching invoice", async () => {
    const runs = measuredRuns()
    const result = await billedReport(runs, { [runs[0].runId]: 1 })
    expect(result.billingVerified).toBe(false)
    expect(result.acceptance).toMatchObject({ status: "blocked" })
  })
  it("rejects mismatched bills", async () => {
    const runs = measuredRuns()
    const result = await billedReport(runs, Object.fromEntries(runs.map(run => [run.runId, 2])))
    expect(result.billingVerified).toBe(false)
    expect(result.acceptance).toMatchObject({ status: "blocked" })
  })
  it("rejects reused run IDs even when their bill matches", async () => {
    const runs = measuredRuns().map(run => ({ ...run, runId: "duplicate" }))
    const result = await billedReport(runs, { duplicate: 1 })
    expect(result.billingVerified).toBe(false)
    expect(result.acceptance).toMatchObject({ status: "blocked" })
  })
  it("accepts fully reconciled measured runs", async () => {
    const runs = measuredRuns()
    const result = await billedReport(runs, Object.fromEntries(runs.map(run => [run.runId, 1])))
    expect(result.billingVerified).toBe(true)
    expect(result.acceptance).toMatchObject({ status: "passed" })
  })
  it("does not mark dry runs as billing-verified", async () => {
    const runs = measuredRuns().map(run => ({ ...run, dry: true }))
    const result = await billedReport(runs, Object.fromEntries(runs.map(run => [run.runId, 1])))
    expect(result.billingVerified).toBe(false)
    expect(result.acceptance).toMatchObject({ status: "blocked" })
  })
})
describe("standalone benchmark harness", () => {
  it("collects dry metrics and renders explicitly non-measured reports", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "bench-report-test-")); directories.push(directory)
    execFileSync(process.execPath, [path.resolve("bench/run.mjs"), "--dry", "--task", "short-1", "--output", directory], { encoding: "utf8", timeout: 20_000 })
    const runs = JSON.parse(readFileSync(path.join(directory, "runs.json"), "utf8"))
    const report = JSON.parse(readFileSync(path.join(directory, "report.json"), "utf8"))
    expect(runs).toHaveLength(2)
    expect(runs.every((run: { dry: boolean; success: boolean; fixtureCommit: string }) => run.dry && run.success && /^[a-f0-9]{40}$/.test(run.fixtureCommit))).toBe(true)
    expect(report.measured).toBe(false)
    expect(report.billingVerified).toBe(false)
    expect(readFileSync(path.join(directory, "report.md"), "utf8")).toContain("СУХОЙ ПРОГОН")
  }, 25_000)
})
