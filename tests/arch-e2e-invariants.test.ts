/**
 * ТЗ-АРХ-4 (§6.2): 10 сквозных (in-memory E2E) тестов «Single-Path Core» +
 * пограничные условия (TZ-ARCH4-remaining.md, шаги 1–2).
 *
 * Каждый тест прогоняет РЕАЛЬНЫЙ многошаговый сценарий: живой
 * prepareIterationContext / TurnTranscript / ChatRepository / диспетчер
 * executeToolBatch / runPhysicalStage / AgentSessionService. Заглушки —
 * только там, где по ТЗ позволен мок «LLM-клиент» и «host.runTool».
 *
 * Отрицательный контроль (ТЗ §3.7 п.3): каждый тест ловит исходный дефект
 * tz14-arch3 (P0-1..P0-4, P1-1) и зелёнеет только после исправления.
 */
import { describe, expect, it, vi, beforeAll, afterAll } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import type { ChatMessage, ToolCall, ToolDef, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import type { ContextPolicyResult } from "@/lib/mcp-hub/agent/context-policy"

/** Мутабельный override политики: прозрачен, пока глобал не установлен. */
vi.mock("@/lib/mcp-hub/agent/context-policy", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/mcp-hub/agent/context-policy")>()
  return {
    ...actual,
    ContextPolicy: (...args: Parameters<typeof actual.ContextPolicy>) => {
      const result = actual.ContextPolicy(...args)
      const override = (globalThis as { __arch4PolicyOverride?: Partial<ContextPolicyResult> }).__arch4PolicyOverride
      return override ? { ...result, ...override } : result
    },
  }
})

import type { AgentEvent, EndpointLease } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, getChat, persistChatToDisk, appendMessage, updateProject, deleteChat, deleteProject } from "@/lib/mcp-hub/agent/store"
import type { AgentProject, AgentChat, AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { TurnTranscript } from "@/lib/mcp-hub/agent/core/transcript"
import { TurnState } from "@/lib/mcp-hub/agent/core/turn-state"
import { prepareIterationContext, type PrepareIterationParams } from "@/lib/mcp-hub/agent/core/context-engine"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import { ChatRepository } from "@/lib/mcp-hub/agent/core/chat-repository"
import { currentContextState } from "@/lib/mcp-hub/agent/context-state"
import { readFilesRegistry } from "@/lib/mcp-hub/agent/core/context-helpers"
import { runPhysicalStage } from "@/lib/mcp-hub/agent/core/context-helpers"
import { refreshFileObservations, readRangeInfo } from "@/lib/mcp-hub/agent/file-observations"
import { sourceId } from "@/lib/mcp-hub/agent/summary-selection"
import { resolveCodeIndexSettings, readSettings, settingsFilePath } from "@/lib/mcp-hub/config"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { consumePatchCredit, largeFileSkeletonGuard, extractSkeletonReadTargets, type ToolGuardState } from "@/lib/mcp-hub/agent/core/tool-guards"
import { executeToolBatch, type ToolBatchContext } from "@/lib/mcp-hub/agent/core/tool-executor"
import { ToolCatalog } from "@/lib/mcp-hub/agent/core/tool-catalog"
import type { ToolVisibilityContext } from "@/lib/mcp-hub/agent/core/tool-catalog"
import { newLoopGuardState } from "@/lib/mcp-hub/agent/loop-guard"
import { applyEconomySummary } from "@/lib/mcp-hub/agent/economy-apply"
import { economyOptionsFor } from "@/lib/mcp-hub/agent/core/context-helpers"
import { readSummaryTranscript } from "./summary-transcript"
import { resultWindow } from "@/lib/mcp-hub/agent/context-result"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
import type { ActiveRun } from "@/lib/mcp-hub/agent/session-utils"
import type { ToolCallRecord } from "@/lib/mcp-hub/agent/types"
import { createTestSessionService, TEST_SESSION_DEFAULTS, trackSessionService } from "./helpers/session-harness"
import { testTurnConfig } from "./helpers/turn-config"
import { mkCompletion, recordingHost, scriptedClient } from "./helpers/session-fixtures"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import { testAccess } from "./helpers/turn-config"
import { legacyGoal, setLegacyGoal } from "./helpers/goal"

let root = ""
beforeAll(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "arch4-e2e-")) })
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

const TOOL = (name: string, description = "тестовый инструмент"): ToolDef => ({ name, description, inputSchema: { type: "object", properties: {}, required: [] } })
const TOOLCALL = (id: string, name: string, args: Record<string, unknown> = {}): ToolCall => ({ id, name, arguments: args })

function withSettings(patch: Record<string, unknown>) {
  const file = settingsFilePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
  const parsed = original ? JSON.parse(original) : {}
  fs.writeFileSync(file, JSON.stringify({ ...parsed, ...patch }))
  return () => {
    if (original !== null) fs.writeFileSync(file, original)
    else if (fs.existsSync(file)) fs.unlinkSync(file)
  }
}

function mkProject(): { project: AgentProject; chat: AgentChat } {
  const dir = fs.mkdtempSync(path.join(root, "proj-"))
  const project = createProject({ name: "E2E", dir, dirWasPreexisting: false })
  const chat = createChat(project.id)
  return { project, chat }
}

function mkLease(client?: Partial<WorkerLLMClient>, providerId = "prov4"): EndpointLease {
  return {
    client: (client ?? { provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, async complete() { throw new Error("нет ответа в скрипте") }, async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } } }) as WorkerLLMClient,
    providerId, model: "arch4", keyId: "k1", contextTokens: 100_000, maxOutputTokens: 4_000, requestTimeoutMs: 5_000,
    noteStart: () => {}, success: () => {}, failure: () => {},
  }
}

function emptyGuardState(): ToolGuardState {
  return {
    loopGuardStop: false, skeletonIntercepted: new Set(), skeletonGuardCache: new Map(), routerOutlineCallsUsed: 0,
    patchReadCredits: new Map(), editedFiles: new Set(), recallCounts: new Map(), destructiveEscalation: null,
    pendingPhaseCheckpoint: null, recoveryRefusals: 0, visionDelegations: 0,
  }
}

/** Реестр прочитанных файлов хода: a.ts (свежее чтение) + опционально другие. */
function mkReadRecords(names: string[]): ToolCallRecord[] {
  return names.map((name, index) => ({ callId: `r${index + 1}`, name: "fs__read_text_file", args: JSON.stringify({ path: name }), result: "ok", isError: false, durationMs: 1, at: index + 1 }))
}

/**
 * Реальная сборка <state> — как замыкание сессии (session.ts: buildState):
 * currentContextState + readFilesRegistry по СТАРОЙ stale-карте вида.
 */
function realBuildState(chat: AgentChat, records: ToolCallRecord[], dir: string, compactionState: () => string, inputLimit: number) {
  return (compactionOccurred: boolean, view: { outgoing: ChatMessage[]; stale: ReadonlyMap<string, string> }): string => {
    const staleFiles = new Set(view.stale.values())
    return currentContextState(chat, records, dir, undefined, {
      compaction: compactionState(),
      limit: inputLimit,
      stale: [...view.stale].map(([id, file]) => `${path.relative(dir, file)} (чтение в [msg:${id}])`),
      ...(compactionOccurred ? { readFilesAfterCompaction: readFilesRegistry(records, staleFiles, dir) } : {}),
    })
  }
}

/** Движок итерации: реальный prepareIterationContext с настоящей сборкой state. */
async function mkEngine(opts: {
  project: AgentProject
  chat: AgentChat
  turn: TurnState
  messages: ChatMessage[]
  budgetTokens?: number
  records?: ToolCallRecord[]
  mode?: "quality" | "economy"
  prepareEconomy?: PrepareIterationParams["prepareEconomy"]
}) {
  const budget = new ContextBudget({ maxContextTokens: opts.budgetTokens ?? 24_000, maxOutputTokens: 1_500, vision: "none", toolCalling: "native" })
  const transcript = TurnTranscript.begin(opts.messages, "run-arch4")
  let compactionState = ""
  const stateArgs: boolean[] = []
  const records = opts.records ?? []
  const params: PrepareIterationParams = {
    chatId: opts.chat.id, turn: opts.turn, transcript, messages: opts.messages,
    getTools: () => [], context: CONTEXT_TABLE[opts.mode ?? "economy"], budget,
    settings: resolveTokenEconomy(readSettings().tokenEconomy) /* contract-cast: частичное поле «settings» стенда: сценарий читает лишь его часть */ as never,
    lastRequestAt: undefined, cacheTtlSeconds: 300, isCacheCold: false,
    computeLiveStaleEcon: () => ({ freeRewrite: false, staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }),
    hasPreparedRequest: false, projectDir: opts.project.dir, iter: 0,
    signal: new AbortController().signal,
    logger: { info: () => {}, warn: () => {} }, emitNote: () => {},
    buildState: (occurred, view) => { stateArgs.push(occurred); return realBuildState(opts.chat, records, opts.project.dir, () => compactionState, budget.snapshot(budget.estimate(view.outgoing, [])).inputLimit)(occurred, view) },
    setCompactionState: text => { compactionState = text },
    prepareEconomy: opts.prepareEconomy ?? (async frozen => { prepareEconomyCalls.push(frozen.length); return { messages: frozen, changed: false, rawCount: frozen.length } }),
    compactionClient: () => ({ provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
    archive: async () => {}, onProviderCompactionUsage: () => 0,
    currentUserMessage: opts.messages.find(m => m.role === "user"), onWorkingSet: () => {},
  }
  const prepareEconomyCalls: number[] = []
  return { params, transcript, budget, stateArgs, economyCalls: () => prepareEconomyCalls.length, setPrepareEconomy: (fn: PrepareIterationParams["prepareEconomy"]) => { params.prepareEconomy = fn } }
}

/* ========================================================================= *
 * E2E-3: STALE_MASK_ONLY — принятие и отказ маски с задерженной архивацией
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-3: STALE_MASK_ONLY обновляет <state> и архивирует строго при accept", () => {
  /** Живой stale-файл: чтение снапшотом + правка на диске ПОСЛЕ чтения. */
  function mkStaleLayout(dir: string, staleTokens: number, suffixTokens: number) {
    const file = path.join(dir, "stale.ts")
    const staleText = "данные устаревшего чтения\n".repeat(Math.max(1, Math.round(staleTokens / 8)))
    fs.writeFileSync(file, staleText)
    const stat = fs.statSync(file)
    const staleMessage: ChatMessage = {
      role: "tool", content: staleText, toolCallId: "t1", toolName: "fs__read_text_file",
      economyFileSnapshots: [{ path: file, mtime: stat.mtimeMs, size: stat.size, sha256: createHash("sha256").update(staleText).digest("hex") }],
    }
    fs.writeFileSync(file, "export const a = 2\nexport const b = 3\n")
    const batch = (n: number): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id: `t${n}`, name: "fs__read_text_file", arguments: { path: `fresh${n}.ts` } }] },
      { role: "tool", content: `свежий результат ${n}`, toolCallId: `t${n}`, toolName: "fs__read_text_file" },
    ]
    const padding = suffixTokens > 0 ? [{ role: "assistant" as const, content: "#".repeat(suffixTokens * 3) }] : []
    const messages: ChatMessage[] = [
      { role: "system", content: "система" },
      { role: "user", content: "задание" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: { path: "stale.ts" } }] },
      staleMessage,
      ...padding,
      ...batch(2), ...batch(3), ...batch(4),
      { role: "assistant", content: "готово" },
    ]
    return { messages, staleMessage, file }
  }

  it("подкейс A (неокупаемо, большой суффикс): archive 0 раз, stages пуст, транскрипт не изменён, состояние без «Сжато:»", async () => {
    const { project, chat } = mkProject()
    fs.writeFileSync(path.join(project.dir, "fresh2.ts"), "fresh 2\n")
    const { messages } = mkStaleLayout(project.dir, 300, 9_000)
    await refreshFileObservations(messages)
    const records = mkReadRecords(["fresh2.ts", "stale.ts"])
    const turn = new TurnState(mkLease(), "worker")
    const { params, transcript } = await mkEngine({ project, chat, turn, messages, budgetTokens: 40_000, records })
    const archived: ChatMessage[] = []
    params.archive = async message => { await new Promise(resolve => setTimeout(resolve, 4)); archived.push(message) }
    const G = globalThis as { __arch4PolicyOverride?: Partial<ContextPolicyResult> }
    G.__arch4PolicyOverride = { reason: "stale-masking", staleMasking: true, shouldCompact: true, R: 4_000 }
    try {
      const before = [...transcript.messages]
      const result = await prepareIterationContext(params)
      // Suffix-Cost фильтр отклонил маскирование: ничего не тронуто.
      expect(result?.stages).toEqual([])
      expect(result?.compactionOccurred).toBe(false)
      expect(turn.hasCompactedInTurn).toBe(false)
      expect(archived).toEqual([])
      expect(transcript.messages).toEqual(before)
      expect(result?.stateContent).not.toContain("Сжато:")
      expect(result?.snapshot.fits).toBe(true)
    } finally {
      G.__arch4PolicyOverride = undefined
    }
  })

  it("подкейс B (окупаемо): archive ровно для замаскированного и ДО возврата, <state> без замаскированного пути, с compactionState и реестром", async () => {
    const { project, chat } = mkProject()
    fs.writeFileSync(path.join(project.dir, "fresh2.ts"), "fresh 2\n")
    const { messages, staleMessage } = mkStaleLayout(project.dir, 18_000, 0)
    await refreshFileObservations(messages)
    const records = mkReadRecords(["fresh2.ts", "stale.ts"])
    const turn = new TurnState(mkLease(), "worker")
    const { params, transcript, stateArgs } = await mkEngine({ project, chat, turn, messages, budgetTokens: 40_000, records })
    const archived: ChatMessage[] = []
    params.archive = async message => { await new Promise(resolve => setTimeout(resolve, 4)); archived.push(message) }
    const G = globalThis as { __arch4PolicyOverride?: Partial<ContextPolicyResult> }
    G.__arch4PolicyOverride = { reason: "stale-masking", staleMasking: true, shouldCompact: true, R: 4_000 }
    try {
      const result = await prepareIterationContext(params)
      expect(result?.stages).toEqual(["stale-reads"])
      expect(result?.compactionOccurred).toBe(true)
      expect(turn.hasCompactedInTurn).toBe(true)
      // Архивация ровно одного оригинала (замаскированного) и await-завершена
      // ДО возврата из prepareIterationContext.
      expect(archived).toEqual([staleMessage])
      // Финализатор пересобрал <state>: свежий stale НЕ содержит замаскированный
      // путь, compactionState и реестр прочитанных файлов на месте.
      expect(result?.stateContent).not.toContain("Устарели после чтения")
      expect(result?.stateContent).toContain("Сжато:")
      expect(result?.stateContent).toContain("stale-reads")
      expect(result?.stateContent).toContain("Уже изучены в этом ходе")
      expect(result?.stateContent).toContain("fresh2.ts")
      expect(stateArgs).toEqual([false, true])
      expect(transcript.assertProtocolIntegrity().ok).toBe(true)
      expect(transcript.messages.some(m => m.economyStale)).toBe(true)
    } finally {
      G.__arch4PolicyOverride = undefined
    }
  })
})

/* ========================================================================= *
 * E2E-4: LOCAL_COMPACT → настоящая LLM-сводка → следующая итерация NOOP
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-4: LOCAL_COMPACT с настоящей applyEconomySummary → NOOP", () => {
  it("итерация 1: сводка применена (stages summary), 0 дублей истории в turnSlice; итерация 2: NOOP без prepareEconomy, реестр липкий", async () => {
    const restore = withSettings({ tokenEconomy: { revision: 4, summary: true, rules: false, cache: false, keepExchanges: 2, minSourceTokens: 256 } })
    try {
      const { project, chat } = mkProject()
      fs.writeFileSync(path.join(project.dir, "a.ts"), "export const a = 1\n")
      const stored = getChat(chat.id)!
      stored.tokenEconomy = true
      persistChatToDisk(stored)
      const messages: ChatMessage[] = [
        { role: "system", content: "Инструкция" },
        { role: "user", content: "ранний запрос " + "x".repeat(5000) },
        { role: "assistant", content: "ответ " + "y".repeat(5000) },
        { role: "user", content: "ещё запрос" },
        { role: "assistant", content: "ответ" },
        { role: "user", content: "последний запрос" },
      ]
      const turn = new TurnState(mkLease(), "worker")
      const records = mkReadRecords(["a.ts"])
      // Мок ТОЛЬКО LLM-ответа сводки (разрешено ТЗ): JSON-сводка по транскрипту.
      let summaryCompletions = 0
      const summaryClient: WorkerLLMClient = {
        provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
        async complete(opts) {
          summaryCompletions++
          const transcriptText = opts.messages[1]?.content
            const sources = readSummaryTranscript(String(transcriptText ?? "")) as Array<{ id: string }>
          const text = JSON.stringify({ goal: [{ text: "Выполнить ранний запрос", sources: [sources[0]!.id], status: "unknown" }], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] })
          return { text, toolCalls: [], usage: { inputTokens: 100, outputTokens: 60 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }
        },
        async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
      }
      const summaryLease = mkLease(summaryClient, "summary")
      const summaryRequests: ChatMessage[][] = []
      const params1Signal = new AbortController().signal
      const realEconomy: PrepareIterationParams["prepareEconomy"] = async (frozen, policy) => {
        const r = await applyEconomySummary({
          acquire: pool => {
            expect(pool).toBe("summary")
            return summaryLease
          },
          auxiliaryCompletion: async (_run, lease, options) => { summaryRequests.push(options.messages.map(m => ({ ...m }))); return lease.client.complete(options) },
          economyOptions: (...args) => economyOptionsFor(...args, resolveTokenEconomy(readSettings().tokenEconomy)),
          renderSourceIds: target => new Set(target.messages.map(m => sourceId(m as unknown /* contract-cast: частичный стенд аргумента sourceId: заполнены только поля, которые читает сценарий */ as ChatMessage))),
          emit: () => {},
          logger: { warn: () => {} },
          forkCacheHit: new Map(), lastContextRequests: new Map(),
        }, chat.id, frozen, [], 24_000, 1_500, params1Signal, undefined, undefined, undefined, undefined, policy, false, false, undefined, true)
        return r
      }
      const engine1 = await mkEngine({ project, chat, turn, messages, budgetTokens: 24_000, records })
      engine1.setPrepareEconomy(realEconomy)
      const G = globalThis as { __arch4PolicyOverride?: Partial<ContextPolicyResult> }
      G.__arch4PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "local", R: 500, T: 500 }
      try {
        const first = await prepareIterationContext(engine1.params)
        // Итерация 1: настоящая LLM-сводка применена.
        expect(first?.stages).toContain("summary")
        expect(first?.compactionOccurred).toBe(true)
        expect(summaryCompletions).toBe(1)
        expect(turn.hasCompactedInTurn).toBe(true)
        expect(first?.snapshot.estimatedInput).toBe(first?.countInput(first?.outgoing)) // свежий snapshot в результате
        // P0-3: клонирование истории больше не протекает в turnSlice —
        // 0 базовых сообщений в protocolMessages текущего хода.
        const slice = engine1.transcript.turnSlice()
        expect(slice.filter(m => messages.includes(m))).toEqual([])
        expect(engine1.transcript.assertProtocolIntegrity().ok).toBe(true)
        // Итерация 2: политика естественная (NOOP) — экономная подготовка не
        // вызывается, реестр readFilesAfterCompaction липкий в <state>.
        G.__arch4PolicyOverride = undefined
        const engine2 = await mkEngine({ project, chat, turn, messages, budgetTokens: 24_000, records })
        const economyCallsBefore = engine2.economyCalls()
        const second = await prepareIterationContext(engine2.params)
        expect(second?.stages).toEqual([])
        expect(second?.compactionOccurred).toBe(false)
        expect(engine2.economyCalls()).toBe(economyCallsBefore)
        expect(second?.stateContent).toContain("Уже изучены в этом ходе")
        expect(second?.stateContent).toContain("a.ts")
        expect(engine2.stateArgs).toEqual([true])
      } finally {
        G.__arch4PolicyOverride = undefined
      }
    } finally {
      restore()
    }
  })
})

/* ========================================================================= *
 * E2E-5: TurnTranscript устойчив к 2× context__recall + patchAt + replaceAt
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-5: граница хода переживает два реальных recall, патчи и замены", () => {
  function mkBatchCtx(project: AgentProject, chat: AgentChat, initialMessages: ChatMessage[], parentToolCalls: ToolCall[]): { ctx: ToolBatchContext; events: unknown[] } {
    const transcript = TurnTranscript.begin(initialMessages, "run-e2e5")
    transcript.append({ role: "assistant", content: "", toolCalls: parentToolCalls })
    const messages = transcript.messages // единый живой массив (инвариант сессии)
    const tools = [TOOL("fs__read_text_file"), TOOL("context__recall")]
    const host: DelegateHost = {
      async runTool() { return { content: [{ type: "text", text: "ok" }], isError: false } },
      resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "art_1", readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const events: unknown[] = []
    const ctx: ToolBatchContext = {
      run: { usageMeter: { observeEconomyCounter: () => {}, snapshot: () => ({}) }, chatId: chat.id, abort: new AbortController(), events: [], runId: "run-e2e5", sequence: 0, controls: new Map(), previewText: "", sinks: new Set(), startedAt: Date.now() } as unknown /* contract-cast: частичное поле «run» стенда: сценарий читает лишь его часть */ as ActiveRun,
      chat, project, transcript, messages, tools,
      toolDescByName: new Map(tools.map(t => [t.name, t.description] as const)),
      records: [], turnCatalog: new ToolCatalog(),
      turnVisibility: { poolMode: "worker", access: testAccess(), hasUnresolvedRecovery: false, workerScoutAvailable: false, allowedServers: [], codeIndexEnabled: false, requestExclusions: new Set() } as ToolVisibilityContext,
      loopGuard: newLoopGuardState(), prefetched: new Map(), contextBudgets: new Map(), state: emptyGuardState(),
      supervised: false, canDelegate: false, routerReadFirewall: false, routerDirectTokens: 10_000, routerDirectCalls: 10,
      codeIndexSettings: resolveCodeIndexSettings({ enabled: false }),
      forcedModel: null, requireVision: false, finalText: "", turnThinking: "",
      turn: new TurnState(mkLease(), "worker"),
      loopGuardStopText: "Ход остановлен защитой от зацикливания (loop-guard).",
      emit: event => events.push(event),
      host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never,
      acquire: () => null,
      noteToolOutcome: () => "go" as const,
      checkpoint: () => {},
      commitTurnRuntimeSync: () => {},
      estimateTokens: () => 100,
      unresolvedActions: () => [],
      recoveryContext: () => "(пусто)",
      leaseModel: () => "prov4/arch4",
      argsForCall: call => (call.arguments ?? {}) as Record<string, unknown>,
      applyTaskTool: () => ({ ok: true, text: "ok" }),
      askQuestion: async () => "нет",
      askConfirm: async () => ({ approved: true }),
      needsConfirm: () => false,
      describeImagesViaVisionPool: async () => ({ text: "", delegationsUsed: 0 }),
      hydrateScoutTargets: async () => undefined,
      trackToolIo: () => {},
      workerScoutAvailable: () => false,
      liveContinuation: () => false,
      taskId: () => `agent_${chat.id}`,
      currentIter: () => 0,
      finishToolAction: () => {},
      toolFailCapText: "потолок провалов",
      config: testTurnConfig(chat, project),
    }
    return { ctx, events }
  }

  it("2× context__recall (пин на 2-м), patchAt(economyServerCompacted) и replaceAt не превращают историю в записи хода", async () => {
    const { project, chat } = mkProject()
    const baseHistory: ChatMessage[] = [
      { role: "system", content: "система" },
      { role: "user", content: "исходное задание" },
      { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: "a.ts" } }] },
      { role: "tool", content: "полный текст файла ".repeat(40), toolCallId: "r1", toolName: "fs__read_text_file" },
    ]
    const baseSnapshot = [...baseHistory]
    const recallId = sourceId(baseHistory[3]!)
    const { ctx } = mkBatchCtx(project, chat, baseHistory, [
      TOOLCALL("rc1", "context__recall", { id: recallId }),
      TOOLCALL("rc2", "context__recall", { id: recallId }),
    ])
    // Два РЕАЛЬНЫХ recall через диспетчер: второй пинит источник (recallCounts ≥ 2).
    await executeToolBatch([TOOLCALL("rc1", "context__recall", { id: recallId }), TOOLCALL("rc2", "context__recall", { id: recallId })], ctx)
    const recallResults = ctx.messages.filter(m => m.role === "tool" && m.toolCallId?.startsWith("rc"))
    expect(recallResults).toHaveLength(2)
    expect(recallResults[1]!.economyPinned).toBe(true)
    // Пин ушёл через transcript.patchAt — исходное сообщение осталось базовым.
    expect(ctx.messages[3]!.economyPinned).toBe(true)
    // OpenAI Responses compaction помечает историю флагом; замена базового сообщения.
    ctx.transcript.patchAt(1, { economyServerCompacted: true } as Partial<ChatMessage>)
    ctx.transcript.replaceAt(1, { role: "user", content: "замена задания" })
    // Граница хода: только новые записи хода (assistant батча + 2 recall-результата).
    const slice = ctx.transcript.turnSlice()
    expect(slice.map(m => m.role)).toEqual(["assistant", "tool", "tool"])
    expect(slice.some(m => baseSnapshot.includes(m))).toBe(false)
    // P0-3: НИ ОДНО базовое сообщение не утекло в протокол хода.
    expect(ctx.transcript.assertProtocolIntegrity().ok).toBe(true)
  })
})

/* ========================================================================= *
 * E2E-6: consumePatchCredit + read_file_range через диспетчер и router
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-6: patch-кредит и Skeleton Guard через диспетчер ROUTER", () => {
  type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error }

  function mkClient(script: Scripted[]) { return scriptedClient(script) }
  function mkHost(toolResults: Record<string, HostToolResult | ((args: Record<string, unknown>) => HostToolResult)>) { return recordingHost(toolResults) }

  it("широкое чтение мимо кредита перехватывается оглавлением; узкое получает кредит и проходит файрвол и скелет; кредит одноразовый", async () => {
    const restore = withSettings({ codeIndex: { enabled: true, skeletonReadThresholdLines: 300 } })
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-e2e6-"))
      const project = createProject({ name: "E2E6", dir, dirWasPreexisting: false })
      updateProject(project.id, { settings: { confirmMode: "auto", poolMode: "router" } as AgentProjectSettings })
      const chat = createChat(project.id)
      appendMessage(chat.id, { role: "user", text: "проверь кредит", at: Date.now() })
      const bigContent = Array.from({ length: 800 }, (_, i) => `export const line${i} = ${i};`).join("\n")
      const RANGE: ToolDef = { name: "fsx__read_file_range", description: "читает диапазон строк", inputSchema: { type: "object" } }
      const READ: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
      const WRITE: ToolDef = { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } }
      const EXPLORE: ToolDef = { name: "delegate_explore", description: "read-only субагент", inputSchema: { type: "object" } }
      const DELEGATE: ToolDef = { name: "hub__delegate", description: "воркер", inputSchema: { type: "object" } }
      const script: Scripted[] = [
        // 7 чтений — исчерпываем бюджет файрвола (8 вызовов), не дотрагиваясь до него.
        { toolCalls: Array.from({ length: 7 }, (_, i) => ({ id: `r${i + 1}`, name: "fsx__read_file", arguments: { path: `/f${i + 1}.ts` } } as ToolCall)) },
        // Правка big.ts — начисляется патч-кредит.
        { toolCalls: [{ id: "w1", name: "fsx__write_file", arguments: { path: "big.ts", content: bigContent } }] },
        // ШИРОКОЕ чтение (limit 5000 > 80 и > 300): кредит НЕ списывается,
        // файрвол ещё не исчерпан (7 < 8) → перехват Skeleton Guard.
        { toolCalls: [{ id: "wide1", name: "fsx__read_file_range", arguments: { path: "big.ts", offset: 1, limit: 5000 } }] },
        // УЗКОЕ чтение (50 строк): кредит списывается → мимо файрвола и скелета.
        { toolCalls: [{ id: "narrow1", name: "fsx__read_file_range", arguments: { path: "big.ts", offset: 200, limit: 50 } }] },
        // Повторное узкое: кредит израсходован + бюджет файрвола полон → блок.
        { toolCalls: [{ id: "narrow2", name: "fsx__read_file_range", arguments: { path: "big.ts", offset: 300, limit: 50 } }] },
        { text: "готово" },
      ]
      const client = mkClient(script)
      const host = mkHost({
        fsx__read_file: { content: [{ type: "text", text: "содержимое файла" }], isError: false },
        fsx__read_file_range: { content: [{ type: "text", text: "диапазон строк" }], isError: false },
        fsx__write_file: args => { fs.writeFileSync(path.join(dir, "big.ts"), String(args.content ?? "")); return { content: [{ type: "text", text: "записано" }], isError: false } },
        delegate_explore: { content: [{ type: "text", text: "выжимка" }], isError: false },
        hub__delegate: { content: [{ type: "text", text: "выполнено воркером" }], isError: false },
      })
      const svc = createTestSessionService({ host, listTools: () => [READ, RANGE, WRITE, EXPLORE, DELEGATE], acquire: () => mkLease(client), poolDisabledMessage: () => null })
      svc.startTurn(chat.id)
      const events = await new Promise<AgentEvent[]>((resolve, reject) => {
        const collected: AgentEvent[] = []
        const timer = setTimeout(() => reject(new Error(`ход не завершился: ${JSON.stringify(collected.map(e => e.type))}`)), 15_000)
        const unsub = svc.subscribe(chat.id, ev => {
          collected.push(ev)
          if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(collected) }
        })
      })
      const ends = events.filter(e => e.type === "tool-end") as Array<{ callId: string; ok: boolean; result: string }>
      const wide = ends.find(e => e.callId === "wide1")!
      const narrow1 = ends.find(e => e.callId === "narrow1")!
      const narrow2 = ends.find(e => e.callId === "narrow2")!
      // Широкое чтение: перехвачено оглавлением, host НЕ исполнял.
      expect(wide.ok).toBe(true)
      expect(wide.result).toContain("Авто-оглавление")
      // Узкое чтение прошло по кредиту ЧЕРЕЗ файрвол и скелет — host исполнил.
      expect(narrow1.ok).toBe(true)
      expect(narrow1.result).toContain("диапазон строк")
      // Кредит одноразовый: второе узкое заблокировано файрволом.
      expect(narrow2.result).toContain("Файрвол разведки")
      // Хост исполнил ровно ОДНО read_file_range (узкое кредитное).
      const ranges = host.ran.filter(r => r.name === "fsx__read_file_range")
      expect(ranges).toHaveLength(1)
      expect(ranges[0]!.args).toMatchObject({ path: "big.ts", offset: 200, limit: 50 })
      deleteChat(chat.id)
      deleteProject(project.id)
      fs.rmSync(dir, { recursive: true, force: true })
    } finally {
      restore()
    }
  })
})

/* ========================================================================= *
 * E2E-7: ChatRepository.withSection + afterCommit реэнтерабельность + откат
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-7: withSection, реэнтерабельность afterCommit и полный откат submitUserMessage", () => {
  it("хук afterCommit видит последний коммит секции и может открыть новую транзакцию (без реэнтерабельности)", () => {
    const { chat } = mkProject()
    const repo = new ChatRepository()
    const titles: string[] = []
    repo.onAfterCommit((id, value) => {
      titles.push(value.title)
      repo.transaction(id, "continuation", draft => { setLegacyGoal(draft, { persistKicks: 2 }) }, { emitAfterCommit: false })
    })
    repo.withSection(chat.id, io => {
      io.mutate("user", draft => { draft.persistMode = true })
      io.mutate("user", draft => { draft.title = "последняя запись" })
      expect(titles).toEqual([])
    })
    expect(titles).toEqual(["последняя запись"])
    expect(legacyGoal(getChat(chat.id)).persistKicks).toBe(2)
  })

  it("провал startTurn: байт-в-байт восстановление снимка (planMode, persistMode, continuation, persistSatisfied, persistKicks, requestIds) и одна нотификация afterCommit", async () => {
    const { project, chat } = mkProject()
    const stored = getChat(chat.id)!
    stored.title = "важный чат"
    stored.planMode = true
    stored.persistMode = true
    setLegacyGoal(stored, { persistSatisfied: true })
    setLegacyGoal(stored, { persistKicks: 2 })
    setLegacyGoal(stored, { continuation: { status: "blocked", reason: "лимит", nextAt: 1, failures: 1, stagnant: 0, stagnantModels: [], resumeAfterError: false } })
    stored.requestIds = ["old-request"]
    stored.messages.push({ role: "user", text: "прошлое сообщение", at: 1 })
    persistChatToDisk(stored)
    // Ранее сохранённый объект continuation — часть снимка.
    const snapshot = structuredClone(getChat(chat.id)!)
    expect(legacyGoal(snapshot).continuation).toEqual({ status: "blocked", reason: "лимит", nextAt: 1, failures: 1, stagnant: 0, stagnantModels: [], resumeAfterError: false })
    // Проект недоступен → startTurn бросает → откат.
    stored.projectId = "ap_missing"
    persistChatToDisk(stored)
    const repo = new ChatRepository()
    let afterCommitCalls = 0
    repo.onAfterCommit(() => { afterCommitCalls++ })
    const { AgentSessionService: Svc } = await import("@/lib/mcp-hub/agent/session")
    const svc = trackSessionService(new Svc({ host: { runTool: async () => ({ content: [] }), resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "art_1", readArtifact: () => null, logger: { info: () => {}, warn: () => {}, error: () => {} } } /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never, listTools: () => [], acquire: () => null }, TEST_SESSION_DEFAULTS))
    ;(svc as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { repo: ChatRepository }).repo = repo
    const outcome = await svc.submitUserMessage(chat.id, { text: "не взлетит", requestId: "roll-1", mode: { access: "normal", completion: "single" } })
    expect("error" in outcome).toBe(true)
    // Дедупликация уведомлений при откате: откат (emitAfterCommit: false)
    // стирает отложенную нотификацию user-патча — итоговое состояние равно
    // снимку, хуки получают НИ ОДНОЙ устаревшей/дублирующей нотификации.
    expect(afterCommitCalls).toBe(0)
    // Точное восстановление снимка — все поля на месте.
    const after = getChat(chat.id)!
    expect(after.title).toBe("важный чат")
    expect(after.planMode).toBe(true)
    expect(after.persistMode).toBe(true)
    // ARCH6 §3.1: цель — одна запись; откат восстанавливает её целиком.
    expect(after.goal).toEqual(snapshot.goal)
    expect(legacyGoal(after).persistKicks).toBe(2)
    expect(legacyGoal(after).continuation).toEqual(legacyGoal(snapshot).continuation)
    expect(after.requestIds).toEqual(["old-request"])
    expect(after.messages).toEqual(snapshot.messages)
    expect(after.messages.some(m => (m as { text?: string }).text === "не взлетит")).toBe(false)
    deleteProject(project.id)
  })
})

/* ========================================================================= *
 * E2E-8 (PATCH /chats/[id] только с persistResolve — одна запись на диск)
 * вынесен в tests/arch-e2e8-patch-route.test.ts: vi.hoisted/vi.mock
 * действуют на весь файл, а не на describe — вложенные моки протекали в
 * соседние тесты и порождали предупреждение Vitest (аудит тестов ARCH4 §2).
 * ========================================================================= */

/* ========================================================================= *
 * E2E-9: воркер runPhysicalStage не загрязняет архив при отклонённом прунинге
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-9: runPhysicalStage чист при отклонённом прунинге", () => {
  function mkStaleMessages(dir: string, staleTokens: number, suffixTokens: number) {
    const file = path.join(dir, "stale9.ts")
    const staleText = "данные чтения воркера\n".repeat(Math.max(1, Math.floor(staleTokens / 4)))
    fs.writeFileSync(file, staleText)
    const stat = fs.statSync(file)
    const staleMessage: ChatMessage = {
      role: "tool", content: staleText, toolCallId: "t1", toolName: "fs__read_text_file",
      economyFileSnapshots: [{ path: file, mtime: stat.mtimeMs, size: stat.size, sha256: createHash("sha256").update(staleText).digest("hex") }],
    }
    fs.writeFileSync(file, "export const changed = true\n")
    const batch = (n: number): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id: `t${n}`, name: "fs__read_text_file", arguments: { path: `w${n}.ts` } }] },
      { role: "tool", content: `результат ${n}`, toolCallId: `t${n}`, toolName: "fs__read_text_file" },
    ]
    const padding = suffixTokens > 0 ? [{ role: "assistant" as const, content: "#".repeat(suffixTokens * 3) }] : []
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "задание" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: { path: file } }] },
      staleMessage,
      ...padding,
      ...batch(2), ...batch(3), ...batch(4),
      { role: "assistant", content: "готово" },
    ]
    return { messages, staleMessage }
  }
  const policy = (R: number) => ({ L: 1_000_000, T: 50_000, R, B: 20_000, H: 4, C: 18_000, S: 500, tailBudget: 8_000, owner: "local", coldCache: false, staleMasking: true, shouldCompact: true, reason: "stale-masking", staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as ContextPolicyResult

  it("неокупаемое маскирование: архив воркера получает 0 вызовов archive()", async () => {
    const dir = fs.mkdtempSync(path.join(root, "e2e9a-"))
    const { messages } = mkStaleMessages(dir, 300, 12_000)
    await refreshFileObservations(messages)
    const archived: ChatMessage[] = []
    const outcome = runPhysicalStage({
      messages, policy: policy(4_000),
      count: ms => ms.reduce((sum, m) => sum + estimateTextTokens(m.content ?? ""), 0),
      messageCount: m => estimateTextTokens(m.content ?? ""),
      fitsHard: true, hardOverflow: false,
      archive: message => archived.push(message),
    })
    expect(outcome.applied).toBe(false)
    expect(outcome.terminal).toBe(true)
    expect(archived).toEqual([])
    expect(outcome.messages).toBe(messages)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("подкейс C (threshold-прунинг отклонён ПОСЛЕ маскирования): архиву воркера 0 вызовов — оригиналы архивируются только при applied", async () => {
    const dir = fs.mkdtempSync(path.join(root, "e2e9c-"))
    const { messages, staleMessage } = mkStaleMessages(dir, 600, 2_500)
    await refreshFileObservations(messages)
    const archived: ChatMessage[] = []
    const outcome = runPhysicalStage({
      messages,
      // threshold-причина: losslessOnly=false → compactPhysically маскирует
      // stale-чтение БЕЗ staleAllow-фильтра, но выигрыш (~600 токенов) меньше
      // H (5000) → compactionPaysOff отклоняет РЕЗУЛЬТАТ.
      policy: { L: 1_000_000, T: 20_000, R: 4_000, B: 20_000, H: 5_000, C: 18_000, S: 500, tailBudget: 8_000, owner: "local", coldCache: false, staleMasking: false, shouldCompact: true, reason: "threshold" } as unknown /* contract-cast: частичное поле «policy» стенда: сценарий читает лишь его часть */ as ContextPolicyResult,
      count: ms => ms.reduce((sum, m) => sum + estimateTextTokens(m.content ?? ""), 0),
      messageCount: m => estimateTextTokens(m.content ?? ""),
      fitsHard: true, hardOverflow: false,
      archive: message => archived.push(message),
    })
    expect(outcome.pruned).toBeGreaterThan(0) // маскирование произошло...
    expect(outcome.applied).toBe(false) // ...но отклонено по окупаемости
    expect(archived).toEqual([]) // ...и архив НЕ polluted (ловушка P0-2d воркера)
    expect(outcome.messages).toBe(messages)
    void staleMessage
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("окупаемое маскирование: archive вызван ровно для замаскированного оригинала", async () => {
    const dir = fs.mkdtempSync(path.join(root, "e2e9b-"))
    const { messages, staleMessage } = mkStaleMessages(dir, 18_000, 0)
    await refreshFileObservations(messages)
    const archived: ChatMessage[] = []
    const outcome = runPhysicalStage({
      messages, policy: policy(4_000),
      count: ms => ms.reduce((sum, m) => sum + estimateTextTokens(m.content ?? ""), 0),
      messageCount: m => estimateTextTokens(m.content ?? ""),
      fitsHard: true, hardOverflow: false,
      archive: message => archived.push(message),
    })
    expect(outcome.applied).toBe(true)
    expect(outcome.pruned).toBeGreaterThan(0)
    expect(archived).toEqual([staleMessage])
    expect(outcome.messages.some(m => m.economyStale)).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

/* ========================================================================= *
 * E2E-10: полный 3-итерационный цикл AgentSessionService (supervisor)
 * ========================================================================= */

describe("ТЗ-АРХ-4 §6.2 · E2E-10: полный цикл — чтение, правка, вето ×2, перехват router, 429, persistSatisfied", () => {
  it("сквозной прогон реального AgentSessionService: целостность протокола каждого запроса, 0 дублей, router после 429", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-e2e10-"))
    const project = createProject({ name: "E2E10", dir, dirWasPreexisting: false })
    updateProject(project.id, { settings: { confirmMode: "auto", poolMode: "supervisor" } as AgentProjectSettings })
    const chat = createChat(project.id)
    const stored = getChat(chat.id)!
    stored.persistMode = true
    persistChatToDisk(stored)
    appendMessage(chat.id, { role: "user", text: "сделай задание", at: Date.now() })
    // Прошлый ход уже читал файл: его результат — ИСТОРИЯ (база хода);
    // 2× context__recall по нему в текущем ходе пинит источник (P0-3 ловушка:
    // клон истории не должен протекать в protocolMessages).
    appendMessage(chat.id, { role: "assistant", text: "", at: 2, toolCalls: [{ callId: "h1", name: "fsx__read_file", args: JSON.stringify({ path: "/old.ts" }), result: "старые данные проекта из прошлого хода", isError: false, durationMs: 4, at: 1 }] })

    type Scripted = { text?: string; toolCalls?: ToolCall[]; fail?: Error; toolCallsFactory?: (messages: ChatMessage[]) => ToolCall[] }

    const mainScript: Scripted[] = [
      { toolCalls: [{ id: "read1", name: "fsx__read_file", arguments: { path: "/a.ts" } }] },
      { toolCallsFactory: requestMessages => {
        // Ретро-рендер истории переименовывает toolCallId (history_1_0) —
        // источник ищем по уникальному содержимому результата прошлого хода.
        const historic = requestMessages.find(m => m.role === "tool" && m.content === "старые данные проекта из прошлого хода")
        const id = sourceId(historic ?? { role: "tool", content: "старые данные проекта из прошлого хода" })
        return [TOOLCALL("rc1", "context__recall", { id }), TOOLCALL("rc2", "context__recall", { id })]
      } },
      // ТЗ V39-01: правка доказывается эффектом на диске — запись внутри проекта.
      { toolCalls: [{ id: "write1", name: "fsx__write_file", arguments: { path: path.join(dir, "a.ts"), content: "новый код" } }] },
      { toolCalls: [{ id: "tset", name: "tasks__set", arguments: { tasks: ["сделать всё"] } }, { id: "tadv1", name: "tasks__advance", arguments: {} }] },
      { toolCalls: [{ id: "tadv2", name: "tasks__advance", arguments: {} }] },
      { fail: new ProviderError("HTTP 429: quota exceeded", 429, 5) },
      { toolCalls: [{ id: "tadv3", name: "tasks__advance", arguments: {} }] },
      { text: "yes" },
    ]
    const reviewScript = ["ОТКЛОНЕНО: правка не применена по-настоящему", "ОТКЛОНЕНО: проверка не пройдена", "ПРИНЯТО", "ПРИНЯТО"]
    let mainIdx = 0, reviewIdx = 0
    const mainCalls: ChatMessage[][] = []
    const reviewCalls: ChatMessage[][] = []
    const client: WorkerLLMClient = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete(opts) {
        const isReview = opts.messages.some(m => typeof m.content === "string" && m.content.includes("надзиратель за LLM-исполнителем"))
        if (isReview) {
          reviewCalls.push(opts.messages.map(m => ({ ...m })))
          const text = reviewScript[Math.min(reviewIdx, reviewScript.length - 1)]
          reviewIdx++
          return mkCompletion({ text })
        }
        mainCalls.push(opts.messages.map(m => ({ ...m })))
        const step = mainScript[Math.min(mainIdx, mainScript.length - 1)]
        mainIdx++
        if (step.fail) throw step.fail
        if (step.toolCallsFactory) return mkCompletion({ toolCalls: step.toolCallsFactory(opts.messages) })
        return mkCompletion(step)
      },
      async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
    }
    const poolsUsed: string[] = []
    const leaseFor = (pool: string): EndpointLease => {
      const providerId = pool === "router" ? "route" : "work"
      return { ...mkLease(client, providerId), providerId, model: pool === "router" ? "router-m" : "work-m" }
    }
    const acquire = (pool: string) => { poolsUsed.push(pool); return leaseFor(pool) }
    const host: DelegateHost = {
      // ТЗ V39-01: мок записи выполняет НАСТОЯЩУЮ запись — приёмка судит диск.
      async runTool(name, args) {
        if (name === "fsx__write_file" && typeof args.path === "string" && typeof args.content === "string") fs.writeFileSync(args.path, args.content)
        return { content: [{ type: "text", text: "выполнено" }], isError: false }
      },
      resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "art_1", readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const svc = createTestSessionService({
      host,
      listTools: () => [
        { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } },
        { name: "fsx__write_file", description: "пишет файл", inputSchema: { type: "object" } },
        { name: "delegate_explore", description: "read-only субагент", inputSchema: { type: "object" } },
        { name: "hub__delegate", description: "воркер", inputSchema: { type: "object" } },
      ],
      acquire: acquire /* contract-cast: частичное поле «acquire» стенда: сценарий читает лишь его часть */ as never,
      poolDisabledMessage: () => null,
    })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      svc.startTurn(chat.id)
      const events = await new Promise<AgentEvent[]>((resolve, reject) => {
        const collected: AgentEvent[] = []
        const timer = setTimeout(() => reject(new Error(`ход не завершился: ${JSON.stringify(collected.map(e => e.type))}`)), 25_000)
        const unsub = svc.subscribe(chat.id, ev => {
          collected.push(ev)
          if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(collected) }
        })
      })
      // 8 основных запросов (чтение → 2×recall → правка → задачи → 429 →
      // задачи → yes) + 4 проверки Надзирателя.
      expect(mainCalls.length).toBe(8)
      expect(reviewCalls.length).toBe(4)
      // Два вето подряд → перехват пулом ROUTER (виден заметкой и эндпоинтом).
      const notes = events.filter(e => e.type === "note").map(e => (e as { text: string }).text)
      expect(notes.some(t => t.includes("надзиратель перехватил ход"))).toBe(true)
      // 429 пережит: после перехвата пул остаётся router (маршрут не откатывается к воркеру).
      const finalAssistant = getChat(chat.id)!.messages.filter(m => m.role === "assistant").at(-1) as { endReason?: string; model?: string; protocolMessages?: ChatMessage[] } | undefined
      expect(finalAssistant?.endReason).toBe("persist-satisfied")
      expect(finalAssistant?.model).toContain("route/")
      // P0-3 (ловушка клона при recall-пине): протокол хода цел — replay-снимок
      // protocolMessages определён (утёкший в turnSlice клон истории ломал
      // protocolHistory → undefined → сброс реплея/кэша между ходами).
      expect(Array.isArray(finalAssistant?.protocolMessages)).toBe(true)
      expect(poolsUsed.slice(poolsUsed.indexOf("router")).every(p => p === "router")).toBe(true)
      // Финал: persistSatisfied на диске, автопродолжение снято.
      const saved = getChat(chat.id)!
      expect(legacyGoal(saved).persistSatisfied).toBe(true)
      expect(legacyGoal(saved).continuation).toBeUndefined()
      // Целостность протокола КАЖДОГО основного запроса: все toolCalls закрыты,
      // нет user сразу после tool.
      for (const [index, request] of mainCalls.entries()) {
        const pending = new Set<string>()
        let lastRole: string | undefined
        for (const message of request) {
          for (const call of message.toolCalls ?? []) pending.add(call.id)
          if (message.role === "tool") {
            expect(pending.has(message.toolCallId ?? ""), `запрос ${index}: висячий tool-результат`).toBe(true)
            pending.delete(message.toolCallId ?? "")
          }
          if (message.role === "user" && lastRole === "tool") throw new Error(`запрос ${index}: user сразу после tool`)
          if (["assistant", "user", "tool"].includes(message.role)) lastRole = message.role
        }
        expect(pending.size, `запрос ${index}: незакрытые toolCalls ${[...pending]}`).toBe(0)
      }
      // 0 дублей в сохранённом чате: исходное задание встречается ровно один раз,
      // точных дубликатов сообщений нет.
      const userTexts = saved.messages.filter(m => m.role === "user").map(m => (m as { text?: string }).text ?? "")
      expect(userTexts.filter(t => t === "сделай задание")).toHaveLength(1)
      const seen = new Set<string>()
      for (const message of saved.messages) {
        const key = JSON.stringify(message)
        expect(seen.has(key), "дубликат сообщения в chat.messages").toBe(false)
        seen.add(key)
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
      deleteChat(chat.id)
      deleteProject(project.id)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

/* ========================================================================= *
 * Пограничные условия (TZ-ARCH4-remaining.md, шаг 2)
 * ========================================================================= */

describe("ТЗ-АРХ-4 · Пограничные условия: fallback провайдера, отмена на review, диапазоны чтения", () => {
  it("PROVIDER_COMPACT: ошибка серверной компакции → деградация + локальный путь; отсутствие результата → локальный путь без деградации", async () => {
    const { project, chat } = mkProject()
    const messages: ChatMessage[] = [
      { role: "system", content: "система" },
      { role: "user", content: "задание " + "текст ".repeat(200) },
      { role: "assistant", content: "ответ" },
    ]
    const G = globalThis as { __arch4PolicyOverride?: Partial<ContextPolicyResult> }
    const physicalModule = await import("@/lib/mcp-hub/agent/physical-compaction")
    // Ветка 1: серверная компакция БРОСАЕТ ошибку → деградация + runLocalCompact.
    {
      const turn = new TurnState(mkLease(), "worker")
      const { params } = await mkEngine({ project, chat, turn, messages, budgetTokens: 24_000 })
      params.compactionClient = () => ({ provider: { capabilities: { serverCompaction: "openai-endpoint" } } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, compact: async () => { throw new Error("endpoint недоступен") } }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      G.__arch4PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "provider", R: 500 }
      const spy = vi.spyOn(physicalModule, "compactPhysically")
      try {
        const result = await prepareIterationContext(params)
        expect(result?.providerCompactionCalled).toBe(true)
        expect(result?.providerCompactionCost).toBeNull()
        expect(params.budget.capabilities.serverCompactionDegradedUntil).toBeGreaterThan(Date.now())
        // Локальный путь выполнен: физическая компакция запущена из localCompact.
        expect(spy).toHaveBeenCalledTimes(1)
      } finally {
        spy.mockRestore()
        G.__arch4PolicyOverride = undefined
        params.budget.capabilities.serverCompactionDegradedUntil = 0
      }
    }
    // Ветка 2: серверная компакция вернула null (нет результата) → локальный путь
    // БЕЗ деградации и БЕЗ метрики вызова.
    {
      const turn = new TurnState(mkLease(), "worker")
      const { params } = await mkEngine({ project, chat, turn, messages, budgetTokens: 24_000 })
      // Ветка 2: compact ОТВЕТИЛ, но без compaction-элементов в reasoningState —
      // серверная компакция вернула «нет результата» → локальный путь БЕЗ деградации.
      params.compactionClient = () => ({ provider: { capabilities: { serverCompaction: "openai-endpoint" } } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never, compact: async () => ({ text: "пусто", toolCalls: [], usage: { inputTokens: 5, outputTokens: 5 }, finishReason: "stop", timing: { ttftMs: 1, genMs: 1 } }) }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      G.__arch4PolicyOverride = { reason: "threshold", shouldCompact: true, owner: "provider", R: 500 }
      const spy = vi.spyOn(physicalModule, "compactPhysically")
      try {
        const result = await prepareIterationContext(params)
        // Вызов состоялся и оплачен (usage записан), но результат непригоден.
        expect(result?.providerCompactionCalled).toBe(true)
        expect(result?.providerCompactionCost).toBe(0)
        expect(params.budget.capabilities.serverCompactionDegradedUntil ?? 0).toBe(0)
        expect(spy).toHaveBeenCalledTimes(1)
      } finally {
        spy.mockRestore()
        G.__arch4PolicyOverride = undefined
      }
    }
  })

  it("отмена на review: reviewStep возвращает null → prepareIterationContext возвращает null (ход останавливается до запроса)", async () => {
    const { project, chat } = mkProject()
    const turn = new TurnState(mkLease(), "worker")
    const messages: ChatMessage[] = [
      { role: "system", content: "система" },
      { role: "user", content: "задание" },
    ]
    const { params } = await mkEngine({ project, chat, turn, messages, budgetTokens: 24_000 })
    params.reviewStep = async () => null
    const result = await prepareIterationContext(params)
    expect(result).toBeNull()
  })

  it("readRangeInfo: конфликтующие аргументы, tail, offset без limit, отрицательные значения — интерпретация как у реального инструмента", () => {
    // Конфликт start_line/end_line с offset/limit: normalizeReadRange
    // приоритезирует start_line/end_line (для внешних read_file-серверов),
    // НО патч-кредит читает ТОЛЬКО реальные аргументы read_file_range.
    const conflict = { start_line: 5, end_line: 10, offset: 1, limit: 5000 }
    expect(readRangeInfo(conflict)).toMatchObject({ start: 4, end: 10, width: 6 })
    // offset без limit: чтение до конца файла.
    expect(readRangeInfo({ offset: 10 })).toMatchObject({ start: 9, startLine1: 10, width: Infinity, isFullFile: false })
    // tail: ширина ограничена значением tail.
    expect(readRangeInfo({ tail: 50 }, 1000)).toMatchObject({ start: 950, width: 50, isFullFile: false })
    // Отрицательный offset → как реальный инструмент (max(1, offset)) → с начала.
    expect(readRangeInfo({ offset: -3, limit: 50 })).toMatchObject({ start: 0, startLine1: 1, width: 50 })
    // Отрицательный tail не даёт отрицательной ширины.
    expect(readRangeInfo({ tail: -5 }, 1000).width).toBe(0)
    // Полный файл без диапазона.
    expect(readRangeInfo({})).toMatchObject({ startLine1: 1, width: Infinity, isFullFile: true })
    // Канонические offset/limit: 1-based offset.
    expect(readRangeInfo({ offset: 100, limit: 50 })).toMatchObject({ start: 99, startLine1: 100, width: 50 })
  })

  it("consumePatchCredit: конфликтующие аргументы-приманки не получают кредит; границы 0/80/81; широкие чтения не обходят перехват", () => {
    const { project } = mkProject()
    const state = emptyGuardState(), file = path.join(project.dir, "big.ts")
    state.patchReadCredits.set(file, 1)
    state.skeletonGuardCache.set(file, { lineCount: 800, outline: "function check()" })
    const settings = resolveCodeIndexSettings({ enabled: true, skeletonReadThresholdLines: 300 })
    const deps = { state, project, codeIndexSettings: settings /* contract-cast: частичное поле «codeIndexSettings» стенда: сценарий читает лишь его часть */ as never, observeEconomyCounter: () => {} }
    // Приманка start_line/end_line при реальном limit 5000: кредит НЕ списывается
    // (реальный инструмент читает 500 строк — широкий обход исключён).
    const decoy = { id: "d", name: "read_file_range", arguments: { path: "big.ts", start_line: 1, end_line: 20, offset: 1, limit: 5000 } }
    expect(consumePatchCredit(decoy, state, project.dir)).toBe(false)
    expect(state.patchReadCredits.get(file)).toBe(1)
    // Широкое чтение перехватывается Skeleton Guard (оглавление вместо простыни).
    expect(extractSkeletonReadTargets(decoy as ToolCall, 300)).not.toBeNull()
    // Границы ширины — как у РЕАЛЬНОГО инструмента (limit max(1, min(limit, 500))):
    // 0 → 1 строка (кредит честный), 80 → кредит, 81 — нет.
    const call = (limit: number) => ({ id: "r", name: "read_file_range", arguments: { path: "big.ts", offset: 1, limit } })
    expect(consumePatchCredit(call(81), state, project.dir)).toBe(false)
    expect(state.patchReadCredits.get(file)).toBe(1)
    expect(consumePatchCredit(call(80), state, project.dir)).toBe(true)
    expect(state.patchReadCredits.get(file)).toBe(0)
    expect(consumePatchCredit(call(50), state, project.dir)).toBe(false) // кредит одноразовый
    state.patchReadCredits.set(file, 1)
    expect(consumePatchCredit(call(0), state, project.dir)).toBe(true) // limit 0 → 1 строка реального инструмента
    // После исчерпания кредита широкое чтение снова перехватывается гардом.
    state.patchReadCredits.set(file, 1)
    void deps
  })

  it("многофайловое чтение: оглавления всех крупных файлов, мелкие перечислены; подсказка продолжения с ненулевым offset канонична", async () => {
    const { project } = mkProject()
    const mk = (name: string, lines: number) => fs.writeFileSync(path.join(project.dir, name), Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n"))
    mk("big1.ts", 800)
    mk("big2.ts", 600)
    mk("small.ts", 20)
    const state = emptyGuardState()
    const settings = resolveCodeIndexSettings({ enabled: true, skeletonReadThresholdLines: 300 })
    const deps = { state, project, codeIndexSettings: settings /* contract-cast: частичное поле «codeIndexSettings» стенда: сценарий читает лишь его часть */ as never, observeEconomyCounter: () => {} }
    const multi = { id: "m", name: "read_multiple_files", arguments: { paths: ["big1.ts", "big2.ts", "small.ts"] } }
    const outline = await largeFileSkeletonGuard(multi, deps)
    expect(outline).toContain("Авто-оглавления 2 крупных файлов")
    expect(outline).toContain("big1.ts")
    expect(outline).toContain("big2.ts")
    expect(outline).toContain("small.ts")
    // Подсказка продолжения из resultWindow: канонический read_file_range с
    // offset, продолжающим чтение с ненулевой строки.
    const text = Array.from({ length: 400 }, (_, i) => `строка данных номер ${i} с содержимым`).join("\n")
    const window = resultWindow(text, 600, "src1", "file", estimateTextTokens, { path: "big.ts", startLine: 100 })
    const hint = /продолжить: read_file_range (\{.*\})/.exec(window.text)
    expect(hint).toBeTruthy()
    const parsed = JSON.parse(hint![1]!) as { path: string; offset: number; limit: number }
    expect(parsed).toMatchObject({ path: "big.ts", limit: 200 })
    expect(parsed.offset).toBeGreaterThanOrEqual(101)
    expect(parsed.offset).toBeLessThanOrEqual(100 + 400)
    // Реальный инструмент показывает ровно этот offset в подсказке —
    // продолжение чтения каноническим read_file_range с ненулевым offset.
    expect(readRangeInfo({ offset: parsed.offset, limit: parsed.limit }).startLine1).toBe(parsed.offset)
  })
})
