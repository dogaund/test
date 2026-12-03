/**
 * Исчерпание лимита НА СЕРЕДИНЕ задачи должно доходить до заказчика внятно.
 *
 * Заранее расход контекста неизвестен, поэтому лимит ловится уже в работе. До
 * правки такой случай финишировал как `provider_error: Ошибка провайдера: <сырой
 * текст 429>` — заказчик не мог отличить «кончилась квота, сброс через 6 ч» от
 * «провайдер сломан», то есть не знал, ждать или чинить.
 *
 * Сообщать надо ТОЛЬКО когда лечение не помогло: сжатие контекста (К2), ротация
 * пар ключ×модель и кросс-провайдерный failover уже отработали. Короткий
 * минутный rate-limit лечится ожиданием и наружу выходить не должен — это
 * проверяет третий сценарий, иначе правка «сообщать сразу» деградировала бы в
 * «падать на любой паузе».
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

/** Тело 429, которое `isQuota429` относит к суточной квоте (QUOTA_429_RE). */
const QUOTA_BODY = JSON.stringify({
  error: { message: "Rate limit reached: daily quota exceeded for this model" },
})
/** Тело 429 БЕЗ признаков квоты — обычный минутный rate-limit. */
const MINUTE_BODY = JSON.stringify({
  error: { message: "Rate limit reached, please slow down" },
})

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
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

describe("исчерпание лимита в работе: сообщать заказчику", () => {
  it("квота исчерпана, замены нет → reason quota_exhausted и срок сброса в сообщении", async () => {
    const s = await server()
    // Единственный провайдер отдаёт квотный 429 с Retry-After 6 ч. Лечить нечем:
    // других пар нет, других провайдеров нет.
    s.enqueue(
      { kind: "error", status: 429, retryAfterSec: 21600, body: QUOTA_BODY },
      { kind: "error", status: 429, retryAfterSec: 21600, body: QUOTA_BODY },
      { kind: "error", status: 429, retryAfterSec: 21600, body: QUOTA_BODY },
      { kind: "error", status: 429, retryAfterSec: 21600, body: QUOTA_BODY },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "задача, упирающаяся в квоту" })

    expect(res.status).toBe("failed")
    // Главное: машинно отличимая причина, а не generic provider_error.
    expect(res.reason).toBe("quota_exhausted")
    // И человекочитаемо: что это лимит и когда отпустит. «21600с» не годится.
    expect(res.summary.toLowerCase()).toContain("лимиты исчерпаны")
    expect(res.summary).toContain("6 ч")
  })

  it("квотный 429 не тратит попытки: модель не вызывается повторно после исчерпания", async () => {
    const s = await server()
    s.enqueue(
      { kind: "error", status: 429, retryAfterSec: 21600, body: QUOTA_BODY },
      // Если бы код продолжал долбить провайдера, ушёл бы и в эти ответы.
      { kind: "text", text: finalReport("не должно быть вызвано"), outputTokens: 5 },
      { kind: "text", text: finalReport("не должно быть вызвано"), outputTokens: 5 },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "задача" })

    expect(res.status).toBe("failed")
    expect(res.reason).toBe("quota_exhausted")
    // Ключевое требование «не запускать модель»: после квотного 429 новых
    // обращений нет. Ждать 6 ч внутри задачи тоже нельзя.
    expect(s.completionCount).toBe(1)
  })

  it("короткий минутный rate-limit лечится ожиданием и наружу НЕ выходит", async () => {
    const s = await server()
    // Пауза 1 с — лечится молча, задача обязана дойти до отчёта.
    s.enqueue(
      { kind: "error", status: 429, retryAfterSec: 1, body: MINUTE_BODY },
      { kind: "text", text: finalReport("готово после короткой паузы"), outputTokens: 5 },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "задача" })

    // Страховка от перегиба: «сообщать сразу» не должно превратиться в «падать
    // на любом 429». Короткая пауза — не повод беспокоить заказчика.
    expect(res.status).toBe("done")
    // На успехе поле просто отсутствует (undefined), а не равно null.
    expect(res.reason).toBeFalsy()
  })
})
