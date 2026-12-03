/**
 * Каскад автозаполнения лимитов, уровень API (Д72) — тесты fetchDeclaredLimits.
 * Покрывают: OpenAI limits-API per-model, опциональность (нет admin-ключа /
 * project_id → тихий null), отсутствие дискаверера у провайдера (groq/mistral),
 * устойчивость к сетевым/HTTP-сбоям, приоритет источников (API точнее заголовков).
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { fetchDeclaredLimits } from "../lib/mcp-hub/delegate/limit-discovery"
import { mergeDeclaredLimits } from "../components/llm-providers-card"
import type { LLMProvider, ProviderKey } from "../lib/mcp-hub/delegate/types"

process.env.DISC_KEY = "sk-inference"
process.env.DISC_ADMIN = "sk-admin"

function provider(overrides?: Partial<LLMProvider>): LLMProvider {
  return {
    id: "openai",
    label: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    models: [],
    keys: [],
    strategy: "round-robin",
    ...overrides,
  } as LLMProvider
}

function key(overrides?: Partial<ProviderKey>): ProviderKey {
  return {
    id: "k1",
    apiKeyEnv: "DISC_KEY",
    ...overrides,
  } as ProviderKey
}

/** Стаб единственного ответа fetch (limits-API). */
function mockLimitsResponse(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fn = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  )
  vi.stubGlobal("fetch", fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("fetchDeclaredLimits — уровень API каскада", () => {
  it("OpenAI: парсит per-model rpm/tpm/rpd из limits-API", async () => {
    mockLimitsResponse({
      data: [
        { model: "gpt-4o", max_requests_per_1_minute: 500, max_tokens_per_1_minute: 30_000, max_requests_per_1_day: 10_000 },
        { model: "gpt-4o-mini", max_requests_per_1_minute: 1_000, max_tokens_per_1_minute: 150_000 },
      ],
    })
    const res = await fetchDeclaredLimits(provider(), key({ adminApiKeyEnv: "DISC_ADMIN", projectId: "proj_123" }))
    expect(res?.perModel?.["gpt-4o"]).toEqual({ rpm: 500, tpm: 30_000, rpd: 10_000 })
    expect(res?.perModel?.["gpt-4o-mini"]).toEqual({ rpm: 1_000, tpm: 150_000 })
  })

  it("нет admin-ключа/project_id → тихий null, fetch не зовётся", async () => {
    const fn = mockLimitsResponse({ data: [] })
    // ключ без adminApiKeyEnv/projectId — limits-API недоступно
    const res = await fetchDeclaredLimits(provider(), key())
    expect(res).toBeNull()
    expect(fn).not.toHaveBeenCalled()
  })

  it("провайдер без дискаверера (groq) → null: падаем на заголовки", async () => {
    const fn = mockLimitsResponse({ data: [] })
    const res = await fetchDeclaredLimits(
      provider({ id: "groq", protocol: "openai-compatible" as LLMProvider["protocol"], baseUrl: "https://api.groq.com/openai/v1" }),
      key({ adminApiKeyEnv: "DISC_ADMIN", projectId: "proj_123" }),
    )
    expect(res).toBeNull()
    expect(fn).not.toHaveBeenCalled()
  })

  it("HTTP-ошибка limits-API → null (не бросает)", async () => {
    mockLimitsResponse({ error: "forbidden" }, 403)
    const res = await fetchDeclaredLimits(provider(), key({ adminApiKeyEnv: "DISC_ADMIN", projectId: "proj_123" }))
    expect(res).toBeNull()
  })

  it("сетевой сбой → null (не бросает)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNRESET")
      }),
    )
    const res = await fetchDeclaredLimits(provider(), key({ adminApiKeyEnv: "DISC_ADMIN", projectId: "proj_123" }))
    expect(res).toBeNull()
  })

  it("строки без распознанных размерностей отфильтровываются", async () => {
    mockLimitsResponse({
      data: [
        { model: "gpt-4o", max_requests_per_1_minute: 500 },
        { model: "legacy", foo: 1 },
        { max_requests_per_1_minute: 10 }, // без model
      ],
    })
    const res = await fetchDeclaredLimits(provider(), key({ adminApiKeyEnv: "DISC_ADMIN", projectId: "proj_123" }))
    expect(Object.keys(res?.perModel ?? {})).toEqual(["gpt-4o"])
    expect(res?.perModel?.["gpt-4o"]).toEqual({ rpm: 500 })
  })
})

describe("mergeDeclaredLimits — приоритет источников и защита ручного ввода", () => {
  it("API приоритетнее заголовков для одной размерности", () => {
    const out = mergeDeclaredLimits({}, { rpm: 500 }, { rpm: { limit: 480 } })
    expect(out.rpm).toBe("500")
  })

  it("заголовки заполняют размерности, которых нет в API", () => {
    const out = mergeDeclaredLimits({}, { rpm: 500 }, { tpm: { limit: 30_000 } })
    expect(out).toMatchObject({ rpm: "500", tpm: "30000" })
  })

  it("ручной ввод НИКОГДА не затирается автозаполнением", () => {
    const out = mergeDeclaredLimits({ rpm: "42" }, { rpm: 500 }, { rpm: { limit: 480 } })
    expect(out.rpm).toBe("42")
  })

  it("пустой ответ возвращает исходный черновик без изменений (повтор безопасен)", () => {
    const cur = { rpm: "42" }
    expect(mergeDeclaredLimits(cur, undefined, undefined)).toBe(cur)
  })

  it("пробел-строка не считается заполненной — автозаполнение проходит", () => {
    const out = mergeDeclaredLimits({ rpm: "   " }, { rpm: 500 }, undefined)
    expect(out.rpm).toBe("500")
  })
})
