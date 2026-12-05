/**
 * X17 «drex-context-controller» (живой A/B на klio, 2026-12-05).
 *
 * Рука B: до старта агента контекст собирает контроллер на Drex (Nace systemone,
 * noul-вопросы), каталог — кодовый индекс хаба (read-only маршрут
 * /api/agent/projects/:id/context-catalog: repo-rank, outline, рёбра импорта,
 * срезы символов), пакет ≤ 2K токенов (или подсказка путей) — в первом
 * сообщении пользователя после стабильного префикса.
 *
 * Проверяется (Drex — мок, без сети):
 *  - разбор ответа Drex (живой формат 2026-12-05 и запасные формы);
 *  - отбор по рангу (top-K / порог), второй проход только по соседям, sufficiency → маршрут;
 *  - ретраи 429, fallback (нет ключа/сеть/ошибка) с drexFallback, ключ не попадает в логи/метрики;
 *  - каталог на настоящем кодовом индексе (codeIndexFor): кандидаты/outline/соседи/срез ≤ лимита;
 *  - сквозная доставка: настоящие маршруты хаба → настоящий bench/hub-agent.mjs → пакет
 *    в первом сообщении модели (системный префикс рук A и B байт-в-байт одинаков);
 *  - доставка руки (verifyDrexArmDelivery), fallback → infra, сводка totalTokensPerSolvedTask;
 *  - конфиг X17 (klio) и ab-klio-matrix (ключ Drex только в шаге queue, пул ключей Kilo, reps_map).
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
vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()),
  getHubManager: () => ({ getDelegateService: () => ({ listAgentModels: () => [] }), settings: () => ({ codeIndex: { enabled: true, maxFileBytes: 2 * 1024 * 1024, skeletonReadThresholdLines: 400, hybridLazyExternalMcp: true } }) }),
}))

import { POST as postProject } from "@/app/api/agent/projects/route"
import { PATCH as patchProject } from "@/app/api/agent/projects/[id]/route"
import { POST as postCatalog } from "@/app/api/agent/projects/[id]/context-catalog/route"
import { POST as postChat } from "@/app/api/agent/chats/route"
import { GET as getChatRoute, PATCH as patchChat } from "@/app/api/agent/chats/[id]/route"
import { GET as getMessage, POST as postMessage } from "@/app/api/agent/chats/[id]/message/route"
import { GET as getEconomy } from "@/app/api/agent/chats/[id]/economy/route"
import { POST as postStop } from "@/app/api/agent/chats/[id]/stop/route"
import { closeCodeIndexes, codeIndexFor } from "@/lib/mcp-hub/code-index/service"
import { contextCatalogOp } from "@/lib/mcp-hub/code-index/context-catalog-op"
import { neighborFileIds, rankCatalogFiles, taskSymbolTerms } from "@/lib/mcp-hub/code-index/context-catalog"
import { estimateTextTokens as hubEstimate } from "@/lib/mcp-hub/agent/token-estimate"
import { createTestStand } from "./helpers/session-harness"
import { fakeHost, mkLease, okResult, scriptedClient } from "./helpers/session-fixtures"
import { buildDrexContext, drexAsk, parseDrexResponse, probabilityOf, selectByRank, renderPacket, sanitize, estimateTextTokens, drexFlatMetrics, PACKET_TOKEN_LIMIT } from "../bench/drex-context.mjs"
import { EXPERIMENTS, verifyDrexArmDelivery, isDrexFallbackRun, drexEmptyStreak, drexArmSummary, DREX_EMPTY_STOP_RUNS } from "../scripts/arch7-ab-lib.mjs"

const KEY = "nace-test-SECRET-key-0123456789"
const LIVE_SAMPLE = { model: "drex-max-v1.2", answers: { f1: { type: "noul", noul: 0.9982993042733611, confidence: 0.9982993042733611 }, f2: { type: "noul", noul: 0.002731195604484601, confidence: 0.997268804396 } }, usage: { input_tokens: 286, output_tokens: 143 }, evaluation_time_ms: 146, request_id: "req_x" }

/** Мок fetch Drex: вероятность по ключевым словам в инструкции вопроса. */
function drexFetch(score: (instr: string, id: string) => number, log: Array<{ headers: Record<string, string>; body: { questions: Record<string, { type: string; instructions: string }>; state: string; model: string } }> = []) {
  return (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body)
    log.push({ headers: init.headers, body })
    const answers: Record<string, unknown> = {}
    for (const [id, q] of Object.entries(body.questions as Record<string, { instructions: string }>)) answers[id] = { type: "noul", noul: score(q.instructions, id), confidence: 0.9 }
    return new Response(JSON.stringify({ model: body.model, answers, usage: { input_tokens: 100, output_tokens: 10 }, evaluation_time_ms: 5 }), { status: 200, headers: { "content-type": "application/json" } })
  })
}

describe("X17: разбор ответа Drex", () => {
  it("живой формат 2026-12-05: answers.<id>.noul, usage, без стоимости", () => {
    const r = parseDrexResponse(LIVE_SAMPLE)
    expect(r.probs.get("f1")).toBeCloseTo(0.998, 3)
    expect(r.probs.get("f2")).toBeCloseTo(0.0027, 4)
    expect(r.inputTokens).toBe(286)
    expect(r.outputTokens).toBe(143)
    expect(r.costUsd).toBeNull()
    expect(r.requestId).toBe("req_x")
  })
  it("запасные формы: массив results с id, число, yes/no + confidence, стоимость", () => {
    const r = parseDrexResponse({ results: [{ id: "a", probability: 0.7 }, { id: "b", answer: "no", confidence: 0.8 }], cost_usd: 0.0004 })
    expect(r.probs.get("a")).toBe(0.7)
    expect(r.probs.get("b")).toBeCloseTo(0.2, 5)
    expect(r.costUsd).toBe(0.0004)
    expect(probabilityOf(0.3)).toBe(0.3)
    expect(probabilityOf("yes")).toBe(1)
    expect(probabilityOf({ p: "0.4" })).toBe(0.4)
    expect(parseDrexResponse({ nothing: true }).probs.size).toBe(0)
  })
})

describe("X17: отбор по рангу", () => {
  it("N < 20 — все с p ≥ 0.2, минимум 1", () => {
    const items = [0.9, 0.25, 0.1, 0.05].map((p, index) => ({ p, index }))
    expect(selectByRank(items).map(x => x.index)).toEqual([0, 1])
    expect(selectByRank([0.1, 0.05].map((p, index) => ({ p, index }))).map(x => x.index)).toEqual([0])
  })
  it("N ≥ 20 — top-K ≈ 25 % по рангу (вероятности сжаты, порог не работает)", () => {
    const items = Array.from({ length: 60 }, (_, index) => ({ p: 0.11 + (60 - index) * 0.001, index }))
    const picked = selectByRank(items)
    expect(picked).toHaveLength(15)
    expect(picked.map(x => x.index)).toEqual(Array.from({ length: 15 }, (_, i) => i))
  })
})

describe("X17: вызов Drex — ретраи, ошибки, ключ", () => {
  it("429 → повтор с Retry-After, затем успех; заголовки X-Nace-Client и Bearer", async () => {
    let n = 0
    const seen: Array<Record<string, string>> = []
    const fetchImpl = (async (_u: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers)
      n++
      if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "1" } })
      return new Response(JSON.stringify(LIVE_SAMPLE), { status: 200 })
    })
    const sleeps: number[] = []
    const r = await drexAsk({ state: "s", questions: { f1: { type: "noul", instructions: "q" } }, key: KEY, fetchImpl, sleep: async (ms: number) => { sleeps.push(ms) } })
    expect(r.attempts).toBe(2)
    expect(sleeps).toEqual([1000])
    expect(seen[0]!["x-nace-client"]).toMatch(/^mcp-hub-ab\//)
    expect(seen[0]!.authorization).toBe(`Bearer ${KEY}`)
  })
  it("нет ключа — ошибка no-key без запроса", async () => {
    const fetchImpl = vi.fn()
    await expect(drexAsk({ state: "s", questions: {}, key: "", fetchImpl })).rejects.toMatchObject({ code: "no-key" })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
  it("401 с эхом ключа — фатально, текст ошибки без ключа", async () => {
    const fetchImpl = (async () => new Response(`bad token ${KEY}`, { status: 401 }))
    const err = await drexAsk({ state: "s", questions: { f1: { type: "noul", instructions: "q" } }, key: KEY, fetchImpl }).catch(e => e)
    expect(String(err.message)).not.toContain(KEY)
    expect(sanitize(`Authorization: Bearer ${KEY}`, KEY)).not.toContain(KEY)
  })
})

/** Каталог-мок (форма ответа маршрута индекса). */
function fakeCatalog(files: string[], neighbors: string[] = [], calls: Array<{ op: string; body: Record<string, unknown> }> = []) {
  return async (op: string, body: Record<string, unknown> = {}) => {
    calls.push({ op, body })
    if (op === "candidates") return { coverage: "fresh", indexedFiles: files.length, files: files.map(p => ({ path: p, outline: `export function ${path.basename(p, ".mjs")}()` })) }
    if (op === "neighbors") return { files: neighbors.map(p => ({ path: p, outline: `export function ${path.basename(p, ".mjs")}()` })) }
    if (op === "excerpt") return { parts: (body.paths as string[]).map(p => ({ path: p, kind: "symbols", text: `export function ${path.basename(p, ".mjs")}(u, r) {\n  return 1\n}` })), tokens: 30 }
    return {}
  }
}

describe("X17: контроллер (buildDrexContext) на моках", () => {
  it("packet: шаг 1 → второй проход ТОЛЬКО по соседям → sufficiency; пакет ≤ 2K, ключ нигде не печатается", async () => {
    const log: Parameters<typeof drexFetch>[1] = []
    const lines: string[] = []
    const calls: Array<{ op: string; body: Record<string, unknown> }> = []
    const r = await buildDrexContext({
      task: "Доработай pricing.inputCost", group: "long", key: KEY,
      hubCatalog: fakeCatalog(["pricing.mjs", "cache.mjs", "ui.mjs"], ["rates.mjs", "pricing.mjs"], calls),
      fetchImpl: drexFetch(instr => (/pricing|rates/.test(instr) ? 0.9 : /sufficient/.test(instr) ? 0.8 : 0.05), log),
      log: (l: string) => lines.push(l),
    })
    expect(r.metrics.route).toBe("packet")
    expect(r.metrics.fallback).toBe(false)
    expect(r.metrics.calls).toBe(3)
    expect(r.metrics.selected.map((s: { path: string }) => s.path)).toEqual(["pricing.mjs", "rates.mjs"])
    expect(r.metrics.supplemented).toEqual(["rates.mjs"])
    // второй проход спрашивает только про соседей, не про все неоткрытые файлы
    expect(Object.values(log[1]!.body.questions).map(q => q.instructions).join("\n")).toContain("rates.mjs")
    expect(Object.keys(log[1]!.body.questions)).toHaveLength(1)
    expect(log[0]!.body.model).toBe("drex-max-v1.2")
    expect(Object.values(log[0]!.body.questions).every(q => q.type === "noul")).toBe(true)
    expect(r.metrics.sufficiency).toBe(0.8)
    expect(r.text).toContain("<context-packet")
    expect(r.metrics.packetTokens).toBeGreaterThan(0)
    expect(r.metrics.packetTokens).toBeLessThanOrEqual(PACKET_TOKEN_LIMIT)
    expect(calls.find(c => c.op === "excerpt")!.body.tokens).toBeLessThan(PACKET_TOKEN_LIMIT)
    expect(JSON.stringify(r.metrics) + lines.join("\n") + r.text).not.toContain(KEY)
    const flat = drexFlatMetrics(r.metrics)
    expect(flat).toMatchObject({ drexCalls: 3, drexFallback: false, drexRoute: "packet", filesSelected: 2, sufficiency: 0.8 })
    expect(flat.drexCostUsd).toBeNull()
  })
  it("hint: задачи cmd/stress и sufficiency < 0.5 — только ранжированный список путей", async () => {
    const base = { task: "t", key: KEY, hubCatalog: fakeCatalog(["lib.mjs", "a.mjs"]) }
    const cmd = await buildDrexContext({ ...base, group: "cmd", fetchImpl: drexFetch(i => (/lib/.test(i) ? 0.9 : 0.9)) })
    expect(cmd.metrics.route).toBe("hint")
    expect(cmd.text).toContain("<context-hint")
    expect(cmd.text).not.toContain("<context-packet")
    const low = await buildDrexContext({ ...base, group: "long", fetchImpl: drexFetch(i => (/sufficient/.test(i) ? 0.3 : 0.9)) })
    expect(low.metrics.route).toBe("hint")
  })
  it("fallback: нет ключа / сеть / пустой каталог → без пакета, drexFallback, причина", async () => {
    const noKey = await buildDrexContext({ task: "t", key: "", hubCatalog: fakeCatalog(["a.mjs"]) })
    expect(noKey).toMatchObject({ text: "", metrics: { fallback: true, fallbackReason: "no-key", route: "none", packetTokens: 0 } })
    const down = await buildDrexContext({ task: "t", key: KEY, hubCatalog: fakeCatalog(["a.mjs"]), fetchImpl: (async () => { throw new Error(`ECONNRESET ${KEY}`) }), sleep: async () => {} })
    expect(down.metrics.fallback).toBe(true)
    expect(down.metrics.fallbackReason).toBe("network")
    expect(down.metrics.error).not.toContain(KEY)
    const empty = await buildDrexContext({ task: "t", key: KEY, hubCatalog: fakeCatalog([]), fetchImpl: drexFetch(() => 0.9) })
    expect(empty.metrics.fallbackReason).toBe("empty-catalog")
  })
  it("renderPacket держит жёсткий лимит: лишние файлы отбрасываются целиком", () => {
    const big = Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.mjs`, text: "x".repeat(800) }))
    const p = renderPacket(big, 2000)
    expect(p.tokens).toBeLessThanOrEqual(2000)
    expect(p.files).toBeGreaterThan(0)
    expect(p.files).toBeLessThan(30)
  })
  it("оценка токенов клиента = estimateTextTokens хаба (порт)", () => {
    for (const t of ["abc def", "функция pricing.inputCost(u,r) {}", "🙂 x\n\t{}"]) expect(estimateTextTokens(t)).toBe(hubEstimate(t))
  })
})

const FIXTURE: Record<string, string> = {
  "rates.mjs": "export const DEFAULT_RATES = { input: 3, cacheRead: 0.3 }\nexport function rateOf(name) {\n  return DEFAULT_RATES[name]\n}\n",
  "pricing.mjs": "import { rateOf } from './rates.mjs'\nexport function inputCost(usage, rates) {\n  const base = rateOf('input')\n  return usage.inputTokens * base / 1e6\n}\nexport function outputCost(usage) {\n  return usage.outputTokens\n}\n",
  "ui.mjs": "export function renderButton(label) {\n  return `<button>${label}</button>`\n}\n",
  "README.md": "# demo\n\nPricing demo project.\n",
}
const TASK = "Доработай pricing.inputCost: usage.inputTokens включает cacheRead; не меняй package.json."
function writeFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "x17-catalog-"))
  for (const [rel, text] of Object.entries(FIXTURE)) fs.writeFileSync(path.join(root, rel), text)
  return fs.realpathSync(root)
}

describe("X17: каталог на настоящем кодовом индексе (context-catalog-op)", () => {
  afterAll(async () => { await closeCodeIndexes() })
  it("чистые функции: PageRank-ранжирование с фокусом, соседи по рёбрам, термины задачи", () => {
    const files = [{ fileId: 1, relPath: "a.mjs", lineCount: 1 }, { fileId: 2, relPath: "b.mjs", lineCount: 1 }, { fileId: 3, relPath: "c.mjs", lineCount: 1 }]
    const ranked = rankCatalogFiles(files, [[1, 2], [3, 2]], new Set(["c.mjs"]), 2)
    expect(ranked[0]).toMatchObject({ relPath: "c.mjs", focused: true })
    expect(ranked).toHaveLength(2)
    expect(neighborFileIds([[1, 2], [3, 2]], new Set([2]))).toEqual([1, 3])
    expect(taskSymbolTerms(TASK)).toEqual(expect.arrayContaining(["inputCost", "inputTokens", "cacheRead"]))
  })
  it("candidates (outline + фокус по символу задачи) → neighbors (импорт) → excerpt (срез символа ≤ лимита)", async () => {
    const root = writeFixture()
    const service = codeIndexFor(root, () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 }))
    const cand = await contextCatalogOp(service, { op: "candidates", task: TASK, limit: 70 }, hubEstimate) as { files: Array<{ path: string; focused: boolean; outline: string }>; focus: string[] }
    expect(cand.focus).toContain("pricing.mjs")
    expect(cand.files[0]).toMatchObject({ path: "pricing.mjs", focused: true })
    expect(cand.files.find(f => f.path === "pricing.mjs")!.outline).toContain("inputCost")
    expect(cand.files.map(f => f.path)).toEqual(expect.arrayContaining(["rates.mjs", "ui.mjs"]))
    const nb = await contextCatalogOp(service, { op: "neighbors", paths: ["pricing.mjs"] }, hubEstimate) as { files: Array<{ path: string }> }
    expect(nb.files.map(f => f.path)).toEqual(["rates.mjs"])
    const ex = await contextCatalogOp(service, { op: "excerpt", paths: ["pricing.mjs", "ui.mjs"], task: TASK, tokens: 300 }, hubEstimate) as { parts: Array<{ path: string; kind: string; text: string }>; tokens: number }
    const pricing = ex.parts.find(p => p.path === "pricing.mjs")!
    expect(pricing.kind).toBe("symbols")
    expect(pricing.text).toContain("inputCost")
    expect(ex.parts.find(p => p.path === "ui.mjs")?.kind ?? "outline").toBe("outline")
    expect(ex.tokens).toBeLessThanOrEqual(300)
  })
})

/* ------------------- сквозная доставка (хаб → hub-agent → модель) ------------------- */
type Handler = (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
const ROUTES: Array<[string, RegExp, Handler]> = [
  ["POST", /^\/api\/agent\/projects$/, postProject as Handler],
  ["PATCH", /^\/api\/agent\/projects\/([^/]+)$/, patchProject as Handler],
  ["POST", /^\/api\/agent\/projects\/([^/]+)\/context-catalog$/, postCatalog as Handler],
  ["POST", /^\/api\/agent\/chats$/, postChat as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)$/, getChatRoute as Handler],
  ["PATCH", /^\/api\/agent\/chats\/([^/]+)$/, patchChat as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/message$/, postMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/message$/, getMessage as Handler],
  ["GET", /^\/api\/agent\/chats\/([^/]+)\/economy$/, getEconomy as Handler],
  ["POST", /^\/api\/agent\/chats\/([^/]+)\/stop$/, postStop as Handler],
]
function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => { handler(req, res).catch(e => { if (!res.headersSent) res.writeHead(500); res.end(JSON.stringify({ error: String(e) })) }) })
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number }
    resolve({ base: `http://127.0.0.1:${port}`, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }) })
  }))
}
async function hubHandler(req: http.IncomingMessage, res: http.ServerResponse) {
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
}
function runAdapter(env: Record<string, string>): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.resolve("bench/hub-agent.mjs")], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = "", stdout = ""
    child.stderr.on("data", d => { stderr += String(d) })
    child.stdout.on("data", d => { stdout += String(d) })
    child.on("close", code => resolve({ code, stderr, stdout }))
  })
}

describe("X17: сквозная доставка пакета (настоящие маршруты хаба + bench/hub-agent.mjs, мок Drex)", () => {
  let hub: { base: string; close: () => Promise<void> }
  let drex: { base: string; close: () => Promise<void> }
  const drexSeen: Array<{ auth: string | undefined; client: string | undefined; questions: number }> = []
  beforeAll(async () => {
    hub = await startServer(hubHandler)
    drex = await startServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { questions: Record<string, { instructions: string }> }
      drexSeen.push({ auth: req.headers.authorization, client: req.headers["x-nace-client"] as string | undefined, questions: Object.keys(body.questions).length })
      const answers: Record<string, unknown> = {}
      for (const [id, q] of Object.entries(body.questions)) answers[id] = { type: "noul", noul: /^Is file .*pricing|neighbour .*rates/.test(q.instructions) ? 0.93 : /sufficient/.test(q.instructions) ? 0.85 : 0.04, confidence: 0.9 }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: "drex-max-v1.2", answers, usage: { input_tokens: 50, output_tokens: 5 }, evaluation_time_ms: 3 }))
    })
  })
  afterAll(async () => { await hub?.close(); await drex?.close(); await closeCodeIndexes() })

  it("B: пакет в первом сообщении пользователя после неизменного системного префикса; A: тот же прогрев индекса, без пакета", async () => {
    const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
    const firstCalls: Record<string, Array<{ role: string; content: unknown }>> = {}
    const metricsByArm: Record<string, Record<string, unknown>> = {}
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "x17-e2e-"))
    for (const arm of ["A", "B"] as const) {
      const client = scriptedClient([{ text: "Готово." }], { provider: { id: "prov", model: "m1" } })
      ctl.session = createTestStand({ client, host: fakeHost({ [READ_TOOL.name]: okResult("x") }), listTools: () => [READ_TOOL], leaseEach: c => mkLease(c) }).svc
      const workspace = writeFixture()
      const metricsFile = path.join(out, `${arm}.metrics.json`)
      const { code, stderr, stdout } = await runAdapter({
        MCP_BENCH_HUB_URL: hub.base, MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_PROMPT: TASK, MCP_BENCH_MODEL: "m1",
        MCP_BENCH_RUN_ID: `x17-${arm}`, MCP_BENCH_DEADLINE: String(Date.now() + 60_000), MCP_BENCH_METRICS_FILE: metricsFile,
        MCP_BENCH_TASK_GROUP: "long", MCP_BENCH_INDEX_WARM: "1", ...(arm === "B" ? { MCP_BENCH_DREX: "1" } : {}),
        HUB_KEY_NACE_1: KEY, MCP_BENCH_DREX_URL: `${drex.base}/v1/systemone`,
      })
      expect({ arm, code }).toEqual({ arm, code: 0 })
      // ключ не в логах клиента и не в метриках
      const metricsText = fs.readFileSync(metricsFile, "utf8")
      expect(stderr + stdout + metricsText).not.toContain(KEY)
      metricsByArm[arm] = JSON.parse(metricsText)
      firstCalls[arm] = (client.calls[0] ?? []) as Array<{ role: string; content: unknown }>
    }
    const a = metricsByArm.A!, b = metricsByArm.B!
    expect((a.drex as { enabled: boolean }).enabled).toBe(false)
    expect((b.drex as { enabled: boolean; route: string; fallback: boolean }).enabled).toBe(true)
    expect(b.drexRoute).toBe("packet")
    expect(b.drexFallback).toBe(false)
    expect(b.drexCalls).toBe(3)
    // добор по рёбрам импорта настоящего индекса: rates.mjs — сосед pricing.mjs
    expect((b.drex as { supplemented: string[] }).supplemented).toEqual(["rates.mjs"])
    expect(b.packetTokens as number).toBeGreaterThan(0)
    expect(b.packetTokens as number).toBeLessThanOrEqual(PACKET_TOKEN_LIMIT)
    expect((a.drex as { indexWarm: { error: string | null } }).indexWarm.error).toBeNull()
    expect((b.drex as { indexWarm: { error: string | null } }).indexWarm.error).toBeNull()
    expect(typeof b.llmTotalTokens).toBe("number")
    expect(drexSeen.every(s => s.auth === `Bearer ${KEY}` && s.client === "mcp-hub-ab/1")).toBe(true)
    // доставка руки по метрикам — как в arch7-live-ab
    expect(verifyDrexArmDelivery({ MCP_BENCH_DREX: "1", MCP_BENCH_INDEX_WARM: "1" }, b, "B")).toBeNull()
    expect(verifyDrexArmDelivery({ MCP_BENCH_INDEX_WARM: "1" }, a, "A")).toBeNull()
    // пакет — в первом сообщении пользователя, системный префикс рук одинаков (кэш промпта не ломается)
    const text = (m: { content: unknown }) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))
    const userB = firstCalls.B!.find(m => m.role === "user")!
    const userA = firstCalls.A!.find(m => m.role === "user")!
    expect(text(userB)).toContain("<context-packet")
    expect(text(userB)).toContain("inputCost")
    expect(text(userA)).not.toContain("<context-packet")
    expect(text(userB).indexOf("<context-packet")).toBeLessThan(text(userB).indexOf("Доработай pricing.inputCost"))
    const sys = (calls: Array<{ role: string; content: unknown }>) => calls.filter(m => m.role === "system").map(m => text(m).replace(/\/tmp\/x17-catalog-\w+/g, "<ws>")) // папка проекта у прогонов своя
    expect(sys(firstCalls.B!)).toEqual(sys(firstCalls.A!))
    expect(firstCalls.B!.findIndex(m => m.role === "user")).toBe(firstCalls.A!.findIndex(m => m.role === "user"))
  }, 90_000)
})

describe("X17: доставка руки, fallback, сводка, конфиг и очередь", () => {
  it("EXPERIMENTS: X17 — pairedPercent −10 % (как X13), armDelivery drex", () => {
    const x17 = EXPERIMENTS.find((e: { id: string }) => e.id === "X17")!
    expect(x17).toMatchObject({ methodology: "drex-context-controller", armDelivery: "drex", rule: { kind: "pairedPercent", percent: -10, scope: "all" } })
  })
  it("verifyDrexArmDelivery: B без контроллера / A с контроллером → расхождение; нет метрик — не config", () => {
    const ok = { inputTokens: 10, drex: { enabled: true, route: "packet", packetTokens: 100 } }
    expect(verifyDrexArmDelivery({ MCP_BENCH_DREX: "1" }, { inputTokens: 10 }, "B")).toMatch(/metrics\.drex отсутствует/)
    expect(verifyDrexArmDelivery({ MCP_BENCH_DREX: "1" }, { inputTokens: 10, drex: { enabled: false } }, "B")).toMatch(/не отработал/)
    expect(verifyDrexArmDelivery({ MCP_BENCH_INDEX_WARM: "1" }, ok, "A")).toMatch(/контрольной руке/)
    expect(verifyDrexArmDelivery({ MCP_BENCH_DREX: "1" }, { inputTokens: null }, "B")).toBeNull()
    expect(verifyDrexArmDelivery({}, ok, "A")).toBeNull()
  })
  it("fallback руки B помечается и считается подряд пустым пакетом (порог config-invalid)", () => {
    const fb = { arm: "B", metrics: { drex: { enabled: true, fallback: true, packetTokens: 0 } } }
    expect(isDrexFallbackRun(fb)).toBe(true)
    expect(isDrexFallbackRun({ arm: "A", metrics: fb.metrics })).toBe(false)
    const runs = [{ arm: "B", metrics: { drex: { enabled: true, packetTokens: 50 } } }, ...Array.from({ length: DREX_EMPTY_STOP_RUNS }, () => [{ arm: "A", metrics: {} }, fb]).flat()]
    expect(drexEmptyStreak(runs)).toBe(DREX_EMPTY_STOP_RUNS)
    expect(drexEmptyStreak(runs.slice(0, 3))).toBe(1)
  })
  it("drexArmSummary: totalTokensPerSolvedTask и доля успеха по рукам, Drex отдельно, infra исключены", () => {
    const d = (packet: number, fallback = false) => ({ enabled: true, route: fallback ? "none" : "packet", fallback, calls: 3, latencyMs: 300, costUsd: null, inputTokens: 400, outputTokens: 40, packetTokens: packet, filesSelected: 2, sufficiency: 0.8 })
    const runs = [
      { arm: "A", success: true, failureClass: "ok", metrics: { llmTotalTokens: 1000 } },
      { arm: "A", success: false, failureClass: "model", metrics: { llmTotalTokens: 3000 } },
      { arm: "B", success: true, failureClass: "ok", metrics: { llmTotalTokens: 900, drex: d(120) } },
      { arm: "B", success: true, failureClass: "ok", metrics: { llmTotalTokens: 700, drex: d(80) } },
      { arm: "B", success: true, failureClass: "infra", metrics: { llmTotalTokens: 999999, drex: d(0, true) } },
    ]
    const s = drexArmSummary(runs)
    expect(s.arms.A).toMatchObject({ runs: 2, solved: 1, successRate: 0.5, llmTotalTokens: 4000, totalTokensPerSolvedTask: 4000 })
    expect(s.arms.B).toMatchObject({ runs: 2, solved: 2, successRate: 1, totalTokensPerSolvedTask: 800 })
    expect(s.drex).toMatchObject({ runs: 3, fallbackRuns: 1, routes: { packet: 2, hint: 0, none: 1 }, calls: 9, costUsd: null, inputTokens: 1200 })
  })
  it("конфиг X17 (klio): руки различаются только MCP_BENCH_DREX у B; прогрев индекса одинаков; ключа в конфиге нет", () => {
    for (const f of ["bench/arch7-ab.config.X17.klio.json"]) {
      const text = fs.readFileSync(f, "utf8")
      const c = JSON.parse(text)
      const { MCP_BENCH_DREX, ...restB } = c.arms.B.env
      expect(MCP_BENCH_DREX).toBe("1")
      expect(c.arms.A.env.MCP_BENCH_DREX).toBeUndefined()
      expect(restB).toEqual(c.arms.A.env)
      expect(c.arms.A.env.MCP_BENCH_INDEX_WARM).toBe("1")
      expect(c).toMatchObject({ cacheFreeOnly: true, providers: [{ id: "klio" }] })
      expect(text).not.toMatch(/nace-|sk-[a-z0-9]{8}/i)
    }
  })
  it("ab-dahl.yml: X17/X18 НЕ в очереди dahl (только klio), ключа Drex там нет", () => {
    const y = fs.readFileSync(".github/workflows/ab-dahl.yml", "utf8")
    const queue = /AB_QUEUE: "([^"]+)"/.exec(y)![1]!.split(" ")
    expect(queue).not.toContain("X17")
    expect(queue).not.toContain("X18")
    expect(y).not.toContain("HUB_KEY_NACE_1")
  })
  it("ab-klio-matrix.yml: HUB_KEY_NACE_1 только в шаге queue, ключи Kilo 11–16 в пуле, reps_map по методикам", () => {
    const y = fs.readFileSync(".github/workflows/ab-klio-matrix.yml", "utf8")
    const nace = y.split("\n").filter(l => l.includes("secrets.HUB_KEY_NACE_1"))
    expect(nace).toHaveLength(1)
    expect(y.slice(y.indexOf("name: queue"), y.indexOf("name: save results"))).toContain("secrets.HUB_KEY_NACE_1")
    for (let i = 1; i <= 16; i++) expect(y).toContain(`HUB_KEY_KILO_${i}: \${{ secrets.HUB_KEY_KILO_${i} }}`)
    expect(y).toMatch(/for\(let i=11;i<=16;i\+\+\)/)
    expect(y).toContain("AB_REPS: ${{ fromJSON(inputs.reps_map || '{}')[matrix.exp] || inputs.reps }}")
    expect(y).toContain("-f reps_map=")
  })
})
