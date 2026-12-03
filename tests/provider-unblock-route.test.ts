import { beforeEach, describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ guard: vi.fn(), unblock: vi.fn(), started: vi.fn() }))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: mocks.guard }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({ ensureStarted: mocks.started, getDelegateService: () => ({ unblockProvider: mocks.unblock }) }) }))
import { POST } from "@/app/api/llm-providers/[id]/unblock/route"
const params = { params: Promise.resolve({ id: "zai-account" }) }
const request = (body: unknown) => new Request("http://localhost/api/llm-providers/zai-account/unblock", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } })
beforeEach(() => { vi.clearAllMocks(); mocks.guard.mockResolvedValue(null); mocks.unblock.mockReturnValue({ ok: true, persisted: true, endpoints: 2, models: ["glm-5.3"], remaining: [] }) })
describe("provider unblock API", () => {
  it("checks dashboard permissions before changing availability", async () => {
    mocks.guard.mockResolvedValue(new Response("denied", { status: 403 }))
    expect((await POST(request({}), params)).status).toBe(403)
    expect(mocks.unblock).not.toHaveBeenCalled(); expect(mocks.started).not.toHaveBeenCalled()
  })
  it("supports a whole provider and an exact model selection", async () => {
    expect((await POST(request({}), params)).status).toBe(200)
    expect(mocks.unblock).toHaveBeenLastCalledWith("zai-account", undefined)
    const response = await POST(request({ model: "glm-5.3" }), params)
    expect(mocks.unblock).toHaveBeenLastCalledWith("zai-account", "glm-5.3")
    expect(response.headers.get("cache-control")).toBe("no-store")
  })
  it("refuses malformed bodies rather than resetting the whole provider", async () => {
    for (const value of [null, [], "all", { model: 3 }, { model: " " }, { model: "x".repeat(257) }]) expect((await POST(request(value), params)).status).toBe(400)
    const invalid = new Request("http://localhost/unblock", { method: "POST", body: "{broken" })
    expect((await POST(invalid, params)).status).toBe(400)
    expect(mocks.unblock).not.toHaveBeenCalled()
  })
  it("returns an explicit error for a deleted provider or model", async () => {
    mocks.unblock.mockReturnValue({ ok: false, error: "Модель не найдена" })
    const response = await POST(request({ model: "removed" }), params)
    expect(response.status).toBe(404); expect(await response.json()).toEqual({ ok: false, error: "Модель не найдена" })
  })
})
