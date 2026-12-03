/**
 * Регрессия: предполётная проба (§пробы preflight) не должна «протекать» мимо
 * per-provider `limits.maxConcurrent`.
 *
 * Планировщик `schedule()` проверяет `counters.inFlight >= maxConcurrent` ПЕРЕД
 * запуском задачи, а инкремент `inFlight` делает `runOnProvider()` уже после
 * выбора пары. Между этими точками стоит `await this.probeProvider(...)`:
 * на нём runTask() отпускает поток, синхронный цикл планировщика продолжает
 * раздавать задачи, и все они видят ещё НЕ увеличенный `inFlight`.
 *
 * Итог: на провайдере с `maxConcurrent: 1` одновременно оказывается столько
 * running-задач, сколько успел раздать один проход планировщика.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"
import { finalReport } from "./helpers/fake-llm-server"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor: условие не выполнено за отведённое время")
}

function statuses(h: Harness): Record<string, number> {
  const acc: Record<string, number> = {}
  for (const t of h.service.listTasks()) acc[t.status] = (acc[t.status] ?? 0) + 1
  return acc
}

describe("§8 + §пробы: предполётная проба и maxConcurrent", () => {
  it("проба не позволяет превысить per-provider maxConcurrent", async () => {
    const s = new FakeLLMServer()
    await s.start()
    // Три коротких ответа съедят предполётные пробы трёх задач, дальше
    // сервер «залипает» на hang — задачи остаются в running и их видно.
    s.enqueue(
      { kind: "text", text: finalReport("probe") },
      { kind: "text", text: finalReport("probe") },
      { kind: "text", text: finalReport("probe") },
      { kind: "hang" },
    )
    servers.push(s)

    const seed: ProviderOpts[] = [
      {
        id: "p",
        baseUrl: s.baseUrl,
        maxConcurrent: 1,
        // Проба включена, а «свежесть» нулевая → preflightNeeded() истинно для
        // каждой задачи, пока проба первой ещё не завершилась.
        probes: { preflightEnabled: true, preflightFreshnessMinutes: 1 },
      },
    ]
    const h = setupHarness(seed)
    cleanups.push(h.cleanup)
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({ providers: seed.map(providerRaw), defaults: { maxPoolConcurrency: 5 } }, null, 2),
      "utf8",
    )
    h.service.notifyConfigChanged()

    for (let i = 0; i < 3; i++) await h.service.callDelegate({ task: `t${i}`, async: true })

    // Дожидаемся, пока пул стабилизируется, и смотрим фактический параллелизм.
    await waitFor(() => (statuses(h).running ?? 0) >= 1)
    await new Promise((r) => setTimeout(r, 300))
    expect(statuses(h).running ?? 0).toBe(1)
  })
})
