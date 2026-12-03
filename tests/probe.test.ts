import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"


const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

function healthOf(h: Harness, id: string): string {
  return h.service.listProvidersPublic().find((p) => p.id === id)?.health ?? "unknown"
}

describe("Probe-автоматика (§D)", () => {
  it("D.2.1: переход enabled false→true запускает авто-probe → health ok", async () => {
    const live = await server()
    const h = harness()
    // Добавляем СРАЗУ enabled: включение = первый переход → авто-probe.
    h.service.upsertProvider(providerRaw({ id: "p", baseUrl: live.baseUrl }))
    await waitFor(() => healthOf(h, "p") === "ok")
    expect(healthOf(h, "p")).toBe("ok")
  })

  it("D.2.1: включение уже выключенного провайдера тоже пробит", async () => {
    const live = await server()
    const h = harness()
    h.service.upsertProvider(providerRaw({ id: "p", baseUrl: live.baseUrl, enabled: false }))
    // Выключенный не пробится автоматически.
    await new Promise((r) => setTimeout(r, 150))
    expect(healthOf(h, "p")).toBe("unknown")
    // Переход false→true → авто-probe.
    h.service.upsertProvider(providerRaw({ id: "p", baseUrl: live.baseUrl, enabled: true }))
    await waitFor(() => healthOf(h, "p") === "ok")
    expect(healthOf(h, "p")).toBe("ok")
  })
})
