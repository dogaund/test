/**
 * Живой замер хаба на NVIDIA без opencode и без пятиминутных пауз harness (п. 3 TZ.md).
 * Использование: MCP_BENCH_HUB_URL=http://127.0.0.1:3100 node bench/live-hub.mjs --model nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b --tasks short-1,short-2,long-1 --modes economy,quality --output reports/bench-live-hub.json
 * Это сравнение режимов economy и quality ОДНОЙ сборки. Сравнение baseline и current по ревизиям делает `pnpm bench --context` (нужны две ревизии и opencode).
 */
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { fixtureCommit, materializeFixture, taskDefinitions, taskPrompt } from "./fixtures.mjs"
import { runPreflight } from "./preflight.mjs"
import { resolveEndReason, shouldStopMatrix, turnBudgetForTask } from "./preflight-lib.mjs"
const root = path.dirname(fileURLToPath(import.meta.url)), args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const model = option("--model"), taskIds = option("--tasks", "short-1").split(","), modes = option("--modes", "economy,quality").split(",")
const gapMs = Number(option("--gap", 20000)), output = path.resolve(option("--output", "reports/bench-live-hub.json")), timeoutMs = Number(option("--timeout", 900000))
if (!model) throw new Error("Нужен --model <провайдер/модель>")
const gitEnv = { GIT_AUTHOR_NAME: "MCP Bench", GIT_AUTHOR_EMAIL: "bench@example.invalid", GIT_AUTHOR_DATE: "1704067200 +0000", GIT_COMMITTER_NAME: "MCP Bench", GIT_COMMITTER_EMAIL: "bench@example.invalid", GIT_COMMITTER_DATE: "1704067200 +0000" }
const run = (command, cwd, env = {}, timeout = 60000) => new Promise(resolve => {
  const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true })
  let stdout = "", stderr = "", timedOut = false
  const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, "SIGKILL") } catch {} }, timeout)
  child.stdout.on("data", d => { stdout += d }); child.stderr.on("data", d => { stderr += d })
  child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }) })
})
const results = []
let stopped = null
if (!args.includes("--skip-preflight")) {
  const pre = await runPreflight({ model, taskId: taskIds[0] })
  if (!pre.ok) {
    console.error("preflight: ОТКАЗ, прогоны не запускались")
    for (const f of pre.failures) console.error(`  [${f.code}] ${f.message}`)
    mkdirSync(path.dirname(output), { recursive: true })
    writeFileSync(output, JSON.stringify({ model, finishedAt: new Date().toISOString(), aborted: "preflight", failures: pre.failures, results }, null, 2))
    process.exit(1)
  }
  console.log("preflight: OK")
}
matrix: for (const id of taskIds) for (const mode of modes) {
  const stop = shouldStopMatrix(results)
  if (stop.stop) { stopped = stop.reason; break matrix }
  const task = taskDefinitions.find(t => t.id === id); if (!task) throw new Error(`Нет задачи ${id}`)
  if (results.length) await new Promise(r => setTimeout(r, gapMs))
  const workspace = mkdtempSync(path.join(tmpdir(), "mcp-bench-")), runId = randomUUID(), metricsFile = path.join(workspace, "..", `${runId}.metrics.json`)
  materializeFixture(task, workspace)
  for (const cmd of [["git", "-c", "init.defaultBranch=main", "init", "--quiet"], ["git", "add", "."], ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "commit", "--no-verify", "-qm", "benchmark fixture"]]) await run(cmd, workspace, gitEnv)
  const head = await run(["git", "rev-parse", "HEAD"], workspace)
  const started = Date.now()
  const agent = await run(["node", path.join(root, "hub-agent.mjs")], workspace, { MCP_BENCH_MODE: mode, MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_RUN_ID: runId, MCP_BENCH_PROMPT: taskPrompt(task), MCP_BENCH_MODEL: model, MCP_BENCH_METRICS_FILE: metricsFile, MCP_BENCH_DEADLINE: String(Date.now() + timeoutMs), MCP_BENCH_MAX_ITERATIONS: String(task.maxIterations), MCP_BENCH_TURN_BUDGET: String(turnBudgetForTask(task)) }, timeoutMs + 30000)
  const durationMs = Date.now() - started
  let metrics = null; try { metrics = JSON.parse(readFileSync(metricsFile, "utf8")) } catch {}
  const verify = await run(["sh", path.join(root, "tasks", task.id, "verify.sh"), workspace], workspace, {}, 60000)
  const record = { task: id, mode, fixtureOk: head.stdout.trim() === fixtureCommit(task), success: verify.code === 0 && agent.code === 0 && !agent.timedOut, endReason: resolveEndReason({ reported: metrics?.endReason, timedOut: agent.timedOut, failure: metrics?.failure, agentExit: agent.code }), agentExit: agent.code, timedOut: agent.timedOut, verifyExit: verify.code, durationMs, metrics, stderrTail: agent.stderr.slice(-400), verifyTail: verify.code === 0 ? undefined : (verify.stdout + verify.stderr).slice(-400) }
  console.log(JSON.stringify({ task: id, mode, success: record.success, endReason: record.endReason, durationMs, tokens: metrics && [metrics.inputTokens, metrics.outputTokens], iterations: metrics?.iterations }))
  results.push(record)
}
mkdirSync(path.dirname(output), { recursive: true })
writeFileSync(output, JSON.stringify({ model, finishedAt: new Date().toISOString(), stoppedEarly: stopped, note: "economy против quality на одной сборке; не baseline против current", results }, null, 2))
