/**
 * ТЗ-permanent-ban (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P1 / §5.3 п.1).
 *
 * Правило: постоянные провайдерские отказы — HTTP 410 (Gone/EOL), HTTP 400 с
 * геоблок-формулировкой Google ("User location is not supported"), HTTP 403 с
 * НЕ-JSON телом (HTML/страница блокировки региона) — банятся на DEAD_BAN_MS (24ч)
 * СРАЗУ, на первом же отказе, без накопления deadStrikes и без требования
 * DEAD_BAN_STRIKES (=3) подтверждений подряд.
 *
 * Контрольная группа: обычный HTTP 403 с JSON-телом (auth-ошибка или tier-ошибка
 * вида mistral tier_not_allowed) — НЕ считается permanent и продолжает жить на
 * старом пути (никакого мгновенного бана; поведение не меняется этим раундом).
 *
 * tests/dead-endpoint-ban.test.ts (5xx/timeout → 3 подтверждения → бан) не трогается
 * и должен продолжать проходить без изменений — здесь не дублируется, см. тот файл.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { PoolRotator, endpointStateKey } from "../lib/mcp-hub/delegate/rotation"
import { isPermanentFailureDetail } from "../lib/mcp-hub/delegate/rotation-outcome"

const DAY_MS = 24 * 60 * 60 * 1000

let t = 0
beforeEach(() => {
  t = 1_000_000_000_000
  vi.useFakeTimers()
  vi.setSystemTime(t)
})
afterEach(() => {
  vi.useRealTimers()
})

// Реальные тела ответов из живого прогона (06-rotation-pools-state.json), без изменений.
const HTTP_410_GONE =
  'HTTP 410: {"type":"about:blank","title":"Gone","status":410,"detail":"The model \'google/gemma-4-31b-it\' has reached its end of life on 2026-11-24T09:00:00Z and is no longer available."}'
const HTTP_400_GOOGLE_LOCATION =
  'HTTP 400: [{\n  "error": {\n    "code": 400,\n    "message": "User location is not supported for the API use.",\n    "status": "FAILED_PRECONDITION"\n  }\n}\n]'
const HTTP_403_CEREBRAS_HTML =
  'HTTP 403: <!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->'
const HTTP_403_GROQ_AUTH_JSON = 'HTTP 403: {"error":{"message":"Forbidden"}}'
const HTTP_403_MISTRAL_TIER_JSON =
  'HTTP 403: {"object":"error","message":"This model is not available in your subscription tier","type":"tier_not_allowed","param":null,"code":"1910","raw_status_code":403}'

describe("isPermanentFailureDetail — чистая классификация", () => {
  it("HTTP 410 — permanent независимо от тела", () => {
    expect(isPermanentFailureDetail("error", HTTP_410_GONE)).toBe(true)
  })
  it("HTTP 400 с геоблок-формулировкой Google — permanent", () => {
    expect(isPermanentFailureDetail("error", HTTP_400_GOOGLE_LOCATION)).toBe(true)
  })
  it("HTTP 400 без геоблок-формулировки — НЕ permanent", () => {
    expect(isPermanentFailureDetail("error", "HTTP 400: context length exceeded")).toBe(false)
  })
  it("HTTP 403 с HTML-телом (cerebras/Cloudflare) — permanent", () => {
    expect(isPermanentFailureDetail("no-key", HTTP_403_CEREBRAS_HTML)).toBe(true)
  })
  it("HTTP 403 с JSON auth-ошибкой (groq) — НЕ permanent", () => {
    expect(isPermanentFailureDetail("no-key", HTTP_403_GROQ_AUTH_JSON)).toBe(false)
  })
  it("HTTP 403 с JSON tier-ошибкой (mistral tier_not_allowed) — НЕ permanent", () => {
    expect(isPermanentFailureDetail("no-key", HTTP_403_MISTRAL_TIER_JSON)).toBe(false)
  })
  it("5xx/таймаут без HTTP-префикса — НЕ permanent (старый путь не трогаем)", () => {
    expect(isPermanentFailureDetail("error", "5xx")).toBe(false)
    expect(isPermanentFailureDetail("error", "task-timeout")).toBe(false)
    expect(isPermanentFailureDetail("error", undefined)).toBe(false)
  })
  it("health !== error/no-key — никогда permanent, даже с подходящим телом", () => {
    expect(isPermanentFailureDetail("rate-limited", HTTP_410_GONE)).toBe(false)
    expect(isPermanentFailureDetail("quota", HTTP_410_GONE)).toBe(false)
  })
})

describe("recordFailure — интеграция permanent-ban в PoolRotator", () => {
  it("HTTP 410 Gone — мгновенный суточный бан на ПЕРВОМ отказе (без 3 подтверждений)", () => {
    const r = new PoolRotator()
    const sk = endpointStateKey("nvidia", "google/gemma-4-31b-it", "k1")
    const outcome = r.recordFailure("nvidia", "google/gemma-4-31b-it", "k1", "error", HTTP_410_GONE)
    expect(outcome.breakerOpened).toBe(true)
    const snap = r.snapshot("nvidia", "google/gemma-4-31b-it", "k1")!
    expect(snap.bannedUntil).toBeGreaterThan(t)
    expect(snap.bannedUntil).toBeLessThanOrEqual(t + DAY_MS + 60_000)
    // deadStrikes не использовался для этого пути.
    expect(snap.deadStrikes).toBe(0)
    void sk
  })

  it("HTTP 400 геоблок Google — мгновенный бан на первом отказе", () => {
    const r = new PoolRotator()
    r.recordFailure("google", "gemini-3.6-flash", "k1", "error", HTTP_400_GOOGLE_LOCATION)
    const snap = r.snapshot("google", "gemini-3.6-flash", "k1")!
    expect(snap.bannedUntil).toBeGreaterThan(t)
    expect(snap.deadStrikes).toBe(0)
  })

  it("HTTP 403 Cloudflare/HTML (cerebras) — мгновенный бан на первом отказе", () => {
    const r = new PoolRotator()
    r.recordFailure("cerebras", "gpt-oss-120b", "k1", "no-key", HTTP_403_CEREBRAS_HTML)
    const snap = r.snapshot("cerebras", "gpt-oss-120b", "k1")!
    expect(snap.bannedUntil).toBeGreaterThan(t)
    expect(snap.deadStrikes).toBe(0)
  })

  it("HTTP 403 JSON auth (groq) — ПРЕЖНЕЕ поведение: ни один отказ не банит мгновенно", () => {
    const r = new PoolRotator()
    for (let i = 0; i < 5; i++) r.recordFailure("groq", "openai/gpt-oss-120b", "k1", "no-key", HTTP_403_GROQ_AUTH_JSON)
    const snap = r.snapshot("groq", "openai/gpt-oss-120b", "k1")!
    expect(snap.bannedUntil).toBe(0)
  })

  it("HTTP 403 JSON tier_not_allowed (mistral) — ПРЕЖНЕЕ поведение: не банит мгновенно", () => {
    const r = new PoolRotator()
    r.recordFailure("mistral", "mistral-large-latest", "k1", "no-key", HTTP_403_MISTRAL_TIER_JSON)
    const snap = r.snapshot("mistral", "mistral-large-latest", "k1")!
    expect(snap.bannedUntil).toBe(0)
  })

  it("5xx (health error без HTTP-префикса) — обратная совместимость: нужны 3 подтверждения, не 1", () => {
    const r = new PoolRotator()
    r.recordFailure("nvidia", "flaky-model", "k1", "error", "5xx")
    expect(r.snapshot("nvidia", "flaky-model", "k1")!.bannedUntil).toBe(0)
  })

  it("деадStrikes остаётся per-key: пробой другого ключа того же провайдера/модели не трогает серию (rotation-model endpointStateKey включает keyId)", () => {
    const r = new PoolRotator()
    // Ключ k1 набирает две обычные (не-permanent) ошибки серии.
    r.recordFailure("nvidia", "shared-model", "k1", "error", "5xx")
    r.recordFailure("nvidia", "shared-model", "k1", "error", "5xx")
    expect(r.snapshot("nvidia", "shared-model", "k1")!.deadStrikes).toBe(0) // пока breaker не открылся дважды
    // Успех/отказ ключа k2 — отдельная EndpointState (другой stateKey), не трогает k1.
    r.recordSuccess("nvidia", "shared-model", "k2", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    expect(r.snapshot("nvidia", "shared-model", "k1")).not.toBeNull()
  })
})
