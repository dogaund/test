/**
 * Ядро реплея ARCH7: проигрывание одной траектории под одной рукой в
 * реальном сервисе сессий. Общее для стенда (arch7-replay.replay.ts) и
 * сквозного теста конвейера (tests/arch7-bench-pipeline-e2e.test.ts).
 */
import fs from "node:fs"
import path from "node:path"
import type { ChatMessage, ToolDef, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { getChat, setChatTokenEconomy, updateProject } from "@/lib/mcp-hub/agent/store"
import { estimateTokens } from "@/lib/mcp-hub/tokens"
import { collectUntilDone, createTestStand } from "../helpers/session-harness"
import { fakeHost, mkCompletion, mkLease } from "../helpers/session-fixtures"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { createTestChat } from "../helpers/session-project"
import { testProvider } from "../helpers/builders"
import { makeScrubber } from "../golden/golden-recorder"
import { parseTrajectory, type RecordedTool, type Trajectory } from "./trajectory"

export interface ManifestArm { name: string; env: Record<string, string> }
export interface ManifestItem { id: string; task: string; recordedArm: string; prompt: string; files: Record<string, string>; trajectory: string }
export interface Manifest { experiment: string; arms: ManifestArm[]; items: ManifestItem[]; out: string; contextTokens?: number; maxKicks?: number }

export interface RequestView { tokens: number; prefixTokens: number; tools: number }
export interface ReplayResult {
  id: string; task: string; recordedArm: string; arm: string; source: "model-call" | "stream"
  requests: number; inputTokens: number; prefixTokens: number; toolTokens: number
  perRequest: RequestView[]
  /** Сценарий разошёлся с записью: модель «попросила» больше шагов или незаписанный инструмент. */
  divergence: { scriptExhausted: number; unknownTools: number; unusedSteps: number; recordingGaps: number }
}

/** Сериализация запроса так, как его увидит провайдер (порядок важен для префиксного кэша). */
function serialize(messages: ChatMessage[], tools: ToolDef[]): string {
  return JSON.stringify({ tools: tools.map(t => ({ n: t.name, d: t.description, s: t.inputSchema })), messages: messages.map(m => ({ r: m.role, c: m.content, t: m.toolCalls, n: m.toolName })) })
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return i
}

function replayClient(trajectory: Trajectory, scrub: (t: string) => string, relocate: <T>(v: T) => T) {
  const requests: { text: string; tools: ToolDef[] }[] = []
  let i = 0
  let scriptExhausted = 0
  let overrun = 0
  const client: WorkerLLMClient = {
    provider: testProvider(),
    async complete(opts) {
      requests.push({ text: scrub(serialize(opts.messages, opts.tools ?? [])), tools: opts.tools ?? [] })
      const step = trajectory.steps[i]
      i++
      // Конец записи: живая модель на вопрос хаба «Ты всё сделал?» ответила
      // «yes», а этот ответ в стрим не попадает. Первый такой запрос —
      // ожидаемый, расхождение — только если хаб спрашивает дальше.
      if (!step) { if (++overrun > 1) scriptExhausted++; return mkCompletion({ text: "yes" }) }
      return mkCompletion(relocate(step))
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
  return { client, requests, used: () => Math.min(i, trajectory.steps.length), exhausted: () => scriptExhausted }
}

function replayHost(trajectory: Trajectory, onWrite: (args: Record<string, unknown>) => void, relocateText: (t: string) => string = t => t) {
  const queues = new Map<string, RecordedTool[]>([...trajectory.tools].map(([k, v]) => [k, [...v]]))
  const unknownTools = 0
  let recordingGaps = 0
  const responders: Record<string, (args: Record<string, unknown>) => HostToolResult> = {}
  for (const name of queues.keys()) {
    responders[name] = (args: Record<string, unknown>) => {
      const next = queues.get(name)!.shift()
      // Инструмент из записи, но его результат в стрим не попал (пропуск
      // записи, не расхождение сценария) — пустой результат, учёт отдельно.
      if (!next) { recordingGaps++; return { content: [{ type: "text", text: "" }], isError: false } }
      // Записанный результат не меняет файлы, а проверка завершения хаба
      // сверяет их содержимое («запись выполнена, но файлы не изменились») и
      // гонит модель дальше — сценарий расходится. Запись отражается на диске.
      if (next.wrote && next.ok) onWrite(args)
      return { content: [{ type: "text", text: relocateText(next.result) }], isError: !next.ok }
    }
  }
  const host = fakeHost(responders, { fallback: { content: [{ type: "text", text: "" }], isError: false } })
  const toolDefs: ToolDef[] = [...queues.keys()].map(name => ({ name, description: name, inputSchema: { type: "object", additionalProperties: true } }))
  return { host, toolDefs, unknown: () => unknownTools + host.ran.filter(n => !queues.has(n)).length, gaps: () => recordingGaps }
}

/**
 * Отражает на диске реплея запись, которую живой прогон сделал инструментом:
 * проверка завершения хаба сверяет, что правка присутствует в файле, и без
 * этого гонит модель дальше («правка больше не присутствует на диске»).
 * Понимает apply_patch (*** Add/Update/Delete File с хунками @@), {path, content}
 * и {path, old_string|oldText, new_string|newText}; прочее игнорирует.
 */
function applyRecordedWrite(dir: string, args: Record<string, unknown>) {
  const resolve = (p: string) => (path.isAbsolute(p) ? p : path.join(dir, p))
  const str = (v: unknown) => (typeof v === "string" ? v : null)
  const patch = str(args.patch) ?? str(args.input)
  if (patch && patch.includes("*** ")) {
    const blocks = patch.split(/^\*\*\* (?=(?:Add|Update|Delete) File: )/m).slice(1)
    for (const block of blocks) {
      const head = /^(Add|Update|Delete) File: (.+)$/m.exec(block)
      if (!head) continue
      const target = resolve(head[2]!.trim())
      const body = block.split("\n").slice(1).filter(l => !l.startsWith("*** "))
      if (head[1] === "Delete") { fs.rmSync(target, { force: true }); continue }
      if (head[1] === "Add") { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, body.filter(l => l.startsWith("+")).map(l => l.slice(1)).join("\n") + "\n"); continue }
      let text = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : ""
      const hunks: string[][] = [[]]
      for (const l of body) { if (l.startsWith("@@")) hunks.push([]); else hunks[hunks.length - 1]!.push(l) }
      for (const h of hunks) {
        if (!h.length) continue
        const before = h.filter(l => !l.startsWith("+")).map(l => l.slice(1)).join("\n")
        const after = h.filter(l => !l.startsWith("-")).map(l => l.slice(1)).join("\n")
        text = before && text.includes(before) ? text.replace(before, after) : text + (text.endsWith("\n") || !text ? "" : "\n") + after + "\n"
      }
      fs.writeFileSync(target, text)
    }
    return
  }
  const file = str(args.path) ?? str(args.file_path) ?? str(args.file)
  if (!file) return
  const target = resolve(file)
  const content = str(args.content)
  if (content !== null) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, content); return }
  const oldText = str(args.old_string) ?? str(args.oldText) ?? str(args.old)
  const newText = str(args.new_string) ?? str(args.newText) ?? str(args.new)
  if (newText === null || !fs.existsSync(target)) return
  const text = fs.readFileSync(target, "utf8")
  fs.writeFileSync(target, oldText && text.includes(oldText) ? text.replace(oldText, newText) : text + "\n" + newText + "\n")
}

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const [k, v] of Object.entries(env)) { saved.set(k, process.env[k]); process.env[k] = v }
  try { return await fn() } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

export async function replayOne(item: ManifestItem, arm: ManifestArm, contextTokens: number, maxKicks: number): Promise<ReplayResult> {
  const trajectory = parseTrajectory(fs.readFileSync(item.trajectory, "utf8"))
  return withEnv(arm.env, async () => {
    const persist = arm.env.MCP_BENCH_PERSIST_MODE === "1" || trajectory.turnKinds.some(k => k !== "user")
    const { chat, dir, project } = createTestChat({ prefix: "arch7-replay-", settings: { confirmMode: "auto" }, files: item.files, flags: { persist }, userText: item.prompt })
    setChatTokenEconomy(chat.id, arm.env.MCP_BENCH_MODE !== "quality")
    // Рука доставляется так же, как в живом A/B (bench/hub-agent.mjs):
    // settings.experiments проекта, а не env — иначе обе руки идут на
    // методиках по умолчанию и реплей молча становится A/A.
    if (arm.env.MCP_HUB_EXPERIMENT !== undefined) {
      const list = arm.env.MCP_HUB_EXPERIMENT.split(",").map(s => s.trim()).filter(Boolean)
      updateProject(project.id, { settings: { experiments: { list, exclusive: arm.env.MCP_HUB_EXPERIMENT_EXCLUSIVE === "1" } } })
    }
    // Случайные id чата, временные каталоги, время и длительности — шум, а не
    // разница рук: без нормализации A/A реплея расходилась на единицы токенов.
    const relocate = <T,>(v: T): T => (trajectory.liveDir ? JSON.parse(JSON.stringify(v).split(JSON.stringify(trajectory.liveDir).slice(1, -1)).join(JSON.stringify(dir).slice(1, -1))) as T : v)
    const model = replayClient(trajectory, makeScrubber([dir, process.env.MCP_HUB_HOME ?? ""]), relocate)
    const tools = replayHost(trajectory, args => applyRecordedWrite(dir, args), t => (trajectory.liveDir ? t.split(trajectory.liveDir).join(dir) : t))
    const { svc } = createTestStand({ client: model.client, host: tools.host, listTools: () => tools.toolDefs, leaseEach: c => mkLease(c, contextTokens) })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 120_000)
    for (let kick = 0; kick < maxKicks && model.used() < trajectory.steps.length; kick++) {
      const live = getChat(chat.id)
      if (!live?.persistMode) break
      svc.startTurn(chat.id, { persistKick: true })
      await collectUntilDone(svc, chat.id, 120_000)
    }
    // Отладка расхождений: ARCH7_REPLAY_DUMP=<каталог> — тексты всех запросов.
    if (process.env.ARCH7_REPLAY_DUMP) {
      fs.mkdirSync(process.env.ARCH7_REPLAY_DUMP, { recursive: true })
      fs.writeFileSync(path.join(process.env.ARCH7_REPLAY_DUMP, `${item.id}-${arm.name}.json`), JSON.stringify({ steps: trajectory.steps, requests: model.requests.map(r => r.text) }, null, 1))
    }
    const perRequest: RequestView[] = []
    let previous = ""
    for (const r of model.requests) {
      const prefixChars = commonPrefix(previous, r.text)
      const tokens = estimateTokens(r.text)
      perRequest.push({ tokens, prefixTokens: r.text.length ? Math.round(tokens * prefixChars / r.text.length) : 0, tools: r.tools.length })
      previous = r.text
    }
    const divergence = { scriptExhausted: model.exhausted(), unknownTools: tools.unknown(), unusedSteps: trajectory.steps.length - model.used(), recordingGaps: tools.gaps() }
    // Самопроверка: запись руки X, проигранная под той же рукой X, обязана
    // воспроизвести ровно записанные запросы. Иначе ошибка в самом реплее —
    // падаем громко, а не выдаём тихий «0 % B−A».
    if (trajectory.source === "model-call" && arm.name === item.recordedArm) {
      const bad = perRequest.length !== trajectory.steps.length || Object.values(divergence).some(v => v !== 0)
      if (bad) throw new Error(`самопроверка реплея провалена: ${item.id} под своей рукой ${arm.name} — запросов ${perRequest.length} из ${trajectory.steps.length} записанных, расхождение ${JSON.stringify(divergence)}`)
    }
    return {
      id: item.id, task: item.task, recordedArm: item.recordedArm, arm: arm.name, source: trajectory.source,
      requests: perRequest.length,
      inputTokens: perRequest.reduce((s, r) => s + r.tokens, 0),
      prefixTokens: perRequest.reduce((s, r) => s + r.prefixTokens, 0),
      toolTokens: estimateTokens(JSON.stringify(tools.toolDefs)),
      perRequest,
      divergence,
    }
  })
}

