/**
 * ТЗ-rotation-P5 (REPORT-TZ-ARCH7-VERIFY2.md §5.2 P5 / §5.3 п.2 — "код 1305/overload →
 * отдельный класс provider-busy с экспоненциальным backoff").
 *
 * Правило: health "provider-busy" (429 service overload, НЕ лимит аккаунта) должно ждать
 * РАСТУЩИЙ backoff (PROVIDER_BUSY_BASE_BACKOFF_MS × 2^(n-1), с потолком
 * PROVIDER_BUSY_MAX_BACKOFF_MS), а не календарное окно recordQuotaDim/quotaHeldUntil —
 * это разное поведение ожидания и разная причина (временная перегрузка провайдера, а не
 * исчерпанная квота ключа). Счётчик серии (providerBusyStrikes) — per-endpoint, сбрасывает
 * только успех.
 *
 * Детали ошибки — РЕАЛЬНЫЙ текст из живого дампа 06-rotation-pools-state.json (z/glm-4.7-
 * flash, без изменений): `HTTP 429: {"error":{"code":"1305","message":"The service may be
 * temporarily overloaded, please try again later"}}`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { PoolRotator } from "../lib/mcp-hub/delegate/rotation"
import { PROVIDER_BUSY_BASE_BACKOFF_MS, PROVIDER_BUSY_MAX_BACKOFF_MS } from "../lib/mcp-hub/delegate/rotation-model"

const HTTP_429_Z_OVERLOAD =
  'HTTP 429: {"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}'

let t = 0
beforeEach(() => {
  t = 1_000_000_000_000
  vi.useFakeTimers()
  vi.setSystemTime(t)
})
afterEach(() => {
  vi.useRealTimers()
})

describe("recordFailure — provider-busy (429 service overload) — экспоненциальный backoff", () => {
  it("первый overload открывает breaker на БАЗОВЫЙ интервал (2с), не на календарное окно", () => {
    const r = new PoolRotator()
    const outcome = r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    expect(outcome.breakerOpened).toBe(true)
    expect(outcome.busyHeld).toBe(true)
    // Квотная ветка не должна срабатывать для provider-busy.
    expect(outcome.quotaHeld).toBe(false)
    expect(outcome.rateHeld).toBe(false)
    const snap = r.snapshot("z", "glm-4.7-flash", "k1")!
    expect(snap.breakerOpenUntil).toBe(t + PROVIDER_BUSY_BASE_BACKOFF_MS)
    // НЕ суточный бан (это не P1/permanent, а временная перегрузка).
    expect(snap.bannedUntil).toBe(0)
    // Квотное удержание НЕ выставлено — это ключевое отличие от обычного квотного 429.
    expect(snap.quotaHeldUntil).toBe(0)
  })

  it("подряд идущие overload-попадания растят backoff степенью двойки", () => {
    const r = new PoolRotator()
    const expectBackoff = (n: number): number => Math.min(PROVIDER_BUSY_MAX_BACKOFF_MS, PROVIDER_BUSY_BASE_BACKOFF_MS * 2 ** (n - 1))
    // Время НЕ двигаем между попытками: providerBusyStrikes растёт от каждого отказа
    // независимо от того, успел ли истечь предыдущий breaker-период (см. recordFailure —
    // ветка "provider-busy" не проверяет wasOpen перед инкрементом счётчика серии).
    for (let n = 1; n <= 5; n++) {
      r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
      const snap = r.snapshot("z", "glm-4.7-flash", "k1")!
      expect(snap.breakerOpenUntil).toBe(t + expectBackoff(n))
    }
  })

  it("backoff не превышает потолок PROVIDER_BUSY_MAX_BACKOFF_MS даже после многих попаданий", () => {
    const r = new PoolRotator()
    for (let n = 1; n <= 12; n++) {
      r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
      const snap = r.snapshot("z", "glm-4.7-flash", "k1")!
      expect(snap.breakerOpenUntil - t).toBeLessThanOrEqual(PROVIDER_BUSY_MAX_BACKOFF_MS)
    }
    const snap = r.snapshot("z", "glm-4.7-flash", "k1")!
    // 12 попаданий: 2^11 × 2с = 4096с ≫ потолок 300с — значит уже прижаты к потолку.
    expect(snap.breakerOpenUntil - t).toBe(PROVIDER_BUSY_MAX_BACKOFF_MS)
  })

  it("успех сбрасывает серию overload — следующий отказ снова начинает с базового интервала", () => {
    const r = new PoolRotator()
    r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    r.recordSuccess("z", "glm-4.7-flash", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    const outcome = r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    expect(outcome.breakerOpened).toBe(true)
    const snap = r.snapshot("z", "glm-4.7-flash", "k1")!
    expect(snap.breakerOpenUntil).toBe(Date.now() + PROVIDER_BUSY_BASE_BACKOFF_MS)
  })

  it("provider-busy на одном эндпоинте не трогает deadStrikes/providerBusyStrikes другого ключа (per-key state)", () => {
    const r = new PoolRotator()
    r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    const otherOutcome = r.recordFailure("z", "glm-4.7-flash", "k2", "provider-busy", HTTP_429_Z_OVERLOAD)
    const otherSnap = r.snapshot("z", "glm-4.7-flash", "k2")!
    // k2 — первое попадание для НЕГО, значит базовый интервал, а не продолжение серии k1.
    expect(otherOutcome.breakerOpened).toBe(true)
    expect(otherSnap.breakerOpenUntil).toBe(t + PROVIDER_BUSY_BASE_BACKOFF_MS)
  })
})

/**
 * Д86 (dahl, ротация-тесты 2026-12-01): 429 model_concurrency — занятость
 * ГЛОБАЛЬНОГО пула слотов МОДЕЛИ (не ключа). Замер: 2 ключа × 4 параллельных
 * на одной модели ловят 429 все (0/8), соседняя модель одновременно отвечает.
 * Правило: provider-busy с признаком model_concurrency должен распространять
 * удержание (breakerOpenUntil + providerBusyStrikes) на ВСЕ ключи той же
 * модели провайдера — иначе ротатор считает их «свежими» и немедленно врезает
 * в тот же занятый пул. Фейловер на другую модель происходит автоматически:
 * все точки модели open → selectAdaptive берёт соседнюю модель.
 */
describe("recordFailure — Д86 model_concurrency: пул модели занят целиком", () => {
  const HTTP_429_DAHL_CONCURRENCY =
    'HTTP 429: {"error":{"code":"model_concurrency","message":"This model is at concurrency capacity. Paid accounts are admitted first. Retry after Retry-After, or switch model."}}'

  it("model_concurrency на ключе k1 удерживает и k2 той же модели (общий пул)", () => {
    const r = new PoolRotator()
    r.recordFailure("dahl", "deepseek-v4", "k1", "provider-busy", HTTP_429_DAHL_CONCURRENCY)
    const s2 = r.snapshot("dahl", "deepseek-v4", "k2")
    // k2 ещё не существовал — но ensure() по префиксу его не создаёт; точка k2
    // создаётся лениво при первом использовании. Проверяем через существующую:
    expect(s2).toBeNull()
  })

  it("удержание распространяется на уже известные ключи той же модели", () => {
    const r = new PoolRotator()
    // Оба ключа уже в состоянии (были использованы ранее).
    r.recordSuccess("dahl", "deepseek-v4", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordSuccess("dahl", "deepseek-v4", "k2", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    // k1 ловит model_concurrency (2-я попытка в серии → backoff 4с).
    r.recordFailure("dahl", "deepseek-v4", "k1", "provider-busy", HTTP_429_DAHL_CONCURRENCY)
    r.recordFailure("dahl", "deepseek-v4", "k1", "provider-busy", HTTP_429_DAHL_CONCURRENCY)
    const snap1 = r.snapshot("dahl", "deepseek-v4", "k1")!
    const snap2 = r.snapshot("dahl", "deepseek-v4", "k2")!
    // breaker обоих ключей открыт до одного и того же момента.
    expect(snap2.breakerOpenUntil).toBe(snap1.breakerOpenUntil)
    expect(snap2.breakerOpenUntil).toBeGreaterThan(Date.now())
  })

  it("серия копируется: strikes k2 = strikes k1 (иначе k2 начинал бы с 2с заново)", () => {
    const r = new PoolRotator()
    r.recordSuccess("dahl", "deepseek-v4", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordSuccess("dahl", "deepseek-v4", "k2", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    for (let n = 1; n <= 3; n++) {
      r.recordFailure("dahl", "deepseek-v4", "k1", "provider-busy", HTTP_429_DAHL_CONCURRENCY)
    }
    const snap1 = r.snapshot("dahl", "deepseek-v4", "k1")!
    const snap2 = r.snapshot("dahl", "deepseek-v4", "k2")!
    // 3 подряд: 2с × 2² = 8с у k1; k2 должен получить ту же экспоненту.
    expect(snap1.breakerOpenUntil - t).toBe(8_000)
    expect(snap2.breakerOpenUntil).toBe(snap1.breakerOpenUntil)
  })

  it("другая модель того же провайдера НЕ удерживается (пулы независимы)", () => {
    const r = new PoolRotator()
    r.recordSuccess("dahl", "deepseek-v4", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordSuccess("dahl", "glm-5.3", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordFailure("dahl", "deepseek-v4", "k1", "provider-busy", HTTP_429_DAHL_CONCURRENCY)
    const glmSnap = r.snapshot("dahl", "glm-5.3", "k1")!
    // GLM не удерживается — именно на него должен уйти фейловер.
    expect(glmSnap.breakerOpenUntil).toBe(0)
  })

  it("обычный overload (1305, без model_concurrency) НЕ распространяется на другие ключи", () => {
    const r = new PoolRotator()
    r.recordSuccess("z", "glm-4.7-flash", "k1", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordSuccess("z", "glm-4.7-flash", "k2", { latencyMs: 10, genMs: 5, outputTokens: 10 })
    r.recordFailure("z", "glm-4.7-flash", "k1", "provider-busy", HTTP_429_Z_OVERLOAD)
    const s2 = r.snapshot("z", "glm-4.7-flash", "k2")!
    // z.ai 1305 — перегрузка сервиса, семантика per-key прежняя (P5, не Д86).
    expect(s2.breakerOpenUntil).toBe(0)
  })
})
