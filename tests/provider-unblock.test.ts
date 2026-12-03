import { afterEach, describe, expect, it, vi } from "vitest"
import { setupHarness, type Harness } from "./helpers/harness"
import { PoolRotator } from "@/lib/mcp-hub/delegate/rotation"
import { ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import { DEFAULT_POOL_ID } from "@/lib/mcp-hub/delegate/providers-config"

let harness: Harness | undefined
afterEach(() => { vi.restoreAllMocks(); harness?.cleanup(); harness = undefined })
function setup() {
  harness = setupHarness([{ id: "p", baseUrl: "http://127.0.0.1:1", models: ["a", "b"], probes: { enabled: false } }, { id: "other", baseUrl: "http://127.0.0.1:1" }])
  return harness.service
}
function block(rotator: PoolRotator, provider: string, model: string) {
  for (let i = 0; i < 3; i++) rotator.recordFailure(provider, model, "local", "error", "blocked")
}

describe("manual provider unblock", () => {
  it("makes a pinned endpoint available again without sending an LLM request", () => {
    const service = setup(), fetch = vi.spyOn(globalThis, "fetch")
    const lease = service.acquireAgentEndpoint("worker", 0, "p/a")!
    for (let i = 0; i < 3; i++) lease.failure(new ProviderError("HTTP 405 3012 unusual activity", 403, null, undefined, "generic", null, { httpStatus: 405, providerCode: "3012", diagnosticId: "blocked" }))
    expect(service.acquireAgentEndpoint("worker", 0, "p/a")).toBeNull()
    expect(service.unblockProvider("p")).toMatchObject({ ok: true, persisted: true, remaining: [] })
    expect(service.listAgentModels("worker").find(row => row.id === "p/a")?.available).toBe(true)
    expect(service.acquireAgentEndpoint("worker", 0, "p/a")).not.toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("clears the provider-wide authentication breaker as well as endpoint state", () => {
    const service = setup(), lease = service.acquireAgentEndpoint("worker", 0, "p/a")!
    for (let i = 0; i < 3; i++) lease.failure(new ProviderError("old auth failure", 401))
    expect(service.listAgentModels("worker").find(row => row.id === "p/a")?.available).toBe(false)
    service.unblockProvider("p", "a")
    expect(service.acquireAgentEndpoint("worker", 0, "p/a")).not.toBeNull()
    expect(service.listProvidersPublic().find(row => row.id === "p")?.health).toBe("unknown")
  })
  it("preserves accumulated usage, metrics, declared limits and live reservations", () => {
    const service = setup(), rotator = service.getRotatorForTest()
    rotator.recordSuccess("p", "a", "local", { latencyMs: 10, genMs: 5, ttftMs: 2, outputTokens: 10, workerTokens: 20 })
    rotator.noteUsage("p", "a", "local", 70)
    rotator.noteRequestStart("p", "a", "local")
    const release = rotator.reserveTokens("p", "a", "local", 15)
    block(rotator, "p", "a")
    const before = rotator.snapshot("p", "a", "local")!
    const config = JSON.stringify(service.getConfig())
    service.unblockProvider("p", "a")
    const after = rotator.snapshot("p", "a", "local")!
    for (const field of ["tasksDone", "tasksFailed", "workerTokens", "avgLatencyMs", "avgTps", "avgTtftMs", "windowTokens", "dayTokens", "weekTokens", "windowRequests"] as const) expect(after[field]).toBe(before[field])
    expect(after).toMatchObject({ inFlightRequests: 1, reservedTokens: 15 })
    expect(JSON.stringify(service.getConfig())).toBe(config)
    expect(after.lastHealth).toBe("unknown")
    rotator.noteRequestEnd("p", "a", "local"); release()
    expect(rotator.snapshot("p", "a", "local")).toMatchObject({ inFlightRequests: 0, reservedTokens: 0 })
  })
  it("clears a persisted dead-endpoint ban and survives immediate service restart", () => {
    const service = setup(), rotator = service.getRotatorForTest()
    let clock = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => clock)
    block(rotator, "p", "a")
    for (let i = 0; i < 2; i++) { clock += 61_000; rotator.recordFailure("p", "a", "local", "error", "blocked") }
    expect(rotator.snapshot("p", "a", "local")!.bannedUntil).toBeGreaterThan(clock)
    expect(service.unblockProvider("p", "a")).toMatchObject({ ok: true, persisted: true })
    const saved = service.getPersistence().loadEndpointStates().find(row => row.providerId === "p" && row.model === "a")!
    expect(saved.bannedUntil).toBe(0)
    const restarted = harness!.restart(), restored = restarted.getRotatorForTest().snapshot("p", "a", "local")!
    expect(restored.bannedUntil).toBe(0); expect(restored.breakerOpenUntil).toBe(0); expect(restored.deadStrikes).toBe(0)
    expect(restarted.acquireAgentEndpoint("worker", 0, "p/a")).not.toBeNull()
  })
  it("only resets the selected model and keeps other providers blocked", () => {
    const service = setup(), rotator = service.getRotatorForTest()
    block(rotator, "p", "a"); block(rotator, "p", "b"); block(rotator, "other", "fake-model")
    service.unblockProvider("p", "a")
    expect(rotator.snapshot("p", "a", "local")!.breakerOpenUntil).toBe(0)
    expect(rotator.snapshot("p", "b", "local")!.breakerOpenUntil).toBeGreaterThan(Date.now())
    expect(rotator.snapshot("other", "fake-model", "local")!.breakerOpenUntil).toBeGreaterThan(Date.now())
  })
  it("clears reactive holds while retaining learned quota profiles and actual consumption", () => {
    const service = setup(), rotator = service.getRotatorForTest()
    rotator.recordFailure("p", "a", "local", "rate-limited", "minute limit", 60_000, { rpm: { limit: 100, remaining: 0, resetMs: 60_000 } })
    const before = rotator.profileSnapshot("p", "a")
    service.unblockProvider("p", "a")
    expect(rotator.snapshot("p", "a", "local")!.heldUntilByDim).toEqual({})
    expect(rotator.snapshot("p", "a", "local")!.quotaHeldUntil).toBe(0)
    expect(rotator.profileSnapshot("p", "a")).toEqual(before)
  })
  it("does not enable disabled models or re-add models excluded from a pool", () => {
    const service = setup()
    service.getConfig().providers.find(item => item.id === "p")!.models.find(item => item.id === "a")!.enabled = false
    service.updatePool(DEFAULT_POOL_ID, { endpoints: [{ providerId: "p", model: "b", keyId: "local" }] })
    const config = JSON.stringify(service.getConfig())
    const result = service.unblockProvider("p")
    expect(result.ok).toBe(true); expect(JSON.stringify(service.getConfig())).toBe(config)
    expect(service.acquireAgentEndpoint("worker", 0, "p/a")).toBeNull()
  })
  it("keeps the recovery state dirty after a failed disk write and reports it", () => {
    const service = setup(), rotator = service.getRotatorForTest(); block(rotator, "p", "a")
    const write = vi.spyOn(service.getPersistence(), "saveEndpointStates").mockImplementation(() => { throw Error("disk full") })
    expect(service.unblockProvider("p")).toMatchObject({ ok: true, persisted: false })
    expect(rotator.hasDirty()).toBe(true)
    write.mockRestore()
    expect(service.unblockProvider("p")).toMatchObject({ ok: true, persisted: true })
  })
  it("rejects unknown targets without changing existing blocks", () => {
    const service = setup(), rotator = service.getRotatorForTest(); block(rotator, "p", "a")
    expect(service.unblockProvider("missing").ok).toBe(false)
    expect(service.unblockProvider("p", "missing").ok).toBe(false)
    expect(rotator.snapshot("p", "a", "local")!.breakerOpenUntil).toBeGreaterThan(Date.now())
  })
})
