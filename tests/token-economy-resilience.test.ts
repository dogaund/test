import { readSummaryTranscript } from "./summary-transcript"
import {manualCompactionDisplay} from '@/lib/mcp-hub/agent/manual-compaction'
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ChatMessage, WorkerCompletion, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import { resolveTokenEconomy } from "@/lib/mcp-hub/agent/token-economy-settings"
import { newEconomyBudget, optimizeMessages, type EconomyOptions } from "@/lib/mcp-hub/agent/token-economy"
import { defaultEconomyPolicy } from "@/lib/mcp-hub/agent/core/context-engine"
import { beginEconomyPreparation, finishEconomyPreparation, readEconomyPreparation, readSummary } from "@/lib/mcp-hub/agent/token-economy-store"
import { shareEconomyPreparation, cancelEconomyPreparations } from "@/lib/mcp-hub/agent/token-economy-flight"
import { beginToolAction, finishToolAction, recoverToolActions } from "@/lib/mcp-hub/agent/tool-action-journal"
import { collectActivity, createChat, createProject, getChat, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import { writeTokenEconomy } from "@/lib/mcp-hub/config"
import { createTestSessionService } from "./helpers/session-harness"

let home: string
let originalHome: string | undefined
beforeEach(() => {
  originalHome = process.env.MCP_HUB_HOME
  home = fs.mkdtempSync(path.join(os.tmpdir(), "summary-resilience-"))
  process.env.MCP_HUB_HOME = home
})
afterEach(() => {
  if (originalHome === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = originalHome
  fs.rmSync(home, { recursive: true, force: true })
})

const messages: ChatMessage[] = [
  { role: "system", content: "Инструкция" },
  { role: "user", content: "Исходная задача " + "a".repeat(5000) },
  { role: "assistant", content: "Промежуточный ответ " + "b".repeat(5000) },
  { role: "user", content: "Уточнение" },
  { role: "assistant", content: "Принято" },
  { role: "user", content: "Текущий запрос" },
]
const sections = { constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }
function completion(input: ChatMessage[], text = "Сохранить задачу"): WorkerCompletion {
  const ids = readSummaryTranscript(input[1].content) as Array<{id:string}>
  return { text: JSON.stringify({ goal: [{ text, sources: [ids[0].id], status: "unknown" }], ...sections }), toolCalls: [], usage: { inputTokens: 100, outputTokens: 50 }, finishReason: "stop", timing: { ttftMs: null, genMs: null } }
}
function options(overrides: Partial<EconomyOptions> = {}): EconomyOptions {
  return {
    chatId: "chat_resilience", messages, tools: [], pins: [], contextTokens: 20000, summaryWindow: 20000, maxOutputTokens: 256, forceSummary: true,
    policy: defaultEconomyPolicy(20000, 256, messages, []),
    profile: { ...resolveTokenEconomy(), rules: false, summary: true, cache: true, keepExchanges: 2, minSourceTokens: 256 },
    budget: newEconomyBudget(), ...overrides,
  }
}

describe("подготовка сводки: отмена, сеть, кэш и перезапуск", () => {
  it("отмена завершает ожидание даже при зависшем клиенте и не сохраняет поздний ответ", async () => {
    const abort = new AbortController()
    let started!: () => void
    const sent = new Promise<void>((resolve) => { started = resolve })
    let finish!: (value: { completion: WorkerCompletion; model: string; cost: number }) => void
    const pending = new Promise<{ completion: WorkerCompletion; model: string; cost: number }>((resolve) => { finish = resolve })
    const work = optimizeMessages(options({ signal: abort.signal, generate: async () => { started(); return pending } }))
    await sent
    abort.abort()
    const result = await work
    expect(result.summaries).toHaveLength(0)
    expect(result.status).toMatch(/отменена/)
    finish({ completion: completion([{role:"system",content:""},{role:"user",content:JSON.stringify([{id:"a".repeat(64)}])}]), model: "late", cost: 0 })
    await Promise.resolve()
    expect(fs.existsSync(path.join(home, "agent", "economy", "chat_resilience"))).toBe(false)
  })

  it("один сетевой обрыв повторяется в пределах бюджета; отказ 429 не повторяется", async () => {
    const budget = newEconomyBudget()
    let calls = 0
    const result = await optimizeMessages(options({ budget, generate: async (input) => {
      if (++calls === 1) throw Object.assign(new Error("fetch failed: ECONNRESET"), { summarySent: true })
      return { completion: completion(input), model: "backup", cost: 0 }
    } }))
    expect(calls).toBe(2)
    expect(budget.requests).toBe(2)
    expect(budget.failedInputTokens).toBeGreaterThan(0)
    expect(result.summaries).toHaveLength(1)

    let denied = 0
    await optimizeMessages(options({ chatId: "other_chat", generate: async () => {
      denied++
      throw Object.assign(new Error("quota"), { status: 429 })
    } }))
    expect(denied).toBe(1)
  })

  it("кэш переживает новый вызов, а неудачное пересоздание не стирает прежний промпт", async () => {
    const first = await optimizeMessages(options({ generate: async (input) => ({ completion: completion(input), model: "one", cost: 0 }) }))
    const id = first.summaries[0].id
    expect(readSummary("chat_resilience", id)?.content).toContain("Сохранить задачу")
    const cached = await optimizeMessages(options({ generate: async () => { throw new Error("Повторный вызов модели недопустим") } }))
    expect(cached.cacheHits).toBe(1)
    expect(cached.summaries).toHaveLength(1)
    const appended = await optimizeMessages(options({ messages: [
      ...cached.messages,
      { role: "assistant", content: "Ответ на текущий запрос" },
      { role: "user", content: "Следующий вопрос" },
    ], generate: async input => ({completion:completion(input),model:'one',cost:0}) }))
    expect(appended.summaries).toHaveLength(1)
    expect(appended.summaries[0].id).not.toBe(id)
    expect(appended.messages.filter(message=>message.economySummary)).toHaveLength(1)
    expect(readSummary('chat_resilience',id)?.content).toContain('Сохранить задачу')

    const failed = await optimizeMessages(options({ regenerateId: id, generate: async (input) => ({ completion: { ...completion(input), text: "не JSON" }, model: "broken", cost: 0 }) }))
    expect(failed.summaries).toHaveLength(0)
    expect(readSummary("chat_resilience", id)?.content).toContain("Сохранить задачу")
    const replaced = await optimizeMessages(options({ regenerateId: id, generate: async (input) => ({ completion: completion(input, "Обновлённая задача"), model: "two", cost: 0 }) }))
    expect(replaced.summaries).toHaveLength(1)
    expect(readSummary("chat_resilience", id)?.content).toContain("Обновлённая задача")
  })

  it("совместный запрос не дублирует действие; отмена последнего потребителя допускает свежую попытку", async () => {
    let runs = 0
    let complete!: () => void
    const unfinished = new Promise<void>((resolve) => { complete = resolve })
    const a = new AbortController(), b = new AbortController()
    const producer = async () => { runs++; await unfinished }
    const first = shareEconomyPreparation("chat_resilience:shared", a.signal, producer)
    const second = shareEconomyPreparation("chat_resilience:shared", b.signal, producer)
    a.abort()
    await expect(first).rejects.toBeDefined()
    expect(runs).toBe(1)
    complete()
    await second

    const c = new AbortController()
    let oldSignal: AbortSignal | undefined
    const stale = shareEconomyPreparation("chat_resilience:cancel", c.signal, async (signal) => { oldSignal = signal; await new Promise<void>(() => {}) })
    await Promise.resolve()
    c.abort()
    await expect(stale).rejects.toBeDefined()
    expect(oldSignal?.aborted).toBe(true)
    let fresh = 0
    await shareEconomyPreparation("chat_resilience:cancel", new AbortController().signal, async () => { fresh++ })
    expect(fresh).toBe(1)

    const forceCancelled = shareEconomyPreparation("chat_resilience:force", new AbortController().signal, async () => { await new Promise<void>(() => {}) })
    await Promise.resolve()
    cancelEconomyPreparations("chat_resilience")
    await expect(forceCancelled).rejects.toBeDefined()
  })

  it("повторная загрузка модуля не объявляет работающий запрос прерванным", async () => {
    const key = "a".repeat(64)
    const attempt = beginEconomyPreparation("chat_resilience", key)
    vi.resetModules()
    const reader = await import("@/lib/mcp-hub/agent/token-economy-store")
    expect(reader.readEconomyPreparation("chat_resilience")?.status).toBe("running")
    finishEconomyPreparation("chat_resilience", attempt, "completed", [key])
    expect(reader.readEconomyPreparation("chat_resilience")?.status).toBe("completed")
  })

  it("другой живой владелец не считается перезапуском и может завершить операцию", () => {
    const key = "b".repeat(64)
    const attempt = beginEconomyPreparation("chat_resilience", key)
    const file = path.join(home, "agent", "economy", "chat_resilience", "preparation.json")
    const state = JSON.parse(fs.readFileSync(file, "utf8"))
    fs.writeFileSync(file, JSON.stringify({ ...state, ownerId: "another-server-bundle", ownerPid: process.pid, ownerHost: os.hostname() }))
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("running")
    finishEconomyPreparation("chat_resilience", attempt, "completed", [key])
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("completed")
  })

  it("старый формат состояния не прерывается только из-за другого идентификатора", () => {
    const key = "c".repeat(64)
    beginEconomyPreparation("chat_resilience", key)
    const file = path.join(home, "agent", "economy", "chat_resilience", "preparation.json")
    const state = JSON.parse(fs.readFileSync(file, "utf8"))
    delete state.ownerPid; delete state.ownerHost; delete state.deadlineAt
    fs.writeFileSync(file, JSON.stringify({ ...state, ownerId: "legacy-owner" }))
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("running")
    fs.writeFileSync(file, JSON.stringify({ ...state, ownerId: "legacy-owner", startedAt: Date.now() - 300_000 }))
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("interrupted")
  })

  it("истёкший срок подготовки отличается от отмены пользователем", async () => {
    const base = options()
    const result = await optimizeMessages({ ...base, profile: { ...base.profile, timeoutSeconds: 0.02 }, generate: async () => new Promise(() => {}) })
    expect(result.status).toContain("Истёк срок подготовки сводки")
    expect(result.status).not.toContain("отменена")
    expect(result.summaries).toHaveLength(0)
    expect(result.messages).toEqual(messages)
  })

  it("после перезапуска подготовка помечается прерванной, а старое завершение не затирает новую", () => {
    const key = "a".repeat(64)
    const old = beginEconomyPreparation("chat_resilience", key)
    const file = path.join(home, "agent", "economy", "chat_resilience", "preparation.json")
    const state = JSON.parse(fs.readFileSync(file, "utf8"))
    fs.writeFileSync(file, JSON.stringify({ ...state, ownerId: "old-process", ownerPid: 2147483647 }))
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("interrupted")
    const current = beginEconomyPreparation("chat_resilience", key)
    finishEconomyPreparation("chat_resilience", old, "completed")
    expect(readEconomyPreparation("chat_resilience")?.status).toBe("running")
    finishEconomyPreparation("chat_resilience", current, "completed", [key])
    expect(readEconomyPreparation("chat_resilience")?.summaryIds).toEqual([key])

    const project = createProject({ name: "Recovery", dir: home, dirWasPreexisting: false })
    const chat = createChat(project.id)
    chat.runStatus = "running"
    persistChatToDisk(chat)
    const recovered = createTestSessionService({ host: {} as DelegateHost, listTools: () => [], acquire: () => null })
    expect(recovered.reconcileRunStatus(chat.id)).toBe(true)
    expect(recovered.reconcileRunStatus(chat.id)).toBe(false)
    expect(getChat(chat.id)?.messages.filter((message) => message.role === "system-note")).toHaveLength(1)
  })

  it("журнал блокирует повтор действия и предупреждает о неизвестном результате после сбоя", () => {
    const project = createProject({ name: "Actions", dir: home, dirWasPreexisting: false })
    const chat = createChat(project.id)
    expect(beginToolAction(chat.id, "run-one", "call-one", "fsx__write_file", { path: "/a" })).toBe(true)
    expect(beginToolAction(chat.id, "run-one", "call-one", "fsx__write_file", { path: "/b" })).toBe(false)
    chat.runStatus = "running"
    persistChatToDisk(chat)
    const service = createTestSessionService({ host: {} as DelegateHost, listTools: () => [], acquire: () => null })
    expect(service.reconcileRunStatus(chat.id)).toBe(true)
    expect(recoverToolActions(chat.id).map((action) => action.status)).toEqual(["uncertain"])
    const note = getChat(chat.id)?.messages.find((message) => message.role === "system-note")
    expect(note && "text" in note ? note.text : "").toContain("проверьте результат до повторного запуска")
    finishToolAction(chat.id, "run-one", "call-one", "completed")
    expect(recoverToolActions(chat.id)[0].status).toBe("uncertain")
  })

  it("список чатов восстанавливает ожидавший подтверждения ход и предупреждает о завершённом действии", () => {
    const project = createProject({ name: "Recovery list", dir: home, dirWasPreexisting: false })
    const chat = createChat(project.id)
    chat.runStatus = "awaiting-confirm"
    chat.activeRunId = "run-finished-action"
    persistChatToDisk(chat)
    beginToolAction(chat.id, chat.activeRunId, "call", "fsx__write_file", { path: "/a" })
    finishToolAction(chat.id, chat.activeRunId, "call", "completed")
    collectActivity(() => false)
    const restored = getChat(chat.id)!
    expect(restored.runStatus).toBe("idle")
    expect(restored.activeRunId).toBeUndefined()
    const notes = restored.messages.filter((message) => message.role === "system-note")
    expect(notes).toHaveLength(1)
    expect(notes[0] && "text" in notes[0] ? notes[0].text : "").toContain("проверьте результат до повторного запуска")
    collectActivity(() => false)
    expect(getChat(chat.id)?.messages.filter((message) => message.role === "system-note")).toHaveLength(1)
  })

  it("сессия отменяет зависшую сводку, а повтор после обрыва использует сохранённый результат", async () => {
    // ARCH7 7.1: costMode удалён; в резолвленном профиле (thresholdMode задан) он и раньше не действовал.
    // ARCH6 §4.4/7.6b (пресеты экономии): стадии (rules/summary/compactionEngine)
    // задаёт ПРЕСЕТ — именованный пресет перетирает индивидуальные галочки
    // стадий при чтении. Индивидуальная настройка правил/сводки обязана идти с
    // preset: "custom" (так делает UI), иначе после round-trip через
    // settings.json останутся стадии пресета standard (rules=true,
    // summary=false) и prepareSummary сразу отклонится «Сводка не создана».
    writeTokenEconomy({...options().profile,triggerPercent:5,targetPercent:2,preset:"custom"})
    const project = createProject({ name: "Summary", dir: home, dirWasPreexisting: false })
    const chat = createChat(project.id)
    chat.tokenEconomy = true
    chat.messages = messages.slice(1).map((message) => ({ role: message.role === "assistant" ? "assistant" as const : "user" as const, text: message.content, at: Date.now() }))
    persistChatToDisk(chat)
    const host: DelegateHost = {
      logger: { warn: () => {}, info: () => {}, error: () => {} },
      runTool: async () => ({ content: [], isError: false }), resolveToolDefs: () => [], isScreenshotTool: () => false,
      storeArtifact: () => null, readArtifact: () => null,
    }
    let calls = 0
    let started!: () => void
    const waitForStart = new Promise<void>((resolve) => { started = resolve })
    let hang = true
    const client = {
      provider: { freeTokens: true, pricing: { inputPer1M: 0, outputPer1M: 0 } },
      async complete(request: { messages: ChatMessage[] }) {
        calls++
        started()
        if (hang) return new Promise<WorkerCompletion>(() => {})
        if (calls === 2) throw Object.assign(new Error("fetch failed: ECONNRESET"), { summarySent: true })
        return completion(request.messages)
      },
    } as WorkerLLMClient
    const service = createTestSessionService({
      host, listTools: () => [],
      previewModel: () => ({ client, contextTokens: 20000, maxOutputTokens: 1000 }),
      acquire: (role) => role === "worker" || role === "summary" ? {
        client, providerId: "p", model: "m", keyId: "k", contextTokens: 20000, maxOutputTokens: 1000, requestTimeoutMs: 60000,
        noteStart: () => {}, success: () => {}, failure: () => {},
      } : null,
    })
    const abort = new AbortController()
    const cancelled = service.prepareSummary(chat.id, "следующий вопрос", [], false, undefined, abort.signal)
    await waitForStart
    abort.abort()
    await expect(cancelled).rejects.toBeDefined()
    await vi.waitFor(() => expect(readEconomyPreparation(chat.id)?.status).toBe("cancelled"))
    expect(readEconomyPreparation(chat.id)?.summaryIds).toEqual([])

    hang = false
    await service.prepareSummary(chat.id, "следующий вопрос", [], false, undefined, new AbortController().signal)
    expect(calls).toBe(3)
    expect(readEconomyPreparation(chat.id)?.status).toBe("completed")
    const saved = readEconomyPreparation(chat.id)?.summaryIds ?? []
    expect(saved).toHaveLength(1)
    expect(readSummary(chat.id, saved[0])).not.toBeNull()
    expect(manualCompactionDisplay(getChat(chat.id)!).some(item=>item.id===saved[0])).toBe(true)
    expect(service.prepareRequest(chat.id,'следующий вопрос',[]).messages.some(message=>message.economySummary===saved[0])).toBe(true)
    await service.prepareSummary(chat.id, "следующий вопрос", [], false, undefined, new AbortController().signal)
    expect(calls).toBe(3)
  })
})
