import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
const session = vi.hoisted(() => ({ connected: true, token: "private-token", accountId: "account-A" }))
vi.mock("@/lib/mcp-hub/delegate/chatgpt-auth", async importOriginal => {
  const { createHash } = await import("node:crypto")
  return {
    ...(await importOriginal<typeof import("@/lib/mcp-hub/delegate/chatgpt-auth")>()),
    hasChatGptSession: () => session.connected,
    chatGptAccess: async () => ({ token: session.token, accountId: session.accountId }),
    chatGptSessionFingerprint: () => session.connected ? createHash("sha256").update(`${session.accountId}\0${session.token}`).digest("hex") : null,
  }
})
vi.mock("@/lib/mcp-hub/delegate/llm-api-proxy", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/delegate/llm-api-proxy")>()), llmApiFetch: vi.fn() }))
import { llmApiFetch } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { clearChatGptRateLimitCache, normalizeChatGptRateLimits, readChatGptRateLimits } from "@/lib/mcp-hub/delegate/chatgpt-rate-limits"
import { quotaResetLabel, quotaWindowLabel } from "@/lib/mcp-hub/delegate/quota-display"

let now = 2_000_000_000_000
const payload = () => ({ account_id: session.accountId, plan_type: "plus", rate_limit: {
  allowed: true, primary_window: { used_percent: 28, limit_window_seconds: 18000, reset_at: 2_000_010_000 },
  secondary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: 2_000_600_000 },
} })
beforeEach(() => {
  now = 2_000_000_000_000
  vi.spyOn(Date, "now").mockImplementation(() => now)
  session.connected = true; session.token = "private-token"; session.accountId = "account-A"
  clearChatGptRateLimitCache(); vi.mocked(llmApiFetch).mockReset()
})
afterEach(() => vi.restoreAllMocks())

describe("ChatGPT quota data", () => {
  it("maps actual window durations and absolute reset times", () => {
    const data = normalizeChatGptRateLimits(payload(), now)
    expect(data.buckets[0].primary).toEqual({ usedPercent: 28, windowDurationMins: 300, resetsAt: 2_000_010_000 })
    expect(quotaWindowLabel(data.buckets[0].primary!)).toBe("5 ч")
    expect(quotaWindowLabel(data.buckets[0].secondary!)).toBe("Неделя")
  })
  it("does not invent windows or turn missing percentages into zero usage", () => {
    expect(() => normalizeChatGptRateLimits({ rate_limit: { primary_window: { reset_at: 12 } } })).toThrow()
    const data = normalizeChatGptRateLimits({ rate_limit: { primary_window: { used_percent: 0 } } })
    expect(data.buckets[0].primary).toEqual({ usedPercent: 0, windowDurationMins: null, resetsAt: null })
    expect(data.buckets[0].secondary).toBeNull()
  })
  it("does not assume primary always means five hours", () => {
    const data = payload(); data.rate_limit.primary_window.limit_window_seconds = 604800
    expect(quotaWindowLabel(normalizeChatGptRateLimits(data).buckets[0].primary!)).toBe("Неделя")
    expect(quotaResetLabel(1, now)).toBe("ждём обновления")
    expect(quotaResetLabel(null, now)).toBe("сброс неизвестен")
  })
  it("keeps additional model buckets separate", () => {
    const data = normalizeChatGptRateLimits({ ...payload(), additional_rate_limits: [{ limit_name: "fast", normal_model_slug: "gpt-fast", rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 3600, reset_after_seconds: 30 } } }] }, now)
    expect(data.buckets[1]).toMatchObject({ limitName: "fast", model: "gpt-fast", primary: { resetsAt: now / 1000 + 30, usedPercent: 12 } })
  })
  it("uses the connected session, fixed usage endpoint and provider proxy preference", async () => {
    vi.mocked(llmApiFetch).mockResolvedValue(Response.json(payload()))
    const result = await readChatGptRateLimits(false)
    const [url, init, useProxy] = vi.mocked(llmApiFetch).mock.calls[0]
    expect(url).toBe("https://chatgpt.com/backend-api/wham/usage")
    expect(useProxy).toBe(false)
    expect(init?.method).toBe("GET"); expect(init?.body).toBeUndefined(); expect(init?.redirect).toBe("error")
    expect(new Headers(init?.headers).get("ChatGPT-Account-Id")).toBe("account-A")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-token")
    expect(result.state).toBe("ready")
    expect(JSON.stringify(result)).not.toMatch(/private-token|account-A/)
  })
  it("caches successes and throttles manual refreshes", async () => {
    vi.mocked(llmApiFetch).mockImplementation(async () => Response.json(payload()))
    await readChatGptRateLimits(); await readChatGptRateLimits(true, true)
    expect(llmApiFetch).toHaveBeenCalledTimes(1)
    now += 11_000; await readChatGptRateLimits(true, true)
    expect(llmApiFetch).toHaveBeenCalledTimes(2)
  })
  it("retains stale data after an outage and backs off errors", async () => {
    vi.mocked(llmApiFetch).mockResolvedValueOnce(Response.json(payload())).mockResolvedValueOnce(new Response("private failure body", { status: 403 }))
    const first = await readChatGptRateLimits(); now += 31_000
    const failed = await readChatGptRateLimits()
    expect(failed).toMatchObject({ state: "stale", fetchedAt: first.fetchedAt, error: "Не удалось получить лимиты ChatGPT: HTTP 403" })
    expect(failed.data).toEqual(first.data)
    await readChatGptRateLimits(true, true)
    expect(llmApiFetch).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(failed)).not.toContain("private failure body")
  })
  it("isolates cache by account and drops data after disconnect", async () => {
    vi.mocked(llmApiFetch).mockImplementation(async () => Response.json(payload()))
    await readChatGptRateLimits(); session.accountId = "account-B"; session.token = "other-token"
    await readChatGptRateLimits()
    expect(llmApiFetch).toHaveBeenCalledTimes(2)
    session.connected = false
    expect(await readChatGptRateLimits()).toMatchObject({ state: "disconnected", data: null })
    expect(llmApiFetch).toHaveBeenCalledTimes(2)
  })
  it("rejects a response associated with another account", async () => {
    vi.mocked(llmApiFetch).mockResolvedValue(Response.json({ ...payload(), account_id: "wrong-account" }))
    expect(await readChatGptRateLimits()).toMatchObject({ state: "error", data: null })
  })
  it("shares one in-flight read between chats", async () => {
    let release!: (value: Response) => void
    vi.mocked(llmApiFetch).mockImplementation(() => new Promise(resolve => { release = resolve }))
    const first = readChatGptRateLimits(), second = readChatGptRateLimits()
    await vi.waitFor(() => expect(llmApiFetch).toHaveBeenCalledTimes(1))
    release(Response.json(payload()))
    expect((await first).state).toBe("ready"); expect(await second).toEqual(await first)
  })
  it("ignores an in-flight response after the account changes", async () => {
    let release!: (value: Response) => void
    vi.mocked(llmApiFetch).mockImplementation(() => new Promise(resolve => { release = resolve }))
    const task = readChatGptRateLimits()
    await vi.waitFor(() => expect(llmApiFetch).toHaveBeenCalledTimes(1))
    const oldPayload = payload(); session.accountId = "account-B"; session.token = "new-token"
    release(Response.json(oldPayload))
    expect(await task).toMatchObject({ state: "error", data: null })
  })
})
