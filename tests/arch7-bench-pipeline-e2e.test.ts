/**
 * ARCH7: сквозной офлайн-прогон ВСЕГО конвейера замера, без модели и сети.
 *
 *   настоящие маршруты /api/agent/** по HTTP (сервис сессий — стенд с
 *   двойником модели) → настоящий bench/hub-agent.mjs (дочерний процесс,
 *   как в живом A/B) → metrics.json + trajectory.jsonl → схемы на стыках
 *   (bench/schemas.mjs) → реплей обеих рук (tests/replay/replay-core.ts,
 *   самопроверка «своя рука = запись») → классификация прогона.
 *
 * Зачем: все дефекты стенда 2 декабря 2026 жили на СТЫКАХ, а каждая часть
 * была проверена по отдельности: двойной llm-wait, фильтр KEEP без
 * model-call, ttftMs = "ttft", вердикт по смоуку, рука через env клиента.
 * Этот тест ловит такие вещи до живого прогона, за секунды.
 */
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import type { ToolDef } from "@/lib/mcp-hub/delegate/llm-client"

const ctl = vi.hoisted(() => ({ session: undefined as unknown }))
vi.mock("@/lib/mcp-hub/api-guard", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/api-guard")>()), guardDashboardRequest: async () => null }))
vi.mock("@/lib/mcp-hub/agent/wiring", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/wiring")>()), agentSession: () => ctl.session }))
vi.mock("@/lib/mcp-hub/agent/dir-sync", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/agent/dir-sync")>()), ensureDirAllowed: async () => ({ wasPreexisting: true }) }))
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({ getDelegateService: () => ({ listAgentModels: () => [] }) }) }))

import { POST as postProject } from "@/app/api/agent/projects/route"
import { PATCH as patchProject } from "@/app/api/agent/projects/[id]/route"
import { POST as postChat } from "@/app/api/agent/chats/route"
import { GET as getChatRoute, PATCH as patchChat } from "@/app/api/agent/chats/[id]/route"
import { GET as getMessage, POST as postMessage } from "@/app/api/agent/chats/[id]/message/route"
import { GET as getEconomy } from "@/app/api/agent/chats/[id]/economy/route"
import { POST as postStop } from "@/app/api/agent/chats/[id]/stop/route"
import { createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { parseTrajectory } from "./replay/trajectory"
import { replayOne, type ManifestArm } from "./replay/replay-core"
import { validateMetrics, validateTrajectory } from "../bench/schemas.mjs"
import { classifyRun } from "../scripts/arch7-ab-lib.mjs"

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
const ROUTES: Array<[string, RegExp, Handler]> = [
  ["POST", /^\/api\/agent\/projects$/, postProject as Handler],
  ["PATCH", /^\/api\/agent\/projects\/([^/]+)$/, patchProject as Handler],
  ["POST", /^\/api\/agent\/chats$/, postChat as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)$/, getChatRoute as Handler],
  ["PATCH", /^\/api\/agent\/chats\/([^/]+)$/, patchChat as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/message$/, postMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/message$/, getMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/economy$/, getEconomy as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/stop$/, postStop as Handler],
]

/** Тонкий HTTP-слой над настоящими обработчиками маршрутов Next. */
function startHub(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const route = ROUTES.find(([m, re]) => m === req.method && re.test(url.pathname))
      if (!route) { res.writeHead(404).end(JSON.stringify({ error: `нет маршрута ${req.method} ${url.pathname}` })); return }
      const id = route[1].exec(url.pathname)?.[1] ?? ""
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = chunks.length ? Buffer.concat(chunks) : undefined
      const request = new NextRequest(url, { method: req.method, headers: req.headers as Record<string, string>, ...(body && req.method !== "GET" ? { body } : {}) })
      const response = await route[2](request, { params: Promise.resolve({ id: decodeURIComponent(id) }) })
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (!response.body) { res.end(); return }
      const reader = response.body.getReader()
      req.on("close", () => { reader.cancel().catch(() => {}) })
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        res.write(value)
      }
      res.end()
    } catch (e) {
      if (!res.headersSent) res.writeHead(500)
      res.end(JSON.stringify({ error: String(e) }))
    }
  })
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number }
    resolve({ base: `http://127.0.0.1:${port}`, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }) })
  }))
}

function runAdapter(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve("bench/hub-agent.mjs")], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", d => { stderr += String(d) })
    child.stdout.resume()
    child.on("close", code => resolve({ code, stderr }))
  })
}

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const SCRIPT = [
  { text: "Смотрю файл", toolCalls: [{ id: "c1", name: READ_TOOL.name, arguments: { path: "a.txt" } }] },
  { text: "Готово: в файле одна строка." },
]
const FILES = { "a.txt": "привет\n" }
const PROMPT = "прочитай a.txt и скажи, что в нём"
const ARMS: ManifestArm[] = [{ name: "A", env: { MCP_HUB_EXPERIMENT: "" } }, { name: "B", env: { MCP_HUB_EXPERIMENT: "repo-map-state" } }]

describe("ARCH7: сквозной офлайн-конвейер замера", () => {
  let hub: { base: string; close: () => Promise<void> }
  let out: string
  let saved: string | undefined
  beforeAll(async () => {
    saved = process.env.MCP_HUB_TRACE_MODEL_CALLS
    process.env.MCP_HUB_TRACE_MODEL_CALLS = "1"
    out = fs.mkdtempSync(path.join(os.tmpdir(), "arch7-pipeline-"))
    hub = await startHub()
  })
  afterAll(async () => {
    await hub?.close()
    if (saved === undefined) delete process.env.MCP_HUB_TRACE_MODEL_CALLS; else process.env.MCP_HUB_TRACE_MODEL_CALLS = saved
  })

  it("хаб → hub-agent → схемы → реплей обеих рук → класс прогона", async () => {
    const recorded: Record<string, { metrics: Record<string, unknown>; trajectory: string }> = {}
    for (const arm of ARMS) {
      // Свежий двойник модели на каждую руку: сценарий одинаковый.
      ctl.session = createTestStand({ client: scriptedClient(SCRIPT, { provider: { id: "prov", model: "m1" } }), host: fakeHost({ [READ_TOOL.name]: okResult("привет") }), listTools: () => [READ_TOOL], leaseEach: c => mkLease(c) }).svc
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `arch7-pipeline-ws-${arm.name}-`))
      for (const [rel, text] of Object.entries(FILES)) fs.writeFileSync(path.join(workspace, rel), text)
      const metricsFile = path.join(out, `${arm.name}.metrics.json`)
      const trajectoryFile = path.join(out, `${arm.name}.trajectory.jsonl`)
      const { code, stderr } = await runAdapter({
        ...arm.env,
        MCP_BENCH_HUB_URL: hub.base, MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_PROMPT: PROMPT, MCP_BENCH_MODEL: "m1",
        MCP_BENCH_RUN_ID: `e2e-${arm.name}`, MCP_BENCH_DEADLINE: String(Date.now() + 60_000),
        MCP_BENCH_METRICS_FILE: metricsFile, MCP_BENCH_TRAJECTORY_FILE: trajectoryFile,
      })
      expect({ arm: arm.name, code, schema: stderr.includes("НАРУШЕНИЕ СХЕМЫ") ? stderr : null }).toEqual({ arm: arm.name, code: 0, schema: null })
      const metrics = JSON.parse(fs.readFileSync(metricsFile, "utf8")) as Record<string, unknown>
      const trajectory = fs.readFileSync(trajectoryFile, "utf8")
      recorded[arm.name] = { metrics, trajectory }

      // Стык хаб → hub-agent: схема, число запросов, ttft в миллисекундах.
      expect(validateMetrics(metrics)).toEqual([])
      expect(validateTrajectory(trajectory, { engineRequests: metrics.engineRequests as number })).toEqual([])
      expect(metrics.engineRequests).toBe(SCRIPT.length)
      expect(typeof metrics.ttftMs).toBe("number")
      expect(metrics.toolCalls).toBe(1)
      // Рука доставлена в хаб настройкой проекта, а не окружением клиента.
      const effective = metrics.effectiveConfig as { experiments: string[] }
      expect(effective.experiments.includes("repo-map-state")).toBe(arm.name === "B")

      // Стык hub-agent → реплей: сценарий восстановлен из model-call точно.
      const parsed = parseTrajectory(trajectory)
      expect(parsed.source).toBe("model-call")
      expect(parsed.steps.map(s => s.text)).toEqual(SCRIPT.map(s => s.text))

      // Стык метрики → классификация: чистый прогон — «ok», не harness/infra.
      expect(classifyRun({ noMetrics: metrics.inputTokens == null, success: true, truncated: metrics.truncated as boolean, schemaBroken: false })).toBe("ok")
    }
    // Руки реально разные (иначе живой A/B молча становится A/A).
    expect(recorded.A!.metrics.effectiveConfig).not.toEqual(recorded.B!.metrics.effectiveConfig)

    // Стык траектория → реплей: каждая запись под обеими руками; под своей
    // рукой replayOne сам бросает, если запросы не совпали с записью.
    for (const rec of ARMS) {
      const trajectoryFile = path.join(out, `${rec.name}.trajectory.jsonl`)
      for (const arm of ARMS) {
        const r = await replayOne({ id: `e2e-${rec.name}`, task: "e2e", recordedArm: rec.name, prompt: PROMPT, files: FILES, trajectory: trajectoryFile }, arm, 100_000, 2)
        expect({ rec: rec.name, arm: arm.name, requests: r.requests, divergence: r.divergence }).toEqual({ rec: rec.name, arm: arm.name, requests: SCRIPT.length, divergence: { scriptExhausted: 0, unknownTools: 0, unusedSteps: 0, recordingGaps: 0 } })
        expect(r.inputTokens).toBeGreaterThan(0)
      }
    }
  }, 60_000)
})
