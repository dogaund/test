/**
 * ARCH7 X13–X16: автоматические методики сборки контекста
 * (lib/mcp-hub/agent/context-methods.ts) + доставка руки B (по образцу
 * tests/arch7-ab-arm-delivery.test.ts, «S21 Д16-бис»).
 */
import { describe, it, expect, vi } from "vitest"
import type { ChatMessage, ToolCall } from "@/lib/mcp-hub/protocol"
import { applyContextMethods, cheapSummaryCompaction, leaseSummaryGenerate, truncateExpandCap } from "@/lib/mcp-hub/agent/context-methods"
import { recallSource } from "@/lib/mcp-hub/agent/context-recall"
import { resultWindow } from "@/lib/mcp-hub/agent/context-result"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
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

describe("X15 merge-repeat-reads", () => {
  it("ранние чтения того же файла сворачиваются, последнее остаётся целиком, recall восстанавливает раннее", () => {
    const v1 = fileBody("Alpha"), v2 = fileBody("Alpha") + "\n// tail"
    const history: ChatMessage[] = [
      { role: "system", content: "sys" }, { role: "user", content: "почини src/a.ts" },
      ...batch("read_file", { path: "src/a.ts" }, v1),
      ...batch("read_file", { path: "src/b.ts" }, fileBody("Beta")),
      ...batch("read_file", { path: "src/a.ts" }, v2),
    ]
    const { messages, stages } = applyContextMethods(history, { mergeRepeatReads: true })
    expect(stages).toEqual(["merge-repeat-reads"])
    expect(messages[3].content).toMatch(/^\[recall:[a-f0-9]+ повтор чтения src\/a\.ts: см\. более позднее чтение/)
    expect(messages[7].content).toBe(v2) // последнее — целиком
    expect(messages[5].content).toBe(history[5].content) // другой файл не тронут
    expect(body(recall(history, idOf(messages[3].content)!))).toBe(v1)
    expect(history[3].content).toBe(v1) // транскрипт не меняется — это вид
  })
  it("запись между чтениями — маркер «до правки»; позднее чтение-указатель не позволяет свернуть раннее", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "задача" },
      ...batch("read_file", { path: "src/a.ts" }, fileBody("A")),
      ...batch("write_file", { path: "src/a.ts", content: "x" }, "ok"),
      ...batch("read_file", { path: "src/a.ts" }, fileBody("A2")),
    ]
    const out = applyContextMethods(history, { mergeRepeatReads: true }).messages
    expect(out[2].content).toMatch(/устаревшее чтение src\/a\.ts \(до правки\)/)
    const pointer: ChatMessage[] = [
      { role: "user", content: "задача" },
      ...batch("read_file", { path: "src/a.ts" }, fileBody("A")),
    ]
    const withPtr = [...pointer, ...batch("read_file", { path: "src/a.ts" }, "[файл не менялся с вызова #1; содержимое — recall:abcdef0123456789]")]
    expect(applyContextMethods(withPtr, { mergeRepeatReads: true }).stages).toEqual([])
  })
  it("выключено — ничего не меняется", () => {
    const history: ChatMessage[] = [{ role: "user", content: "t" }, ...batch("read_file", { path: "a.ts" }, fileBody("A")), ...batch("read_file", { path: "a.ts" }, fileBody("A"))]
    expect(applyContextMethods(history, {}).messages).toBe(history)
  })
})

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

describe("X16 truncate-expand", () => {
  it("кап поступления ≤ 4000 токенов только под методикой", () => {
    expect(truncateExpandCap(25000, true)).toBe(4000)
    expect(truncateExpandCap(25000, false)).toBe(25000)
    expect(truncateExpandCap(1500, true)).toBe(1500)
  })
  it("длинный вывод режется до головы+хвоста с recall:art_, recall разворачивает без потерь", () => {
    const full = Array.from({ length: 4000 }, (_, i) => `row ${i} value=${(i * 7919) % 1000}`).join("\n")
    const cap = truncateExpandCap(12000, true)
    expect(estimateTextTokens(full)).toBeGreaterThan(cap)
    const art = "art_0123456789abcdef"
    const shown = resultWindow(full, cap, art, "text").text
    expect(estimateTextTokens(shown)).toBeLessThanOrEqual(cap)
    expect(shown).toContain(`recall:${art}`)
    expect(shown).toContain("row 0 ")
    // постранично через recall: собранный текст совпадает с оригиналом
    const read = (id: string) => (id === art ? full : null)
    let offset = 0, collected = ""
    for (let guard = 0; guard < 100; guard++) {
      const page = recallSource([], { id: art, offset }, read, Infinity, 3000)
      const header = page.split("\n", 1)[0]
      collected += page.slice(header.length + 1)
      const next = /nextOffset: (\d+|null)/.exec(header)![1]
      if (next === "null") break
      offset = Number(next)
    }
    expect(collected).toBe(full)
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

describe("S21 Д16-бис: доставка руки B для X13–X16", () => {
  const cases = [
    ["relevance-retrieval", "relevanceRetrieval"],
    ["cheap-summary", "cheapModelSummary"],
    ["merge-repeat-reads", "mergeRepeatReads"],
    ["truncate-expand", "truncateExpand"],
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
