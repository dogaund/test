import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { fixtureCommit, materializeFixture, referenceFiles, taskDefinitions, taskPrompt, FIXTURE_GIT_ENV, FIXTURE_COMMIT_COMMANDS } from "./fixtures.mjs"
import { emptyMetrics, parseAgentOutput } from "./metrics.mjs"
import { report } from "./report.mjs"
const root = path.dirname(fileURLToPath(import.meta.url)), args = process.argv.slice(2)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
const contextSuite=args.includes('--context'),agents=contextSuite?['baseline','quality','economy']:['hub','opencode']
const dry = args.includes("--dry"), stage = option("--stage", "final")
if (!["baseline", "intermediate", "final"].includes(stage)) throw new Error("Этап: baseline, intermediate или final")
const configFile = option("--config", null)
const config = configFile ? JSON.parse(readFileSync(configFile, "utf8")) : {}
if (!dry && (agents.some(agent=>!config.agents?.[agent]?.command) || !contextSuite && !config.agents?.opencode?.version || !config.configurations?.length)) throw new Error('Нужны --config, команды всех сравниваемых режимов и configurations')
if(!dry && contextSuite && (!config.baselineRevision || !config.currentRevision || config.baselineRevision===config.currentRevision))throw new Error('Нужны разные зафиксированные baselineRevision и currentRevision; текущую сборку нельзя выдавать за baseline')
const tasks = taskDefinitions.filter(task => (contextSuite ? task.group==='context' : task.group!=='context') && (!option("--task", null) || task.id === option("--task", null))).slice(0, dry && !contextSuite ? 1 : Infinity)
if (!tasks.length) throw new Error("Задача не найдена")
const configurations = dry ? [{ id: "mock", model: "mock", provider: "mock" }] : config.configurations
const repetitions = dry ? 1 : Math.max(3, config.repetitions ?? 3)
const date = new Date().toISOString().replace(/[:.]/g, "-"), destination = path.resolve(option("--output", path.join(root, "results", date)))
mkdirSync(destination, { recursive: true })
const snapshotHash = createHash("sha256").update(readFileSync(path.join(root, "../lib/mcp-hub/delegate/models-registry.json"))).digest("hex")
const runs = []
function execute(command, cwd, env = {}, timeout = 60_000) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })
    let stdout = "", stderr = "", timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL") } catch {} }, timeout)
    child.stdout.on("data", data => { if (stdout.length < 20_000_000) stdout += data.toString() })
    child.stderr.on("data", data => { if (stderr.length < 2_000_000) stderr += data.toString() })
    child.on("error", error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message, timedOut }) })
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }) })
  })
}
// Единый рецепт коммита фикстуры — из bench/fixtures.mjs (S21, Д1)
const gitEnv = FIXTURE_GIT_ENV
const versions = {}
if (!dry) for (const [agent, definition] of Object.entries(config.agents)) {
  const version = await execute(definition.versionCommand ?? [definition.command[0], "--version"], root)
  if (version.code !== 0) throw new Error(`Не удалось определить версию ${agent}`)
  versions[agent] = version.stdout.trim()
  if (agent === "opencode" && versions[agent] !== definition.version) throw new Error("Версия opencode не совпадает с зафиксированной в конфигурации")
}
let previousRunAt = 0
for (const configuration of configurations) for (const task of tasks) for (let repetition = 0; repetition < repetitions; repetition++) for (const agent of agents) {
  if (!dry && previousRunAt) await new Promise(resolve => setTimeout(resolve, Math.max(0, 300_001 - (Date.now() - previousRunAt))))
  const workspace = mkdtempSync(path.join(tmpdir(), "mcp-bench-")), runId = randomUUID()
  materializeFixture(task, workspace)
  for (const cmd of FIXTURE_COMMIT_COMMANDS) {
    const result = await execute(cmd, workspace, gitEnv); if (result.code !== 0) throw new Error(result.stderr)
  }
  const head = await execute(["git", "rev-parse", "HEAD"], workspace)
  if (head.stdout.trim() !== fixtureCommit(task)) throw new Error("Фикстура не совпала с фиксированным git-коммитом")
  const started = Date.now(), metricsFile = path.join(destination, `${runId}.metrics.json`)
  let metrics = emptyMetrics(), output = { code: 0, stdout: "", stderr: "", timedOut: false }
  if (dry) {
    for (const [name, text] of Object.entries(referenceFiles(task))) writeFileSync(path.join(workspace, name), text)
    metrics = { ...metrics, inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 50, cacheCreationInputTokens: 0, cost: 0, iterations: 1, toolCalls: 1 }
  } else {
    const definition = config.agents[agent], values = { workspace, runId, prompt: taskPrompt(task), model: configuration[`${agent}Model`] ?? configuration.model, provider: configuration.provider, root, maxIterations: String(task.maxIterations) }
    const command = definition.command.map(value => value.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? ""))
    output = await execute(command, workspace, { ...definition.env, MCP_BENCH_MODE:agent==='economy'?'economy':'quality',MCP_BENCH_INPUT_PRICE:configuration.inputPricePer1M===undefined?'':String(configuration.inputPricePer1M), MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_RUN_ID: runId, MCP_BENCH_PROMPT: values.prompt, MCP_BENCH_MODEL: values.model, MCP_BENCH_PROVIDER: values.provider, MCP_BENCH_METRICS_FILE: metricsFile, MCP_BENCH_MAX_ITERATIONS: values.maxIterations, MCP_BENCH_REASONING: configuration.reasoning === undefined ? "" : String(configuration.reasoning), MCP_BENCH_TEMPERATURE: configuration.temperature === undefined ? "" : String(configuration.temperature), MCP_BENCH_DEADLINE: String(started + task.timeoutSeconds * 1000) }, task.timeoutSeconds * 1000)
    metrics = parseAgentOutput(output.stdout)
    try { metrics = { ...metrics, ...JSON.parse(readFileSync(metricsFile, "utf8")) } } catch {}
  }
  const verify = await execute(["sh", path.join(root, "tasks", task.id, "verify.sh"), workspace], workspace, {}, 60_000)
  const success = verify.code === 0 && output.code === 0 && !output.timedOut
  const run = { runId, stage, agent,revision:agent==='baseline'?config.baselineRevision:config.currentRevision, configuration: configuration.id, model: configuration.model, provider: configuration.provider, reasoning: configuration.reasoning ?? null, temperature: configuration.temperature ?? null, fixtureCommit: task.fixtureCommit, task: task.id, group: task.group, repetition, dry, versions, snapshotHash, success, durationMs: Date.now() - started, ...metrics, timedOut: output.timedOut, verifyExitCode: verify.code, agentExitCode: output.code }
  runs.push(run)
  writeFileSync(path.join(destination, `${runId}.stdout.log`), output.stdout)
  writeFileSync(path.join(destination, `${runId}.stderr.log`), output.stderr + "\n" + verify.stderr)
  writeFileSync(path.join(destination, "runs.json"), JSON.stringify(runs, null, 2))
  previousRunAt = Date.now()
  console.log(JSON.stringify({ runId, agent, task: task.id, success, dry }))
}
await report(destination, config.billingFile)
