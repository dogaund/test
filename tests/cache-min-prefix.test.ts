import { describe, expect, it } from "vitest"
import { cacheStatus, observeCache } from "@/lib/mcp-hub/delegate/capabilities/cache-policy"
import { anthropicMinCacheTokens } from "@/lib/mcp-hub/delegate/capabilities/known-profiles"
import { normalizeUsage } from "@/lib/mcp-hub/delegate/capabilities/usage-normalizer"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"

const pricing = { inputPer1M: 5, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25 }
const provider = (id: string, model: string) => validateProvider({ id, protocol: "anthropic", apiKeyEnv: "X", baseUrl: "http://mp.invalid", model } /* contract-cast: частичный стенд аргумента validateProvider: заполнены только поля, которые читает сценарий */ as never)!
const run = (p: ReturnType<typeof provider>, prefixTokens: number) => {
  for (let index = 0; index < 10; index++) observeCache(p, normalizeUsage({ input_tokens: prefixTokens, output_tokens: 5 }, "anthropic"), true, pricing, prefixTokens)
  return cacheStatus(p).support
}

describe("20.2 минимум префикса Anthropic зависит от модели", () => {
  it("таблица моделей", () => {
    expect(anthropicMinCacheTokens("claude-opus-4-6")).toBe(4096)
    expect(anthropicMinCacheTokens("anthropic/claude-haiku-4-5")).toBe(4096)
    expect(anthropicMinCacheTokens("claude-opus-4-7")).toBe(2048)
    expect(anthropicMinCacheTokens("claude-opus-5-5")).toBe(512)
    expect(anthropicMinCacheTokens("claude-sonnet-5-5")).toBe(512)
    expect(anthropicMinCacheTokens("claude-sonnet-5")).toBe(1024)
    expect(anthropicMinCacheTokens("claude-sonnet-4-6")).toBe(1024)
  })
  it("Opus 4.6: 10 запросов по 2000 токенов без чтения и записи → не ignored", () => {
    expect(run(provider("mp-short", "claude-opus-4-6"), 2000)).not.toBe("ignored")
  })
  it("Opus 4.6: 10 запросов по 9000 токенов без чтения и записи → ignored", () => {
    const p = provider("mp-long", "claude-opus-4-6")
    for (let index = 0; index < 10; index++) observeCache(p, normalizeUsage({ input_tokens: 9000, output_tokens: 5 }, "anthropic"), true, pricing, 9000)
    expect(cacheStatus(p).support).toBe("ignored")
  })
})
