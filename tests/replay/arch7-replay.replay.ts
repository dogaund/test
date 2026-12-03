/**
 * Реплей-стенд ARCH7 (офлайн, без модели и без денег).
 *
 * Берёт траектории живых прогонов и проигрывает их в РЕАЛЬНОМ хабе
 * (сервис сессий, политика контекста, методики) под конфигом каждой руки:
 * ответы модели — из записи, результаты инструментов — из записи. Меряется
 * то, что хаб ОТПРАВИЛ бы модели: число запросов, входные токены, длина
 * общего префикса с предыдущим запросом (кэшируемая часть), стоимость входа
 * по тарифу каждого провайдера с кэшем.
 *
 * Шума нет: один и тот же вход → один и тот же протокол, поэтому A/A даёт
 * ровно 0 (это проверяется), а разница B−A — чистый эффект методики на
 * контекст. Эффект на ПОВЕДЕНИЕ модели (успех, число итераций) реплей не
 * меряет — для этого остаются живые прогоны (с CRN-сидом и CUPED).
 *
 * Запуск: node scripts/arch7-replay.mjs (готовит манифест и вызывает vitest
 * с verify-scripts/vitest.replay.config.mts). Вход — ARCH7_REPLAY_MANIFEST.
 */
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { replayOne, type Manifest, type ReplayResult } from "./replay-core"

const manifestFile = process.env.ARCH7_REPLAY_MANIFEST
const manifest: Manifest | null = manifestFile && fs.existsSync(manifestFile) ? (JSON.parse(fs.readFileSync(manifestFile, "utf8")) as Manifest) : null
describe("ARCH7 реплей-стенд", () => {
  it("проигрывает траектории под каждой рукой (детерминированно)", async ctx => {
    if (!manifest) { ctx.skip(); return }
    const results: ReplayResult[] = []
    const contextTokens = manifest.contextTokens ?? 128_000
    const maxKicks = manifest.maxKicks ?? 8
    for (const item of manifest.items) {
      for (const arm of manifest.arms) results.push(await replayOne(item, arm, contextTokens, maxKicks))
      // Детерминизм (A/A реплея): повтор первой руки обязан дать тот же протокол.
      const again = await replayOne(item, manifest.arms[0]!, contextTokens, maxKicks)
      const first = results.find(r => r.id === item.id && r.arm === manifest.arms[0]!.name)!
      expect({ id: item.id, requests: again.requests, inputTokens: again.inputTokens, prefixTokens: again.prefixTokens }).toEqual({ id: item.id, requests: first.requests, inputTokens: first.inputTokens, prefixTokens: first.prefixTokens })
    }
    fs.mkdirSync(path.dirname(manifest.out), { recursive: true })
    fs.writeFileSync(manifest.out, JSON.stringify({ experiment: manifest.experiment, arms: manifest.arms.map(a => a.name), results }, null, 2))
  }, 3_600_000)
})
