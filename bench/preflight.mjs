/**
 * Предполётная проверка замера (ТЗ этап C, п.2 + ТЗ-3 C1). Запросов к модели нет.
 * Использование: MCP_BENCH_HUB_URL=http://127.0.0.1:3100 node bench/preflight.mjs --model nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b [--task short-1]
 * Код выхода 0 — всё готово, 1 — есть причины отказа (печатаются списком).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { evaluatePreflight, taskNeedsBash } from "./preflight-lib.mjs"
import { taskDefinitions } from "./fixtures.mjs"

const headers = { "content-type": "application/json", ...(process.env.MCP_BENCH_HUB_TOKEN ? { authorization: `Bearer ${process.env.MCP_BENCH_HUB_TOKEN}` } : {}) }

/** ТЗ-3 (C1): baseUrl передаётся явно (gates.mjs импортирует runPreflight со своим --hub), иначе env. */
const resolveBase = (baseUrl) => baseUrl ?? process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3000"

export async function collectFacts({ model, task, baseUrl }) {
  const base = resolveBase(baseUrl)
  const api = async (endpoint, body, method = body === undefined ? "GET" : "POST") => {
    const res = await fetch(new URL(endpoint, base), { headers, method, signal: AbortSignal.timeout(30000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`)
    return res.json()
  }
  const toolText = (result) => (result?.content ?? []).map((part) => part.text ?? "").join("")
  const facts = { hubReachable: false, warnings: [], model, models: null, servers: [], roundtrip: null, bashTool: null, applyPatch: null, taskNeedsBash: taskNeedsBash(task), projectMaxIterations: null, taskMaxIterations: task.maxIterations, unresolvedActions: null }
  let snapshot
  try { snapshot = (await api("/api/dashboard")).snapshot; facts.hubReachable = true } catch { return facts }
  facts.warnings = snapshot.warnings ?? []
  facts.servers = (snapshot.servers ?? []).map((s) => ({ name: s.name, alias: s.alias, status: s.status, enabled: s.enabled, toolNames: (s.tools ?? []).filter((t) => t.enabled !== false).map((t) => t.name) }))
  const workspace = mkdtempSync(path.join(tmpdir(), "mcp-preflight-"))
  let projectId
  try {
    const { project } = await api("/api/agent/projects", { name: `preflight-${Date.now()}`, dir: workspace }); projectId = project.id
    const patched = await api(`/api/agent/projects/${projectId}`, { settings: { confirmMode: "auto", poolMode: "worker", maxIterations: task.maxIterations } }, "PATCH")
    facts.projectMaxIterations = patched.project?.settings?.maxIterations ?? null
    // ТЗ-3 (C1): числовой unresolvedActionsCount из HTTP API (0 на чистом проекте).
    try {
      const state = await api(`/api/agent/projects/${projectId}`)
      facts.unresolvedActions = Number.isFinite(state?.unresolvedActionsCount) ? state.unresolvedActionsCount : 0
    } catch { facts.unresolvedActions = 0 }
    try { facts.models = (await api(`/api/agent/models?projectId=${projectId}`)).models.map((m) => m.id) } catch { facts.models = null }
    const fsServer = facts.servers.find((s) => s.name === "filesystem")
    const prefix = fsServer?.alias ?? "filesystem"
    const target = path.join(workspace, "preflight.txt")
    try {
      await api("/api/tools/call", { name: `${prefix}__write_file`, arguments: { path: target, content: "preflight-ok" } })
      const read = await api("/api/tools/call", { name: `${prefix}__read_text_file`, arguments: { path: target } })
      facts.roundtrip = toolText(read.result).includes("preflight-ok") ? { ok: true } : { ok: false, error: "прочитано не то, что записано" }
    } catch (error) { facts.roundtrip = { ok: false, error: error instanceof Error ? error.message : String(error) } }
    // ТЗ-3 (C1): живая проверка apply_patch в нативных инструментах SYSTEM —
    // пробный патч Add File в рабочей папке префлайта (не меняет ничего важного).
    try {
      const probe = await api("/api/tools/call", { name: "apply_patch", arguments: { patch: `*** Begin Patch\n*** Add File: preflight-probe.txt\n+apply-patch-ok\n*** End Patch\n`, cwd: workspace } })
      facts.applyPatch = probe.result?.isError !== true && /Патч применён|создан/.test(toolText(probe.result))
    } catch { facts.applyPatch = false }
    // ТЗ(13) H2 + ТЗ-3 (C1): задачам cmd/loop нужна консоль — не верим галочке,
    // выполняем реальный пробный вызов run_command и ждём контрольную строку.
    if (facts.taskNeedsBash) {
      try {
        const probe = await api("/api/tools/call", { name: "run_command", arguments: { command: "node -e \"process.stdout.write('preflight-bash-ok')\"", cwd: workspace } })
        facts.bashTool = toolText(probe.result).includes("preflight-bash-ok") ? { ok: true } : { ok: false, error: `run_command не вернул контрольную строку: ${toolText(probe.result).slice(0, 200) || "пустой ответ"}` }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        facts.bashTool = { ok: false, error: message.includes("Доступ к консоли выключен") ? "галочка «Доступ к консоли» выключена в настройках хаба" : message }
      }
    } else {
      try {
        const config = await api("/api/config")
        facts.bashTool = config?.bashEnabled === true ? { ok: true } : { ok: false, error: "галочка «Доступ к консоли» выключена в настройках хаба" }
      } catch (error) { facts.bashTool = { ok: false, error: error instanceof Error ? error.message : String(error) } }
    }
  } finally {
    if (projectId) await fetch(new URL(`/api/agent/projects/${projectId}`, base), { headers, method: "DELETE", signal: AbortSignal.timeout(10000) }).catch(() => {})
    rmSync(workspace, { recursive: true, force: true })
  }
  return facts
}

export async function runPreflight({ model, taskId = "short-1", baseUrl }) {
  const task = taskDefinitions.find((t) => t.id === taskId)
  if (!task) throw new Error(`Нет задачи ${taskId}`)
  const facts = await collectFacts({ model, task, baseUrl })
  return { facts, ...evaluatePreflight(facts) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback }
  const model = option("--model")
  if (!model) { console.error("Нужен --model <провайдер/модель>"); process.exit(2) }
  const result = await runPreflight({ model, taskId: option("--task", "short-1") })
  if (result.ok) console.log("preflight: OK")
  else { console.error("preflight: ОТКАЗ"); for (const f of result.failures) console.error(`  [${f.code}] ${f.message}`) }
  process.exit(result.ok ? 0 : 1)
}
