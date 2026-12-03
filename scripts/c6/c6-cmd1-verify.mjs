/**
 * ТЗ-3 (D.3, контроль 1): cmd-1 + bash-filter + context__recall (Блок B1).
 * ТЗ-3 (D.3, контроль 2): loop-1 — bare-имена и ложные остановки (B2/B4/B5/B11/C1).
 *
 * Прогоняет задачу (--task cmd-1|loop-1) в указанном режиме через живой хаб
 * и проверяет по ленте событий (не по логам):
 *   • успех задачи (verify.sh внешним скриптом);
 *   • дайджест bash-filter в результатах run_command указывает
 *     context__recall {id:"…"} и НЕ упоминает read_result;
 *   • вызовы context__recall (если были) успешны — 0 ошибок recallMiss
 *     («Источник недоступен или артефакт удалён»).
 *
 * Использование:
 *   node scripts/c6/c6-cmd1-verify.mjs --mode quality [--hub http://127.0.0.1:3100]
 * Отчёт: reports/c6-cmd1.json (дополняет записи gates-прогонов событиями).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { taskDefinitions, materializeFixture, taskPrompt } from "../../bench/fixtures.mjs"

const root = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const HUB = option("--hub", process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3100")
const MODE = option("--mode", "quality")
const TASK_ID = option("--task", "cmd-1")
const MODEL = option("--model", "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b")
const OUT = option("--out", "reports/c6-cmd1.json")
const headers = { "content-type": "application/json", ...(process.env.MCP_BENCH_HUB_TOKEN ? { authorization: `Bearer ${process.env.MCP_BENCH_HUB_TOKEN}` } : {}) }

async function api(endpoint, body, method = body === undefined ? "GET" : "POST") {
  const res = await fetch(new URL(endpoint, HUB), { headers, method, signal: AbortSignal.timeout(30000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`)
  return res.json()
}

function execute(command, cwd, env = {}, timeout = 60_000) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    let stdout = "", stderr = "", timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL") } catch {} }, timeout)
    child.stdout.on("data", data => { stdout += data })
    child.stderr.on("data", data => { stderr += data })
    child.on("error", error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message, timedOut }) })
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }) })
  })
}

const task = taskDefinitions.find(t => t.id === TASK_ID)
if (!task) throw new Error(`Нет задачи ${TASK_ID}`)
const workspace = mkdtempSync(path.join(tmpdir(), "c6-cmd1-"))
const runId = randomUUID()
let projectId, chatId
const report = { generatedAt: new Date().toISOString(), task: TASK_ID, mode: MODE, model: MODEL, hub: HUB, runId, events: { runCommandResults: [], recallCalls: [], assistantTextChars: 0, toolCalls: 0 }, checks: {} }

try {
  materializeFixture(task, workspace)
  const { project } = await api("/api/agent/projects", { name: `c6-cmd1-${runId.slice(0, 8)}`, dir: workspace }); projectId = project.id
  await api(`/api/agent/projects/${projectId}`, { settings: { confirmMode: "auto", poolMode: "worker", maxIterations: task.maxIterations } }, "PATCH")
  const { chat } = await api("/api/agent/chats", { projectId }); chatId = chat.id
  await api(`/api/agent/chats/${chatId}`, { model: MODEL, tokenEconomy: MODE !== "quality" }, "PATCH")

  const response = await fetch(new URL(`/api/agent/chats/${chatId}/message`, HUB), { headers, method: "POST", body: JSON.stringify({ text: taskPrompt(task), requestId: runId }), signal: AbortSignal.timeout(task.timeoutSeconds * 1000) })
  if (!response.ok || !response.body) throw new Error(`Hub stream: HTTP ${response.status}`)
  const decoder = new TextDecoder(), reader = response.body.getReader()
  let buffer = "", failure = null
  const calls = new Map()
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
        if (event.type === "tool-start") { report.events.toolCalls++; calls.set(event.callId, event.name) }
        if (event.type === "tool-end") {
          const name = calls.get(event.callId) ?? event.name
          const result = String(event.result ?? "")
          if (/(?:^|__)run_command$/.test(name)) report.events.runCommandResults.push({ ok: event.ok !== false, chars: result.length, hasDigest: result.includes("Вывод большой"), digestMentionsRecall: result.includes('context__recall {id:"'), digestMentionsReadResult: result.includes("read_result"), head: result.slice(0, 150) })
          if (/(?:^|__)context__recall$/.test(name)) report.events.recallCalls.push({ ok: event.ok !== false, unavailable: /Источник недоступен|удалён/.test(result), head: result.slice(0, 120) })
          // ТЗ-3 (D.3, контроль 2): отказы из-за bare-имён без префикса server__tool
          if (/Некорректное имя инструмента|Неоднозначное имя|Вызовите search_tools, чтобы найти точное имя/.test(result)) report.events.bareNameRefusals = (report.events.bareNameRefusals ?? 0) + 1
        }
        if (event.type === "assistant-text") report.events.assistantTextChars += String(event.text ?? "").length
        if (event.type === "error") failure = event.message
        if (event.type === "confirm-request" || event.type === "question-request") throw new Error("нужен автономный сценарий")
      }
    }
  } finally { reader.releaseLock() }

  const { chat: completed } = await api(`/api/agent/chats/${chatId}`)
  const usage = completed.tokenUsage ?? {}
  const verify = await execute(["sh", path.join(root, `../../bench/tasks/${TASK_ID}/verify.sh`), workspace], workspace, {}, 60_000)

  report.failure = failure
  report.usage = { inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null, requests: usage.requests ?? null }
  report.verifyExitCode = verify.code
  report.endReason = [...(completed.messages ?? [])].reverse().find(m => m.role === "assistant" && m.endReason)?.endReason ?? null
  // Критерии ТЗ-3 D.3 (1): дайджест ведёт на context__recall, без read_result;
  // recallMiss = 0 (все вызовы recall успешны, ни одного «Источник недоступен»).
  const digests = report.events.runCommandResults.filter(r => r.hasDigest)
  report.checks = {
    taskSuccess: verify.code === 0 && !failure,
    runCommandUsed: report.events.runCommandResults.length > 0,
    digestProduced: digests.length > 0,
    digestMentionsContextRecall: digests.length > 0 && digests.every(d => d.digestMentionsRecall),
    digestFreeOfReadResult: digests.every(d => !d.digestMentionsReadResult),
    recallCallsTotal: report.events.recallCalls.length,
    recallMiss: report.events.recallCalls.filter(c => !c.ok || c.unavailable).length,
    // ТЗ-3 (D.3, контроль 2): 0 отказов из-за bare-имён; конец без loop-guard
    bareNamePreExecutionErrors: report.events.bareNameRefusals ?? 0,
    endReasonFinal: report.endReason === "final",
  }
  mkdirSync(path.dirname(OUT), { recursive: true })
  let full = {}
  if (existsSync(OUT)) { try { full = JSON.parse(readFileSync(OUT, "utf8")) } catch { full = {} } }
  full[`${MODE}-${runId.slice(0, 8)}`] = report
  writeFileSync(OUT, JSON.stringify(full, null, 2))
  console.log(JSON.stringify({ type: "c6-cmd1", mode: MODE, ...report.checks, inputTokens: report.usage.inputTokens, endReason: report.endReason }))
  const ok = report.checks.taskSuccess
    && (TASK_ID === "loop-1" || (report.checks.digestMentionsContextRecall && report.checks.digestFreeOfReadResult && report.checks.recallMiss === 0))
    && report.checks.bareNamePreExecutionErrors === 0
    && report.checks.endReasonFinal
  process.exit(ok ? 0 : 1)
} finally {
  if (chatId) await fetch(new URL(`/api/agent/chats/${chatId}/stop`, HUB), { headers, method: "POST", body: "{}", signal: AbortSignal.timeout(5000) }).catch(() => {})
  if (projectId) await fetch(new URL(`/api/agent/projects/${projectId}`, HUB), { headers, method: "DELETE", signal: AbortSignal.timeout(10000) }).catch(() => {})
  rmSync(workspace, { recursive: true, force: true })
}
