import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs/promises"
import path from "node:path"
import { APPLICATION_RELEASE } from "@/lib/application-version"
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
import { GET, POST } from "@/app/api/update/route"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { config } from "@/proxy"

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
function request(headers: Record<string, string> = {}) {
  return new Request("http://localhost:3001/api/update", { headers: { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001", ...headers } })
}
describe("local update origin", () => {
  it("accepts the browser Host when Next uses another internal hostname", async () => {
    vi.stubEnv("MCP_HUB_MANAGED_UPDATES", "")
    expect((await GET(request())).status).toBe(200)
    const req = request()
    expect((await POST(new Request(req, { method: "POST" }))).status).toBe(409)
  })
  it("accepts localhost and IPv6 loopback", async () => {
    for (const host of ["localhost:3001", "[::1]:3001"]) {
      expect((await GET(request({ host, origin: `http://${host}` }))).status).toBe(200)
    }
  })
  it.each([
    { origin: "http://evil.example" },
    { origin: "http://127.0.0.1:3002" },
    { origin: "null" },
    { "cf-ray": "tunnel" },
    { "cf-connecting-ip": "1.2.3.4" },
    { "sec-fetch-site": "cross-site" },
    { host: "evil.example", origin: "http://evil.example" },
    { host: "localhost.evil.example", origin: "http://localhost.evil.example" },
  ] as Record<string, string>[])("rejects unsafe request %j", async headers => {
    expect((await GET(request(headers))).status).toBe(403)
  })
  it("streams update uploads past Proxy without its body buffer", () => {
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/update" })).toBe(false)
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/config" })).toBe(true)
  })
})

it("reports the running version separately from a failed update", async () => {
  vi.stubEnv("MCP_HUB_MANAGED_UPDATES", path.join(process.cwd(), ".mcp-hub-updater"))
  vi.spyOn(fs, "readFile").mockResolvedValue(JSON.stringify({ state: "failed", release: "failed-version" }))
  const value = await (await GET(request())).json()
  expect(value.currentRelease).toBe(APPLICATION_RELEASE)
  expect(value.currentRelease).not.toBe(value.status.release)
})
