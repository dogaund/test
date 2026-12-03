/**
 * ТЗ-3 (D.1–D.2): G1 — предполётная проверка эталонной модели для трёх типов
 * задач (short-1, loop-1, cmd-1) с сохранением сырого отчёта в reports/c6-gates.json.
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs"
import { runPreflight } from "../../bench/preflight.mjs"

const MODEL = "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b"
const HUB = process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3100"
const OUT = "reports/c6-gates.json"

const preflight = {}
for (const task of ["short-1", "loop-1", "cmd-1"]) {
  const result = await runPreflight({ model: MODEL, taskId: task, baseUrl: HUB })
  preflight[task] = {
    ok: result.ok,
    failures: result.failures,
    facts: {
      hubReachable: result.facts.hubReachable,
      taskNeedsBash: result.facts.taskNeedsBash,
      bashTool: result.facts.bashTool,
      applyPatch: result.facts.applyPatch,
      unresolvedActions: result.facts.unresolvedActions,
      projectMaxIterations: result.facts.projectMaxIterations,
      taskMaxIterations: result.facts.taskMaxIterations,
      roundtrip: result.facts.roundtrip,
      models: result.facts.models ? result.facts.models.includes(MODEL) : null,
    },
  }
  console.log(JSON.stringify({ type: "preflight", task, ok: result.ok, unresolvedActions: result.facts.unresolvedActions, bashTool: result.facts.bashTool, applyPatch: result.facts.applyPatch }))
}

let report = {}
if (existsSync(OUT)) { try { report = JSON.parse(readFileSync(OUT, "utf8")) } catch { report = {} } }
report.G1 = { model: MODEL, hub: HUB, generatedAt: new Date().toISOString(), preflight }
mkdirSync("reports", { recursive: true })
writeFileSync(OUT, JSON.stringify(report, null, 2))
console.log(`G1 записан: ${OUT}`)
