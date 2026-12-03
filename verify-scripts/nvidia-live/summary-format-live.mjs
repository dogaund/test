/**
 * TZ2 п. 1.4: доля отказов по формату сводки на nemotron, реальным SUMMARY_INSTRUCTION и parseHistorySummary.
 *   node verify-scripts/nvidia-live/summary-format-live.mjs [число_прогонов]
 * Один прогон = до 3 попыток, как в generateHistorySummary (повтор после ошибки формата).
 * Отчёт: reports/summary-format-live.json. Ключ в отчёт не попадает.
 */
import fs from 'node:fs'
import path from 'node:path'
import { SUMMARY_INSTRUCTION, parseHistorySummary, SummaryFormatError } from '../../lib/mcp-hub/history-summary.ts'

const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
const MODEL = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b'
const KEY = process.env.NVIDIA_API_KEY
const RUNS = Number(process.argv[2] || 10)
if (!KEY) {
  console.error('NVIDIA_API_KEY не задан')
  process.exit(2)
}

const history = Array.from({ length: 10 }, (_, i) =>
  [
    `[user] Шаг ${i}: поправь src/part${i}.ts, не трогай db/schema.sql, используй только pnpm. Кодовое слово ORCHID-7731.`,
    `[assistant] Прочитал src/part${i}.ts, изменил обработчик, запустил pnpm test: ${i % 3 === 0 ? 'упал тест part' + i : 'прошло'}.`,
  ].join('\n'),
).join('\n\n')

async function ask() {
  for (let retry = 0; ; retry++) {
    const result = await askOnce()
    if (result) return result
    if (retry >= 6) throw new Error('HTTP 429: лимит запросов не снялся после 6 ожиданий')
    await new Promise((resolve) => setTimeout(resolve, 15_000 * (retry + 1)))
  }
}

async function askOnce() {
  const response = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4096,
      temperature: 0,
      messages: [
        { role: 'system', content: SUMMARY_INSTRUCTION },
        { role: 'user', content: `История:\n${history}` },
      ],
    }),
  })
  if (response.status === 429) return null
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
  const choice = (await response.json()).choices?.[0]
  return { text: choice?.message?.content ?? '', finishReason: choice?.finish_reason }
}

const runs = []
for (let run = 0; run < RUNS; run++) {
  const attempts = []
  let accepted = false
  for (let attempt = 0; attempt < 3 && !accepted; attempt++) {
    const { text, finishReason } = await ask()
    try {
      parseHistorySummary(text, [])
      accepted = true
      attempts.push({ ok: true, finishReason, chars: text.length })
    } catch (error) {
      attempts.push({
        ok: false,
        finishReason,
        chars: text.length,
        code: error instanceof SummaryFormatError ? error.code : 'other',
        head: text.slice(0, 120),
      })
    }
  }
  runs.push({ accepted, attempts })
}

const failedRuns = runs.filter((r) => !r.accepted).length
const firstAttemptFails = runs.filter((r) => !r.attempts[0].ok).length
const report = { at: new Date().toISOString(), model: MODEL, runs: RUNS, failedRuns, firstAttemptFails, failShare: failedRuns / RUNS, details: runs }
fs.mkdirSync(path.resolve('reports'), { recursive: true })
fs.writeFileSync(path.resolve('reports/summary-format-live.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify({ ...report, details: undefined }, null, 2))
console.log(JSON.stringify(runs.filter((r) => !r.accepted).slice(0, 2), null, 1).slice(0, 1500))
