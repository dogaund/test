/**
 * Д39 — суточный лимит записывался как минутный. Регрессия на ОБА барьера.
 *
 * Причина (см. STATUS.md): период окна выводится из арифметики протекающего
 * ведра `full = limit × reset / consumed`. При исчерпанном ведре `consumed → limit`,
 * поэтому `full → reset`, и суточное окно стягивается к минутному. У groq
 * `x-ratelimit-limit-requests: 1000` — СУТОЧНЫЙ лимит, но приходит с
 * `reset ≈ 86.4 с`, что маскирует его под минутный и вдобавок проходит под
 * пороговой эвристикой `reset ≤ 90 с → rpm`.
 *
 * Барьер 1 (парсер, llm-client): не доверять ведру, потраченному больше ~80 %.
 * Барьер 2 (профиль, rotation): не переносить уже выученное число из более
 * длинного окна в более короткое.
 *
 * ПОЗИТИВНЫЙ КОНТРОЛЬ — замер, а не обещание. Барьеры снимались на живом коде
 * (подстановка `if (false)`), набор прогонялся, результат:
 *
 *   барьер 1 снят  → падают 2: «исчерпанное ведро» и «потрачено 99 %»
 *   барьер 2 снят  → падают 3: «то же число из длинного окна», «declared rpm
 *                     не перезаписывается», «tpm не наследует суточное»
 *   оба сняты      → падают 6 (те же 5 плюс сквозной сценарий)
 *
 * Из матрицы виден неочевидный факт: сквозной сценарий падает ТОЛЬКО когда сняты
 * оба барьера — по отдельности каждый из них закрывает живой дефект Д39
 * самостоятельно. Это не избыточность ради красоты: барьер 1 отсекает неверную
 * классификацию в момент разбора (в профиль не попадает ничего), барьер 2
 * защищает профиль от того же числа, пришедшего любым другим путём (полное
 * ведро, тело ответа Gemini, 429-оценка). Убирать один, полагаясь на другой,
 * нельзя — у них разные области действия, а совпадают они лишь на этом примере.
 */
import { describe, it, expect } from "vitest"
import { PoolRotator } from "../lib/mcp-hub/delegate/rotation"
import { parseRateLimitHeaders } from "../lib/mcp-hub/delegate/llm-client"

/** Заголовки семейства x-ratelimit-* (OpenAI/Groq/Mistral) из простого объекта. */
function h(o: Record<string, string>): Headers {
  return new Headers(o)
}

// ===========================================================================
// Барьер 1 — порог доверия к ведру (парсер заголовков)
// ===========================================================================
describe("Д39 барьер 1: порог доверия к ведру", () => {
  it("полное ведро: суточный лимит groq выводится как rpd (арифметика надёжна)", () => {
    // Потрачен 1 запрос из 1000 → full = 1000 × 86.4 с = ровно 24 ч.
    const out = parseRateLimitHeaders(
      h({
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "999",
        "x-ratelimit-reset-requests": "86.4s",
      }),
    )
    expect(out.rpd).toMatchObject({ limit: 1000 })
    expect(out.rpm).toBeUndefined()
  })

  it("исчерпанное ведро (remaining=0, состояние 429): размерность не выводится вовсе", () => {
    // ПОЗИТИВНЫЙ КОНТРОЛЬ барьера 1: без него здесь появлялся rpm=1000
    // (full → reset → 86 с → притягивается к минуте), то есть профильный
    // минутный лимит завышался в 33 раза относительно настоящих 30 rpm.
    const out = parseRateLimitHeaders(
      h({
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "86.4s",
      }),
    )
    expect(out.rpm).toBeUndefined()
    expect(out.rpd).toBeUndefined()
    expect(out.rph).toBeUndefined()
  })

  it("почти исчерпанное ведро (потрачено 99 %) тоже отбрасывается", () => {
    const out = parseRateLimitHeaders(
      h({
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "10",
        "x-ratelimit-reset-requests": "86.4s",
      }),
    )
    expect(out.rpm).toBeUndefined()
    expect(out.rpd).toBeUndefined()
  })

  it("ведро на границе доверия (потрачено ровно 80 %) ещё принимается", () => {
    // consumed = 800 из 1000: строгое сравнение `>` оставляет границу рабочей.
    // full = 1000 × 69120 / 800 = 86400 с → сутки, и это верный ответ.
    const out = parseRateLimitHeaders(
      h({
        "x-ratelimit-limit-requests": "1000",
        "x-ratelimit-remaining-requests": "200",
        "x-ratelimit-reset-requests": "69120s",
      }),
    )
    expect(out.rpd).toMatchObject({ limit: 1000 })
  })

  it("токеновые размерности порогом не задеты: минутный tpm по-прежнему учится", () => {
    // К токенам арифметика долива намеренно не применяется (Д33), барьер 1
    // висит на том же семействе — убеждаемся, что он не съел рабочий путь.
    const out = parseRateLimitHeaders(
      h({
        "x-ratelimit-limit-tokens": "8000",
        "x-ratelimit-remaining-tokens": "0",
        "x-ratelimit-reset-tokens": "7.66s",
      }),
    )
    expect(out.tpm).toMatchObject({ limit: 8000 })
  })

  it("Anthropic/RFC (reset = время до конца окна) порогом не задеты", () => {
    // Для этих семейств byWindow не передаётся: арифметика долива неприменима,
    // работает пороговая эвристика, и исчерпанное ведро её не отменяет.
    const out = parseRateLimitHeaders(
      h({
        "anthropic-ratelimit-requests-limit": "50",
        "anthropic-ratelimit-requests-remaining": "0",
        "anthropic-ratelimit-requests-reset": "30s",
      }),
    )
    expect(out.rpm).toMatchObject({ limit: 50, remaining: 0 })
  })
})

// ===========================================================================
// Барьер 2 — запрет понижения точности измерения (профиль пары)
// ===========================================================================
describe("Д39 барьер 2: запрет понижения точности измерения", () => {
  it("то же число из длинного окна не переносится в короткое", () => {
    // ПОЗИТИВНЫЙ КОНТРОЛЬ барьера 2: без него в профиле оказывались ОБА
    // значения 1000 — и rpd, и rpm, ровно как в живом профиле из STATUS.md.
    const r = new PoolRotator()
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpd: { limit: 1000, remaining: 999 } })
    expect(r.profileSnapshot("groq", "gpt-oss-120b")!.limits.rpd).toMatchObject({ limit: 1000 })

    // Та же величина приходит как минутная — отклоняется.
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpm: { limit: 1000, remaining: 500 } })
    const prof = r.profileSnapshot("groq", "gpt-oss-120b")!
    expect(prof.limits.rpm).toBeUndefined()
    expect(prof.limits.rpd).toMatchObject({ limit: 1000 })
  })

  it("верное declared-значение rpm не перезаписывается суточным числом", () => {
    // Живой след дефекта: 18:41:31 `limit_observed: rpm 30→1000 (headers)` —
    // осознанно объявленные 30 rpm затирались суточной тысячей.
    const r = new PoolRotator()
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpm: { limit: 30 } })
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpd: { limit: 1000, remaining: 999 } })
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpm: { limit: 1000, remaining: 400 } })

    const prof = r.profileSnapshot("groq", "gpt-oss-120b")!
    expect(prof.limits.rpm).toMatchObject({ limit: 30 })
    expect(prof.limits.rpd).toMatchObject({ limit: 1000 })
  })

  it("другое число в коротком окне проходит: барьер не глушит обучение", () => {
    const r = new PoolRotator()
    r.applyRateLimitHeaders("p", "m", "k", { rpd: { limit: 1000, remaining: 999 } })
    r.applyRateLimitHeaders("p", "m", "k", { rpm: { limit: 30 } })
    const prof = r.profileSnapshot("p", "m")!
    expect(prof.limits.rpm).toMatchObject({ limit: 30 })
    expect(prof.limits.rpd).toMatchObject({ limit: 1000 })
  })

  it("обратное направление разрешено: короткое окно не мешает длинному", () => {
    // Совпадение чисел в rpm и rpd бывает настоящим, а ошибка в сторону
    // длинного окна темп не завышает — запрещать нечего.
    const r = new PoolRotator()
    r.applyRateLimitHeaders("p", "m", "k", { rpm: { limit: 500 } })
    r.applyRateLimitHeaders("p", "m", "k", { rpd: { limit: 500, remaining: 499 } })
    const prof = r.profileSnapshot("p", "m")!
    expect(prof.limits.rpm).toMatchObject({ limit: 500 })
    expect(prof.limits.rpd).toMatchObject({ limit: 500 })
  })

  it("род размерности учитывается: токеновое число не блокирует запросное", () => {
    // tokens-day=1000 и rpm=1000 — разные рода, сравнивать их нельзя.
    const r = new PoolRotator()
    r.applyRateLimitHeaders("p", "m", "k", { "tokens-day": { limit: 1000, remaining: 999 } })
    r.applyRateLimitHeaders("p", "m", "k", { rpm: { limit: 1000 } })
    expect(r.profileSnapshot("p", "m")!.limits.rpm).toMatchObject({ limit: 1000 })
  })

  it("tpm не наследует суточное токеновое число", () => {
    const r = new PoolRotator()
    r.applyRateLimitHeaders("p", "m", "k", { "tokens-day": { limit: 200_000, remaining: 199_000 } })
    r.applyRateLimitHeaders("p", "m", "k", { tpm: { limit: 200_000 } })
    const prof = r.profileSnapshot("p", "m")!
    expect(prof.limits.tpm).toBeUndefined()
    expect(prof.limits["tokens-day"]).toMatchObject({ limit: 200_000 })
  })
})

// ===========================================================================
// Сквозной живой сценарий: заголовки groq → профиль
// ===========================================================================
describe("Д39 сквозной сценарий (живые заголовки groq)", () => {
  it("исчерпанный суточный лимит не попадает в rpm через полный путь", () => {
    const r = new PoolRotator()
    // Шаг 1. Объявленный оператором минутный лимит (у groq rpm в заголовках не приходит).
    r.applyRateLimitHeaders("groq", "gpt-oss-120b", "k1", { rpm: { limit: 30 } })

    // Шаг 2. Ответ на полном ведре: суточная тысяча выучивается верно.
    r.applyRateLimitHeaders(
      "groq",
      "gpt-oss-120b",
      "k1",
      parseRateLimitHeaders(
        h({
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "999",
          "x-ratelimit-reset-requests": "86.4s",
        }),
      ),
    )

    // Шаг 3. Ответ 429 на исчерпанном ведре — тот самый момент дефекта.
    r.applyRateLimitHeaders(
      "groq",
      "gpt-oss-120b",
      "k1",
      parseRateLimitHeaders(
        h({
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-reset-requests": "86.4s",
        }),
      ),
    )

    const prof = r.profileSnapshot("groq", "gpt-oss-120b")!
    // Минутный лимит остался объявленным, суточный — суточным. Одно и то же
    // число больше не стоит в двух измерениях одновременно.
    expect(prof.limits.rpm).toMatchObject({ limit: 30 })
    expect(prof.limits.rpd).toMatchObject({ limit: 1000 })
  })
})
