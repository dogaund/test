/**
 * TZ2 п. 1.8: сверка оценщика токенов с реальным usage.prompt_tokens.
 *   node verify-scripts/nvidia-live/token-estimate-live.mjs            (нужен NVIDIA_API_KEY)
 *   node verify-scripts/nvidia-live/token-estimate-live.mjs --offline  (только память и скорость, без сети)
 * Допуск [предл.]: занижение не больше 25 %, завышение не больше 40 %. Пик памяти не выше 1 ГБ на 1 млн символов.
 * Ключ берётся только из окружения и в отчёт не попадает. Отчёт: reports/token-estimate-live.json.
 */
import fs from 'node:fs'
import path from 'node:path'
import { estimateTextTokens } from '../../lib/mcp-hub/agent/token-estimate.ts'

const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '')
const MODEL = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b'
const KEY = process.env.NVIDIA_API_KEY
const OFFLINE = process.argv.includes('--offline')
const UNDER_LIMIT = 0.25
const OVER_LIMIT = 0.4
const SAMPLE_CHARS = 20_000

const repeatTo = (unit, chars) => Array.from(unit.repeat(Math.ceil(chars / unit.length))).slice(0, chars).join('')
const json = Array.from({ length: 400 }, (_, i) => `{"id":${i},"name":"item_${i}","values":[1,2,3],"ok":true},`).join('')
const code = Array.from({ length: 300 }, (_, i) => `export function fn_${i}(x: number): number { return x * ${i} + ${i % 7}; }\n`).join('')
const prose = (words, chars) => {
  let seed = 12345
  let out = ''
  while (out.length < chars) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out += words[seed % words.length] + (seed % 11 === 0 ? '. ' : ' ')
  }
  return out.slice(0, chars)
}
const enWords = 'server request module database timeout user config build deploy error handler service queue cache token session response client route stream buffer schema index query worker retry limit memory update version release branch commit review merge test fixture coverage latency throughput'.split(' ')
const ruWords = 'сервер запрос модуль база данных таймаут пользователь настройка сборка развертывание ошибка обработчик сервис очередь кеш токен сессия ответ клиент маршрут поток буфер схема индекс воркер повтор лимит память обновление версия релиз ветка коммит проверка слияние тест покрытие задержка'.split(' ')
const samples = {
  latin: prose(enWords, SAMPLE_CHARS),
  cyrillic: prose(ruWords, SAMPLE_CHARS),
  cjk: repeatTo('数据处理模块分析结果显示用户请求处理正确但数据库写入延迟超过允许值。', SAMPLE_CHARS),
  json: repeatTo(json, SAMPLE_CHARS),
  code: repeatTo(code, SAMPLE_CHARS),
  emoji: repeatTo('🚀✅🔥📦🧪', 4_000),
}

async function promptTokens(content) {
  let response
  for (let attempt = 0; attempt < 6; attempt++) {
    response = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model: MODEL, max_tokens: 1, temperature: 0, messages: [{ role: 'user', content }] }),
    })
    if (response.status !== 429) break
    await new Promise((resolve) => setTimeout(resolve, 30_000))
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
  const data = await response.json()
  const tokens = data?.usage?.prompt_tokens
  if (typeof tokens !== 'number') throw new Error('в ответе нет usage.prompt_tokens')
  return tokens
}

function memoryCheck() {
  const text = 'Строка журнала сервиса: запрос обработан. '.repeat(Math.ceil(1_000_000 / 42)).slice(0, 1_000_000)
  global.gc?.()
  const before = process.memoryUsage().rss
  let peak = before
  const started = performance.now()
  for (let i = 0; i < 20; i++) {
    estimateTextTokens(text)
    peak = Math.max(peak, process.memoryUsage().rss)
  }
  return { chars: text.length, ms: Math.round((performance.now() - started) / 20), peakDeltaMB: Math.round((peak - before) / 1048576), ok: (peak - before) / 1048576 <= 1024 }
}

const report = { at: new Date().toISOString(), model: MODEL, offline: OFFLINE, memory: memoryCheck(), classes: [] }

if (!OFFLINE) {
  if (!KEY) {
    console.error('NVIDIA_API_KEY не задан: запустите с --offline или задайте ключ в окружении')
    process.exit(2)
  }
  const baseline = await promptTokens('.')
  for (const [name, text] of Object.entries(samples)) {
    const actual = (await promptTokens(text)) - baseline
    const estimated = estimateTextTokens(text)
    const ratio = estimated / actual
    report.classes.push({
      name,
      chars: text.length,
      actual,
      estimated,
      ratio: Number(ratio.toFixed(2)),
      ok: ratio >= 1 - UNDER_LIMIT && ratio <= 1 + OVER_LIMIT,
      verdict: ratio < 1 - UNDER_LIMIT ? 'занижение' : ratio > 1 + OVER_LIMIT ? 'завышение' : 'в допуске',
    })
  }
}

fs.mkdirSync(path.resolve('reports'), { recursive: true })
fs.writeFileSync(path.resolve('reports/token-estimate-live.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
process.exit(report.memory.ok && report.classes.every((c) => c.ok) ? 0 : 1)
