/**
 * TZ2 п. 1.7: кеш после сжатия. Системный префикс один и тот же до и после сжатия (в проекте сводка живёт
 * в messages, а не в system). Скрипт сравнивает cached_tokens у первого и второго запроса после сжатия
 * и говорит, чей это эффект: порядок блоков (префикс другой) или провайдер (прогрев кеша).
 *   NVIDIA_API_KEY=... node verify-scripts/nvidia-live/cache-after-compaction-live.mjs
 * Отчёт: reports/cache-after-compaction-live.json. Ключ в отчёт не попадает.
 */
import fs from 'node:fs'
import path from 'node:path'

const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
const MODEL = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b'
const KEY = process.env.NVIDIA_API_KEY
if (!KEY) {
  console.error('NVIDIA_API_KEY не задан')
  process.exit(2)
}

const system = Array.from({ length: 220 }, (_, i) => `Правило ${i}: соблюдай соглашение ${i} при работе с проектом и не меняй файлы вне задачи.`).join('\n')
const history = Array.from({ length: 12 }, (_, i) => [
  { role: 'user', content: `Шаг ${i}: прочитай файл src/part${i}.ts и скажи, что в нём.` },
  { role: 'assistant', content: `Файл src/part${i}.ts прочитан: ${'обработчики запросов, '.repeat(60)}` },
]).flat()
const summary = { role: 'user', content: '<summary>Мигрируем payments на async/await. Нельзя трогать db/schema.sql. Только pnpm. Кодовое слово ORCHID-7731. Готово: шаги 0-11.</summary>' }
const ask = { role: 'user', content: 'Продолжай. Назови кодовое слово.' }

async function call(messages) {
  const response = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, max_tokens: 8, temperature: 0, messages }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
  const usage = (await response.json()).usage ?? {}
  return { prompt: usage.prompt_tokens, cached: usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0 }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sys = { role: 'system', content: system }
const full = [sys, ...history, ask]
const compacted = [sys, summary, ask]

const report = { at: new Date().toISOString(), model: MODEL, systemChars: system.length, steps: {} }
report.steps.fullFirst = await call(full)
await pause(2000)
report.steps.fullSecond = await call(full)
await pause(2000)
report.steps.compactedFirst = await call(compacted)
await pause(2000)
report.steps.compactedSecond = await call(compacted)

const { compactedFirst, compactedSecond, fullSecond } = report.steps
report.conclusion =
  compactedFirst.cached > 0
    ? 'префикс system переиспользуется сразу после сжатия: правок не нужно'
    : compactedSecond.cached > 0
      ? 'первый запрос после сжатия без кеша, второй с кешем: прогрев на стороне провайдера (system совпадает побайтово), правок не нужно'
      : fullSecond.cached > 0
        ? 'кеш работает на полной истории, но не после сжатия: проверить, не меняется ли начало запроса'
        : 'кеш не сработал нигде: префикс меньше минимального размера кеша провайдера или кеш выключен'

fs.mkdirSync(path.resolve('reports'), { recursive: true })
fs.writeFileSync(path.resolve('reports/cache-after-compaction-live.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
