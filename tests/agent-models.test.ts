import { afterEach, describe, expect, it, vi } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { DEFAULT_POOL_ID } from "@/lib/mcp-hub/delegate/providers-config"
import { ProviderError } from "@/lib/mcp-hub/delegate/llm-client"

vi.mock("../lib/mcp-hub/delegate/models-registry.json", async original => {
  const actual = await original<{ default: Record<string, unknown> }>()
  const { default: fixture } = await import("./fixtures/models-registry.json")
  return { default: { ...actual.default, ...fixture } }
})

let h: Harness | undefined
afterEach(() => { h?.cleanup(); h = undefined; vi.useRealTimers() })

function setup(seed: ProviderOpts[]) {
  h = setupHarness(seed)
  return h.service
}

describe("Coding Agent model catalogue", () => {
  it("exposes provider-specific reasoning controls from the shared model database", () => {
    const service = setup([{ id: "groq", baseUrl: "https://api.groq.com/openai/v1", models: ["openai/gpt-oss-20b"], keys: [{ id: "fixture", apiKey: "test-only" }], probes: { enabled: false } }])
    const model = service.listAgentModels("worker").find((m) => m.id === "groq/openai/gpt-oss-20b")!
    expect(model.reasoningOptions).toContainEqual({ type: "effort", values: ["low", "medium", "high"] })
    expect(model.reasoningOptions?.flatMap((o) => o.type === "effort" ? o.values : [])).not.toContain("xhigh")
  })
  it("shows all member models with reasons, independently of the execution filters", () => {
    const service = setup([
      { id: "worker", baseUrl: "http://127.0.0.1:1", models: ["ready", "disabled", "no-tools", "outside"] },
      { id: "off", baseUrl: "http://127.0.0.1:1" },
      { id: "no-key", baseUrl: "https://example.invalid", keys: [{ id: "empty", apiKeyEnv: "MCP_TEST_MISSING_KEY" }] },
      { id: "router", baseUrl: "http://127.0.0.1:1" },
    ])
    expect(service.updatePool(DEFAULT_POOL_ID, { endpoints: [
      ...["ready", "disabled", "no-tools"].map((model) => ({ providerId: "worker", model, keyId: "local" })),
      { providerId: "off", model: "fake-model", keyId: "local" },
      { providerId: "no-key", model: "fake-model", keyId: "empty" },
    ] }).ok).toBe(true)
    expect(service.updatePool("router", { enabled: true, endpoints: [
      { providerId: "router", model: "fake-model", keyId: "local" },
    ] }).ok).toBe(true)
    const worker = service.getConfig().providers.find((p) => p.id === "worker")!
    worker.models.find((m) => m.id === "disabled")!.enabled = false
    worker.models.find((m) => m.id === "no-tools")!.supportsTools = false
    service.getConfig().providers.find((p) => p.id === "off")!.enabled = false

    const models = service.listAgentModels("worker")
    expect(models).toHaveLength(5)
    expect(models.find((m) => m.id === "worker/ready")).toMatchObject({ available: true, reason: null })
    expect(models.find((m) => m.id === "worker/disabled")).toMatchObject({ available: false, reason: "Модель выключена" })
    expect(models.find((m) => m.id === "worker/no-tools")?.reason).toContain("не поддерживает инструменты")
    expect(models.find((m) => m.id === "off/fake-model")?.reason).toBe("Провайдер выключен")
    expect(models.find((m) => m.id === "no-key/fake-model")?.reason).toContain("ключа")
    expect(service.listAgentModels("router").map((m) => m.id)).toEqual(["router/fake-model"])
  })

  it("keeps a rate-limited model visible and restores its availability after the hold expires", () => {
    vi.useFakeTimers()
    const service = setup([{ id: "p", baseUrl: "http://127.0.0.1:1" }])
    service.getRotatorForTest().recordFailure("p", "fake-model", "local", "rate-limited", "rate limit", 60_000)
    const held = service.listAgentModels("worker").find((m) => m.id === "p/fake-model")!
    expect(held.available).toBe(false)
    expect(held.reason).toMatch(/лимит|квот/)
    expect(held.readyAt).toBeGreaterThan(Date.now())
    vi.setSystemTime(Date.now() + 120_000)
    expect(service.listAgentModels("worker").find((m) => m.id === held.id)?.available).toBe(true)
  })

  it("collapses keys and stays available when at least one member key is usable", () => {
    const service = setup([{ id: "p", baseUrl: "https://example.invalid", keys: [
      { id: "k1", apiKey: "test-key-1" }, { id: "k2", apiKey: "test-key-2" },
    ] }])
    service.getRotatorForTest().recordFailure("p", "fake-model", "k1", "rate-limited", "rate limit", 60_000)
    expect(service.listAgentModels("worker")).toHaveLength(1)
    expect(service.listAgentModels("worker")[0].available).toBe(true)
    expect(JSON.stringify(service.listAgentModels("worker"))).not.toContain("test-key")
    service.updatePool(DEFAULT_POOL_ID, { endpoints: [{ providerId: "p", model: "fake-model", keyId: "k1" }] })
    expect(service.listAgentModels("worker")[0].available).toBe(false)
    service.updatePool(DEFAULT_POOL_ID, { endpoints: [
      { providerId: "p", model: "fake-model", keyId: "k1" }, { providerId: "p", model: "fake-model", keyId: "k2" },
    ] })
    expect(service.listAgentModels("worker")[0].available).toBe(true)
    service.getRotatorForTest().recordFailure("p", "fake-model", "k2", "rate-limited", "rate limit", 60_000)
    expect(service.listAgentModels("worker")[0].available).toBe(false)
  })

  it("reports an exhausted quota without removing the model", () => {
    const service = setup([{ id: "p", baseUrl: "http://127.0.0.1:1" }])
    service.getRotatorForTest().recordFailure("p", "fake-model", "local", "quota", "Daily request limit reached", 3_600_000,
      { rpd: { limit: 100, remaining: 0, resetMs: 3_600_000 } })
    expect(service.listAgentModels("worker")[0]).toMatchObject({ available: false })
    expect(service.listAgentModels("worker")[0].reason).toContain("квоты")
    expect(service.listAgentModels("worker")[0].readyAt).toBeGreaterThan(Date.now())
  })

  it("shows models hidden by a provider authentication breaker", () => {
    const service = setup([{ id: "p", baseUrl: "http://127.0.0.1:1" }])
    const lease = service.acquireAgentEndpoint("worker")!
    for (let i = 0; i < 3; i++) lease.failure(new ProviderError("unauthorized", 401))
    expect(service.listAgentModels("worker")).toHaveLength(1)
    expect(service.listAgentModels("worker")[0]).toMatchObject({ available: false })
    expect(service.listAgentModels("worker")[0].reason).toMatch(/авторизац/)
  })

  it("reports bench isolation without removing the model", () => {
    const service = setup([{ id: "p", baseUrl: "http://127.0.0.1:1" }])
    service.getRotatorForTest().setBenching("p", "fake-model", true)
    expect(service.listAgentModels("worker")[0]).toMatchObject({ available: false, reason: "Модель проходит тестирование" })
    service.getRotatorForTest().setBenching("p", "fake-model", false)
    expect(service.listAgentModels("worker")[0].available).toBe(true)
  })

  it("catalogue refreshes do not advance round-robin selection", () => {
    const service = setup([{ id: "p", baseUrl: "http://127.0.0.1:1", models: ["a", "b"] }])
    service.updatePool(DEFAULT_POOL_ID, { strategy: "round-robin", sticky: false, endpoints: [
      { providerId: "p", model: "a", keyId: "local" }, { providerId: "p", model: "b", keyId: "local" },
    ] })
    const first = service.acquireAgentEndpoint("worker")!.model
    for (let i = 0; i < 3; i++) service.listAgentModels("worker")
    expect(service.acquireAgentEndpoint("worker")!.model).not.toBe(first)
  })
})
