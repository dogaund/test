/**
 * X18 «code-index-off» (живой A/B на klio, 2026-12-05): рука A — инструменты
 * кодового индекса выключены (правила доступа проекта deny code_outline/
 * code_refs/code_search/code_symbol/repo_map, промпт без совета их звать),
 * рука B — индекс включён (текущая база).
 *
 * Проверяется: доставка рук через настоящие маршруты хаба и bench/hub-agent.mjs
 * (effective-config.codeIndexTools: A — [], B — все 5; промпт A без строки
 * «Разведка: code_outline …»), предохранители конфига, сверка руки в
 * arch7-live-ab (утечка инструмента/вызов запрещённого/пустой B → config),
 * сводка totalTokensPerSolvedTask/доля успеха; гоняется только на klio (не в ab-dahl).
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
import { GET as getSystemPrompt } from "@/app/api/agent/system-prompt/route"
import { POST as postChat } from "@/app/api/agent/chats/route"
import { GET as getChatRoute, PATCH as patchChat } from "@/app/api/agent/chats/[id]/route"
import { GET as getMessage, POST as postMessage } from "@/app/api/agent/chats/[id]/message/route"
import { GET as getEconomy } from "@/app/api/agent/chats/[id]/economy/route"
import { POST as postStop } from "@/app/api/agent/chats/[id]/stop/route"
import { CODE_INDEX_TOOL_NAMES } from "@/lib/mcp-hub/native-tools"
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "@/lib/mcp-hub/agent/system-prompt"
import { createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { EXPERIMENTS, CODE_INDEX_TOOLS, codeIndexConfigProblem, verifyCodeIndexArmDelivery, armTokenSummary, armDeniedCodeIndexTools } from "../scripts/arch7-ab-lib.mjs"

const CONFIGS = ["bench/arch7-ab.config.X18.klio.json"]
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"))

type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
const ROUTES: Array<[string, RegExp, Handler]> = [
  ["POST", /^\/api\/agent\/projects$/, postProject as Handler],
  ["PATCH", /^\/api\/agent\/projects\/([^/]+)$/, patchProject as Handler],
  ["GET", /^\/api\/agent\/system-prompt$/, (req: NextRequest) => getSystemPrompt(req)],
  ["POST", /^\/api\/agent\/chats$/, postChat as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)$/, getChatRoute as Handler],
  ["PATCH", /^\/api\/agent\/chats\/([^/]+)$/, patchChat as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/message$/, postMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/message$/, getMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/economy$/, getEconomy as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/stop$/, postStop as Handler],
]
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

describe("X18: реестр и конфиг", () => {
  it("EXPERIMENTS: X18 code-index-off, pairedPercent −10 %, armDelivery code-index", () => {
    const x18 = EXPERIMENTS.find((e: { id: string }) => e.id === "X18")!
    expect(x18).toMatchObject({ methodology: "code-index-off", armDelivery: "code-index", rule: { kind: "pairedPercent", percent: -10, scope: "all" } })
  })
  it("список инструментов индекса стенда = CODE_INDEX_TOOL_NAMES хаба", () => {
    expect([...CODE_INDEX_TOOLS].sort()).toEqual([...CODE_INDEX_TOOL_NAMES].sort())
  })
  it("промпт хаба содержит строку «Разведка: code_outline …», которую рука A убирает", () => {
    expect(DEFAULT_AGENT_SYSTEM_PROMPT.split("\n").some(l => l.startsWith("Разведка:") && l.includes("code_outline"))).toBe(true)
  })
  for (const f of CONFIGS) {
    it(`${f}: A запрещает все 5 инструментов и чистит промпт, B — база; прочее env одинаково`, () => {
      const c = readJson(f)
      expect(codeIndexConfigProblem(c)).toBeNull()
      expect(armDeniedCodeIndexTools(c.arms.A.env)).toEqual([...CODE_INDEX_TOOLS])
      expect(armDeniedCodeIndexTools(c.arms.B.env)).toEqual([])
      const { MCP_BENCH_PERMISSIONS, MCP_BENCH_PROMPT_NO_CODE_INDEX, ...restA } = c.arms.A.env
      expect(MCP_BENCH_PERMISSIONS).toBeTruthy()
      expect(MCP_BENCH_PROMPT_NO_CODE_INDEX).toBe("1")
      expect(restA).toEqual(c.arms.B.env)
      expect(c.providers.some((p: { id: string }) => p.id === (f.includes(".klio.") ? "klio" : "dahl"))).toBe(true)
    })
  }
  it("codeIndexConfigProblem ловит одинаковые руки, неполный запрет и запрет у B", () => {
    const base = readJson(CONFIGS[0]!)
    const same = { ...base, arms: { A: base.arms.B, B: base.arms.B } }
    expect(codeIndexConfigProblem(same)).toMatch(/рука A должна запрещать/)
    const partial = structuredClone(base); partial.arms.A.env.MCP_BENCH_PERMISSIONS = JSON.stringify({ deny: ["code_outline"] })
    expect(codeIndexConfigProblem(partial)).toMatch(/рука A должна запрещать/)
    const both = { ...base, arms: { A: base.arms.A, B: base.arms.A } }
    expect(codeIndexConfigProblem(both)).toMatch(/рука B/)
  })
  it("X18 гоняется только на klio: не в очереди ab-dahl", () => {
    const y = fs.readFileSync(".github/workflows/ab-dahl.yml", "utf8")
    expect(/AB_QUEUE: "([^"]+)"/.exec(y)![1]!.split(" ")).not.toContain("X18")
  })
})

describe("X18: сверка руки по effective-config (arch7-live-ab)", () => {
  const cfg = readJson(CONFIGS[0]!)
  const m = (tools: string[] | undefined, toolNames: Record<string, number> = {}) => ({ inputTokens: 100, toolNames, effectiveConfig: { experiments: [], ...(tools ? { codeIndexTools: tools } : {}) } })
  it("ок: A без инструментов индекса, B со всеми", () => {
    expect(verifyCodeIndexArmDelivery(cfg.arms.A.env, m([]), "A")).toBeNull()
    expect(verifyCodeIndexArmDelivery(cfg.arms.B.env, m([...CODE_INDEX_TOOLS]), "B")).toBeNull()
  })
  it("руки одинаковы → config: A видит инструменты / B не видит ни одного / хаб не сообщает поле", () => {
    expect(verifyCodeIndexArmDelivery(cfg.arms.A.env, m([...CODE_INDEX_TOOLS]), "A")).toMatch(/должны быть выключены/)
    expect(verifyCodeIndexArmDelivery(cfg.arms.B.env, m([]), "B")).toMatch(/должен быть включён/)
    expect(verifyCodeIndexArmDelivery(cfg.arms.B.env, m(undefined), "B")).toMatch(/не сообщает/)
  })
  it("вызов запрещённого инструмента в руке A → config; нет метрик → не config (infra)", () => {
    expect(verifyCodeIndexArmDelivery(cfg.arms.A.env, m([], { code_outline: 1 }), "A")).toMatch(/вызваны запрещённые/)
    expect(verifyCodeIndexArmDelivery(cfg.arms.A.env, { inputTokens: null }, "A")).toBeNull()
  })
  it("armTokenSummary: доля успеха и totalTokensPerSolvedTask по рукам", () => {
    const s = armTokenSummary([
      { arm: "A", success: true, failureClass: "ok", metrics: { inputTokens: 900, outputTokens: 100 } },
      { arm: "A", success: false, failureClass: "model", metrics: { inputTokens: 1900, outputTokens: 100 } },
      { arm: "B", success: true, failureClass: "ok", metrics: { inputTokens: 700, outputTokens: 100 } },
      { arm: "B", success: true, failureClass: "timeout", metrics: { inputTokens: 1, outputTokens: 1 } },
    ])
    expect(s.A).toMatchObject({ runs: 2, solved: 1, successRate: 0.5, totalTokensPerSolvedTask: 3000 })
    expect(s.B).toMatchObject({ runs: 1, solved: 1, successRate: 1, totalTokensPerSolvedTask: 800 })
  })
})

describe("X18: сквозная доставка рук (настоящие маршруты хаба + bench/hub-agent.mjs)", () => {
  let hub: { base: string; close: () => Promise<void> }
  beforeAll(async () => { hub = await startHub() })
  afterAll(async () => { await hub?.close() })
  it("A: effective-config.codeIndexTools = [], промпт без code_outline; B: все 5 инструментов, обычный промпт", async () => {
    const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
    const cfg = readJson(CONFIGS[0]!)
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "x18-e2e-"))
    const res: Record<string, { metrics: Record<string, unknown>; system: string }> = {}
    for (const arm of ["A", "B"] as const) {
      const client = scriptedClient([{ text: "Готово." }], { provider: { id: "prov", model: "m1" } })
      ctl.session = createTestStand({ client, host: fakeHost({ [READ_TOOL.name]: okResult("x") }), listTools: () => [READ_TOOL], leaseEach: c => mkLease(c) }).svc
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `x18-ws-${arm}-`))
      fs.writeFileSync(path.join(workspace, "a.mjs"), "export function f() { return 1 }\n")
      const metricsFile = path.join(out, `${arm}.metrics.json`)
      const env = Object.fromEntries(Object.entries(cfg.arms[arm].env as Record<string, string>).filter(([k]) => !k.startsWith("MCP_HUB_EXPERIMENT") && k !== "MCP_BENCH_MODE"))
      const { code, stderr } = await runAdapter({
        ...env,
        MCP_BENCH_HUB_URL: hub.base, MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_PROMPT: "исправь f в a.mjs", MCP_BENCH_MODEL: "m1",
        MCP_BENCH_RUN_ID: `x18-${arm}`, MCP_BENCH_DEADLINE: String(Date.now() + 60_000), MCP_BENCH_METRICS_FILE: metricsFile,
      })
      expect({ arm, code, stderr: code === 0 ? "" : stderr }).toEqual({ arm, code: 0, stderr: "" })
      const system = (client.calls[0] ?? []).filter(msg => msg.role === "system").map(msg => (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content))).join("\n")
      res[arm] = { metrics: JSON.parse(fs.readFileSync(metricsFile, "utf8")), system }
    }
    const effA = res.A!.metrics.effectiveConfig as { codeIndexTools: string[] }
    const effB = res.B!.metrics.effectiveConfig as { codeIndexTools: string[] }
    expect(effA.codeIndexTools).toEqual([])
    expect(effB.codeIndexTools).toEqual([...CODE_INDEX_TOOLS])
    expect(verifyCodeIndexArmDelivery(cfg.arms.A.env, res.A!.metrics, "A")).toBeNull()
    expect(verifyCodeIndexArmDelivery(cfg.arms.B.env, res.B!.metrics, "B")).toBeNull()
    expect(res.A!.system).not.toContain("code_outline")
    expect(res.A!.system).toContain("Разведка: grep_files")
    expect(res.B!.system).toContain("code_outline")
  }, 90_000)
})
