/**
 * §D пулов ротации: юнит-тесты кросс-провайдерного PoolRotator (агрегаты
 * TPS/TTFT/latency на уровне ЭНДПОИНТА, breaker, снапшоты, выбор по стратегии,
 * фильтр контекста, sticky, round-robin по пулам) + миграция normalizePool/
 * normalizePools (инварианты дефолт-пула, чистка протухших ссылок, добавление
 * новых эндпоинтов, зарезервированный DEFAULT_POOL_ID).
 */
import { describe, it, expect } from "vitest"
import {
  PoolRotator,
  endpointStateKey,
  type PoolSelectOptions,
  type ResolvedEndpoint,
} from "../lib/mcp-hub/delegate/rotation"
import {
  normalizePool,
  normalizePools,
  enumerateEndpoints,
  endpointRefKey,
  DEFAULT_POOL_ID,
  } from "../lib/mcp-hub/delegate/providers-config"
import type { LLMProvider, ProviderKey, ProviderModel } from "../lib/mcp-hub/delegate/types"

// --- фикстуры ---------------------------------------------------------------

/** Разрешённый эндпоинт для PoolRotator. Тяжёлые объекты provider/model/key
 * движком выбора не читаются — минимальные заглушки достаточны. */
function ep(
  providerId: string,
  model: string,
  keyId: string,
  contextTokens = 200_000,
  maxOutputTokens = 1_000,
): ResolvedEndpoint {
  return {
    ref: { providerId, model, keyId },
    provider: { id: providerId } as LLMProvider,
    model: { id: model, enabled: true } as ProviderModel,
    key: { id: keyId, enabled: true, apiKeyEnv: "" } as ProviderKey,
    stateKey: endpointStateKey(providerId, model, keyId),
    contextTokens,
    maxOutputTokens,
  }
}

function opts(partial: Partial<PoolSelectOptions> = {}): PoolSelectOptions {
  return { strategy: "adaptive-speed", exploreRatio: 0.15, warmupSuccesses: 3, ...partial }
}

/** Минимальный включённый провайдер для enumerateEndpoints/normalizePools. */
function prov(
  id: string,
  models: string[],
  keyIds: string[],
  overrides: Partial<LLMProvider> = {},
): LLMProvider {
  return {
    id,
    label: id,
    protocol: "openai",
    baseUrl: "http://127.0.0.1:9999",
    apiKeyEnv: "",
    model: models[0],
    enabled: true,
    freeTokens: false,
    rotation: "adaptive-speed",
    models: models.map((m) => ({ id: m, enabled: true })),
    keys: keyIds.map((k) => ({ id: k, apiKeyEnv: `ENV_${k}`, enabled: true })),
    capabilities: { maxContextTokens: 32_768, maxOutputTokens: 4_096, vision: "none", toolCalling: "native" },
    limits: { requestTimeoutMs: 60_000, maxConcurrent: 2, rpm: 0 },
    pricing: { inputPer1M: 0, outputPer1M: 0 },
    ...overrides,
  } as LLMProvider
}

// ===========================================================================
// PoolRotator — статистика на уровне эндпоинта
// ===========================================================================

describe("PoolRotator — раздельная статистика по эндпоинтам", () => {
  it("одинаковое имя модели у разных провайдеров ведётся раздельно", () => {
    const r = new PoolRotator()
    r.recordSuccess("openai", "glm-5", "k1", { latencyMs: 100, genMs: 1_000, outputTokens: 200 })
    r.recordSuccess("forge", "glm-5", "k1", { latencyMs: 100, genMs: 1_000, outputTokens: 20 })

    const a = r.snapshot("openai", "glm-5", "k1")
    const b = r.snapshot("forge", "glm-5", "k1")
    expect(a?.tasksDone).toBe(1)
    expect(b?.tasksDone).toBe(1)
    // Разные скорости — статистика не смешалась между провайдерами.
    expect(Math.round(a!.avgTps)).toBe(200)
    expect(Math.round(b!.avgTps)).toBe(20)
  })

  it("один ключ×модель на разных ключах провайдера — тоже раздельно", () => {
    const r = new PoolRotator()
    r.recordSuccess("openai", "gpt", "k1", { latencyMs: 100, genMs: 1_000, outputTokens: 100 })
    r.recordSuccess("openai", "gpt", "k2", { latencyMs: 100, genMs: 1_000, outputTokens: 50 })
    expect(Math.round(r.snapshot("openai", "gpt", "k1")!.avgTps)).toBe(100)
    expect(Math.round(r.snapshot("openai", "gpt", "k2")!.avgTps)).toBe(50)
  })

  it("snapshot неизмеренного эндпоинта — null", () => {
    const r = new PoolRotator()
    expect(r.snapshot("nope", "nope", "nope")).toBeNull()
  })
})

describe("Д29: learnedTpsFor — выученная скорость для вывода таймаута", () => {
  it("без замеров возвращает 0 («данных нет»)", () => {
    const r = new PoolRotator()
    expect(r.learnedTpsFor("p", "m")).toBe(0)
  })

  it("берёт минимум по ключам — ошибка уводит в сторону БОЛЬШЕГО таймаута", () => {
    const r = new PoolRotator()
    r.recordSuccess("p", "m", "fast", { latencyMs: 100, genMs: 1_000, outputTokens: 1_000 })
    r.recordSuccess("p", "m", "slow", { latencyMs: 100, genMs: 1_000, outputTokens: 200 })
    // Максимум дал бы самый короткий таймаут — именно этого избегаем: лучше
    // подождать лишнее, чем оборвать живой запрос.
    expect(Math.round(r.learnedTpsFor("p", "m"))).toBe(200)
  })

  it("не смешивает разные модели и провайдеры", () => {
    const r = new PoolRotator()
    r.recordSuccess("p", "m1", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 500 })
    r.recordSuccess("other", "m2", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 50 })
    expect(Math.round(r.learnedTpsFor("p", "m1"))).toBe(500)
    expect(r.learnedTpsFor("p", "m2")).toBe(0)
    expect(r.learnedTpsFor("nope", "m1")).toBe(0)
  })
})

describe("Д38: пессимизация медленного/непроходящего ЭНДПОИНТА (провайдер+модель)", () => {
  it("вечный неудачник перестаёт монополизировать калибровку", () => {
    // Повод: deepseek-v4-pro у nvidia отвечал дольше бюджета задачи, успеха не
    // было никогда ⇒ tasksDone навсегда 0. Раньше «недогретость» считалась по
    // успехам, поэтому он бесконечно забирал калибровочный слот и каждая задача
    // начиналась с него же.
    const r = new PoolRotator()
    const slow = ep("nvidia", "deepseek", "k")
    const good = ep("groq", "llama", "k")
    const cands = [slow, good]
    const o = opts({ warmupSuccesses: 3 })
    for (let i = 0; i < 3; i++) r.recordFailure("nvidia", "deepseek", "k", "error", "timeout")
    for (let i = 0; i < 3; i++) r.recordSuccess("groq", "llama", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 300 })
    // Тройной провал исчерпал калибровочные попытки и открыл breaker ⇒ остаётся рабочий.
    expect(r.select("pool", cands, o)?.stateKey).toBe(good.stateKey)
  })

  it("не имеющий ни одного успеха не считается самым быстрым", () => {
    // Неизвестная скорость раньше нормировалась в 1 (как у лидера), из-за чего
    // ни разу не отработавший эндпоинт обгонял реально измеренный быстрый.
    const r = new PoolRotator()
    const failing = ep("nvidia", "deepseek", "k")
    const good = ep("groq", "llama", "k")
    const o = opts({ warmupSuccesses: 1, exploreRatio: 0 })
    r.recordFailure("nvidia", "deepseek", "k", "error", "timeout")
    r.recordSuccess("groq", "llama", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 300 })
    expect(r.select("pool", [failing, good], o)?.stateKey).toBe(good.stateKey)
  })

  it("медленный эндпоинт уходит в конец, а та же модель у быстрого провайдера — нет", () => {
    // Ключевое требование: штраф привязан к паре провайдер+модель. Одна и та же
    // модель у другого провайдера может быть быстрой и не должна страдать.
    const r = new PoolRotator()
    const slowAtNvidia = ep("nvidia", "glm", "k")
    const fastAtGroq = ep("groq", "glm", "k")
    const o = opts({ warmupSuccesses: 1, exploreRatio: 0 })
    // Одинаковый TPS — различие только в задержке (isSlow: > 2.5× средней).
    r.recordSuccess("nvidia", "glm", "k", { latencyMs: 60_000, genMs: 1_000, outputTokens: 300 })
    r.recordSuccess("groq", "glm", "k", { latencyMs: 500, genMs: 1_000, outputTokens: 300 })
    expect(r.select("pool", [slowAtNvidia, fastAtGroq], o)?.stateKey).toBe(fastAtGroq.stateKey)
    // И наоборот: оставшись единственным кандидатом, быстрый эндпоинт той же
    // модели выбирается без штрафа — «медленным» помечен только nvidia-вариант.
    expect(r.select("pool", [fastAtGroq], o)?.stateKey).toBe(fastAtGroq.stateKey)
  })
})

describe("Д38: пессимизация под нагрузкой — какая доля трафика уходит медленному", () => {
  /**
   * Прогон серии выборов с обратной связью: за каждым select идёт recordSuccess с
   * задержкой, характерной для выбранного эндпоинта. Так воспроизводится реальная
   * динамика — ротация сама измеряет скорость и перестраивает порядок.
   */
  function simulate(iterations: number, exploreRatio: number) {
    const r = new PoolRotator()
    const slow = ep("nvidia", "deepseek-v4-pro", "k")
    const fast = ep("nvidia", "glm-5.2", "k")
    const cands = [slow, fast]
    const o = opts({ warmupSuccesses: 3, exploreRatio })
    const picks: Record<string, number> = {}
    for (let i = 0; i < iterations; i++) {
      const sel = r.select("pool", cands, o)
      if (!sel) continue
      picks[sel.stateKey] = (picks[sel.stateKey] ?? 0) + 1
      // Замеры по мотивам живых прогонов NVIDIA: deepseek ~60с, glm-5.2 ~2с.
      const isSlow = sel.stateKey === slow.stateKey
      r.recordSuccess(sel.ref.providerId, sel.ref.model, sel.ref.keyId, {
        latencyMs: isSlow ? 60_000 : 500,
        genMs: isSlow ? 60_000 : 2_000,
        outputTokens: 300,
      })
    }
    return { picks, slowKey: slow.stateKey, fastKey: fast.stateKey }
  }

  it("без исследования медленный почти не берётся (доля < 5%)", () => {
    const n = 200
    const { picks, slowKey, fastKey } = simulate(n, 0)
    const slowShare = (picks[slowKey] ?? 0) / n
    // Калибровка обязана его пощупать, но дальше он уходит в конец очереди.
    expect(slowShare).toBeLessThan(0.05)
    expect(picks[fastKey]).toBeGreaterThan(n * 0.9)
  })

  it("с дефолтным exploreRatio 0.15 медленный тоже почти не берётся", () => {
    // Регрессия на петлю обратной связи: штраф выбивал эндпоинт из exploit-группы,
    // из-за чего адаптивная доля explore росла и медленный получал ТЕМ БОЛЬШЕ
    // трафика, чем сильнее его штрафовали — замерено 24% до ограничения частоты
    // проб (SLOW_REPROBE_MIN_INTERVAL_MS), 1.3% после.
    const n = 300
    const { picks, slowKey, fastKey } = simulate(n, 0.15)
    const slowShare = (picks[slowKey] ?? 0) / n
    expect(slowShare).toBeLessThan(0.05)
    expect(picks[fastKey]).toBeGreaterThan(n * 0.9)
  })

  it("медленный всё же перепроверяется — редко, но регулярно", () => {
    // Пессимизация не должна превращаться в вечный бан: иначе ускорившийся
    // эндпоинт никогда не вернётся в ротацию.
    const n = 300
    const { picks, slowKey } = simulate(n, 0.15)
    expect(picks[slowKey] ?? 0).toBeGreaterThan(0)
  })

  it("ускорившийся эндпоинт возвращает себе трафик", () => {
    // Штраф не должен быть приговором: пессимизация основана на живых замерах.
    const r = new PoolRotator()
    const a = ep("nvidia", "deepseek-v4-pro", "k")
    const b = ep("nvidia", "glm-5.2", "k")
        const o = opts({ warmupSuccesses: 1, exploreRatio: 0 })
    // Сначала a медленный — выбирают b.
    for (let i = 0; i < 5; i++) {
      r.recordSuccess("nvidia", "deepseek-v4-pro", "k", { latencyMs: 60_000, genMs: 60_000, outputTokens: 300 })
      r.recordSuccess("nvidia", "glm-5.2", "k", { latencyMs: 500, genMs: 2_000, outputTokens: 300 })
    }
    expect(r.select("pool", [a, b], o)?.stateKey).toBe(b.stateKey)
    // Затем a резко ускоряется, b деградирует — порядок обязан перевернуться.
    for (let i = 0; i < 30; i++) {
      r.recordSuccess("nvidia", "deepseek-v4-pro", "k", { latencyMs: 300, genMs: 1_000, outputTokens: 600 })
      r.recordSuccess("nvidia", "glm-5.2", "k", { latencyMs: 90_000, genMs: 90_000, outputTokens: 100 })
    }
    expect(r.select("pool", [a, b], o)?.stateKey).toBe(a.stateKey)
  })
})

describe("PoolRotator — EWMA агрегаты TPS/TTFT/latency", () => {
  it("первый замер задаёт значение, второй сглаживается (EWMA alpha=0.3)", () => {
    const r = new PoolRotator()
    // 1-й: tps = 100 (outputTokens/genMs*1000), latency 200, ttft 50.
    r.recordSuccess("p", "m", "k", { latencyMs: 200, genMs: 1_000, outputTokens: 100, ttftMs: 50 })
    const s1 = r.snapshot("p", "m", "k")!
    expect(Math.round(s1.avgTps)).toBe(100)
    expect(s1.avgLatencyMs).toBe(200)
    expect(s1.avgTtftMs).toBe(50)

    // 2-й: tps сырой = 300, latency 400, ttft 150. EWMA = old*0.7 + new*0.3.
    r.recordSuccess("p", "m", "k", { latencyMs: 400, genMs: 1_000, outputTokens: 300, ttftMs: 150 })
    const s2 = r.snapshot("p", "m", "k")!
    expect(Math.round(s2.avgTps)).toBe(Math.round(100 * 0.7 + 300 * 0.3)) // 160
    expect(s2.avgLatencyMs).toBe(Math.round(200 * 0.7 + 400 * 0.3)) // 260
    expect(s2.avgTtftMs).toBe(Math.round(50 * 0.7 + 150 * 0.3)) // 80
    expect(s2.tasksDone).toBe(2)
  })

  it("workerTokens накапливаются суммой", () => {
    const r = new PoolRotator()
    r.recordSuccess("p", "m", "k", { latencyMs: 1, workerTokens: 100 })
    r.recordSuccess("p", "m", "k", { latencyMs: 1, workerTokens: 250 })
    expect(r.snapshot("p", "m", "k")!.workerTokens).toBe(350)
  })
})

describe("PoolRotator — circuit breaker эндпоинта", () => {
  it("3 подряд провала открывают breaker и исключают эндпоинт из выбора", () => {
    const r = new PoolRotator()
    const cands = [ep("p", "m", "k")]
    for (let i = 0; i < 3; i++) r.recordFailure("p", "m", "k", "error", "boom")
    expect(r.snapshot("p", "m", "k")!.consecutiveFailures).toBe(3)
    expect(r.select("pool", cands, opts({ strategy: "failover" }))).toBeNull()
  })

  it("rate-limited открывает breaker сразу (одна ошибка) и уважает retryAfter", () => {
    const r = new PoolRotator()
    const cands = [ep("p", "m", "k")]
    r.recordFailure("p", "m", "k", "rate-limited", "429", 30_000)
    expect(r.select("pool", cands, opts())).toBeNull()
    const s = r.snapshot("p", "m", "k")!
    expect(s.breakerOpenUntil).toBeGreaterThan(Date.now() + 20_000)
  })

  it("успешный probe закрывает breaker (авто-восстановление для free)", () => {
    const r = new PoolRotator()
    const cands = [ep("p", "m", "k")]
    for (let i = 0; i < 3; i++) r.recordFailure("p", "m", "k", "error")
    expect(r.select("pool", cands, opts())).toBeNull()
    r.setProbeResult("p", "m", "k", "ok", undefined, 120)
    expect(r.snapshot("p", "m", "k")!.breakerOpenUntil).toBe(0)
    expect(r.select("pool", cands, opts())).not.toBeNull()
  })

  it("успешная задача тоже сбрасывает breaker", () => {
    const r = new PoolRotator()
    for (let i = 0; i < 3; i++) r.recordFailure("p", "m", "k", "error")
    r.recordSuccess("p", "m", "k", { latencyMs: 50, genMs: 1_000, outputTokens: 10 })
    expect(r.snapshot("p", "m", "k")!.breakerOpenUntil).toBe(0)
    expect(r.snapshot("p", "m", "k")!.consecutiveFailures).toBe(0)
  })
})

describe("PoolRotator — учёт размера контекста при выборе (§4)", () => {
  it("исключает эндпоинт, чья модель не вмещает промпт + резерв ответа", () => {
    const r = new PoolRotator()
    const small = ep("p", "small", "k", 8_000, 1_000)
    const big = ep("p", "big", "k", 200_000, 1_000)
    expect(r.select("pool", [small, big], opts({ strategy: "failover", neededPromptTokens: 7_000 }))?.ref.model).toBe("small")
    const pick = r.select("pool", [small, big], opts({ strategy: "failover", neededPromptTokens: 8_001 }))
    expect(pick?.ref.model).toBe("big")
  })

  it("если не влезает ни в один — select=null, hasFitting=false", () => {
    const r = new PoolRotator()
    const cands = [ep("p", "small", "k", 8_000, 1_000)]
    expect(r.select("pool", cands, opts({ neededPromptTokens: 500_000 }))).toBeNull()
    expect(r.hasFitting(cands, 500_000)).toBe(false)
    expect(r.hasFitting(cands, 1_000)).toBe(true)
  })
})

describe("PoolRotator — стратегии выбора", () => {
  it("fastest-tokens выбирает эндпоинт с максимальным TPS", () => {
    const r = new PoolRotator()
    const fast = ep("p", "fast", "k")
    const slow = ep("p", "slow", "k")
    r.recordSuccess("p", "fast", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 300 })
    r.recordSuccess("p", "slow", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 30 })
    expect(r.select("pool", [fast, slow], opts({ strategy: "fastest-tokens" }))?.ref.model).toBe("fast")
  })

  it("failover держится первого пригодного эндпоинта", () => {
    const r = new PoolRotator()
    const a = ep("p", "a", "k")
    const b = ep("p", "b", "k")
    expect(r.select("pool", [a, b], opts({ strategy: "failover" }))?.ref.model).toBe("a")
  })

  it("round-robin крутит курсор отдельно по каждому пулу", () => {
    const r = new PoolRotator()
    const a = ep("p", "a", "k")
    const b = ep("p", "b", "k")
    const cands = [a, b]
    const o = opts({ strategy: "round-robin" })
    // Пул "x": a, b, a — курсор растёт.
    expect(r.select("x", cands, o)?.ref.model).toBe("a")
    expect(r.select("x", cands, o)?.ref.model).toBe("b")
    expect(r.select("x", cands, o)?.ref.model).toBe("a")
    // Пул "y": собственный курсор — снова с начала.
    expect(r.select("y", cands, o)?.ref.model).toBe("a")
  })

  it("sticky удерживает текущий эндпоинт задачи, даже если он не быстрейший", () => {
    const r = new PoolRotator()
    const fast = ep("p", "fast", "k")
    const slow = ep("p", "slow", "k")
    r.recordSuccess("p", "fast", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 300 })
    r.recordSuccess("p", "slow", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 30 })
    const pick = r.select("pool", [fast, slow], opts({ strategy: "fastest-tokens", stickyTo: slow.stateKey }))
    expect(pick?.ref.model).toBe("slow")
  })

  it("adaptive-speed: калибрует недогретые, затем эксплуатирует быстрейший", () => {
    const r = new PoolRotator()
    const fast = ep("p", "fast", "k")
    const slow = ep("p", "slow", "k")
    const o = opts({ strategy: "adaptive-speed", exploreRatio: 0, warmupSuccesses: 2 })
    // Фаза калибровки: оба недогреты → отдаётся наименее изученный.
    const first = r.select("pool", [fast, slow], o)!
    expect(first).not.toBeNull()
    r.recordSuccess(first.ref.providerId, first.ref.model, first.ref.keyId, { latencyMs: 100, genMs: 1_000, outputTokens: 10 })
    const second = r.select("pool", [fast, slow], o)!
    // Второй выбор — другой эндпоинт (равномерная калибровка).
    expect(second.ref.model).not.toBe(first.ref.model)

    // Догреваем оба до warmup=2 и делаем fast заметно быстрее.
    for (let i = 0; i < 2; i++) {
      r.recordSuccess("p", "fast", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 300 })
      r.recordSuccess("p", "slow", "k", { latencyMs: 100, genMs: 1_000, outputTokens: 30 })
    }
    // Рабочая фаза, explore=0 → стабильно быстрейший.
    expect(r.select("pool", [fast, slow], o)?.ref.model).toBe("fast")
  })
})

// ===========================================================================
// Миграция и нормализация пулов (§5.9)
// ===========================================================================

describe("normalizePool — валидация одной записи", () => {
  it("не-объект и битый id → null с warning", () => {
    const warns: string[] = []
    expect(normalizePool(null, (m) => warns.push(m))).toBeNull()
    expect(normalizePool({ id: "Bad Id!" }, (m) => warns.push(m))).toBeNull()
    expect(warns.length).toBe(2)
  })

  it("валидный slug: дефолты стратегии/exploreRatio/sticky/warmup", () => {
    const p = normalizePool({ id: "my-pool" })!
    // Имя и роль пула диктуются кодом: пулов ровно два, оператор их не переименовывает.
    expect(p.name).toBe("LLM воркеры")
    expect(p.role).toBe("workers")
    // normalizeRotation по умолчанию → failover (adaptive-speed ставит только makeDefaultPool).
    expect(p.strategy).toBe("failover")
    expect(p.exploreRatio).toBe(0.15)
    expect(p.sticky).toBe(true)
    expect(p.warmupSuccesses).toBe(3)
    expect(p.isDefault).toBe(false)
  })

  it("exploreRatio вне [0..1] и битый warmup заменяются дефолтами", () => {
    const p = normalizePool({ id: "p", exploreRatio: 9, warmupSuccesses: -4, sticky: false })!
    expect(p.exploreRatio).toBe(0.15)
    expect(p.warmupSuccesses).toBe(3)
    expect(p.sticky).toBe(false)
  })

  it("дедуп эндпоинтов и отсев неполных ссылок", () => {
    const p = normalizePool({
      id: "p",
      endpoints: [
        { providerId: "a", model: "m", keyId: "k" },
        { providerId: "a", model: "m", keyId: "k" }, // дубль
        { providerId: "a", model: "m" }, // неполная
      ],
    })!
    expect(p.endpoints).toHaveLength(1)
  })
})

describe("normalizePools — инварианты и миграция", () => {
  it("пустой вход + провайдеры → создаётся ровно один дефолт-пул со всеми включёнными эндпоинтами", () => {
    const providers = [prov("a", ["m1", "m2"], ["k1"])]
    const pools = normalizePools([], providers)
    const defaults = pools.filter((p) => p.isDefault)
    expect(defaults).toHaveLength(1)
    expect(defaults[0].id).toBe(DEFAULT_POOL_ID)
    // Все включённые эндпоинты покрыты дефолт-пулом.
    const want = new Set(enumerateEndpoints(providers, true).map(endpointRefKey))
    const got = new Set(defaults[0].endpoints.map(endpointRefKey))
    expect(got).toEqual(want)
  })

  it("протухшие ссылки (исчез провайдер/модель/ключ) вычищаются", () => {
    const providers = [prov("a", ["m1"], ["k1"])]
    const raw = [
      {
        id: "router",
        endpoints: [
          { providerId: "a", model: "m1", keyId: "k1" }, // валидная
          { providerId: "ghost", model: "x", keyId: "z" }, // протухшая
          { providerId: "a", model: "gone", keyId: "k1" }, // модель исчезла
        ],
      },
    ]
    const pools = normalizePools(raw, providers)
    const router = pools.find((p) => p.id === "router")!
    expect(router.endpoints).toHaveLength(1)
    expect(endpointRefKey(router.endpoints[0])).toBe(endpointRefKey({ providerId: "a", model: "m1", keyId: "k1" }))
  })

  it("новые включённые эндпоинты, не покрытые пулом воркеров, уходят в него", () => {
    const providers = [prov("a", ["m1"], ["k1"]), prov("b", ["m2"], ["k1"])]
    // Пул воркеров покрывает только a/m1; b/m2 нигде не отмечен.
    const raw = [{ id: DEFAULT_POOL_ID, endpoints: [{ providerId: "a", model: "m1", keyId: "k1" }] }]
    const pools = normalizePools(raw, providers)
    const def = pools.find((p) => p.isDefault)!
    const bKey = endpointRefKey({ providerId: "b", model: "m2", keyId: "k1" })
    expect(def.endpoints.map(endpointRefKey)).toContain(bKey)
  })

  it("покрытие считается только по пулу воркеров: модель в ROUTER всё равно автодобавляется в воркеров", () => {
    // Регрессия: если считать покрытие по всем пулам, то выбор модели
    // оркестратором тихо вычёркивал бы её из исполнителей.
    const providers = [prov("a", ["m1"], ["k1"])]
    const raw = [
      { id: DEFAULT_POOL_ID, endpoints: [] },
      { id: "router", endpoints: [{ providerId: "a", model: "m1", keyId: "k1" }] },
    ]
    const pools = normalizePools(raw, providers)
    const key = endpointRefKey({ providerId: "a", model: "m1", keyId: "k1" })
    expect(pools.find((p) => p.id === DEFAULT_POOL_ID)!.endpoints.map(endpointRefKey)).toContain(key)
    expect(pools.find((p) => p.id === "router")!.endpoints.map(endpointRefKey)).toContain(key)
  })

  it("дубль id пула отбрасывается со вторым предупреждением", () => {
    const warns: string[] = []
    const pools = normalizePools(
      [
        { id: "router", endpoints: [] },
        { id: "router", endpoints: [] },
      ],
      [prov("a", ["m1"], ["k1"])],
      (m) => warns.push(m),
    )
    expect(pools.filter((p) => p.id === "router")).toHaveLength(1)
    expect(warns.some((w) => w.includes("дубль"))).toBe(true)
  })

  it("несистемные пулы отбрасываются: остаются четыре системных пула", () => {
    const warns: string[] = []
    const pools = normalizePools(
      [{ id: "custom", endpoints: [{ providerId: "a", model: "m1", keyId: "k1" }] }],
      [prov("a", ["m1"], ["k1"])],
      (m) => warns.push(m),
    )
    expect(pools.map((p) => p.id).sort()).toEqual([DEFAULT_POOL_ID, "router", "vision", "summary"].sort())
    expect(warns.some((w) => w.includes("не системный"))).toBe(true)
  })

  it("несколько записей с isDefault → остаётся ровно один дефолт", () => {
    const pools = normalizePools(
      [
        { id: "default", isDefault: true, endpoints: [] },
        { id: "other", isDefault: true, endpoints: [] },
      ],
      [prov("a", ["m1"], ["k1"])],
    )
    expect(pools.filter((p) => p.isDefault)).toHaveLength(1)
    expect(pools.find((p) => p.isDefault)!.id).toBe(DEFAULT_POOL_ID)
  })
})
