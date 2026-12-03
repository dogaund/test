import { beforeEach, describe, expect, it, vi } from "vitest"
import { applyCacheMarkers, enforceBreakpointLimit } from "@/lib/mcp-hub/delegate/capabilities/cache-policy"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"

const provider = () => validateProvider({ id: "cache-bp", protocol: "anthropic", apiKeyEnv: "CACHE_BP_KEY", baseUrl: "http://bp.invalid", model: "claude-test", promptCaching: "5m" } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
const count = (value: unknown): number => !value || typeof value !== "object" ? 0 : Array.isArray(value) ? value.reduce((sum: number, item) => sum + count(item), 0) : (("cache_control" in (value as object)) ? 1 : 0) + Object.values(value as object).reduce((sum: number, item) => sum + count(item), 0)
const compaction = { type: "compaction", content: "summary", signature: "SIG" }

beforeEach(() => vi.stubEnv("CACHE_BP_KEY", "k"))

describe("20.1 лимит 4 точек cache_control", () => {
  it("system-строка + tools + on-demand блок + граница + последний блок → ровно 4, у tools нет, у блока есть", () => {
    const p = provider()
    const first = { system: "sys", tools: [{ name: "a" }, { name: "b" }], messages: [{ role: "assistant", content: [{ ...compaction }] }, { role: "user", content: [{ type: "text", text: "q1" }] }] }
    applyCacheMarkers(first, p, "chat-bp", { markCompaction: true })
    const body = { system: "sys", tools: [{ name: "a" }, { name: "b" }], messages: [{ role: "assistant", content: [{ ...compaction }] }, { role: "user", content: [{ type: "text", text: "q1" }] }, { role: "assistant", content: [{ type: "text", text: "a1" }] }, { role: "user", content: [{ type: "text", text: "q2" }] }] }
    applyCacheMarkers(body, p, "chat-bp", { markCompaction: true })
    expect(count(body)).toBe(4)
    expect(body.tools.some(tool => "cache_control" in tool)).toBe(false)
    expect("cache_control" in (body.messages[0].content[0] as object)).toBe(true)
  })
  it("без system отмечаются tools", () => {
    const body = { tools: [{ name: "a" }, { name: "b" }], messages: [{ role: "user", content: "q" }] }
    applyCacheMarkers(body, provider(), "chat-bp2")
    expect("cache_control" in body.tools[1]).toBe(true)
    expect("cache_control" in body.tools[0]).toBe(false)
  })
  it("чужие точки снимаются первыми и общее число не превышает 4", () => {
    const body = { system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }, { type: "text", text: "t", cache_control: { type: "ephemeral" } }], tools: [{ name: "a", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "q" }] }
    applyCacheMarkers(body, provider(), "chat-bp3")
    expect(count(body)).toBeLessThanOrEqual(4)
    expect("cache_control" in (body.messages[0].content as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Array<object>)[0]).toBe(true)
  })
  it("enforceBreakpointLimit снимает по приоритету", () => {
    const owners = [1, 2, 3, 4, 5, 6].map(priority => ({ owner: { cache_control: {} } as Record<string, unknown>, priority }))
    enforceBreakpointLimit(owners)
    expect(owners.map(item => "cache_control" in item.owner)).toEqual([false, false, true, true, true, true])
  })
})
