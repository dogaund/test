/**
 * TZ п. 3.2-10: переполнение на 1,1 млн токенов. Запросы идут по одному через pacing-setup.
 *   NVIDIA_TEST_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b npx vitest run --config verify-scripts/vitest.nvidia-live.config.mts verify-scripts/nvidia-live/overflow-live.test.ts
 * Шаги: калибровка (1 дешёвый запрос), переполнение 1,1 млн (ждём 400 от сервера, без вычислений), запрос у границы окна (по умолчанию 0,9 млн) с max_tokens 8.
 * Отчёт: reports/overflow-live.json. Ключ в отчёт не попадает.
 */
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contextFailure } from '../../lib/mcp-hub/agent/context-overflow'
import { parseOverflowError } from '../../lib/mcp-hub/agent/overflow-parse'

const MODEL = process.env.NVIDIA_TEST_MODEL ?? 'nvidia/nemotron-3.5-super-vl-120b-a12b'
const KEY = process.env.NVIDIA_API_KEY
const NEAR_LIMIT = Number(process.env.NEAR_LIMIT_TOKENS ?? 900_000)
const OVERFLOW = Number(process.env.OVERFLOW_TOKENS ?? 1_100_000)
const URL_ = 'https://integrate.api.nvidia.com/v1/chat/completions'
const report: Record<string, unknown> = { model: MODEL, startedAt: new Date().toISOString() }

const words = ['alpha', 'river', 'quantum', 'lantern', 'orbit', 'maple', 'cipher', 'harbor', 'violet', 'engine', 'summit', 'copper', 'meadow', 'signal', 'anchor', 'thunder']
function text(chars: number, seed = 7) {
  let s = seed, out = ''
  while (out.length < chars) { s = (s * 1103515245 + 12345) & 0x7fffffff; out += words[s % words.length] + (s % 11 === 0 ? '. ' : ' ') + (s % 997) + ' ' }
  return out.slice(0, chars)
}
async function call(chars: number, timeoutMs: number) {
  const started = Date.now()
  const response = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 8, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: 'user', content: text(chars) + '\n\nReply with the single word OK.' }] }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = await response.text()
  return { status: response.status, ms: Date.now() - started, body, bytes: chars }
}
const usage = (body: string) => { try { return JSON.parse(body).usage?.prompt_tokens as number | undefined } catch { return undefined } }

describe.skipIf(!KEY)('переполнение 1,1 млн токенов', () => {
  let charsPerToken = 0
  it('калибровка: токенов на символ', async () => {
    const r = await call(40_000, 120_000)
    const tokens = usage(r.body)
    expect(r.status).toBe(200)
    expect(tokens).toBeGreaterThan(1000)
    charsPerToken = 40_000 / tokens!
    report.calibration = { chars: 40_000, promptTokens: tokens, charsPerToken: Number(charsPerToken.toFixed(3)), ms: r.ms }
  }, 180_000)

  it(`переполнение ${OVERFLOW} токенов: сервер отвечает 400, хаб классифицирует как window`, async () => {
    const r = await call(Math.round(OVERFLOW * charsPerToken), 300_000)
    const failure = contextFailure(r.body)
    report.overflow = { status: r.status, ms: r.ms, requestMB: Number((r.bytes / 1048576).toFixed(2)), failure, parsed: parseOverflowError(r.body), message: r.body.slice(0, 300) }
    expect(r.status).toBe(400)
    expect(failure.kind).toBe('window')
    expect(failure.windowTokens).toBeGreaterThan(900_000)
  }, 330_000)

  it(`у границы окна (${NEAR_LIMIT} токенов): запрос проходит, фиксируем задержку`, async () => {
    const r = await call(Math.round(NEAR_LIMIT * charsPerToken), 1_080_000)
    report.nearLimit = { status: r.status, ms: r.ms, promptTokens: usage(r.body), message: r.status === 200 ? undefined : r.body.slice(0, 300) }
    expect(r.status).toBe(200)
  }, 1_100_000)

  it('отчёт', () => {
    fs.mkdirSync('reports', { recursive: true })
    fs.writeFileSync('reports/overflow-live.json', JSON.stringify({ ...report, finishedAt: new Date().toISOString() }, null, 2))
  })
})
