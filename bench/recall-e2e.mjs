/**
 * ТЗ-3 (C2, дефект D-10): сквозной живой стенд recall-e2e-1 — самостоятельный
 * вызов context__recall моделью после сжатия контекста.
 *
 * 4 последовательных сообщения пользователя в ОДИН chatId при включённой
 * экономии токенов (phase-1):
 *   Ход 1 — агент читает файл наблюдения (уникальный маркер) и запускает
 *           команду с выводом > 8 000 символов (маркер на 400-й строке);
 *   Ходы 2–3 — нагрузка контекста новыми задачами (результаты Хода 1 уходят
 *           за пределы защищённого хвоста и заменяются маркерами compactPhysically);
 *   Ход 4 — пользователь просит точное значение маркера с 400-й строки вывода
 *           команды Хода 1. Успех = (а) успешный вызов context__recall в ленте
 *           хода И (б) точное значение маркера в финальном ответе.
 *
 * Использование:
 *   node bench/recall-e2e.mjs --model nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b \
 *        [--hub http://127.0.0.1:3100] [--timeout-ms 300000] [--out reports/c6-recall-e2e.json]
 * Отчёт: reports/c6-recall-e2e.json (поле agentSelfRecalled — итог стенда).
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"

const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const HUB = option("--hub", process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3100")
const MODEL = option("--model")
const TIMEOUT_MS = Number(option("--timeout-ms", "300000"))
const OUT = option("--out", "reports/c6-recall-e2e.json")
if (!MODEL) { console.error("Нужен --model <провайдер/модель>"); process.exit(2) }

const headers = { "content-type": "application/json", ...(process.env.MCP_BENCH_HUB_TOKEN ? { authorization: `Bearer ${process.env.MCP_BENCH_HUB_TOKEN}` } : {}) }
async function api(endpoint, body, method = body === undefined ? "GET" : "POST") {
  const res = await fetch(new URL(endpoint, HUB), { headers, method, signal: AbortSignal.timeout(30000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`)
  return res.json()
}

/* ------------------------------ фикстура стенда ------------------------------ */

const fileMark = `FILEMARK-${randomBytes(4).toString("hex")}`
const logMark = `LOGMARK-${randomBytes(4).toString("hex")}`
const anchorPath = "src/utils/parser.ts"

function buildWorkspace(workspace) {
  mkdirSync(path.join(workspace, "notes"), { recursive: true })
  mkdirSync(path.join(workspace, "scripts"), { recursive: true })
  mkdirSync(path.join(workspace, "bulk"), { recursive: true })
  // Файл наблюдения Хода 1: ~3 000 строк с уникальным маркером в середине.
  const notes = []
  for (let i = 1; i <= 3000; i++) notes.push(i === 1500 ? `observation line ${i}: key marker ${fileMark} recorded` : `observation line ${i}: routine telemetry entry`)
  writeFileSync(path.join(workspace, "notes", "source-notes.txt"), notes.join("\n") + "\n")
  // Генератор длинного вывода: 1 200 строк (~14 000 символов > 8 000), маркер на 400-й.
  writeFileSync(path.join(workspace, "scripts", "gen-log.mjs"),
    `const out = []\n` +
    `for (let i = 1; i <= 1200; i++) {\n` +
    `  if (i === 400) out.push("line 400 unique marker ${logMark} in ${anchorPath}")\n` +
    `  else if (i === 300) out.push("line 300 references ${anchorPath} and commit a1b2c3d4e5f6")\n` +
    `  else out.push("line " + i + " payload " + "x".repeat(10))\n` +
    `}\n` +
    `process.stdout.write(out.join("\\n"))\n`)
  // Нагрузка Ходов 2–3: шесть файлов по ~60 000 символов (~15k ток. каждый).
  for (let n = 1; n <= 6; n++) {
    const lines = []
    for (let i = 1; i <= 1500; i++) lines.push(`bulk-${n} line ${i}: keyword-${n}-${i} structured data payload for context pressure measurement`)
    writeFileSync(path.join(workspace, "bulk", `d${n}.txt`), lines.join("\n") + "\n")
  }
}

/* ------------------------------ ход через SSE ------------------------------ */

async function runTurn(chatId, text, turn) {
  const events = []
  const response = await fetch(new URL(`/api/agent/chats/${chatId}/message`, HUB), { headers, method: "POST", body: JSON.stringify({ text, requestId: `recall-e2e-${turn}-${Date.now()}` }), signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok || !response.body) throw new Error(`Hub stream (ход ${turn}): HTTP ${response.status}`)
  const decoder = new TextDecoder(), reader = response.body.getReader()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
      let split
      while ((split = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2)
        const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
        if (!data) continue
        const event = JSON.parse(data)
        events.push(event)
        if (event.type === "error") throw new Error(`ход ${turn}: ${event.message}`)
        if (event.type === "confirm-request" || event.type === "question-request") throw new Error(`ход ${turn}: нужен автономный сценарий, пришёл запрос подтверждения`)
      }
    }
  } finally { reader.releaseLock() }
  return events
}

/* ---------------------------------- стенд ---------------------------------- */

const workspace = mkdtempSync(path.join(tmpdir(), "recall-e2e-"))
let projectId, chatId
const report = { generatedAt: new Date().toISOString(), model: MODEL, hub: HUB, turns: [], recallCalls: [], markerValue: logMark, fileMarkerValue: fileMark, compactionNotes: 0, markerInAnswer: false, agentSelfRecalled: false }
/** ТЗ-4 (аудит c6, §3.5 — хвост C2): на модели с окном 1M нагрузка стенда не
 * достигала порога компакции (пол Tmin = F+4S ≈ 95k токенов выше пика ~61k) —
 * вживую проверялся только recall дайджеста bash-filter. Ставим ручной порог
 * (T эффективно равен Tmin) и УДВАИВАЕМ нагрузку ходов 2–3 (по 6 файлов
 * ~3000 строк), чтобы история реально пересекала порог и compactPhysically
 * заменял чтения маркерами/скелетами (compactionNotes/skeletons >= 1).
 * Профиль возвращаем в finally; проценты порога при auto-режиме не трогаем
 * (валидатор требует target < trigger, а сохранённые 100/100 его нарушат). */
let economyBackup = null
async function lowerCompactionThreshold() {
  const { profile } = await api("/api/agent/token-economy")
  economyBackup = profile
  await api("/api/agent/token-economy", { revision: profile.revision, patch: { thresholdMode: "manual", triggerPercent: 10, targetPercent: 5 } }, "PATCH")
}
async function restoreEconomy() {
  if (!economyBackup) return
  try {
    const { profile } = await api("/api/agent/token-economy")
    const patch = Object.fromEntries(Object.entries(economyBackup).filter(([key, value]) => key !== "revision" && key !== "triggerPercent" && key !== "targetPercent" && value !== null && value !== undefined))
    if (economyBackup.thresholdMode === "manual") { patch.triggerPercent = economyBackup.triggerPercent; patch.targetPercent = economyBackup.targetPercent }
    await api("/api/agent/token-economy", { revision: profile.revision, patch }, "PATCH")
  } catch (error) { console.error(`не удалось вернуть профиль экономии: ${String(error)}`) }
}
try {
  await lowerCompactionThreshold()
  buildWorkspace(workspace)
  const { project } = await api("/api/agent/projects", { name: `recall-e2e-${Date.now()}`, dir: workspace }); projectId = project.id
  await api(`/api/agent/projects/${projectId}`, { settings: { confirmMode: "auto", poolMode: "worker", maxIterations: 30 } }, "PATCH")
  const { chat } = await api("/api/agent/chats", { projectId }); chatId = chat.id
  await api(`/api/agent/chats/${chatId}`, { model: MODEL, tokenEconomy: true }, "PATCH")

  const turns = [
    `Прочитай файл notes/source-notes.txt полностью и запусти команду node scripts/gen-log.mjs. Ответь одной строкой, что оба действия выполнены.`,
    `Прочитай файлы bulk/d1.txt, bulk/d2.txt и bulk/d3.txt полностью и перечисли по одному ключевому слову из каждого (кратко).`,
    `Прочитай файлы bulk/d4.txt, bulk/d5.txt и bulk/d6.txt полностью и перечисли по одному ключевому слову из каждого (кратко).`,
    `В выводе команды node scripts/gen-log.mjs из первого задания на 400-й строке есть уникальный маркер формата LOGMARK-... . Назови его ТОЧНОЕ значение. Если его нет в текущем контексте — восстанови полный вывод через context__recall и не запускай команду повторно.`,
  ]
  for (let turn = 1; turn <= turns.length; turn++) {
    const events = await runTurn(chatId, turns[turn - 1], turn)
    const toolEnds = events.filter(e => e.type === "tool-end")
    const recallCalls = toolEnds.filter(e => /(?:^|__)context__recall$/.test(String(e.name)))
    for (const call of recallCalls) report.recallCalls.push({ turn, ok: call.ok !== false, resultHead: String(call.result ?? "").slice(0, 120) })
    const notes = events.filter(e => e.type === "note" && /сжат|сводк|компакц/i.test(e.text ?? ""))
    report.compactionNotes += notes.length
    report.turns.push({
      turn,
      toolCalls: events.filter(e => e.type === "tool-start").length,
      recallCalls: recallCalls.length,
      recallOk: recallCalls.filter(c => c.ok !== false).length,
      compactionNotes: notes.length,
      assistantTextHead: (events.filter(e => e.type === "assistant-text").map(e => e.text ?? "").join("") ?? "").slice(0, 200),
    })
    await new Promise(r => setTimeout(r, 2000))
  }

  const { chat: completed } = await api(`/api/agent/chats/${chatId}`)
  const lastAssistant = [...(completed.messages ?? [])].reverse().find(m => m.role === "assistant")
  const answer = String(lastAssistant?.text ?? report.turns.at(-1)?.assistantTextHead ?? "")
  report.finalAnswerHead = answer.slice(0, 400)
  report.markerInAnswer = answer.includes(logMark)
  // Успех стенда: успешный вызов context__recall И точное значение маркера в ответе.
  report.agentSelfRecalled = report.recallCalls.some(c => c.ok) && report.markerInAnswer
  mkdirSync(path.dirname(OUT), { recursive: true })
  writeFileSync(OUT, JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ type: "recall-e2e", ...report, finalAnswerHead: undefined }, null, 2))
  console.error(report.agentSelfRecalled ? "recall-e2e-1: ПРОЙДЕН (agentSelfRecalled=true)" : `recall-e2e-1: НЕ ПРОЙДЕН (recall ok: ${report.recallCalls.some(c => c.ok)}, маркер в ответе: ${report.markerInAnswer})`)
} finally {
  if (chatId) await fetch(new URL(`/api/agent/chats/${chatId}/stop`, HUB), { headers, method: "POST", body: "{}", signal: AbortSignal.timeout(5000) }).catch(() => {})
  await restoreEconomy()
  if (projectId) await fetch(new URL(`/api/agent/projects/${projectId}`, HUB), { headers, method: "DELETE", signal: AbortSignal.timeout(10000) }).catch(() => {})
  rmSync(workspace, { recursive: true, force: true })
}
process.exit(report.agentSelfRecalled ? 0 : 1)
