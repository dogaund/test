/**
 * Регрессии Д8/Д9 (пейсер Н9 + жизненный цикл задачи).
 *
 * `sleepAbortable` при аборте резолвится ТИХО, без исключения. Поэтому ветка
 * «пауза прервана» в `runOnProvider` обязана сама довести задачу до терминального
 * статуса: иначе задача навсегда остаётся `running` — sync-ожидающие не будятся,
 * а слот в `countActive()` считается занятым, и пропускная способность пула
 * утекает при каждой отмене во время паузы пейсера.
 *
 * Дополнительно: во время прерванной паузы HTTP-запрос уже не выпускается,
 * значит и в окно потребления его записывать нельзя (фантомный запрос завышал бы
 * расход и без нужды сдвигал пейсер).
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"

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

async function okServer(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "text", text: finalReport("ok") }) // sticky success
  servers.push(s)
  return s
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

describe("Д8: отмена во время паузы пейсера доводит задачу до терминального статуса", () => {
  it("вторая задача при rpm=1 после отмены становится cancelled, а не висит в running", async () => {
    const s = await okServer()
    // seed → без авто-probe, иначе probe съест единственный слот минуты.
    const h = harness([{ id: "p", baseUrl: s.baseUrl, rpm: 1 }])

    // Первая задача укладывается в один запрос и занимает слот окна.
    const first = await h.service.callDelegate({ task: "first" })
    expect(first.status).toBe("done")
    expect(s.completionCount).toBe(1)

    // Вторая задача: её первый LLM-запрос упирается в окно rpm и ждёт ~60с.
    const second = await h.service.callDelegate({ task: "second", async: true })
    await waitFor(() => h.service.getTask(second.task_id)?.status === "running")
    await new Promise((r) => setTimeout(r, 200))
    expect(h.service.getTask(second.task_id)?.status).toBe("running")

    expect(await h.service.cancelTask(second.task_id)).toBe(true)

    // Ключевая проверка Д8: статус становится терминальным БЕЗ ожидания окна.
    await waitFor(() => h.service.getTask(second.task_id)?.status !== "running")
    const task = h.service.getTask(second.task_id)!
    expect(task.status).toBe("cancelled")
    expect(task.finishedAt).toBeGreaterThan(0)

    // Пауза оборвана до выпуска HTTP-запроса: на сервер он не ушёл.
    expect(s.completionCount).toBe(1)

    // Д9: финиш идемпотентен — по одной метрике на задачу, без двойного учёта.
    expect(h.metrics.length).toBe(2)
  })
})
