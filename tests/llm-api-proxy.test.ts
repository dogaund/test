import http from "node:http"
import net from "node:net"
import { once } from "node:events"
import { afterEach, describe, expect, it } from "vitest"
import { writeLlmProxy, readConfig } from "@/lib/mcp-hub/config"
import { llmApiFetch, parseLlmProxySettings, proxyUrlForRequest } from "@/lib/mcp-hub/delegate/llm-api-proxy"

const running: http.Server[] = []

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  running.push(server)
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

afterEach(async () => {
  writeLlmProxy({ enabled: false, url: "", bypassLocalhost: true })
  for (const server of running.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

describe("LLM API proxy settings", () => {
  it("validates URL and preserves the setting in the local config", () => {
    for (const url of ["file:///tmp/proxy", "http://host:3128/path", "http://host:3128?x=1", "http://host"]) {
      expect(() => parseLlmProxySettings({ enabled: true, url, bypassLocalhost: true })).toThrow()
    }
    expect(() => parseLlmProxySettings({ enabled: true, url: "", bypassLocalhost: true })).toThrow()
    const value = parseLlmProxySettings({ enabled: true, url: "socks5://user:pass@localhost:1080", bypassLocalhost: false })
    writeLlmProxy(value)
    expect(readConfig().llmProxy).toEqual(value)
  })

  it("accepts the Windows per-protocol format and selects the target protocol", () => {
    const windows = "http=127.0.0.1:52812;https=127.0.0.1:52813;socks=127.0.0.1:52811"
    expect(parseLlmProxySettings({ enabled: true, url: windows, bypassLocalhost: true }).url).toBe(windows)
    expect(proxyUrlForRequest(windows, "https://chatgpt.com/backend-api")).toBe("http://127.0.0.1:52813")
    expect(proxyUrlForRequest(windows, "http://example.com")).toBe("http://127.0.0.1:52812")
    expect(proxyUrlForRequest("socks=127.0.0.1:52811", "https://z.ai/api")).toBe("socks5://127.0.0.1:52811")
    for (const url of ["http=127.0.0.1", "https=127.0.0.1:3;", "http=127.0.0.1:1;http=127.0.0.1:2", "http=127.0.0.1:2;bad=x"]) {
      expect(() => parseLlmProxySettings({ enabled: true, url, bypassLocalhost: true })).toThrow()
    }
  })

  it("uses a bare host and port as an HTTP proxy for HTTPS provider requests", () => {
    const settings = parseLlmProxySettings({ enabled: true, url: "127.0.0.1:52812", bypassLocalhost: true })
    expect(settings.url).toBe("127.0.0.1:52812")
    expect(proxyUrlForRequest(settings.url, "https://chatgpt.com/backend-api")).toBe("http://127.0.0.1:52812")
    for (const url of ["127.0.0.1", "127.0.0.1:abc", "127.0.0.1:52812/path"]) {
      expect(() => parseLlmProxySettings({ enabled: true, url, bypassLocalhost: true })).toThrow()
    }
  })

  it("routes only LLM API calls through the configured proxy and applies edits immediately", async () => {
    let proxyHits = 0
    let targetHits = 0
    let proxyAuthorization: string | undefined
    const target = await listen(http.createServer((_req, res) => {
      targetHits++
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ ok: true }))
    }))
    const proxyServer = http.createServer((req, res) => {
      proxyHits++
      const upstream = http.request(req.url!, { method: req.method }, (upstreamResponse) => {
        res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
        upstreamResponse.pipe(res)
      })
      req.pipe(upstream)
    })
    proxyServer.on("connect", (req, client, head) => {
      proxyHits++
      proxyAuthorization = req.headers["proxy-authorization"]
      const [host, port] = (req.url ?? "").split(":")
      const upstream = net.connect(Number(port), host)
      upstream.on("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length) upstream.write(head)
        client.pipe(upstream)
        upstream.pipe(client)
      })
      upstream.on("error", () => client.destroy())
      client.on("error", () => upstream.destroy())
    })
    const proxy = await listen(proxyServer)
    const authenticatedProxy = proxy.replace("http://", "http://user:pass@")
    writeLlmProxy({ enabled: true, url: authenticatedProxy, bypassLocalhost: false })
    expect((await llmApiFetch(`${target}/models`)).status).toBe(200)
    expect(proxyHits).toBe(1)
    expect(proxyAuthorization).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`)
    // Provider override bypasses the shared proxy even while it is enabled.
    expect((await llmApiFetch(`${target}/models`, undefined, false)).status).toBe(200)
    expect(proxyHits).toBe(1)
    // Ordinary server-side fetch is unchanged: the dispatcher is per LLM request.
    expect((await fetch(`${target}/other`)).status).toBe(200)
    expect(proxyHits).toBe(1)
    writeLlmProxy({ enabled: true, url: authenticatedProxy, bypassLocalhost: true })
    expect((await llmApiFetch(`${target}/models`)).status).toBe(200)
    expect(proxyHits).toBe(1)
    writeLlmProxy({ enabled: false, url: proxy, bypassLocalhost: false })
    expect((await llmApiFetch(`${target}/models`)).status).toBe(200)
    expect(proxyHits).toBe(1)
    expect(targetHits).toBe(5)
  })
})
