/**
 * ARCH7 X13–X14: автоматические методики сборки контекста (X15/X16 удалены 2026-12-05)
 * (lib/mcp-hub/agent/context-methods.ts) + доставка руки B (по образцу
 * tests/arch7-ab-arm-delivery.test.ts, «S21 Д16-бис»).
 */
import { describe, it, expect, vi } from "vitest"
import type { ChatMessage, ToolCall } from "@/lib/mcp-hub/protocol"
import { applyContextMethods, cheapSummaryCompaction, leaseSummaryGenerate } from "@/lib/mcp-hub/agent/context-methods"
import { recallSource } from "@/lib/mcp-hub/agent/context-recall"
import { experimentFlagsFromProject, enabledExperimentsForProject } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { buildPolicy } from "@/lib/mcp-hub/agent/core/policy/build"
import { modeOf } from "@/lib/mcp-hub/agent/core/policy/mode"
import { validateProjectExperiments } from "@/lib/mcp-hub/agent/store"
import { DEFAULT_EXPERIMENTS, EXPERIMENT_NAMES } from "@/lib/mcp-hub/defaults/experiments"
import { mkCompletion } from "./helpers/session-fixtures"
import { testCodeIndexSettings } from "./helpers/builders"

let seq = 0
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: `c${++seq}`, name, arguments: args })
/** пачка: assistant с одним вызовом + результат */
const batch = (name: string, args: Record<string, unknown>, content: string): ChatMessage[] => {
  const c = call(name, args)
  return [{ role: "assistant", content: "", toolCalls: [c] }, { role: "tool", content, toolCallId: c.id, toolName: name }]
}
const fileBody = (tag: string, lines = 80) => Array.from({ length: lines }, (_, i) => `export const ${tag}_${i} = compute${tag}(${i}) // line ${i}`).join("\n")
const idOf = (content: string) => /recall:([a-f0-9]{8,64})/.exec(content)?.[1]
const recall = (messages: ChatMessage[], id: string) => recallSource(messages, { id }, undefined, Infinity, 1e9)
const body = (page: string) => page.split("\n").slice(1).join("\n")

describe("X13 relevance-retrieval", () => {
  const build = () => [
    { role: "system", content: "sys" } as ChatMessage,
    { role: "user", content: "Исправь функцию parseInvoice в src/billing/invoice.ts" } as ChatMessage,
    ...batch("read_file", { path: "src/billing/invoice.ts" }, fileBody("Invoice", 60) + "\nfunction parseInvoice() {}"),
    ...batch("read_file", { path: "docs/changelog.md" }, Array.from({ length: 120 }, (_, i) => `release note ${i}: improved graphics renderer shading pipeline`).join("\n")),
    ...batch("list_directory", { path: "." }, "a\nb"),
    ...batch("read_file", { path: "src/x.ts" }, "x"),
    ...batch("read_file", { path: "src/y.ts" }, "y"),
    ...batch("read_file", { path: "src/z.ts" }, "z"),
  ]
  it("нерелевантный старый результат маскируется recall-маркером, релевантный и последние K пачек — целиком", () => {
    const history = build()
    const { messages, stages } = applyContextMethods(history, { relevanceRetrieval: true })
    expect(stages).toEqual(["relevance-retrieval"])
    expect(messages[3].content).toBe(history[3].content) // invoice.ts — релевантен (путь + parseInvoice)
    expect(messages[5].content).toMatch(/^\[recall:[a-f0-9]+ нерелевантно текущему шагу/)
    for (let i = 6; i < history.length; i++) expect(messages[i].content).toBe(history[i].content)
    // без потерь: recall возвращает оригинал и из транскрипта, и из вида
    const id = idOf(messages[5].content)!
    expect(body(recall(history, id))).toBe(history[5].content)
    expect(body(recall(messages, id))).toBe(history[5].content)
  })
  it("закреплённые и ошибки не трогаются; мало пачек — ничего", () => {
    const history = build()
    history[5] = { ...history[5], economyPinned: true }
    expect(applyContextMethods(history, { relevanceRetrieval: true }).messages[5].content).toBe(history[5].content)
    const short = build().slice(0, 6)
    expect(applyContextMethods(short, { relevanceRetrieval: true }).stages).toEqual([])
  })
})

describe("X14 cheap-summary", () => {
  const long = () => {
    const h: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "задача" }]
    for (let i = 0; i < 8; i++) h.push(...batch("read_file", { path: `src/f${i}.ts` }, fileBody(`F${i}`)))
    return h
  }
  const okSummary = "<summary>\n1. Исходный запрос: задача\n7. Текущая работа: прочитаны f0..f3\n8. Следующий шаг: правка\n</summary>"
  it("старый хвост хода суммируется дешёвой моделью (мок), последние пачки и задание сохранены, recall находит оригиналы", async () => {
    const history = long()
    const generate = vi.fn(async () => ({ completion: mkCompletion({ text: okSummary }) }))
    const out = await cheapSummaryCompaction(history, generate, { signal: new AbortController().signal, contextTokens: 128000 })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(out).not.toBeNull()
    expect(out![1]).toBe(history[1])
    expect(out![2].economySummary).toBeTruthy()
    expect(out![2].content).toContain("Текущая работа")
    expect(out!.slice(3)).toEqual(history.slice(-8)) // 4 пачки дословно
    const { sourceId } = await import("@/lib/mcp-hub/agent/summary-selection")
    expect(body(recall(out!, sourceId(history[3])))).toBe(history[3].content)
  })
  it("ошибка модели → null (fallback на прежнее сжатие), onError вызван", async () => {
    const onError = vi.fn()
    const out = await cheapSummaryCompaction(long(), async () => { throw Object.assign(new Error("HTTP 500"), { status: 500 }) }, { signal: new AbortController().signal, onError })
    expect(out).toBeNull()
    expect(onError).toHaveBeenCalled()
  })
  it("генератор берёт пул summary, иначе воркеров; сбой — lease.failure", async () => {
    const lease = { maxOutputTokens: 4000, requestTimeoutMs: 1000, success: vi.fn(), failure: vi.fn() }
    const acquire = vi.fn((role: string) => (role === "worker" ? lease : null))
    const complete = vi.fn(async () => mkCompletion({ text: okSummary }))
    const gen = leaseSummaryGenerate({ acquire, complete })
    await gen([{ role: "user", content: "x" }], 500, new AbortController().signal)
    expect(acquire.mock.calls.map(c => c[0])).toEqual(["summary", "worker"])
    expect(lease.success).toHaveBeenCalled()
    const failing = leaseSummaryGenerate({ acquire, complete: async () => { throw new Error("boom") } })
    await expect(failing([{ role: "user", content: "x" }], 500, new AbortController().signal)).rejects.toThrow("boom")
    expect(lease.failure).toHaveBeenCalled()
    await expect(leaseSummaryGenerate({ acquire: () => null, complete })([], 10, new AbortController().signal)).rejects.toThrow(/недоступна/)
  })
})

describe("S21 Д16-бис: доставка руки B для X13–X14", () => {
  const cases = [
    ["relevance-retrieval", "relevanceRetrieval"],
    ["cheap-summary", "cheapModelSummary"],
  ] as const
  it.each(cases)("%s: в B включён, в A (X0-базис) выключен, есть в experimentsAll и ContextSpec", (name, key) => {
    expect(EXPERIMENT_NAMES).toContain(name)
    expect(DEFAULT_EXPERIMENTS as readonly string[]).not.toContain(name)
    const a = validateProjectExperiments({ list: [...DEFAULT_EXPERIMENTS], exclusive: true })
    const b = validateProjectExperiments({ list: [...DEFAULT_EXPERIMENTS, name], exclusive: true })
    expect(experimentFlagsFromProject(a)[key]).toBe(false)
    expect(experimentFlagsFromProject(b)[key]).toBe(true)
    expect(enabledExperimentsForProject(b)).toContain(name)
    expect(enabledExperimentsForProject(a)).not.toContain(name)
    expect(enabledExperimentsForProject(b).sort()).toEqual([...DEFAULT_EXPERIMENTS, name].sort())
    const snapshot = (flags: ReturnType<typeof experimentFlagsFromProject>) => ({ experiments: flags, codeIndex: testCodeIndexSettings({ enabled: false }), prompt: { agentSystemPrompt: null, agentsGlobalFile: null } })
    expect(buildPolicy(modeOf(null, { context: "quality" }), snapshot(experimentFlagsFromProject(b))).context[key]).toBe(true)
    expect(buildPolicy(modeOf(null, { context: "quality" }), snapshot(experimentFlagsFromProject(a))).context[key]).toBe(false)
  })
})
