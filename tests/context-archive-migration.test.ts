import { describe, expect, it } from "vitest"
import type { ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { ingestToolResult } from "@/lib/mcp-hub/agent/core/tool-result-ingestor"
import { migrateLegacyMessages, REPEAT_READ_NOTE } from "@/lib/mcp-hub/agent/context-archive"
import { restoreEconomyMessages } from "@/lib/mcp-hub/agent/summary-selection"

/**
 * ARCH5 §4.1: ЕДИНСТВЕННЫЙ тест одноразовой миграции легаси-сообщений
 * (migrateLegacyMessages, context-archive.ts). Заменяет дубли из
 * repeat-read-and-budget, token-economy, tz13-c9-ingest-epoch и
 * tz13-c17-audit-fixes (импортировали удалённый token-economy-existing.ts).
 *
 * Новые сообщения нормализуются при рождении (ToolResultIngestor, t=0);
 * миграция нужна только чатам, сохранённым до t=0-ингеста.
 */

const read = (id: string, path = "/p/a.ts"): ChatMessage[] => [
  { role: "assistant", content: "", toolCalls: [{ id, name: "fs__read_text_file", arguments: { path } }] },
  { role: "tool", content: Array.from({ length: 6 }, (_, i) => `export const value${i} = ${i * 7}`).join("\n"), toolCallId: id, toolName: "fs__read_text_file" },
]
const write: ChatMessage[] = [
  { role: "assistant", content: "", toolCalls: [{ id: "w", name: "fs__write_file", arguments: { path: "/p/a.ts", content: "x" } }] },
  { role: "tool", content: "ok", toolCallId: "w", toolName: "fs__write_file" },
]
const shell: ChatMessage[] = [
  { role: "assistant", content: "", toolCalls: [{ id: "b", name: "bash__run_command", arguments: { command: "sed -i s/a/b/ a.ts" } }] },
  { role: "tool", content: "done", toolCallId: "b", toolName: "bash__run_command" },
]
const user: ChatMessage = { role: "user", content: "go" }
const readResults = (out: ChatMessage[]) => out.filter(m => m.role === "tool" && m.toolName === "fs__read_text_file").map(m => String(m.content))

describe("[unit] migrateLegacyMessages — миграция легаси-истории", () => {
  it.each([
    {
      name: "повтор без изменений → указатель на вызов #1 (не duplicate)",
      history: [user, ...read("c1"), ...read("c2")],
      check: (reads: string[]) => {
        expect(reads[1]).toMatch(/^\[файл не менялся с вызова #1; содержимое — recall:[^\]]+\]/)
        expect(reads[1]).not.toContain("duplicate")
      },
    },
    {
      name: "4-е чтение подряд → заметка «смени подход», 3-е — без неё",
      history: [user, ...read("c1"), ...read("c2"), ...read("c3"), ...read("c4")],
      check: (reads: string[]) => {
        expect(reads[2]).not.toContain(REPEAT_READ_NOTE)
        expect(reads[3]).toContain(REPEAT_READ_NOTE)
      },
    },
    {
      name: "повтор после записи → duplicate (файл мог измениться)",
      history: [user, ...read("c1"), ...write, ...read("c2")],
      check: (reads: string[]) => {
        expect(reads[1]).toContain("duplicate")
        expect(reads[1]).not.toContain("не менялся")
      },
    },
    {
      name: "повтор после shell-команды → duplicate",
      history: [user, ...read("c1"), ...shell, ...read("c2")],
      check: (reads: string[]) => expect(reads[1]).toContain("duplicate"),
    },
  ] as Array<{ name: string; history: ChatMessage[]; check: (reads: string[]) => void }>)("$name", ({ history, check }: { history: ChatMessage[]; check: (reads: string[]) => void }) => {
    check(readResults(migrateLegacyMessages(history, [])))
  })

  it("оригинал восстанавливается, закреплённое сообщение и пинок не меняются, миграция идемпотентна", () => {
    const big = "строка результата. ".repeat(1000)
    const messages: ChatMessage[] = [
      { role: "user", content: "задача" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: "/a" } }] },
      { role: "tool", content: big, toolCallId: "c1", toolName: "fsx__read_file" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "fsx__read_file", arguments: { path: "/a" } }] },
      { role: "tool", content: big, toolCallId: "c2", toolName: "fsx__read_file" },
      { role: "user", content: "текущий вопрос" },
    ]
    const reduced = migrateLegacyMessages(messages, [])
    expect(String(reduced[4].content)).toContain("recall:")
    expect(String(reduced[4].content).length).toBeLessThan(big.length)
    expect(restoreEconomyMessages(reduced)[4].content).toBe(big)
    // Пинок не принимается за запрос пользователя (signedCycle от настоящего ТЗ):
    // форма истории и маркер пинка сохраняются.
    const withKick: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "задача" },
      { role: "assistant", content: "размышляю", thinkingBlocks: [{ type: "thinking", thinking: "хм" } /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as never] },
      { role: "user", content: "ПИНОК", economyAutoKick: true },
      { role: "assistant", content: "ответ" },
    ]
    const kicked = migrateLegacyMessages(withKick, [])
    expect(kicked.length).toBe(withKick.length)
    expect(kicked[3]?.economyAutoKick).toBe(true)
    // Закреплённое сообщение не трогается.
    expect(migrateLegacyMessages(messages.map((m, i) => (i === 4 ? { ...m, economyPinned: true } : m)), [])[4].content).toBe(big)
    // Сообщения, уже прошедшие t=0-ингест, побайтово стабильны (повторная миграция — no-op).
    const content = "export const a = 1\n"
    const call = (id: string) => ({ id, name: "fs__read_text_file", arguments: { path: "/p/a.ts" } })
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [call("i1"), call("i2")] },
      { role: "tool", content, toolCallId: "i1", toolName: "fs__read_text_file", economyAt: 1 },
    ]
    const outcome = ingestToolResult({ history, call: call("i2"), content, isError: false })
    const pointer: ChatMessage = { role: "tool", content: outcome.content, economySource: outcome.economySource, economyOriginals: [{ role: "tool", content, toolCallId: "i2" }], economyIngested: true, toolCallId: "i2", toolName: "fs__read_text_file" }
    const once = migrateLegacyMessages([...history, pointer, { role: "assistant", content: "готово" }], [])
    const twice = migrateLegacyMessages(once, [])
    expect(once.find(m => m.toolCallId === "i2")!.content).toBe(outcome.content)
    expect(JSON.stringify(twice.find(m => m.toolCallId === "i2"))).toBe(JSON.stringify(once.find(m => m.toolCallId === "i2")))
  })
})
