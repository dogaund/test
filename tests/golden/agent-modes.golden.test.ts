/**
 * ARCH6 этап 0 (§9.1, слой S): эталонные протоколы хода во всех комбинациях
 * режимов. Снимаются на ARCH5 до рефакторинга и сверяются после каждого
 * этапа ARCH6: этап считается безопасным, только если протокол не изменился
 * (или изменение перечислено в tests/golden/ALLOWED-DIFFS.md).
 *
 * Матрица: контекст {quality, economy} × окончание {single, persist} ×
 * доступ {normal, plan} × сценарий {read, write} = 16 полных ходов
 * + 8 предпросмотров запроса (путь UI «что уйдёт модели»).
 *
 * Запись: `node scripts/arch6-golden.mjs record`; сверка: `… verify`.
 * В обычном `pnpm test` кейс без эталона пропускается с причиной.
 */
import fs from "node:fs"
import path from "node:path"
import { describe, it } from "vitest"
import type { ChatMessage, ToolCall, ToolDef, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { getChat, setChatTokenEconomy } from "@/lib/mcp-hub/agent/store"
import type { AgentEvent } from "@/lib/mcp-hub/agent/session"
import { collectUntilDone, createTestStand } from "../helpers/session-harness"
import { fakeHost, mkCompletion, mkLease, okResult, type ScriptStep } from "../helpers/session-fixtures"
import { createTestChat } from "../helpers/session-project"
import { contentText, digest, goalSummary, makeScrubber, matchGolden, normalize, withGoalSummary } from "./golden-recorder"

type ContextAxis = "quality" | "economy"
type CompletionAxis = "single" | "persist"
type AccessAxis = "normal" | "plan"
interface Combo { context: ContextAxis; completion: CompletionAxis; access: AccessAxis }

const COMBOS: Combo[] = (["quality", "economy"] as const).flatMap(context =>
  (["single", "persist"] as const).flatMap(completion =>
    (["normal", "plan"] as const).map(access => ({ context, completion, access }))))

const comboName = (c: Combo) => `${c.context}-${c.completion}-${c.access}`

const READ_TOOL: ToolDef = { name: "fs__read_text_file", description: "читает текстовый файл", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }
const WRITE_TOOL: ToolDef = { name: "fs__write_file", description: "пишет файл", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } }
const SOURCE_A = "export const a = 1\n"

interface Scenario { name: "read" | "write"; script: (dir: string) => ScriptStep[] }

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({ id, name, arguments: args })

const SCENARIOS: Scenario[] = [
  {
    name: "read",
    script: dir => [
      { toolCalls: [call("c1", READ_TOOL.name, { path: path.join(dir, "a.ts") })] },
      { text: "Готово: прочитал a.ts — в нём экспорт a = 1." },
    ],
  },
  {
    name: "write",
    script: dir => [
      { toolCalls: [call("c1", WRITE_TOOL.name, { path: path.join(dir, "b.ts"), content: "export const b = 2\n" })] },
      { text: "Готово: создал b.ts с экспортом b = 2." },
    ],
  },
]

interface RecordedRequest { messages: ChatMessage[]; tools: string[]; allowed?: string[]; state?: string; maxOutputTokens?: number }

/** Клиент модели по сценарию, записывающий ВСЁ, что ему отправили. */
function recordingClient(script: readonly ScriptStep[]): WorkerLLMClient & { requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  let i = 0
  return {
    requests,
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      requests.push({
        messages: opts.messages.map(m => ({ ...m })),
        tools: (opts.tools ?? []).map(t => t.name),
        allowed: opts.allowedToolNames ? [...opts.allowedToolNames] : undefined,
        state: opts.ephemeralState,
        maxOutputTokens: opts.maxOutputTokens,
      })
      const step = script[Math.min(i, script.length - 1)]!
      i++
      return mkCompletion(step)
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}

const QUIET_EVENTS = new Set<AgentEvent["type"]>(["llm-wait", "endpoint", "thinking", "assistant-preview"])

function eventView(events: AgentEvent[], scrub: (t: string) => string): unknown[] {
  const flat = events.flatMap(e => (e.type === "snapshot" ? e.events : [e]))
  const out: unknown[] = []
  for (const e of flat) {
    if (QUIET_EVENTS.has(e.type)) continue
    switch (e.type) {
      case "assistant-text": {
        const last = out.at(-1) as { type?: string; text?: string } | undefined
        if (last?.type === "assistant-text") last.text = (last.text ?? "") + e.text
        else out.push({ type: e.type, text: e.text })
        break
      }
      case "tool-start": out.push({ type: e.type, name: e.name }); break
      case "tool-end": out.push({ type: e.type, name: e.name, ok: e.ok, result: digest(e.result, scrub) }); break
      case "note": case "error": out.push({ type: e.type, text: digest(e.type === "note" ? e.text : e.message, scrub) }); break
      case "done": out.push({ type: e.type, status: e.status, stopped: e.stopped, turnOutcome: e.turnOutcome, commitStatus: e.commitStatus, goalStatus: e.goalStatus, persistence: e.persistence }); break
      case "goal": out.push({ type: e.type, kind: e.kind, status: e.status, reasons: e.reasons.map(scrub), report: digest(e.report, scrub) }); break
      case "turn-start": out.push({ type: e.type, kind: e.kind }); break
      default: out.push(normalize(e, scrub))
    }
  }
  for (const e of out) if (e && typeof e === "object" && "text" in e && typeof (e as { text: unknown }).text === "string") (e as { text: unknown }).text = digest((e as { text: string }).text, scrub)
  return out
}

/** Длинные строки → дайджест, короткие — как есть (после чистки). */
function shrink(value: unknown, scrub: (t: string) => string): unknown {
  if (typeof value === "string") return value.length > 120 ? digest(value, scrub) : scrub(value)
  if (Array.isArray(value)) return value.map(v => shrink(v, scrub))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrink(v, scrub)]))
  return value
}

const messageView = (m: ChatMessage, scrub: (t: string) => string) => ({
  role: m.role,
  text: digest(contentText(m.content), scrub),
  toolCalls: m.toolCalls?.map(c => ({ name: c.name, args: shrink(normalize(c.arguments, scrub), scrub) })),
  toolName: m.toolName,
  marks: Object.keys(m).filter(k => k.startsWith("economy") && (m as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Record<string, unknown>)[k] !== undefined && (m as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Record<string, unknown>)[k] !== false).sort(),
})

function chatView(chatId: string, scrub: (t: string) => string): unknown {
  const chat = getChat(chatId)
  if (!chat) return null
  const { id: _id, projectId: _p, title: _t, ...rest } = chat as unknown /* contract-cast: частичный стенд «{ id: _id, projectId: _p, title: _t, ...rest }»: заполнены только поля, нужные сценарию */ as Record<string, unknown>
  void _id; void _p; void _t
  // Цель — в семантическом виде (одинаков для формата ≤ v41 и v42).
  return shrink(normalize(withGoalSummary(rest), scrub), scrub)
}

function projectFiles(dir: string, scrub: (t: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name)
      if (e.name.startsWith(".")) continue
      if (e.isDirectory()) walk(full)
      else out[path.relative(dir, full).replace(/\\/g, "/")] = digest(fs.readFileSync(full, "utf8"), scrub)
    }
  }
  walk(dir)
  return out
}

function setupChat(combo: Combo, userText: string) {
  const made = createTestChat({
    prefix: "arch6-golden-",
    settings: { confirmMode: "auto" },
    files: { "a.ts": SOURCE_A },
    flags: { persist: combo.completion === "persist", plan: combo.access === "plan" },
    userText,
  })
  if (combo.context === "economy") setChatTokenEconomy(made.chat.id, true)
  return made
}

describe("ARCH6 golden: полный ход во всех комбинациях режимов", () => {
  for (const combo of COMBOS) {
    for (const scenario of SCENARIOS) {
      it(`${comboName(combo)} / ${scenario.name}`, async ctx => {
        const { dir, chat } = setupChat(combo, scenario.name === "read" ? "прочитай a.ts и скажи, что в нём" : "создай b.ts с экспортом b = 2")
        const scrub = makeScrubber([dir])
        const client = recordingClient(scenario.script(dir))
        const host = fakeHost({ [READ_TOOL.name]: okResult(SOURCE_A), [WRITE_TOOL.name]: okResult("записано") }, { writeToProject: true })
        const { svc } = createTestStand({ client, host, listTools: () => [READ_TOOL, WRITE_TOOL], leaseEach: mkLease })

        svc.startTurn(chat.id)
        const events = await collectUntilDone(svc, chat.id)
        const turns: unknown[] = [{ events: eventView(events, scrub), requests: client.requests.length }]

        // Persist: одно автопродолжение, если машина цели его запланировала.
        const after = getChat(chat.id)
        if (after?.persistMode && goalSummary(after /* contract-cast: частичный стенд аргумента goalSummary: заполнены только поля, которые читает сценарий */ as never).status === "waiting") {
          const before = client.requests.length
          svc.startTurn(chat.id, { persistKick: true })
          const kick = await collectUntilDone(svc, chat.id)
          turns.push({ kicked: true, events: eventView(kick, scrub), requests: client.requests.length - before })
        }

        const protocol = {
          combo,
          scenario: scenario.name,
          turns,
          requests: client.requests.map(r => ({
            tools: r.tools,
            allowed: r.allowed,
            maxOutputTokens: r.maxOutputTokens,
            state: r.state === undefined ? null : digest(r.state, scrub),
            messages: r.messages.map(m => messageView(m, scrub)),
          })),
          host: host.ran.map((name, i) => ({ name, args: shrink(normalize(host.ranArgs[i], scrub), scrub) })),
          chat: chatView(chat.id, scrub),
          files: projectFiles(dir, scrub),
        }
        if (!matchGolden(`turn-${comboName(combo)}-${scenario.name}`, protocol)) ctx.skip("эталон не записан: node scripts/arch6-golden.mjs record на базовой сборке")
      })
    }
  }
})

describe("ARCH6 golden: предпросмотр запроса (путь UI)", () => {
  for (const combo of COMBOS) {
    it(`${comboName(combo)} / prepareRequest`, async ctx => {
      const { dir, chat } = setupChat(combo, "прочитай a.ts")
      const scrub = makeScrubber([dir])
      const client = recordingClient([{ text: "—" }])
      const { svc } = createTestStand({ client, host: fakeHost(), listTools: () => [READ_TOOL, WRITE_TOOL], leaseEach: mkLease })
      const prepared = svc.prepareRequest(chat.id, "и ещё b.ts", [], combo.access === "plan") as unknown /* contract-cast: частичный стенд «prepared»: заполнены только поля, нужные сценарию */ as Record<string, unknown>
      const view = {
        combo,
        tools: Array.isArray(prepared.tools) ? (prepared.tools as ToolDef[]).map(t => t.name) : null,
        messages: Array.isArray(prepared.messages) ? (prepared.messages as ChatMessage[]).map(m => messageView(m, scrub)) : null,
        contextPolicy: shrink(normalize(prepared.contextPolicy ?? null, scrub), scrub),
        economy: prepared.economy ? shrink(normalize({ ...(prepared.economy as object), messages: undefined }, scrub), scrub) : null,
        estimatedInput: prepared.estimatedInput ?? null,
        blocks: Array.isArray(prepared.blocks) ? prepared.blocks.length : null,
        modelRequests: client.requests.length,
      }
      if (!matchGolden(`preview-${comboName(combo)}`, view)) ctx.skip("эталон не записан: node scripts/arch6-golden.mjs record на базовой сборке")
    })
  }
})
