import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import http from "node:http"
import net from "node:net"
import { once } from "node:events"
vi.mock("@/lib/mcp-hub/delegate/system-proxy", async original => ({
  ...await original<typeof import("@/lib/mcp-hub/delegate/system-proxy")>(), readSystemProxy: vi.fn(),
}))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: vi.fn(async () => null) }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({ ensureStarted() {}, logger: { error() {} } }) }))
import { readSystemProxy } from "@/lib/mcp-hub/delegate/system-proxy"
import { writeLlmProxy } from "@/lib/mcp-hub/config"
import { closeLlmConnections, llmApiConnectionInfo, llmApiFetch, parseLlmProxySettings, resolveLlmProxy } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { GET } from "@/app/api/config/system-proxy/route"
import { GET as authStatus } from "@/app/api/llm-providers/web-auth/route"
import { fetchChatGptAuth, ChatGptNetworkError } from "@/lib/mcp-hub/delegate/auth-network-diagnostics"

beforeEach(() => {
  vi.mocked(readSystemProxy).mockReset().mockResolvedValue({ source: "windows", enabled: true, server: "http=127.0.0.1:55932;https=127.0.0.1:55932;socks=127.0.0.1:55931", bypass: "" })
  writeLlmProxy({ enabled: true, useSystemProxy: true, url: "", bypassLocalhost: true })
})
afterEach(() => { writeLlmProxy({ enabled: false, url: "", bypassLocalhost: true }); vi.unstubAllGlobals() })

describe("LLM system proxy routing", () => {
  it("accepts system mode without a manual address and validates the flag", () => {
    expect(parseLlmProxySettings({ enabled: true, useSystemProxy: true, url: "", bypassLocalhost: true }).useSystemProxy).toBe(true)
    expect(() => parseLlmProxySettings({ enabled: true, useSystemProxy: "true", url: "", bypassLocalhost: true })).toThrow()
    expect(() => parseLlmProxySettings({ enabled: true, useSystemProxy: false, url: "", bypassLocalhost: true })).toThrow()
  })
  it("uses an HTTP proxy transport for Windows HTTPS destination entries", async () => {
    expect(await resolveLlmProxy("https://auth.openai.com")).toMatchObject({ mode: "proxy", proxyUrl: "http://127.0.0.1:55932" })
    expect((await llmApiConnectionInfo("https://chatgpt.com")).label).toContain("системный прокси http://127.0.0.1:55932")
  })
  it("does not read OS settings for a provider override, localhost or a disabled global proxy", async () => {
    expect((await resolveLlmProxy("https://chatgpt.com", false)).mode).toBe("direct")
    expect((await resolveLlmProxy("http://127.0.0.1:1234")).mode).toBe("direct")
    writeLlmProxy({ enabled: false, useSystemProxy: true, url: "", bypassLocalhost: true })
    expect((await resolveLlmProxy("https://chatgpt.com")).mode).toBe("direct")
    expect(readSystemProxy).not.toHaveBeenCalled()
  })
  it("honors system bypass rules and the actual disabled system state", async () => {
    vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: true, server: "127.0.0.1:55932", bypass: "*.internal" })
    expect((await resolveLlmProxy("https://llm.internal")).label).toContain("исключение")
    vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: false, server: "127.0.0.1:63579", bypass: "" })
    expect(await resolveLlmProxy("https://chatgpt.com")).toEqual({ mode: "direct", label: "Напрямую · системный прокси выключен" })
  })
  it("fails explicitly for PAC, OS read failures and malformed system settings without calling fetch", async () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch)
    vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: false, automatic: true, server: "", bypass: "" })
    await expect(llmApiFetch("https://chatgpt.com")).rejects.toThrow("PAC/WPAD")
    vi.mocked(readSystemProxy).mockRejectedValue(Error("registry unavailable"))
    await expect(llmApiFetch("https://chatgpt.com")).rejects.toThrow("registry unavailable")
    vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: true, server: "https=bad", bypass: "" })
    await expect(llmApiFetch("https://chatgpt.com")).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("does not start a request cancelled during proxy discovery", async () => {
    const controller = new AbortController(), fetch = vi.fn(); vi.stubGlobal("fetch", fetch)
    vi.mocked(readSystemProxy).mockImplementation(async () => { controller.abort(); return { source: "windows", enabled: true, server: "127.0.0.1:55932", bypass: "" } })
    await expect(llmApiFetch("https://chatgpt.com", { signal: controller.signal })).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
  })
  it("keeps credentials out of the status API and account connection information", async () => {
    vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: true, server: "http://proxy-user:proxy-secret@127.0.0.1:55932", bypass: "" })
    const response = await GET(new Request("http://localhost/api/config/system-proxy"))
    const text = await response.text()
    expect(response.status).toBe(200)
    expect(text).toContain("127.0.0.1:55932")
    expect(text).not.toMatch(/proxy-user|proxy-secret/)
    expect(JSON.stringify(await llmApiConnectionInfo("https://chatgpt.com"))).not.toMatch(/proxy-user|proxy-secret/)
  })
  it("awaits account connection information before serializing and catches discovery errors", async () => {
    const request = new Request("http://localhost/api/llm-providers/web-auth")
    expect((await (await authStatus(request)).json()).connection.label).toContain("127.0.0.1:55932")
    vi.mocked(readSystemProxy).mockRejectedValue(Error("registry unavailable"))
    expect((await (await authStatus(request)).json()).connection).toEqual({ mode: "error", label: "registry unavailable" })
  })
  it("records the detected system endpoint in authorization error diagnostics", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(Error("refused"), { code: "ECONNREFUSED", syscall: "connect", address: "127.0.0.1", port: 55932 })))
    let error: ChatGptNetworkError | undefined
    try {
      await fetchChatGptAuth("https://auth.openai.com/api/accounts/deviceauth/usercode", {}, true, { detailed: true, write() {}, probe: async () => ({ status: "skipped" }) })
    } catch (caught) { error = caught as ChatGptNetworkError }
    expect(error).toBeInstanceOf(ChatGptNetworkError)
    expect(error!.diagnostic.endpoint).toMatchObject({ host: "127.0.0.1", port: 55932 })
    expect(error!.message).toContain("системный прокси http://127.0.0.1:55932")
  })
  it("sends actual requests through the newly detected port and keeps provider opt-out direct", async () => {
    const servers: http.Server[] = [], sockets = new Set<net.Socket>()
    const hits = [0, 0]
    let targetHits = 0
    async function listen(server: http.Server) {
      servers.push(server)
      server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)) })
      server.listen(0, "127.0.0.1"); await once(server, "listening")
      return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
    }
    try {
      const target = await listen(http.createServer((_req, res) => { targetHits++; res.end("ok") }))
      const proxies: string[] = []
      for (let index = 0; index < 2; index++) {
        const server = http.createServer()
        server.on("connect", (req, client, head) => {
          hits[index]++
          const [host, port] = req.url!.split(":")
          const upstream = net.connect(Number(port), host)
          sockets.add(upstream); upstream.on("close", () => sockets.delete(upstream))
          upstream.on("connect", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head); client.pipe(upstream); upstream.pipe(client) })
          upstream.on("error", () => client.destroy()); client.on("error", () => upstream.destroy())
        })
        proxies.push(await listen(server))
      }
      writeLlmProxy({ enabled: true, useSystemProxy: true, url: "", bypassLocalhost: false })
      vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: true, server: proxies[0], bypass: "" })
      expect(await (await llmApiFetch(target)).text()).toBe("ok")
      vi.mocked(readSystemProxy).mockResolvedValue({ source: "windows", enabled: true, server: proxies[1], bypass: "" })
      expect(await (await llmApiFetch(target)).text()).toBe("ok")
      expect(await (await llmApiFetch(target, undefined, false)).text()).toBe("ok")
      expect(hits).toEqual([1, 1]); expect(targetHits).toBe(3)
    } finally {
      closeLlmConnections()
      for (const socket of sockets) socket.destroy()
      await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    }
  })
})
