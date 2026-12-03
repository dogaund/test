import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { anthropicBetas } from "@/lib/mcp-hub/delegate/capabilities/anthropic-betas"
import { contextEditRejected } from "@/lib/mcp-hub/delegate/capabilities/learned-store"
import { createWorkerClient } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"

describe("anthropicBetas", () => {
  it("threshold edit даёт compact-2026-01-12 без on-demand флага", () => {
    const betas = anthropicBetas({ context_management: { edits: [{ type: "compact_20260112" }] } }, { onDemand: false })
    expect(betas).toContain("compact-2026-01-12")
    expect(betas).not.toContain("compact-2026-09-04")
  })
  it("не смешивает threshold и on-demand", () => {
    expect(() => anthropicBetas({ context_management: { edits: [{ type: "compact_20260112" }] } }, { onDemand: true })).toThrow()
  })
  it("clear_tool_uses включает context-management", () => {
    expect(anthropicBetas({ context_management: { edits: [{ type: "clear_tool_uses_20250919" }] } }, { onDemand: false })).toEqual(["context-management-2025-06-27"])
  })
  it("block_binding включает thinking-binding-controls", () => {
    expect(anthropicBetas({ thinking: { type: "adaptive", block_binding: {} } }, { onDemand: false })).toEqual(["thinking-binding-controls-2026-08-01"])
  })
  it("сохраняет чужие beta и снимает устаревшие известные", () => {
    expect(anthropicBetas({}, { onDemand: false, base: "custom-beta-1,context-management-2025-06-27" })).toEqual(["custom-beta-1"])
  })
})

describe("compatibleFetch: мягкая деградация context_management", () => {
  beforeEach(() => { vi.stubEnv("BETA_TEST_KEY", "k") })
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })
  const ok = () => Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } })
  const policy = { owner: "provider", T: 60000, C: 8000, S: 4000, H: 1000, L: 200000, shouldCompact: false } /* contract-cast: частичный стенд «policy»: заполнены только поля, нужные сценарию */ as never

  it("отклонённый compact не отключает clear_thinking и пересчитывает заголовки", async () => {
    const calls: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = []
    let n = 0
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      calls.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
      return n++ === 0 ? new Response(JSON.stringify({ error: { message: "compact_20260112 is not supported" } }), { status: 400 }) : ok()
    }))
    const provider = validateProvider({
      id: "beta-test", protocol: "anthropic", apiKeyEnv: "BETA_TEST_KEY", baseUrl: "http://beta.invalid", model: "claude-test",
      capabilities: { serverCompaction: "anthropic-threshold", contextManagement: { thinkingClearing: true } },
    } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
    await createWorkerClient(provider).complete({ messages: [{ role: "user", content: "hi" }], contextPolicy: policy } /* contract-cast: частичный стенд аргумента complete: заполнены только поля, которые читает сценарий */ as never)
    expect(calls.length).toBe(2)
    expect(calls[0].headers["anthropic-beta"]).toContain("compact-2026-01-12")
    expect(JSON.stringify(calls[1].body)).not.toContain("compact_20260112")
    expect(calls[1].headers["anthropic-beta"] ?? "").not.toContain("compact-2026-01-12")
    expect(contextEditRejected(provider, "compact_20260112")).toBe(true)
    expect(contextEditRejected(provider, "clear_thinking_20251015")).toBe(false)
  })
})
