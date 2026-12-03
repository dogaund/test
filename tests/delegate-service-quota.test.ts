/**
 * [unit]/[service] Квоты, ротация и пейсинг пула делегирования: календарные удержания, размерности окна токенов, quotaMetric из 429, переназначение во время паузы пейсера, пороги после ротации, свитч окна; системный прокси.
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, it, expect, afterEach, vi } from "vitest"
import { PoolRotator, type QuotaWindowConfig } from "@/lib/mcp-hub/delegate/rotation"
import { parseQuotaErrorBody } from "@/lib/mcp-hub/delegate/llm-client"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"
import { readSystemProxy } from "@/lib/mcp-hub/delegate/system-proxy"

describe("из audit-regressions", () => {

process.env.AUDIT_KEY = "sk-audit"

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

const DAY_CFG: QuotaWindowConfig = { window: "day", resetHour: 0, resetDay: 1, slowdownFactor: 0 }
const WEEK_CFG: QuotaWindowConfig = { window: "week", resetHour: 0, resetDay: 1, slowdownFactor: 0 }

function rotator(cfg: QuotaWindowConfig): PoolRotator {
  const r = new PoolRotator()
  r.setQuotaConfigResolver(() => cfg)
  return r
}

afterEach(() => {
  vi.useRealTimers()
})

describe("Н10: свежие заголовки снимают устаревшее календарное удержание", () => {
  it("remaining > 0 по суточной размерности освобождает ключ, а не держит до утра", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    const now = Date.now()

    // Днём ключ упёрся в суточный лимит запросов → удержание до 00:00 UTC.
    r.recordFailure("p", "m", "k", "quota", "requests per day exceeded", null)
    const heldBefore = r.snapshot("p", "m", "k")!.heldUntilByDim.rpd!
    expect(heldBefore).toBe(dayResetOf(DAY_CFG, now))

    // Провайдер сбросил окно раньше нашей календарной модели и честно сообщает
    // остаток. Держать ключ дальше — терять часы работы пула на пустом месте.
    r.applyRateLimitHeaders("p", "m", "k", { rpd: { limit: 250, remaining: 100 } }, now)

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.heldUntilByDim.rpd ?? 0).toBe(0)
    // Потребление при этом синхронизировано под заголовок: 250 - 100 = 150.
    expect(snap.dayRequests).toBe(150)
  })

  it("remaining == 0 удержание НЕ снимает (иначе мы бы били в тот же лимит)", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    const now = Date.now()
    r.recordFailure("p", "m", "k", "quota", "requests per day exceeded", null)
    const held = r.snapshot("p", "m", "k")!.heldUntilByDim.rpd!

    r.applyRateLimitHeaders("p", "m", "k", { rpd: { limit: 250, remaining: 0 } }, now)

    expect(r.snapshot("p", "m", "k")!.heldUntilByDim.rpd).toBe(held)
  })

  it("токеновое удержание снимается вместе с легаси-полем quotaHeldUntil", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    const now = Date.now()
    r.recordFailure("p", "m", "k", "quota", "daily token limit exceeded", null)
    expect(r.snapshot("p", "m", "k")!.heldUntilByDim["tokens-day"]).toBeGreaterThan(now)

    r.applyRateLimitHeaders("p", "m", "k", { "tokens-day": { limit: 1_000_000, remaining: 400_000 } }, now)

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.heldUntilByDim["tokens-day"] ?? 0).toBe(0)
    // Легаси-поле не должно «переживать» снятие: иначе старые проверки
    // доступности продолжали бы считать ключ удержанным.
    expect(snap.quotaHeldUntil).toBe(0)
  })

  it("успех параллельной задачи НЕ снимает квотное удержание, поставленное 429 без размерности", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)

    // 429 без распознаваемого текста, но с большим Retry-After → квота окна.
    // Размерность неизвестна, поэтому удержание живёт ТОЛЬКО в легаси-поле.
    r.recordFailure("p", "m", "k", "quota", undefined, 6 * HOUR_MS)
    const held = r.snapshot("p", "m", "k")!.quotaHeldUntil
    expect(held).toBeGreaterThan(Date.now())

    // Задача А стартовала до исчерпания квоты и финиширует уже после удержания.
    r.recordSuccess("p", "m", "k", { latencyMs: 100, genMs: 1000, outputTokens: 50 })

    // Удержание обязано выжить: иначе следующий запрос гарантированно ловит 429.
    expect(r.snapshot("p", "m", "k")!.quotaHeldUntil).toBe(held)

    // Снимает его только сброс окна (rollWindow при следующем обращении).
    vi.setSystemTime(new Date("2026-07-23T01:00:00.000Z"))
    expect(r.snapshot("p", "m", "k")!.quotaHeldUntil).toBe(0)
  })

  it("квотное попадание не портит надёжность и не копит счётчик отказов breaker", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    r.recordSuccess("p", "m", "k", { latencyMs: 100, genMs: 1000, outputTokens: 100 })

    // Три дня подряд ключ упирается в суточный лимит — это штатная работа
    // бесплатного тарифа, а не отказ: reliability и счётчик отказов не растут.
    for (let i = 0; i < 3; i++) r.recordFailure("p", "m", "k", "quota", "requests per day exceeded", null)

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.quotaHits).toBe(3)
    expect(snap.tasksFailed).toBe(0)
    expect(snap.consecutiveFailures).toBe(0)

    // Реальная ошибка после квот считается с нуля, а не «третьей подряд»,
    // поэтому breaker не открывается досрочно.
    r.recordFailure("p", "m", "k", "error", "socket hang up", null)
    expect(r.snapshot("p", "m", "k")!.consecutiveFailures).toBe(1)
    expect(r.snapshot("p", "m", "k")!.breakerOpenUntil).toBe(0)
  })
})

describe("Н3: легаси-окно токенов синхронизируется только своей размерностью", () => {
  it("при суточном окне провайдера НЕДЕЛЬНЫЙ заголовок не перетирает windowTokens", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    const now = Date.now()

    // Провайдер отдаёт оба заголовка сразу — типичная ситуация.
    r.applyRateLimitHeaders(
      "p",
      "m",
      "k",
      {
        "tokens-day": { limit: 1_000_000, remaining: 900_000 }, // использовано 100k
        "tokens-week": { limit: 5_000_000, remaining: 1_000_000 }, // использовано 4M
      },
      now,
    )

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.dayTokens).toBe(100_000)
    expect(snap.weekTokens).toBe(4_000_000)
    // Окно провайдера — сутки, значит легаси-шкала обязана показывать 100k.
    // Раньше её перетирал недельный заголовок (4M) — и UI, и предиктивное
    // удержание считали по чужой шкале, завышая расход в 40 раз.
    expect(snap.windowTokens).toBe(100_000)
  })

  it("при недельном окне провайдера windowTokens берётся из НЕДЕЛЬНОЙ размерности", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(WEEK_CFG)
    const now = Date.now()

    r.applyRateLimitHeaders(
      "p",
      "m",
      "k",
      {
        "tokens-week": { limit: 5_000_000, remaining: 1_000_000 },
        "tokens-day": { limit: 1_000_000, remaining: 900_000 },
      },
      now,
    )

    expect(r.snapshot("p", "m", "k")!.windowTokens).toBe(4_000_000)
  })
})

describe("Н3 п.5: часовая и недельная размерности видны наружу", () => {
  it("публичная проекция отдаёт rph и rpw (иначе UI их никогда не покажет)", () => {
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"))
    const r = rotator(DAY_CFG)
    const now = Date.now()
    const provider = {
      id: "p",
      label: "P",
      protocol: "openai",
      baseUrl: "http://localhost:9/v1",
      rotation: "failover",
      freeTokens: true,
      keys: [{ id: "k", env: "AUDIT_KEY", enabled: true }],
      models: [{ id: "m", enabled: true, contextTokens: 128_000 }],
      capabilities: { maxContextTokens: 128_000, maxOutputTokens: 4_096, vision: false, toolCalling: "native" },
    } /* contract-cast: частичный стенд «provider»: заполнены только поля, нужные сценарию */ as never

    // Учим лимиты часа и недели из заголовков и делаем реальный запрос.
    r.applyRateLimitHeaders("p", "m", "k", { rph: { limit: 100, remaining: 60 }, rpw: { limit: 2_000, remaining: 1_100 } }, now)
    r.noteRequestStart("p", "m", "k", now)
    r.noteRequestEnd("p", "m", "k")
    r.recordSuccess("p", "m", "k", { latencyMs: 10, genMs: 20, outputTokens: 5 })

    const dims = r.publicStatsForProvider(provider)[0]!.quota!.dims
    const byDim = new Map(dims.map((d) => [d.dimension, d]))
    expect(byDim.get("rph")?.limit).toBe(100)
    expect(byDim.get("rpw")?.limit).toBe(2_000)
    // И у каждой — осмысленный момент сброса своего окна.
    expect(byDim.get("rph")!.resetAt).toBeLessThanOrEqual(now + HOUR_MS)
    expect(byDim.get("rpw")!.resetAt).toBeGreaterThan(now)
  })

  it("оператор может объявить rph/rpw в declaredLimits (засев профиля)", () => {
    const warns: string[] = []
    const p = validateProvider(
      {
        id: "p",
        label: "P",
        protocol: "openai",
        baseUrl: "http://localhost:9/v1",
        keys: [{ id: "k", env: "AUDIT_KEY" }],
        models: [{ id: "m", declaredLimits: { rph: 100, rpw: 2000, rpd: 250, nonsense: 5, rpm: 0 } }],
      },
      (m) => warns.push(m),
    )
    expect(p).not.toBeNull()
    const declared = p!.models[0]!.declaredLimits!
    expect(declared.rph).toBe(100)
    expect(declared.rpw).toBe(2000)
    expect(declared.rpd).toBe(250)
    // Мусор отбрасывается; явный 0 сохраняется как безлимит (Н8).
    expect("nonsense" in declared).toBe(false)
    expect(declared.rpm).toBe(0)
  })
})

describe("Н7: quotaMetric из тела 429 раскладывается по всем размерностям", () => {
  function bodyWith(metric: string, value: string): string {
    return JSON.stringify({
      error: {
        code: 429,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaMetric: metric, quotaValue: value }],
          },
        ],
      },
    })
  }

  it("часовая метрика запросов → rph, недельная → rpw", () => {
    const hour = parseQuotaErrorBody(bodyWith("generate_requests_per_hour", "100"))
    expect(hour.limits.rph?.limit).toBe(100)
    expect(hour.limits.rpm).toBeUndefined()

    const week = parseQuotaErrorBody(bodyWith("generate_requests_per_week", "2000"))
    expect(week.limits.rpw?.limit).toBe(2000)
  })

  it("недельная ТОКЕНОВАЯ метрика → tokens-week", () => {
    const r = parseQuotaErrorBody(bodyWith("generate_input_tokens_per_week", "5000000"))
    expect(r.limits["tokens-week"]?.limit).toBe(5_000_000)
  })

  it("часовая токеновая метрика игнорируется (такой размерности в модели нет)", () => {
    // Важнее промолчать, чем приписать часовой лимит минутному окну tpm — иначе
    // ротатор мгновенно «увидел» бы огромный tpm и снял бы всякий троттлинг.
    const r = parseQuotaErrorBody(bodyWith("generate_input_tokens_per_hour", "500000"))
    expect(Object.keys(r.limits)).toHaveLength(0)
  })

  it("минутные и суточные метрики продолжают работать как раньше", () => {
    expect(parseQuotaErrorBody(bodyWith("generate_requests_per_minute", "15")).limits.rpm?.limit).toBe(15)
    expect(parseQuotaErrorBody(bodyWith("generate_requests_per_day", "250")).limits.rpd?.limit).toBe(250)
    expect(parseQuotaErrorBody(bodyWith("generate_input_tokens_per_minute", "250000")).limits.tpm?.limit).toBe(250_000)
  })
})

/** Момент сброса суточного окна для конфига (дублирует модель ротатора). */
function dayResetOf(cfg: QuotaWindowConfig, now: number): number {
  const d = new Date(now)
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), cfg.resetHour)
  return (start > now ? start - DAY_MS : start) + DAY_MS
}
})

describe("из audit-service-regressions", () => {

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

/** Сервер, всегда отдающий финальный отчёт (последний ответ «залипает»). */
async function okServer(): Promise<FakeLLMServer> {
  const s = await server()
  s.enqueue({ kind: "text", text: finalReport("ok") })
  return s
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor(cond: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await sleep(20)
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

describe("Д11: переназначение во время паузы пейсера возвращает задачу в очередь", () => {
  it("удаление провайдера в момент паузы Н9 → задача переезжает и завершается, а не падает таймаутом", async () => {
    const s1 = await okServer()
    // rpm=3 объявлен оператором: эндпоинт остаётся ПРИГОДНЫМ (предиктивная
    // проверка пропускает второй запрос), но пейсер выдерживает интервал
    // 60000/3 × 1.05 ≈ 21 с — именно то состояние, в котором ловится дефект.
    const h = harness([{ id: "p", baseUrl: s1.baseUrl, models: [{ id: "fake-model", declaredLimits: { rpm: 3 } }] }])

    const first = await h.service.callDelegate({ task: "первая" })
    expect(first.status).toBe("done")
    expect(s1.completionCount).toBe(1)

    // Вторая задача занимает единственного провайдера и встаёт в паузу пейсера.
    const second = await h.service.callDelegate({ task: "вторая", async: true })
    await waitFor(() => h.service.getTask(second.task_id)?.status === "running")
    await sleep(200)
    expect(h.service.getTask(second.task_id)?.status).toBe("running")
    expect(s1.completionCount).toBe(1) // HTTP-запрос ещё не выпущен

    // Появляется второй провайдер, а первый удаляют — §B.2.5 обязан перевезти
    // задачу, а не похоронить её как `failed/timeout`.
    const s2 = await okServer()
    expect(h.service.upsertProvider(providerRaw({ id: "q", baseUrl: s2.baseUrl })).ok).toBe(true)
    expect(h.service.deleteProvider("p")).toBe(true)

    await waitFor(() => {
      const t = h.service.getTask(second.task_id)
      return !!t && t.status !== "running" && t.status !== "queued"
    })
    const t = h.service.getTask(second.task_id)!
    expect(t.status).toBe("done")
    expect(t.provider).toBe("q")
    // Задача не оставила за собой «зависшего» признака переназначения: её слот
    // освобождён и пул снова принимает работу.
    const third = await h.service.callDelegate({ task: "третья" })
    expect(third.status).toBe("done")
  })
})

describe("Д12: ротация пары по 429 пересчитывает пороги под окно НОВОЙ модели (К4)", () => {
  it("после 429 на модели с окном 1M задача уезжает на 100k и лестница контекста срабатывает", async () => {
    const s = await server()
    // 12 итераций с «толстым» инструментом (каждый результат режется входным
    // бюджетом до ~8000 символов ≈ 2k токенов) растят историю до ~12.4k токенов.
    //
    // Порог считается по usedTokens() = историяTok + maxOutputTokens(4096) +
    // POOL_SYSTEM_OVERHEAD_TOKENS(512), то есть ~17057 токенов.
    // Для окна 1M (soft = 1e6 × 0.95 × 0.9 = 855000) это мелочь — лестница молчит.
    // Окно берём 16k: soft = 16000 × 0.95 × 0.9 = 13680 < 17057, поэтому после
    // ротации пре-флайт К5 ОБЯЗАН сжать историю перед отправкой.
    // (окно 20k здесь НЕ годится: soft = 17100 > 17057 — корректный код
    // осознанно не сжимает, запас ещё есть, и тест ловил бы не тот эффект).
    const SMALL_WINDOW = 16_000
    const SMALL_SOFT = Math.floor(SMALL_WINDOW * 0.95) * 0.9
    const calls = Array.from({ length: 12 }, (_, i) => ({
      kind: "tool_calls" as const,
      calls: [{ name: "dump", args: { i } }],
    }))
    s.enqueue(
      ...calls,
      { kind: "error", status: 429 },
      { kind: "text", text: finalReport("готово") }, // залипает: выжимка + отчёт
    )
    const h = harness([
      {
        id: "p",
        baseUrl: s.baseUrl,
        maxContextTokens: 1_000_000,
        // Первая модель названа так же, как первичная модель стенда: иначе
        // валидатор добавил бы её третьим эндпоинтом и калибровка стартовала
        // бы с неё.
        models: [
          { id: "fake-model", contextTokens: 1_000_000 },
          { id: "small", contextTokens: SMALL_WINDOW },
        ],
      },
    ])
    h.host.addTool("dump", { handler: () => textResult("x".repeat(40_000)) })

    const res = await h.service.callDelegate({ task: "растим историю", tools: ["dump"] })

    expect(res.status).toBe("done")
    // Стартовали на модели с окном 1M (калибровка идёт по порядку эндпоинтов).
    expect(s.requests[0]?.body?.model).toBe("fake-model")
    const t = h.service.getTask(res.task_id)!
    // 429 увёл задачу на модель с окном 20k…
    expect(t.model).toBe("small")

    // …и пороги К4 приехали вместе с ней. Наблюдаем это по РАЗМЕРУ промпта:
    // последний запрос к «small» обязан быть заметно меньше последнего запроса
    // к модели с окном 1M. Без прокидывания окна пороги остались бы от 1M,
    // лестница не сработала бы и в модель с окном 20k уехала бы вся история —
    // то есть гарантированный context-400 вместо продолжения работы.
    const payload = (r: (typeof s.requests)[number]) => JSON.stringify(r.body?.messages ?? []).length
    // Сравниваем только ОСНОВНЫЕ запросы (полная история). Служебные вызовы
    // лестницы (заметка/выжимка) уходят одним сообщением role=user и к порогам
    // контекста отношения не имеют — иначе «последний запрос» оказался бы ими.
    const isMain = (r: (typeof s.requests)[number]) =>
      ((r.body?.messages ?? []) as Array<{ role: string }>).some((m) => m.role === "system")
    const mains = s.requests.filter(isMain)
    const lastBig = [...mains].reverse().find((r) => r.body?.model === "fake-model")!
    const lastSmall = [...mains].reverse().find((r) => r.body?.model === "small")!
    // История на большом окне перевалила мягкий порог МАЛОГО окна — иначе
    // сжимать после ротации было бы нечего и тест ничего не проверял бы.
    // Порог сравнивается с usedTokens() = историяTok + maxOutput + оверхед,
    // поэтому резерв на ответ добавляем и здесь (иначе сравнение неоднородно).
    const RESERVE_TOKENS = 4_096 + 512
    expect(payload(lastBig) / 4 + RESERVE_TOKENS).toBeGreaterThan(SMALL_SOFT)
    // Пре-флайт К5 сработал: в модель с малым окном ушла заметно короче история.
    expect(payload(lastSmall)).toBeLessThan(payload(lastBig))
    // Сжатая история влезает в окно новой пары с учётом резерва на ответ.
    expect(payload(lastSmall) / 4).toBeLessThan(SMALL_WINDOW * 0.95 - 4_096)
  })
})

describe("Д13: свитч окна на другого провайдера не рассинхронизирует учёт", () => {
  const OVERFLOW_BODY = JSON.stringify({
    error: { message: "This model's maximum context length is 8192 tokens, however you requested 9000 tokens" },
  })

  it("успех записан фактическому эндпоинту, а не тому, с которого задача стартовала", async () => {
    const small = await server()
    const big = await server()
    small.enqueue(
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
      { kind: "error", status: 400, body: OVERFLOW_BODY },
    )
    big.enqueue({ kind: "text", text: finalReport("влезло") })

    // Оба провайдера обслуживают модель с ОДНИМ id: именно поэтому подмена
    // providerId в учёте раньше проходила незамеченной — ключ состояния
    // отличался только провайдером.
    const h = harness([
      {
        id: "small",
        baseUrl: small.baseUrl,
        pricing: { inputPer1M: 1, outputPer1M: 1 },
        models: [{ id: "fake-model", contextTokens: 8_192 }],
      },
      {
        id: "big",
        baseUrl: big.baseUrl,
        pricing: { inputPer1M: 5, outputPer1M: 5 },
        models: [{ id: "fake-model", contextTokens: 128_000 }],
      },
    ])

    const res = await h.service.callDelegate({ task: "задача с большим контекстом" })
    expect(res.status).toBe("done")
    expect(res.provider).toBe("big")

    const stats = h.service.listPoolsPublic()[0]!.endpointStats
    const bigStat = stats.find((e) => e.providerId === "big")!
    const smallStat = stats.find((e) => e.providerId === "small")!
    // Успех, EWMA скорости и доля трафика — у того эндпоинта, который реально
    // отработал задачу.
    expect(bigStat.tasksDone).toBe(1)
    expect(bigStat.trafficShare).toBe(1)
    // И ни одного «фантомного» успеха у прежнего провайдера с чужой моделью.
    expect(smallStat.tasksDone).toBe(0)
  })
})
})

describe("из tz13-c17-audit-fixes", () => {

// ---------------------------------------------------------------------------
// D-09 (P2): readSystemProxy вне Windows деградирует до прямого соединения
// ---------------------------------------------------------------------------

describe("c17 · D-09 (P2): readSystemProxy без переменных окружения", () => {
  it("не бросает исключение, а возвращает выключенный прокси", async () => {
    const names = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"] as const
    const saved = names.map(n => [n, process.env[n]] as const)
    for (const n of names) delete process.env[n]
    try {
      if (process.platform === "win32") return // на Windows реестр — свой путь
      const snapshot = await readSystemProxy()
      expect(snapshot.enabled).toBe(false)
      expect(snapshot.server).toBe("")
    } finally {
      for (const [n, v] of saved) if (v !== undefined) process.env[n] = v
    }
  })
})
})
