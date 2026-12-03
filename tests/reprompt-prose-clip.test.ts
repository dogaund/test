/**
 * Проза reasoning-моделей не тащится в историю целиком.
 *
 * Живой повод: nemotron-3-ultra и gpt-oss-120b на задаче «Назови столицу
 * Франции» присылали первым сообщением «мышление» — «The user asks… The answer
 * is "Париж". No need for any tool» (замер: 735 символов), — и только вторым
 * давали JSON. Парсер на прозе спотыкался, шёл ре-промпт, а сама проза
 * оставалась в истории и дальше оплачивалась входными токенами на каждом
 * следующем вызове, ничего не добавляя к делу.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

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

/** Текст сообщений, отправленных провайдеру в конкретном запросе. */
function messageTexts(body: Record<string, unknown>): string[] {
  const msgs = (body.messages ?? []) as Array<{ content?: unknown }>
  return msgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
}

describe("ре-промпт после не-JSON ответа", () => {
  it("проза сохраняется дословно, пока запрос физически помещается", async () => {
    const s = await server()
    // Так выглядел живой ответ: осмысленное начало, затем длинное «мышление».
    const prose = `The user asks: "Назови столицу Франции". The answer is "Париж". No need for any tool. ${"Рассуждение о формате ответа. ".repeat(60)}`
    s.enqueue({ kind: "text", text: prose }, { kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции. Только название." })

    expect(res.status).toBe("done")
    // Ре-промпт был ровно один: проза → фидбек → JSON.
    expect(s.completionCount).toBe(2)

    const second = messageTexts(s.requests[1].body)
    const echoed = second.find((t) => t.includes("The user asks"))
    expect(echoed).toBeDefined()
    // Начало сохранено: на него ссылается фидбек, и там уже есть сам ответ.
    expect(echoed).toContain("Париж")
    // Но целиком проза в историю не ушла — иначе платили бы за неё и дальше.
    expect(echoed).toBe(prose)
    expect(echoed).not.toContain("обрезано")
  })

  it("короткий не-JSON ответ остаётся в истории дословно", async () => {
    const s = await server()
    // Короткую реплику урезать нечего: обрезка нужна только против «мышления».
    const short = "Париж"
    s.enqueue({ kind: "text", text: short }, { kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции. Только название." })

    expect(res.status).toBe("done")
    const second = messageTexts(s.requests[1].body)
    expect(second).toContain(short)
    expect(second.some((t) => t.includes("обрезано"))).toBe(false)
  })
})
