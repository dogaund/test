/**
 * ТЗ-rotation-P2-P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2 / P5).
 *
 * P2: classifyError() в service-quotas.ts больше не транслирует ЛЮБОЙ HTTP 403 в health
 * "no-key" — только 403 с JSON-телом (реальная auth/tier-ошибка от самого API). 403 с
 * НЕ-JSON телом (HTML/страница блокировки Cloudflare, геоблок региона) — новый health
 * "blocked". Критерий (JSON vs не-JSON) совпадает с тем, что уже использует
 * isPermanentFailureDetail() для P1 — она не ломается от этого изменения (см. тест ниже
 * и tests/permanent-ban.test.ts, который не менялся).
 *
 * P5: 429 "service overload" (providerCode 1305 / текст "overload") — новый health
 * "provider-busy", отдельно от "quota"/"rate-limited".
 *
 * Тела ошибок — РЕАЛЬНЫЕ тексты из живого дампа 06-rotation-pools-state.json (без
 * изменений), как в tests/permanent-ban.test.ts. Разбор по провайдерам сверен построчно:
 *   - groq (HTTP 403)    → JSON-тело `{"error":{"message":"Forbidden"}}`              → "no-key"
 *   - mistral (HTTP 403) → JSON-тело `{"object":"error",...,"type":"tier_not_allowed"}` → "no-key"
 *   - cerebras (HTTP 403)→ НЕ-JSON (HTML) тело `<!DOCTYPE html>...`                     → "blocked"
 *   - z (HTTP 429)       → JSON-тело с `"code":"1305"` и текстом "overload"             → "provider-busy"
 */
import { describe, it, expect } from "vitest"
import { ProviderError } from "../lib/mcp-hub/delegate/llm-client"
import { classifyError } from "../lib/mcp-hub/delegate/service-quotas"
import { isPermanentFailureDetail } from "../lib/mcp-hub/delegate/rotation-outcome"
import type { DelegateService } from "../lib/mcp-hub/delegate/service"

// isQuota429()/classifyError() не трогают свои svc-аргументы в путях, покрытых этими
// тестами (confirmed by reading service-quotas.ts) — пустая заглушка безопасна.
const svc = {} as DelegateService

const HTTP_403_GROQ_AUTH_JSON = 'HTTP 403: {"error":{"message":"Forbidden"}}'
const HTTP_403_MISTRAL_TIER_JSON =
  'HTTP 403: {"object":"error","message":"This model is not available in your subscription tier","type":"tier_not_allowed","param":null,"code":"1910","raw_status_code":403}'
const HTTP_403_CEREBRAS_HTML =
  'HTTP 403: <!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->'
const HTTP_429_Z_OVERLOAD_JSON =
  'HTTP 429: {"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}'

describe("classifyError — P2: 403 JSON vs не-JSON (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P2)", () => {
  it("groq 403 с JSON-телом (auth-ошибка) — остаётся no-key", () => {
    expect(classifyError(svc, new ProviderError(HTTP_403_GROQ_AUTH_JSON, 403))).toBe("no-key")
  })
  it("mistral 403 с JSON-телом (tier_not_allowed) — остаётся no-key, НЕ blocked", () => {
    expect(classifyError(svc, new ProviderError(HTTP_403_MISTRAL_TIER_JSON, 403))).toBe("no-key")
  })
  it("cerebras 403 с HTML-телом (Cloudflare) — новый health blocked", () => {
    expect(classifyError(svc, new ProviderError(HTTP_403_CEREBRAS_HTML, 403))).toBe("blocked")
  })
  it("401 всегда no-key независимо от тела (не трогали эту ветку)", () => {
    expect(classifyError(svc, new ProviderError('HTTP 401: {"error":"invalid api key"}', 401))).toBe("no-key")
    expect(classifyError(svc, new ProviderError("HTTP 401: <!DOCTYPE html>...", 401))).toBe("no-key")
  })
  it("403 с неизвестным форматом detail (без префикса HTTP ###:) — консервативно no-key", () => {
    expect(classifyError(svc, new ProviderError("ChatGPT: HTTP 403: <!DOCTYPE html>", 403))).toBe("no-key")
  })
})

describe("classifyError — P5: 429 service-overload (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5)", () => {
  it("z.ai 429 providerCode 1305 / текст overload — новый health provider-busy", () => {
    expect(classifyError(svc, new ProviderError(HTTP_429_Z_OVERLOAD_JSON, 429))).toBe("provider-busy")
  })
  it("providerCode=1305 в responseDetails (путь Messages/Anthropic) — тоже provider-busy", () => {
    const err = new ProviderError("overloaded", 429, null, undefined, "generic", null, {
      httpStatus: 429,
      providerCode: "1305",
      diagnosticId: "trace",
    })
    expect(classifyError(svc, err)).toBe("provider-busy")
  })
  it("обычный квотный 429 (daily/weekly) — остаётся quota, НЕ provider-busy", () => {
    expect(classifyError(svc, new ProviderError("HTTP 429: daily quota exceeded", 429))).toBe("quota")
  })
  it("обычный минутный 429 без признаков квоты/overload — остаётся rate-limited", () => {
    expect(classifyError(svc, new ProviderError("HTTP 429: too many requests", 429))).toBe("rate-limited")
  })
})

describe("P2/P5 не ломают P1 (permanent-ban) — isPermanentFailureDetail принимает новые health", () => {
  it("health blocked + 403 не-JSON тело — всё ещё permanent (как раньше с no-key)", () => {
    expect(isPermanentFailureDetail("blocked", HTTP_403_CEREBRAS_HTML)).toBe(true)
  })
  it("health no-key + 403 JSON тело — НЕ permanent (без изменений)", () => {
    expect(isPermanentFailureDetail("no-key", HTTP_403_GROQ_AUTH_JSON)).toBe(false)
    expect(isPermanentFailureDetail("no-key", HTTP_403_MISTRAL_TIER_JSON)).toBe(false)
  })
  it("health provider-busy никогда не считается permanent (это 429, не 410/400/403)", () => {
    expect(isPermanentFailureDetail("provider-busy", HTTP_429_Z_OVERLOAD_JSON)).toBe(false)
  })
})
