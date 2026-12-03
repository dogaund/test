import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { normalizeUsage } from "@/lib/mcp-hub/delegate/capabilities/usage-normalizer"
import { resolveCapabilityLayers, capabilityProfile } from "@/lib/mcp-hub/delegate/capabilities/profile"
import { captureReasoning, attachReasoning, ReasoningStreamCapture } from "@/lib/mcp-hub/delegate/capabilities/round-trip"
import { compatibleFetch, prepareCapabilityBody } from "@/lib/mcp-hub/delegate/capabilities/runtime"
import { learnedEntry, learn, resetLearned, rejectedFields } from "@/lib/mcp-hub/delegate/capabilities/learned-store"
import { applyCacheMarkers, cacheTtl, observeCache } from "@/lib/mcp-hub/delegate/capabilities/cache-policy"
import { inputCost } from "@/lib/mcp-hub/delegate/pricing"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { createWorkerClient, type ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { protocolHistory } from "@/lib/mcp-hub/agent/protocol-history"
import { emergencyCompaction, canEmergencyCompact } from "@/lib/mcp-hub/agent/emergency-compaction"
import { renderNoteWithPaths, createNote } from "@/lib/mcp-hub/agent/core/task-state-note"
import { cumulativeScriptDigest, validateSummary } from "@/lib/mcp-hub/agent/core/context-engine-worker"
import { markPreviousSummary } from "@/lib/mcp-hub/history-summary"
import { recallSource } from "@/lib/mcp-hub/agent/context-recall"
import { sourceId } from "@/lib/mcp-hub/agent/summary-selection"
let directory = ""
beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), "caps-test-")); vi.stubEnv("MCP_HUB_CACHE_DIR", directory) })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true }) })
const provider = (protocol: "openai" | "anthropic" = "anthropic") => validateProvider({ id: "caps-test", protocol, model: "test", baseUrl: "https://proxy.invalid", capabilities: { modelsDev: "off" }, useProxy: false })!
const request = () => ({ messages: [{ role: "user", content: "task" } as ChatMessage] })
const price = { inputPer1M: 10, outputPer1M: 20, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25 }

describe("normalized usage and cache prices", () => {
  it.each([
    ["anthropic", { input_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 30, output_tokens: 7 }, 150, 20, 100, 30],
    ["openai", { prompt_tokens: 150, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 } }, 150, 50, 100, 0],
    ["deepseek", { prompt_tokens: 150, prompt_cache_hit_tokens: 100, prompt_cache_miss_tokens: 50 }, 150, 50, 100, 0],
    ["gemini", { promptTokenCount: 150, cachedContentTokenCount: 100, candidatesTokenCount: 7 }, 150, 50, 100, 0],
  ] as const)("normalizes %s", (dialect, raw, total, uncached, read, created) => {
    expect(normalizeUsage(raw, dialect)).toMatchObject({ inputTokens: total, uncachedInputTokens: uncached, cacheReadInputTokens: read, cacheCreationInputTokens: created, observedCacheFields: true })
  })
  it("keeps costs unchanged without cache fields", () => {
    const usage = normalizeUsage({ prompt_tokens: 1000, completion_tokens: 10 }, "openai")
    expect(inputCost(usage, price)).toBeCloseTo(0.01)
    expect(usage.observedCacheFields).toBe(false)
  })
  it.each([
    [{ inputTokens: 1000, cacheReadInputTokens: 1000 }, undefined, 0.001],
    [{ inputTokens: 1000, cacheCreationInputTokens: 1000 }, "5m", 0.0125],
    [{ inputTokens: 1000, cacheCreationInputTokens: 1000 }, "1h", 0.02],
    [{ inputTokens: 1000, cacheReadInputTokens: 500, cacheCreationInputTokens: 200 }, "5m", 0.006],
  ] as const)("prices cache reads and creation", (raw, ttl, cost) => expect(inputCost(normalizeUsage(raw), price, ttl)).toBeCloseTo(cost))
  it("catalogue absolute prices override multipliers", () => {
    expect(inputCost(normalizeUsage({ inputTokens: 1000, cacheReadInputTokens: 500, cacheCreationInputTokens: 500 }), { ...price, cacheReadPer1M: 2, cacheWritePer1M: 7 }, "1h")).toBeCloseTo(0.0045)
  })
  it("charges mixed creation TTL buckets", () => {
    const usage = normalizeUsage({ input_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 500 } }, "anthropic")
    expect(inputCost(usage, price)).toBeCloseTo(0.01625)
  })
  it("rejects invalid token counts without throwing", () => expect(normalizeUsage({ prompt_tokens: -4, prompt_tokens_details: { cached_tokens: "oops" } })).toMatchObject({ inputTokens: 0, observedCacheFields: false }))
})

describe("per-field capability layers", () => {
  it("resolves override > learned > models.dev > known > defaults independently", () => {
    const value = resolveCapabilityLayers([
      { source: "override", profile: { promptCache: { mode: "none" } } },
      { source: "learned", profile: { promptCache: { mode: "explicit" }, reasoning: { roundTrip: "reasoning-content" } } },
      { source: "models.dev", profile: { promptCache: { readMultiplier: 0.2 }, reasoning: { request: "none" } } },
      { source: "known", profile: { promptCache: { mode: "automatic" }, usage: { dialect: "deepseek" } } },
    ])
    expect(value.promptCache).toMatchObject({ mode: "none", readMultiplier: 0.2 })
    expect(value.source["promptCache.mode"]).toBe("override")
    expect(value.source["reasoning.roundTrip"]).toBe("learned")
    expect(value.source["reasoning.request"]).toBe("models.dev")
    expect(value.reasoning.roundTripRequiredWithTools).toBe("unknown")
  })
  it("expires learned fields and isolates base URL and model", () => {
    const p = provider(); learn(p, "promptCache.mode", "none", "test")
    expect(capabilityProfile(p).source["promptCache.mode"]).toBe("learned")
    expect(capabilityProfile({ ...p, model: "other" }).source["promptCache.mode"]).not.toBe("learned")
    expect(capabilityProfile({ ...p, baseUrl: "https://other.invalid" }).source["promptCache.mode"]).not.toBe("learned")
    const future = Date.now() + (24 * 60 * 60 * 1000) + 1
    vi.spyOn(Date, "now").mockReturnValue(future)
    expect(capabilityProfile(p).source["promptCache.mode"]).not.toBe("learned")
  })
  it("manual cache modes win over learned rejection", () => {
    const p = provider(); learn(p, "promptCache.mode", "none", "test")
    expect(cacheTtl({ ...p, promptCaching: "1h" })).toBe("1h")
    expect(cacheTtl({ ...p, promptCaching: false })).toBeUndefined()
    resetLearned(p.id)
    expect(capabilityProfile(p).source["promptCache.mode"]).toBe("known")
  })
})

describe("opaque reasoning round trips", () => {
  const blocks = [{ type: "thinking", thinking: "signed thought\n", signature: "signature==" }, { type: "redacted_thinking", data: "opaque==" }]
  it("returns Anthropic blocks first without modifying bytes", () => {
    const state = captureReasoning({ content: blocks })
    const out = attachReasoning({ content: [{ type: "tool_use", id: "x" }] }, state, capabilityProfile(provider()))
    expect(out.content).toEqual([...blocks, { type: "tool_use", id: "x" }])
    expect(state?.thinkingBlocks).toEqual(blocks)
  })
  it("assembles thinking and signature deltas in source order", () => {
    const stream = new ReasoningStreamCapture()
    stream.captureAnthropic(0, { type: "thinking", thinking: "", signature: "" })
    stream.deltaAnthropic(0, { type: "thinking_delta", thinking: "signed thought\n" })
    stream.deltaAnthropic(0, { type: "signature_delta", signature: "signature" })
    stream.deltaAnthropic(0, { type: "signature_delta", signature: "==" })
    stream.captureAnthropic(1, blocks[1])
    expect(stream.state()?.thinkingBlocks).toEqual(blocks)
  })
  it("round trips OpenRouter details and Gemini tool-call signatures", () => {
    const details = [{ type: "reasoning.encrypted", data: "opaque", id: "r0" }]
    const state = captureReasoning({ reasoning_details: details, tool_calls: [{ id: "call", extra_content: { google: { thought_signature: "opaque" } } }] })
    const profile = capabilityProfile(provider("openai")); profile.reasoning.roundTrip = "openrouter-reasoning-details"
    expect(attachReasoning({}, state, profile).reasoning_details).toEqual(details)
    profile.reasoning.roundTrip = "gemini-thought-signature"
    expect(attachReasoning({ tool_calls: [{ id: "call" }] }, state, profile).tool_calls).toEqual([{ id: "call", extra_content: { google: { thought_signature: "opaque" } } }])
  })
  it("does not return reasoning_content unless required", () => {
    const profile = capabilityProfile(provider("openai")); profile.reasoning.roundTrip = "reasoning-content"
    expect(attachReasoning({}, { reasoningContent: "bytes" }, profile)).not.toHaveProperty("reasoning_content")
    profile.reasoning.roundTripRequiredWithTools = true
    expect(attachReasoning({}, { reasoningContent: "bytes" }, profile).reasoning_content).toBe("bytes")
    profile.reasoning.roundTripForbidden = true
    expect(attachReasoning({}, { reasoningContent: "bytes" }, profile)).not.toHaveProperty("reasoning_content")
  })
  it.each([512, 1024, 1025, 4096])("never sends a subminimum budget (max=%s)", max => {
    const p = provider(); p.models[0].reasoningEffort = 1; p.models[0].reasoningOptions = [{ type: "budget_tokens" }]
    const body = createWorkerClient(p).previewBody!({ ...request(), maxOutputTokens: max })
    if (max <= 1024) expect(body).not.toHaveProperty("thinking")
    else expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 1024,block_binding:{prefix_mismatch_behavior:'drop_block'} })
  })
  it("never generates an empty Anthropic assistant text block", () => {
    const body = createWorkerClient(provider()).previewBody!({ messages: [{ role: "assistant", content: "" }] })
    expect(JSON.stringify(body)).not.toContain('"text":""')
  })
})

describe("compatibility learning and cache probes", () => {
  it("retries the same request without cache_control and remembers it", async () => {
    const p = provider(), opts = request(), body: Record<string, unknown> = { messages: [{ role: "user", content: [{ type: "text", text: "task", cache_control: { type: "ephemeral" } }] }] }
    const sent: string[] = []
    const res = await compatibleFetch(p, opts, body, async () => { sent.push(JSON.stringify(body)); return sent.length === 1 ? new Response("unsupported cache_control", { status: 400 }) : new Response("ok") })
    expect(res.ok).toBe(true); expect(sent).toHaveLength(2)
    expect(sent[1]).not.toContain("cache_control")
    expect(learnedEntry(p).cache.support).toBe("unsupported")
    const next: Record<string, unknown> = { messages: [{ role: "user", content: "task" }] }; prepareCapabilityBody(next, p, request())
    expect(JSON.stringify(next)).not.toContain("cache_control")
  })
  it("removes only the rejected request field, preserving signed blocks", async () => {
    const p = provider(), opts = request(), signed = { type: "thinking", thinking: "unchanged", signature: "signed" }
    const body: Record<string, unknown> = { thinking: { type: "enabled", budget_tokens: 1024 }, messages: [{ role: "assistant", content: [signed] }] }
    let count = 0
    await compatibleFetch(p, opts, body, async () => ++count === 1 ? new Response("thinking is unsupported", { status: 422 }) : new Response("ok"))
    expect(body).not.toHaveProperty("thinking")
    expect(body.messages).toEqual([{ role: "assistant", content: [signed] }])
    expect(rejectedFields(p)).toContain("thinking")
  })
  it("bounds compatibility retries across distinct reasons", async () => {
    const p = provider(), body: Record<string, unknown> = { thinking: {}, reasoning_effort: "high", chat_template_kwargs: {}, prompt_cache_key: "id" }
    let count = 0
    const result = await compatibleFetch(p, request(), body, async () => { count++; const field = Object.keys(body)[0]; return new Response(`Unsupported field ${field}`, { status: 400 }) })
    expect(count).toBe(4); expect(result.status).toBe(400)
  })
  it("marks ignored explicit cache after ten eligible responses", () => {
    const p = provider(), usage = normalizeUsage({ input_tokens: 4000, output_tokens: 10 }, "anthropic")
    for (let i = 0; i < 10; i++) observeCache(p, usage, true, price, 3000)
    expect(learnedEntry(p).cache.support).toBe("ignored")
    expect(cacheTtl(p)).toBeUndefined()
  })
  it("detects automatic caches without adding markers", () => {
    const p = provider("openai"), usage = normalizeUsage({ prompt_tokens: 4000, prompt_tokens_details: { cached_tokens: 3000 } }, "openai")
    observeCache(p, usage, false, price, 3000)
    expect(capabilityProfile(p).promptCache.mode).toBe("automatic")
    const body = { messages: [{ role: "user", content: "test" }] }; applyCacheMarkers(body, p)
    expect(JSON.stringify(body)).not.toContain("cache_control")
  })
  it("pauses unprofitable explicit caching for six hours", () => {
    const p = provider(), usage = normalizeUsage({ input_tokens: 0, cache_creation_input_tokens: 4000 }, "anthropic")
    for (let i = 0; i < 20; i++) observeCache(p, usage, true, price, 3000)
    expect(cacheTtl(p)).toBeUndefined()
    const future = Date.now() + 6 * 3600_000 + 1; vi.spyOn(Date, "now").mockReturnValue(future)
    expect(cacheTtl(p)).toBe("5m")
  })
})

describe("history persistence and compaction", () => {
  it("persists originals rather than emergency markers and preserves reasoning", () => {
    const messages: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "task" }]
    for (let i = 0; i < 8; i++) messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "fs__read_file", arguments: {} }], reasoningState: { reasoningContent: `opaque${i}` } }, { role: "tool", toolCallId: `c${i}`, toolName: "fs__read_file", content: `${i}:` + "original ".repeat(4000) })
    messages.push({ role: "assistant", content: "done" })
    const reduced = emergencyCompaction(messages, messages[1])!
    expect(reduced).not.toBeNull()
    const persisted = protocolHistory(reduced.slice(2))!
    expect(JSON.stringify(persisted)).not.toContain("Результат сокращён")
    const original = messages[3]
    expect(recallSource(persisted, { id: sourceId(original), offset: 0, limit: 100 })).toContain("original")
    expect(persisted[0].reasoningState).toEqual(messages[2].reasoningState)
  })
  it("requires physical overflow and progress and stops after two attempts", () => {
    expect(canEmergencyCompact({ count: 1, tokensAfter: 20_000 }, 20_000, 10_000)).toBe(false)
    expect(canEmergencyCompact({ count: 1, tokensAfter: 20_000 }, 28_000, 100_000)).toBe(false)
    expect(canEmergencyCompact({ count: 1, tokensAfter: 20_000 }, 28_000, 25_000)).toBe(true)
    expect(canEmergencyCompact({ count: 2, tokensAfter: 20_000 }, 100_001, 100_000)).toBe(false)
    expect(canEmergencyCompact({ count: 3, tokensAfter: 20_000 }, 100_001, 100_000)).toBe(false)
  })
  it("keeps previous summaries verbatim in the script fallback and strips the note", () => {
    const previous = "Цель:\nСохранить точные обязательства.\n\nРешения:\nНе менять API."
    const messages: ChatMessage[] = [{ role: "user", economySummary: "worker-summary", content: `[СЖАТАЯ ИСТОРИЯ — ступень 2] old\n${previous}\n\n[СОСТОЯНИЕ ЗАДАЧИ — old note]\nOLD-NOTE` }, { role: "assistant", content: "new evidence" }]
    const digest = cumulativeScriptDigest(messages)
    expect(digest).toContain(previous); expect(digest).toContain("PREVIOUS"); expect(digest).not.toContain("OLD-NOTE")
    expect(markPreviousSummary(messages[0].content)).not.toContain("OLD-NOTE")
  })
  it("validates only complete paths actually rendered in the bounded note", () => {
    const note = createNote("task"); note.filesChanged = Array.from({ length: 50 }, (_, i) => `/src/very-long-directory-${i}/file-${i}.ts`)
    const rendered = renderNoteWithPaths(note, 50)
    expect(rendered.paths.length).toBeLessThan(note.filesChanged.length)
    expect(rendered.text).toMatch(/и ещё \d+ файлов/)
    const lost = note.filesChanged.at(-1)!
    expect(validateSummary("Useful coherent summary with sufficient description of the task state.", 10_000, [lost], p => rendered.paths.includes(p))).toEqual({ ok: false, reason: "lost-paths" })
    if (rendered.paths.length) expect(validateSummary("Useful coherent summary with sufficient description of the task state.", 10_000, [rendered.paths[0]], p => rendered.paths.includes(p)).ok).toBe(true)
  })
})
