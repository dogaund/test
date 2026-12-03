/**
 * ТЗ(13) H8, условие начала: минимальная сверка bench-r на текущей сборке.
 *
 * Отличие от scripts/bench-delegate-quality.mjs --r: гоняет ТОЛЬКО ось R
 * (8 задач r1–r4 × ru/en на пару) и дописывает результаты инкрементально в
 * reports/bench-r-sverka.json — прогон можно прерывать и продолжать.
 *
 * Запуск (хаб должен быть поднят, например на 3100):
 *   MCP_URL=http://127.0.0.1:3100/api/mcp node scripts/bench-r-sverka.mjs --pairs nvidia:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { R_TASKS } from './bench-r-tasks.mjs'

const OUT_PATH = resolve('reports/bench-r-sverka.json')
const MCP_URL = process.env.MCP_URL ?? 'http://localhost:3000/api/mcp'
const POLL_INTERVAL_MS = 4000
const POLL_TIMEOUT_MS = 660_000

function mcpHeaders() {
  const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (process.env.MCP_BEARER) h.authorization = `Bearer ${process.env.MCP_BEARER}`
  return h
}

async function mcp(name, args) {
  for (let i = 1; i <= 3; i++) {
    try {
      const res = await fetch(MCP_URL, { method: 'POST', headers: mcpHeaders(), body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } }) })
      if (res.status === 401) throw new Error('401 Unauthorized: задайте MCP_BEARER')
      const raw = await res.text()
      const line = raw.trim().split('\n').filter(Boolean).pop() ?? ''
      const json = JSON.parse(line.replace(/^data:\s*/, ''))
      if (json.error) return { error: json.error.message ?? JSON.stringify(json.error) }
      const text = json.result?.content?.[0]?.text ?? ''
      try { return { report: JSON.parse(text) } } catch { return { error: json.result?.isError ? text : `неразбираемый отчёт: ${text.slice(0, 200)}` } }
    } catch (e) {
      if (i === 3) return { error: `сеть: ${String(e?.message ?? e)}` }
      await new Promise(r => setTimeout(r, 2000 * i))
    }
  }
}

const CACHE_PATH = '.mcp-hub-cache/delegate-tasks.json'
function workerTextFor(taskId) {
  if (!taskId || !existsSync(CACHE_PATH)) return ''
  try {
    const tasks = JSON.parse(readFileSync(CACHE_PATH, 'utf8')).tasks ?? []
    const rec = tasks.find(t => t?.id === taskId)
    return (rec?.log ?? []).filter(e => e?.role === 'assistant').map(e => String(e.text ?? '')).join('\n')
  } catch { return '' }
}

const isInfra = (text) => /no_provider|нет доступн|429|413|5\d\d|5xx|provider_error|quota_exhausted|rate.?limit|too large|таймаут|timeout|перегруз|hold_wait|circuit|сеть:|ECONNRESET|EPIPE|fetch failed/i.test(String(text ?? ''))

async function runTask(provider, model, task) {
  const started = Date.now()
  const first = await mcp('delegate', { task, provider, model, async: true })
  if (first.error) return { ok: false, note: first.error, ms: Date.now() - started }
  let report = first.report
  while (['queued', 'running', 'verifying'].includes(report.status)) {
    if (Date.now() > started + POLL_TIMEOUT_MS) return { ok: false, note: `опрос превысил ${POLL_TIMEOUT_MS / 1000}с`, ms: Date.now() - started, infra: true }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
    const next = await mcp('task_status', { task_id: report.task_id })
    if (next.error) return { ok: false, note: next.error, ms: Date.now() - started }
    report = next.report
  }
  return { report, ms: Date.now() - started }
}

function loadOut() {
  try { return JSON.parse(readFileSync(OUT_PATH, 'utf8')) } catch { return { generatedAt: new Date().toISOString(), pairs: [] } }
}

const argv = process.argv.slice(2)
const pairsIdx = argv.indexOf('--pairs')
if (pairsIdx === -1) throw new Error('укажите --pairs provider:model[,...]')
const pairs = argv[pairsIdx + 1].split(',').map(s => { const [provider, model] = s.split(':'); return { provider, model } })

const out = loadOut()
for (const { provider, model } of pairs) {
  let pair = out.pairs.find(p => p.provider === provider && p.model === model)
  if (!pair) { pair = { provider, model, ru: {}, en: {}, ms: 0 }; out.pairs.push(pair) }
  for (const lang of ['ru', 'en']) {
    for (const t of R_TASKS[lang]) {
      const key = `${t.id}:${lang}`
      if (pair[lang][key]?.done) continue
      process.stdout.write(`[${provider}/${model}] ${key} … `)
      const res = await runTask(provider, model, t.task)
      if (res.ok === false) {
        pair[lang][key] = { done: true, infra: true, note: String(res.note).slice(0, 200) }
        process.stdout.write(`ИНФРА (${res.note})\n`)
      } else {
        const report = res.report
        const reportText = `${report.summary ?? ''}\n${JSON.stringify(report.steps ?? [])}`
        const workerText = workerTextFor(report.task_id)
        const protocol = report.status === 'done' && t.check(reportText)
        const knowledge = protocol || (workerText && t.check(workerText))
        const mark = protocol ? 'OK' : isInfra(reportText + ' ' + (report.reason ?? '')) ? 'ИНФРА' : knowledge ? 'ТОЛЬКО ОТЧЁТ' : 'ПРОВАЛ'
        pair[lang][key] = { done: true, ok: protocol, okKnowledge: knowledge, status: report.status, note: report.reason ?? '', summary: String(report.summary ?? '').slice(0, 300), ms: res.ms }
        process.stdout.write(`${mark} (${Math.round(res.ms / 1000)}с)\n`)
      }
      pair.ms += res.ms ?? 0
      writeFileSync(OUT_PATH, JSON.stringify(out, null, 2))
    }
  }
  const all = Object.values(pair.ru).concat(Object.values(pair.en)).filter(x => x?.done && !x.infra)
  const ok = all.filter(x => x.ok).length
  const knowledge = all.filter(x => x.okKnowledge).length
  pair.scoreR = `${ok}/${all.length}`
  pair.knowR = `${knowledge}/${all.length}`
  pair.onlyReport = all.filter(x => !x.ok && x.okKnowledge).length
  process.stdout.write(`\n=== ${provider}/${model}: отчёт ${pair.scoreR}, вывод ${pair.knowR}, ТОЛЬКО ОТЧЁТ ${pair.onlyReport} ===\n\n`)
  writeFileSync(OUT_PATH, JSON.stringify(out, null, 2))
}
process.stdout.write(`Готово: ${OUT_PATH}\n`)
