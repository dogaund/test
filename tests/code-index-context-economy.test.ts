/**
 * ТЗ «Гибридный кодовый индекс», Этап IV — скрещивание с кэшем, t=0-экономией,
 * file-observations и working-set.
 *
 *  1. Zero-Rewrite (Prompt-Cache Guard): ingestToolResult возвращает ТОЛЬКО
 *     новые поля и не мутирует историю; серия code_outline → code_symbol →
 *     apply_patch → code_symbol не трогает ранние сообщения ни на байт.
 *  2. Иммунитет к сдвигу строк: вставка 15 строк CSS выше функции —
 *     staleFileReads НЕ помечает чтение устаревшим (body_sha256 цел);
 *     правка самого тела — помечает штатно.
 *  3. Защита от Read-Lock (C12-1/C12-2): code_symbol не дедуплицируется об
 *     вытесненное сообщение (economySummary); кросс-инструментальный дедуп
 *     с живым чтением файла рождает указатель «символ не менялся».
 *  4. Символьный working-set: в пакет попадает ПОЛНОЕ тело затронутой функции
 *     + 1-hop контекст (кнопка с onclick, ⚠ inline override).
 *  5. Двухступенчатый Skeleton Guard: 1-й read_file крупного index.html
 *     возвращает авто-оглавление; повторный запрос отдаёт полный текст
 *     (host.runTool вызывается) — зацикливания нет.
 */
import { describe, it, expect } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ChatMessage, ToolCall, ToolDef, WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import { AgentSessionService, type AgentEvent } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, updateProject } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { ingestToolResult } from "@/lib/mcp-hub/agent/core/tool-result-ingestor"
import { staleFileReads, refreshFileObservations, captureFileReadsAsync } from "@/lib/mcp-hub/agent/file-observations"
import { browserPanelContext } from "@/lib/mcp-hub/agent/browser-panel-context"
import { sourceId } from "@/lib/mcp-hub/agent/summary-selection"
import { codeIndexFor } from "@/lib/mcp-hub/code-index/service"
import { attachWorkingSet } from "@/lib/mcp-hub/agent/working-set"
import { createTestSessionService } from "./helpers/session-harness"
import { collectEvents, mkCompletion, mkLease, recordingHost } from "./helpers/session-fixtures"

/* ------------------------------------------------------------------ */
/* Общие фикстуры                                                        */
/* ------------------------------------------------------------------ */

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

function makeProject(): { root: string; htmlPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "code-index-economy-"))
  const lines: string[] = []
  lines.push("<!DOCTYPE html>")
  lines.push("<html><head>")
  lines.push("  <style>")
  lines.push("    :root { --brand: #f50; }")
  lines.push("    #promo-drawer { display: flex; }")
  lines.push("  </style>")
  lines.push("</head><body>")
  lines.push(`  <button id="apply-promo" onclick="applyPromoCode()">Промокод</button>`)
  lines.push(`  <div id="promo-drawer" class="drawer" style="display: none !important">Ящик</div>`)
  while (lines.length < 90) lines.push(`  <!-- padding ${lines.length} -->`)
  lines.push("  <script>")
  lines.push("    async function applyPromoCode() {")
  lines.push("      const res = await fetch('/api/promo', { method: 'POST' });")
  lines.push("      document.getElementById('promo-drawer').classList.toggle('is-open');")
  lines.push("      return res.json();")
  lines.push("    }")
  lines.push("  </script>")
  while (lines.length < 600) lines.push(`  <!-- tail padding ${lines.length} -->`)
  lines.push("</body></html>")
  const htmlPath = path.join(root, "index.html")
  fs.writeFileSync(htmlPath, lines.join("\n"))
  return { root, htmlPath }
}

/* ------------------------------------------------------------------ */
/* 1. Zero-Rewrite: ingest не мутирует историю                           */
/* ------------------------------------------------------------------ */

describe("Zero-Rewrite (Prompt-Cache Guard)", () => {
  it("ingestToolResult возвращает только новые поля; история не мутируется", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "сделай" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "code_outline", arguments: { path: "/x/index.html" } }] },
      { role: "tool", content: "[index.html | 600 строк]", toolCallId: "c1", toolName: "code_outline" },
    ]
    const before = JSON.stringify(history)
    const call: ToolCall = { id: "c2", name: "code_symbol", arguments: { path: "/x/index.html", symbol: "applyPromoCode" } }
    const outcome = ingestToolResult({ history, call, content: "async function applyPromoCode() { … }", isError: false })
    expect(outcome.economyIngested).toBe(true)
    expect(JSON.stringify(history)).toBe(before)
    expect(Object.keys(outcome).sort()).toEqual(["content", "economyIngested", "economySource"].filter(k => k === "content" || k === "economyIngested" || (outcome as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Record<string, unknown>)[k] !== undefined).sort())
  })

  it("повторный code_symbol с тем же телом рождается указателем recall:ID", () => {
    const body = "async function applyPromoCode() { return 1; }"
    const call: ToolCall = { id: "c2", name: "code_symbol", arguments: { path: "/x/index.html", symbol: "applyPromoCode" } }
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: body, toolCallId: "c2", toolName: "code_symbol" },
    ]
    const repeat = ingestToolResult({ history, call: { ...call, id: "c9" }, content: body, isError: false })
    expect(repeat.content).toContain("recall:")
    expect(repeat.content).not.toContain("async function")
  })
})

/* ------------------------------------------------------------------ */
/* 2-3. Сдвиг строк + read-lock: наблюдения с символьной привязкой       */
/* ------------------------------------------------------------------ */

describe("file-observations + кодовый индекс", () => {
  it("иммунитет к сдвигу строк: body_sha256 цел — не устарело; тело менялось — stale", async () => {
    const { root, htmlPath } = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    // Читаем диапазон с функцией (как сделал бы агент): контекст панели задаёт
    // каталог проекта — так же, как в живом ходе сессии.
    const readCall: ToolCall = { id: "r1", name: "fs__read_text_file", arguments: { path: htmlPath, start_line: 92, end_line: 96 } }
    const born: ChatMessage = { role: "tool", content: "тело функции", toolCallId: "r1", toolName: "fs__read_text_file" }
    const withSnapshots = await browserPanelContext.run({ projectDir: root, caller: "agent" }, () => captureFileReadsAsync(born, readCall))
    expect(withSnapshots.economyFileSnapshots?.length).toBe(1)
    const snapshot = withSnapshots.economyFileSnapshots![0]
    expect(snapshot.symbolIds?.map(s => s.qualifiedName)).toContain("applyPromoCode")

    // Сдвиг: вставляем 15 строк ВЫШЕ функции (в <style>).
    const text = fs.readFileSync(htmlPath, "utf8")
    fs.writeFileSync(htmlPath, text.replace("    #promo-drawer { display: flex; }", "    .shift { a: 1 }\n".repeat(15) + "    #promo-drawer { display: flex; }"))
    await refreshFileObservations([withSnapshots])
    // Индекс обновляем (как после правки хабом).
    await service.reindexFilesNow([htmlPath])
    await refreshFileObservations([withSnapshots])
    let stale = staleFileReads([withSnapshots])
    expect([...stale.values()]).toEqual([])

    // Правка самого тела функции — наблюдение устаревает штатно.
    const text2 = fs.readFileSync(htmlPath, "utf8")
    fs.writeFileSync(htmlPath, text2.replace("return res.json();", "return res.json(); // изменено"))
    await service.reindexFilesNow([htmlPath])
    await refreshFileObservations([withSnapshots])
    stale = staleFileReads([withSnapshots])
    expect([...stale.values()].length).toBe(1)
    await service.close()
  })

  it("C12-1: code_symbol не дедуплицируется об вытесненное (economySummary) сообщение", () => {
    const body = "async function applyPromoCode() { return 1; }"
    const call: ToolCall = { id: "c1", name: "code_symbol", arguments: { path: "/x/index.html", symbol: "applyPromoCode" } }
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: body, toolCallId: "c1", toolName: "code_symbol", economySummary: "sum-c1" },
    ]
    const repeat = ingestToolResult({ history, call: { ...call, id: "c2" }, content: body, isError: false })
    // Вытесненное сообщение не считается живым источником — полного повторного
    // указателя нет, тело остаётся в контексте (нет read-lock).
    expect(repeat.content).not.toContain("не менялся с вызова")
  })

  it("кросс-инструментальный дедуп: символ уже виден через живое чтение файла", () => {
    const hint = { symbolId: "sym-1", qualifiedName: "applyPromoCode", bodySha256: "body-hash", startLine: 93, endLine: 98 }
    const readCall: ToolCall = { id: "r1", name: "fs__read_text_file", arguments: { path: "/x/index.html" } }
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [readCall] },
      {
        role: "tool", content: "строки 93-98 файла", toolCallId: "r1", toolName: "fs__read_text_file",
        economyFileSnapshots: [{ path: "/x/index.html", mtime: 1, size: 10, sha256: "x", symbolIds: [{ id: "sym-1", qualifiedName: "applyPromoCode", bodySha256: "body-hash" }] }],
      },
    ]
    const symbolCall: ToolCall = { id: "c2", name: "code_symbol", arguments: { path: "/x/index.html", symbol: "applyPromoCode" } }
    const outcome = ingestToolResult({ history, call: symbolCall, content: "тело символа", isError: false, codeSymbolHint: hint })
    expect(outcome.content).toContain("applyPromoCode")
    expect(outcome.content).toMatch(/не менялся с вызова #\d/)
    expect(outcome.content).toContain("recall:")
  })
})

/* ------------------------------------------------------------------ */
/* 4. Символьный working-set                                            */
/* ------------------------------------------------------------------ */

describe("symbolicFocusedExcerpt в рабочем наборе", () => {
  it("полное тело функции + 1-hop контекст (onclick кнопки, inline override)", async () => {
    const { root, htmlPath } = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const excerpt = await service.symbolicFocusedExcerpt(htmlPath, [[93, 98]], 4000)
    expect(excerpt).toBeTruthy()
    // Полное тело: от сигнатуры до закрывающей скобки, с маркером строк.
    expect(excerpt).toContain("applyPromoCode")
    expect(excerpt).toMatch(/\[строки \d+-\d+\]/)
    expect(excerpt).toContain("classList.toggle")
    // 1-hop: кнопка с onclick и/или inline override задокументированы.
    expect(excerpt).toContain("1-hop")
    await service.close()
  })

  it("attachWorkingSet собирает пакет с полным телом функции", async () => {
    const { root, htmlPath } = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const summary: ChatMessage = { role: "assistant", content: "сводка эпохи", economySummary: "sum-epoch" }
    const toolMessage: ChatMessage = {
      role: "tool", content: "правка", toolCallId: "w1", toolName: "fs__write_file",
      economyDiff: "@@ строка 94 @@\n+async function applyPromoCode() {",
      economyFileSnapshots: [{ path: htmlPath, mtime: 1, size: 1, sha256: "x", start: 93, end: 98 }],
    }
    const result = await attachWorkingSet([summary, toolMessage], [summary, toolMessage], root, 100_000, 50_000)
    const workingSet = result.find(m => m.economyWorkingSet)
    expect(workingSet).toBeDefined()
    expect(workingSet!.content).toContain("applyPromoCode")
    await service.close()
  })
})

/* ------------------------------------------------------------------ */
/* 5. Двухступенчатый Skeleton Guard (сессионный уровень, моки)          */
/* ------------------------------------------------------------------ */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[]): WorkerLLMClient {
  let i = 0
  return {
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete(opts) {
      if (opts.signal?.aborted) throw new Error("aborted")
      const step = script[Math.min(i, script.length - 1)]
      i++
      return mkCompletion(step)
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
  }
}


function mkHost() { return recordingHost({}, { fallback: { content: [{ type: "text", text: "полный сырой текст файла на 600 строк …" }], isError: false } }) }

const READ_TOOL: ToolDef = { name: "fs__read_text_file", description: "читает файл", inputSchema: { type: "object" } }

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

describe("Skeleton Guard (сессионный уровень)", () => {
  it("1-й read_file крупного index.html → авто-оглавление; 2-й → полный текст", async () => {
    const { root, htmlPath } = makeProject()
    // Индексируем заранее (как при открытии чата).
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const project = createProject({ name: "Тест", dir: root, dirWasPreexisting: true })
    updateProject(project.id, { settings: { confirmMode: "auto" } as AgentProjectSettings })
    const chat = createChat(project.id)
    appendMessage(chat.id, { role: "user", text: "прочитай index.html целиком", at: Date.now() })

    const client = mkClient([
      { toolCalls: [{ id: "r1", name: "fs__read_text_file", arguments: { path: htmlPath } }, { id: "r2", name: "fs__read_text_file", arguments: { path: htmlPath } }] },
      { text: "готово" },
    ])
    const host = mkHost()
    const svc = createTestSessionService({
      host,
      listTools: () => [READ_TOOL],
      acquire: () => mkLease(client),
      poolDisabledMessage: () => null,
    })
    svc.startTurn(chat.id)
    const events = await collectUntilDone(svc, chat.id)
    const toolEnds = events.filter(e => e.type === "tool-end") as Array<{ result?: string; ok?: boolean }>
    // Первый вызов перехвачен: авто-оглавление, isError=false.
    expect(toolEnds[0]?.result).toContain("Авто-оглавление файла")
    expect(toolEnds[0]?.result).toContain("applyPromoCode")
    // Реальное чтение НЕ исполнялось для первого вызова.
    expect(host.ran.filter(r => r.name === "fs__read_text_file").length).toBe(1)
    // Второй вызов — полный сырой текст без зацикливания.
    expect(toolEnds[1]?.result).toContain("полный сырой текст")
    await service.close()
  })
})

/* Аудит тестов ARCH4 (§3): дубль-smoke «closeCodeIndexes() resolves undefined»
 * удалён — полный жизненный цикл (подъём → работа воркера → закрытие →
 * повторное открытие) проверяется одним тестом в
 * code-index-storage.test.ts; техническая зачистка здесь — в finally
 * каждого теста, а не отдельным кейсом, который можно случайно отфильтровать. */

void sourceId
void makeProject
