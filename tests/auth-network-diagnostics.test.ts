import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import net from "node:net"
import { channel } from "node:diagnostics_channel"
import { writeLlmProxy, writeLoggingSettings } from "@/lib/mcp-hub/config"
vi.mock("@/lib/mcp-hub/delegate/llm-api-proxy", async original => ({
  ...await original<typeof import("@/lib/mcp-hub/delegate/llm-api-proxy")>(), llmApiFetch: vi.fn(),
}))
import { llmApiFetch } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { authFailureChain, ChatGptNetworkError, fetchChatGptAuth, probeLocalProxy, type AuthNetworkReport } from "@/lib/mcp-hub/delegate/auth-network-diagnostics"

beforeEach(() => {
  writeLlmProxy({ enabled: true, url: "http://proxy-user:proxy-secret@127.0.0.1:63579", bypassLocalhost: true })
  vi.mocked(llmApiFetch).mockReset()
})
afterEach(() => { vi.unstubAllEnvs(); writeLoggingSettings({ enabled: true, level: "info" }) })
const url = "https://auth.openai.com/api/accounts/deviceauth/usercode"

describe("auth network diagnostics", () => {
  it("preserves nested aggregate connection failures with cycle limits and redaction", () => {
    const leaf = Object.assign(new Error("connect http://proxy-user:proxy-secret@localhost:63579 token=body-secret"), { code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 63579 })
    const aggregate = new AggregateError([leaf], "failed")
    const error = new Error("fetch failed", { cause: aggregate })
    ;(leaf as Error & { cause: unknown }).cause = error
    const chain = authFailureChain(error, ["proxy-secret", "body-secret"])
    expect(chain).toHaveLength(3)
    expect(chain[2]).toMatchObject({ code: "ECONNREFUSED", syscall: "connect", address: "::1", port: 63579 })
    expect(JSON.stringify(chain)).not.toMatch(/proxy-secret|body-secret|proxy-user/)
  })
  it("separates the actual failing endpoint from the configured proxy and logs safe transport evidence", async () => {
    const reports: AuthNetworkReport[] = []
    const probe = vi.fn(async () => ({ status: "failed" as const, code: "ECONNREFUSED" }))
    vi.stubEnv("HTTPS_PROXY", "http://env-user:env-password@127.0.0.1:9999")
    const source = channel("undici:client:beforeConnect"), hadSubscribers = source.hasSubscribers
    vi.mocked(llmApiFetch).mockImplementation(async () => {
      source.publish({ connectParams: { hostname: "127.0.0.1", port: 63579, protocol: "http:", headers: "secret-header" } })
      throw new Error("fetch failed", { cause: Object.assign(new Error("refused body-secret"), { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.2", port: 4444 }) })
    })
    let error: ChatGptNetworkError | undefined
    try { await fetchChatGptAuth(url, { body: JSON.stringify({ user_code: "body-secret" }) }, true, { detailed: true, write: report => reports.push(report), probe }) }
    catch (caught) { error = caught as ChatGptNetworkError }
    expect(error).toBeInstanceOf(ChatGptNetworkError)
    expect(error!.message).toContain("127.0.0.2:4444")
    expect(error!.diagnostic.endpoint).toMatchObject({ host: "127.0.0.1", port: 63579 })
    expect(error!.diagnostic.phase).toBe("tcp_connect_unknown_endpoint")
    expect(probe).toHaveBeenCalledOnce()
    expect(error!.diagnostic.runtime?.proxyEnvPresent).toContain("HTTPS_PROXY")
    expect(error!.diagnostic.transport?.[0]).toMatchObject({ event: "undici:client:beforeConnect", hostname: "127.0.0.1" })
    expect(source.hasSubscribers).toBe(hadSubscribers)
    expect(JSON.stringify(reports)).not.toMatch(/proxy-secret|proxy-user|body-secret|secret-header|env-password|env-user/)
  })
  it("does not probe or write diagnostics when maximum logging is off", async () => {
    const write = vi.fn(), probe = vi.fn()
    vi.mocked(llmApiFetch).mockRejectedValue(Object.assign(new Error("closed"), { code: "ECONNREFUSED" }))
    await expect(fetchChatGptAuth(url, {}, true, { detailed: false, write, probe })).rejects.toThrow("ECONNREFUSED")
    expect(write).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled()
  })
  it("obeys persisted disabled logging and the configured log level", async () => {
    vi.mocked(llmApiFetch).mockRejectedValue(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
    for (const setting of [{ enabled: false, level: "debug" as const }, { enabled: true, level: "info" as const }]) {
      writeLoggingSettings(setting)
      const write = vi.fn(), probe = vi.fn()
      await expect(fetchChatGptAuth(url, {}, true, { write, probe })).rejects.toThrow("ECONNREFUSED")
      expect(write).not.toHaveBeenCalled(); expect(probe).not.toHaveBeenCalled()
    }
    writeLoggingSettings({ enabled: true, level: "debug" })
    const write = vi.fn(), probe = vi.fn(async () => ({ status: "failed" as const }))
    await expect(fetchChatGptAuth(url, {}, true, { write, probe })).rejects.toThrow("ECONNREFUSED")
    expect(write).toHaveBeenCalled(); expect(probe).toHaveBeenCalledOnce()
  })
  it("does not probe a proxy for a direct request", async () => {
    const probe = vi.fn()
    vi.mocked(llmApiFetch).mockRejectedValue(new Error("network unavailable"))
    await expect(fetchChatGptAuth(url, {}, false, { detailed: true, write: () => {}, probe })).rejects.toThrow("Напрямую")
    expect(probe).not.toHaveBeenCalled()
  })
  it("does not let a failed diagnostic sink hide the original error", async () => {
    vi.mocked(llmApiFetch).mockRejectedValue(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
    await expect(fetchChatGptAuth(url, {}, true, { detailed: true, write: () => { throw Error("disk full") }, probe: async () => { throw Error("probe unavailable") } })).rejects.toThrow("ECONNREFUSED")
  })
  it("probes a local listening port and detects a refused port without sending data", async () => {
    let received = ""
    const server = net.createServer(socket => socket.on("data", data => { received += data }))
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    try {
      expect(await probeLocalProxy({ host: "127.0.0.1", port, protocol: "http:" })).toMatchObject({ status: "connected", remotePort: port })
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
    expect(received).toBe("")
    expect(await probeLocalProxy({ host: "127.0.0.1", port, protocol: "http:" })).toMatchObject({ status: "failed", code: "ECONNREFUSED" })
    expect(await probeLocalProxy({ host: "127.example.com", port, protocol: "http:" })).toMatchObject({ status: "skipped" })
  })
})
