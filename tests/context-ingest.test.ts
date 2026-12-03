/**
 * [unit]/[session] Ингест результатов инструментов (t=0): нормализация и дедуп, эпоха и sourceId, повторные чтения, артефакты и recall, bash-фильтр внешних MCP, codeSymbol-дедуп, архивация первого крупного чтения.
 *
 * ARCH5 §4.2: доменный набор, собранный из хронологических файлов (tz13-*, c22-*,
 * audit-*, defects-*, arch4-*, tz13-methods). Каждый перенесённый блок — в
 * обёртке «из <источник>» со СВОИМИ хелперами и хуками (области не пересекаются).
 */
import { describe, expect, it, afterAll, beforeAll, beforeEach, afterEach } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import path from "node:path"
import os, { tmpdir } from "node:os"
import { ingestToolResult } from "@/lib/mcp-hub/agent/core/tool-result-ingestor"
import { normalizeReadRange, readPaths } from "@/lib/mcp-hub/agent/file-observations"
import { closeCodeIndexes } from "@/lib/mcp-hub/code-index/service"
import type { ChatMessage, ToolCall, ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import { findRecallSource, recallSource } from "@/lib/mcp-hub/agent/context-recall"
import type { HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, getChat, updateProject, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings } from "@/lib/mcp-hub/agent/types"
import { createTestStand } from "./helpers/session-harness"
import { directory, readArchivedContextAsync } from "@/lib/mcp-hub/agent/context-archive"
import { runCommand } from "../lib/mcp-hub/bash-tool"
import { ResultStore } from "../lib/mcp-hub/result-store"
import { browserPanelContext } from "../lib/mcp-hub/agent/browser-panel-context"
import { TEST_SESSION_DEFAULTS, trackSessionService } from "./helpers/session-lifecycle"
import { sourceId } from "@/lib/mcp-hub/agent/summary-selection"
import { collectEvents, fakeHost, mkLease, scriptedClient } from "./helpers/session-fixtures"

describe("из c22-rev2-audit-fixes", () => {
let root = ""

beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "c22r2-")) })
afterAll(async () => { await closeCodeIndexes(); fs.rmSync(root, { recursive: true, force: true }) })

// ARCH5 §4.2: P0-1 Delta-Read (нумерация диапазона/вставки) → tests/delta-read.test.ts;
// видимость удаления — матрица arch-invariants-agent «удаление в конце ВИДИМО».

/* -------------------------------- P2-1/P2-2 ------------------------------ */

describe("P2-1/P2-2: normalizeReadRange и readPaths", () => {
  it("offset — 1-based: {offset:10, limit:5} → срез [9..14) (строки 10..14)", () => {
    expect(normalizeReadRange({ offset: 10, limit: 5 })).toEqual({ start: 9, end: 14 })
    expect(normalizeReadRange({ offset: 1 })).toEqual({ start: 0, end: undefined })
  })

  it("readPaths: инструменты индекса — путь из args.path; удалённый code_bundle не наблюдается (ARCH7 7.1)", () => {
    const legacy = { name: "code_symbol", arguments: { path: "src/only.ts", symbol: "x" } }
    expect(readPaths(legacy)).toEqual(["src/only.ts"])
    expect(readPaths({ name: "code_refs", arguments: { path: " src/r.ts " } })).toEqual(["src/r.ts"])
    expect(readPaths({ name: "code_bundle", arguments: { symbols: [{ path: "src/a.ts", symbol: "foo" }] } })).toEqual([])
  })
})

/* -------------------------------- P2-3 ----------------------------------- */

describe("P2-3: bash-filter на shell-подобных внешних MCP", () => {
  it("ssh__exec_command с info/log-шумом → строки отфильтрованы при рождении (классификатор их не знает)", () => {
    const call: ToolCall = { id: "e1", name: "ssh__exec_command", arguments: { command: "npm run build" } }
    const history: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: "ok", toolCallId: "e1", toolName: "ssh__exec_command" },
      { role: "assistant", content: "go" },
    ]
    // Шум: info/debug-строки (как у реальных сборщиков) + полезный хвост.
    const noisy = [
      ...Array.from({ length: 40 }, (_, i) => `[info] build step ${i} completed successfully with cached artifacts`),
      "[debug] resolved module graph in 123ms",
      ...Array.from({ length: 10 }, (_, i) => `предупреждение сборщика: необычная строка вывода номер ${i} достаточно длинная`),
    ].join("\n")
    const outcome = ingestToolResult({ history, call, content: noisy, isError: false })
    // Все info-строки скрыты единым bash-фильтром (аудит P2-3: раньше
    // shell-подобные внешние MCP не попадали ни в один контур фильтрации).
    expect(outcome.content).not.toContain("[info] build step 5")
    expect(outcome.content).not.toContain("[debug] resolved module graph")
    expect(outcome.content).toContain("предупреждение сборщика: необычная строка вывода номер 3")
    expect(outcome.content).toContain("Хаб скрыл")
  })
})
})

describe("из tz13-c13-audit-fixes", () => {

const read = (id: string, file: string): ToolCall => ({ id, name: "fs__read_text_file", arguments: { path: file } })

// ---------------------------------------------------------------------------
// C12-1: дедуп при рождении считает только ЖИВЫЕ источники
// ---------------------------------------------------------------------------

describe("C12-1: дедуп ingest — живые источники, эпоха, sourceId", () => {
  const content = "export const a = 1\nexport const b = 2\n"

  it("скелетизированное сообщение (economyEmergency) — НЕ живой источник: новое чтение рождается полным", () => {
    const first = read("c1", "/p/a.ts")
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first] },
      // Сообщение сжато эпохальной компакцией в скелет: полный текст модели
      // больше не виден (он только внутри economyOriginals).
      { role: "tool", content: "[recall:xx скелет: 1: export const a…; полный текст — context__recall]", toolCallId: "c1", toolName: "fs__read_text_file", economyEmergency: true, economyOriginals: [{ role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file" }] },
    ]
    const outcome = ingestToolResult({ history, call: read("c2", "/p/a.ts"), content, isError: false })
    // Read-lock закрыт: новое чтение — ПОЛНЫЙ текст, не указатель на скелет.
    expect(outcome.content).not.toContain("файл не менялся")
    expect(outcome.content).not.toContain("recall:")
    expect(outcome.content).toContain("export const a = 1")
    expect(outcome.content).toContain("export const b = 2")
  })

  it("живое (несжатое) сообщение остаётся источником указателя", () => {
    const first = read("c1", "/p/a.ts")
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first] },
      { role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file" },
    ]
    const outcome = ingestToolResult({ history, call: read("c2", "/p/a.ts"), content, isError: false })
    expect(outcome.content).toContain("[файл не менялся с вызова #1")
  })

  it("эпоха: запись между двумя чтениями ослабляет указатель до duplicate", () => {
    const first = read("c1", "/p/a.ts")
    const write: ToolCall = { id: "w1", name: "fs__write_file", arguments: { path: "/p/a.ts", content: "x" } }
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first] },
      { role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file" },
      { role: "assistant", content: "", toolCalls: [write] },
      { role: "tool", content: "записано", toolCallId: "w1", toolName: "fs__write_file" },
    ]
    const outcome = ingestToolResult({ history, call: read("c2", "/p/a.ts"), content, isError: false })
    // Контент совпал (правку откатили), но заявлять «файл не менялся» нельзя.
    expect(outcome.content).toContain("duplicate")
    expect(outcome.content).not.toContain("файл не менялся")
  })

  it("economySource = 16-символьный sourceId сырья: recall находит ПОЛНЫЙ текст через economyOriginals", () => {
    const raw = "\u001b[32mстрока 1\u001b[0m\nстрока 2\n"
    const outcome = ingestToolResult({ history: [], call: read("c2", "/p/big.ts"), content: raw, isError: false })
    // Чистка изменила контент (ANSI снят) → представление получает sourceId.
    expect(outcome.economySource).toHaveLength(16)
    expect(outcome.content).not.toContain("\u001b[")
    // Представление и сырьё находят друг друга: findRecallSource рекурсивно
    // проверяет economyOriginals РАНЬШЕ контейнера — recall возвращает СЫРОЙ
    // полный текст (с ANSI), а не очищенное представление.
    const born: ChatMessage = { role: "tool", content: outcome.content!, toolCallId: "c2", toolName: "fs__read_text_file", economySource: outcome.economySource, economyOriginals: [{ role: "tool", content: raw, toolCallId: "c2", toolName: "fs__read_text_file" }], economyIngested: true }
    const found = findRecallSource([born], outcome.economySource!)
    expect(found?.content).toBe(raw)
  })
})
})

describe("из tz13-c16-audit-fixes", () => {

// ---------------------------------------------------------------------------
// P2-7: ingest t=0 — чистка ошибок и дедуп диапазонных чтений
// ---------------------------------------------------------------------------

describe("c16 · P2-7: ingestToolResult", () => {
  it("ошибки чистятся от ANSI и дублей строк (в c15 уходили сырыми)", () => {
    const outcome = ingestToolResult({
      history: [],
      call: { id: "e1", name: "fsx__run_command", arguments: { command: "pnpm test" } },
      content: "\u001b[31mFAIL\u001b[0m src/app.test.ts\n\u001b[31mFAIL\u001b[0m src/app.test.ts\nподробности падения",
      isError: true,
    })
    expect(outcome.content).not.toContain("\u001b[")
    expect(outcome.economyIngested).toBe(true)
    // дедуп на ошибках по-прежнему НЕ работает (ошибка — не наблюдение)
    expect(outcome.economySource).toBeUndefined()
  })

  it("повторное чтение того же диапазона (в т.ч. через другие имена полей) → recall-указатель", () => {
    const rangeText = "строки одиннадцатая — тридцатая файла a.ts"
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "r1", name: "fs__read_file_range", arguments: { path: "/repo/a.ts", start_line: 11, end_line: 30 } }] },
      { role: "tool", content: rangeText, toolCallId: "r1", toolName: "fs__read_file_range" },
    ]
    // Тот же диапазон, записанный иначе: offset/limit вместо start_line/end_line.
    // Аудит c22 (P2-1): offset теперь 1-based — строки 11..30 = offset 11 + limit 20
    // (normalizeReadRange приводит оба написания к {start:10, end:30}).
    const outcome = ingestToolResult({
      history,
      call: { id: "r2", name: "fs__read_file_range", arguments: { path: "/repo/a.ts", offset: 11, limit: 20 } },
      content: rangeText,
      isError: false,
    })
    expect(outcome.content).toMatch(/диапазон не менялся с вызова #1/)
    expect(outcome.economySource).toBeTruthy()
    expect(outcome.economyIngested).toBe(true)
  })
})
})

describe("из tz13-c21-audit-fixes", () => {

afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------ B2 (P1): ingest до saveArtifact --------------------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[], providerId: string) { return scriptedClient(script, { provider: { id: providerId, model: "m1" }, abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const ASK_TOOL: ToolDef = { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }

function setupSession(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean; economy?: boolean }) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "c21-session-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  if (settings) updateProject(project.id, { settings })
  const chat = createChat(project.id)
  const c = getChat(chat.id)!
  if (opts?.persist) c.persistMode = true
  if (opts?.economy) c.tokenEconomy = true
  persistChatToDisk(c)
  return { project, chat }
}

let leaseSeq = 0

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult>, contextTokens = 100_000) {
  return createTestStand({ client: mkClient(script, `fake-tz13c21auditfixesi-${++leaseSeq}`), host: mkHost(hostResults), listTools: () => [READ_TOOL, ASK_TOOL], lease: (client) => mkLease(client, contextTokens, `prov-tz13c21auditfixesi-${leaseSeq}`) })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 15_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

describe("c21 · B2/P1: конвейер ingest → saveArtifact (дедуп крупных файлов)", () => {
  it("повторное чтение файла >18k токенов рождается указателем, а не полным окном", async () => {
    const { chat } = setupSession(undefined, { economy: true })
    // ~30k токенов: строка ~15 символов × 8000 — заведомо выше arrival-капа 18k.
    const bigText = Array.from({ length: 8000 }, (_, i) => `const value_${i} = ${i}; // строка данных` ).join("\n")
    const bigResult: HostToolResult = { content: [{ type: "text", text: bigText }], isError: false }
    const { svc, client } = mkService(
      [
        { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/proj/big.ts" } }] },
        { toolCalls: [{ id: "r2", name: "fsx__read_file", arguments: { path: "/proj/big.ts" } }] },
        { text: "Готово." },
      ],
      { "fsx__read_file": bigResult },
    )
    appendMessage(chat.id, { role: "user", text: "прочитай файл дважды", at: Date.now() })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id)

    // Запрос после ПЕРВОГО чтения: результат усечён окном с art_-указателем.
    const afterFirst = client.calls[1]
    const firstTool = afterFirst.find((m) => m.role === "tool")
    expect(firstTool).toBeTruthy()
    expect(String(firstTool!.content)).toContain("art_")
    // Запрос после ВТОРОГО чтения: дедуп-указатель (раньше UUID в ключе
    // ломал совпадение и полное окно ехало повторно).
    const afterSecond = client.calls[2]
    const secondTool = afterSecond.filter((m) => m.role === "tool").at(-1)
    expect(String(secondTool!.content)).toContain("не менялся")
    expect(String(secondTool!.content).length).toBeLessThan(500)
  })
})

/* ------------------ B11 (P2): codeSymbol dedup O(N) ---------------------- */

describe("c21 · B11/P2: codeSymbol-дедуп без мёртвого ключа и O(N²)", () => {
  it("покрытое символом чтение находится глубоко в истории; ordinal корректен", () => {
    const history: ChatMessage[] = [{ role: "user", content: "задача" }]
    let coveredIdx = -1
    for (let i = 0; i < 300; i++) {
      if (i === 250) {
        history.push({ role: "tool", content: "живое чтение файла", toolCallId: `t${i}`, economyFileSnapshots: [{ path: "/proj/a.ts", mtime: 1, size: 1, sha256: "s", symbolIds: [{ id: "sym-1", qualifiedName: "widget", bodySha256: "sha-body" }] }] })
        coveredIdx = history.length - 1
      } else {
        history.push({ role: "tool", content: `прочий результат ${i}`, toolCallId: `t${i}` })
      }
    }
    const outcome = ingestToolResult({
      history,
      call: { id: "new", name: "hub__code_symbol", arguments: { path: "/proj/a.ts", symbol: "widget" } },
      content: "тело символа widget",
      isError: false,
      codeSymbolHint: { symbolId: "sym-1", qualifiedName: "widget", bodySha256: "sha-body", startLine: 1, endLine: 5 },
    })
    expect(outcome.economySource).toBeTruthy()
    expect(outcome.content).toContain("не менялся")
    // Ordinal = номер tool-сообщения (1-based) среди всех tool-сообщений.
    const expectedOrdinal = history.slice(0, coveredIdx).filter((m) => m.role === "tool").length + 1
    expect(outcome.content).toContain(`#${expectedOrdinal}`)
  })
})
})

describe("из tz13-c21-rev2-audit-fixes", () => {

afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------------------ харнесс ---------------------------------- */

type Scripted = { text?: string; toolCalls?: ToolCall[] }


function mkClient(script: Scripted[], providerId: string) { return scriptedClient(script, { provider: { id: providerId, model: "m1" }, abortAware: true }) }


function mkHost(toolResults: Record<string, HostToolResult>) { return fakeHost(toolResults) }

const READ_TOOL: ToolDef = { name: "fsx__read_file", description: "читает файл", inputSchema: { type: "object" } }
const ASK_TOOL: ToolDef = { name: "ask_user", description: "вопрос", inputSchema: { type: "object" } }

function setupSession(settings?: Partial<AgentProjectSettings>, opts?: { persist?: boolean; economy?: boolean }) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "c21r2-session-"))
  const project = createProject({ name: "Тест", dir, dirWasPreexisting: false })
  if (settings) updateProject(project.id, { settings })
  const chat = createChat(project.id)
  const c = getChat(chat.id)!
  if (opts?.persist) c.persistMode = true
  if (opts?.economy) c.tokenEconomy = true
  persistChatToDisk(c)
  return { project, chat }
}

let leaseSeq = 0

function mkService(script: Scripted[], hostResults: Record<string, HostToolResult>, contextTokens = 100_000) {
  return createTestStand({ client: mkClient(script, `fake-tz13c21rev2auditfixesi-${++leaseSeq}`), host: mkHost(hostResults), listTools: () => [READ_TOOL, ASK_TOOL], lease: (client) => mkLease(client, contextTokens, `prov-tz13c21rev2auditfixesi-${leaseSeq}`) })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 15_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/* -------- N3 (P2): архивация чистого первого чтения + zeroProbe ---------- */

describe("c21-rev2 · N3/P2: архивация чистого первого крупного чтения", () => {
  it("сырой оригинал (>18k токенов, без дедупа) лежит в архиве под sourceId", async () => {
    const { chat } = setupSession(undefined, { economy: true })
    // ~30k токенов — выше arrival-капа 18k: окно усечено, но НЕ дедуплицировано
    // (первое чтение): economySource нет, artifactId есть.
    const bigText = Array.from({ length: 8000 }, (_, i) => `const value_${i} = ${i}; // строка данных`).join("\n")
    const { svc } = mkService(
      [
        { toolCalls: [{ id: "r1", name: "fsx__read_file", arguments: { path: "/proj/big.ts" } }] },
        { text: "Готово: файл прочитан, структура описана выше." },
      ],
      { "fsx__read_file": { content: [{ type: "text", text: bigText }], isError: false } },
    )
    appendMessage(chat.id, { role: "user", text: "прочитай файл", at: Date.now() })
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 30_000)

    // Архив: полный оригинал доступен под sourceId — recall переживёт
    // восстановление из снимка, где economyOriginals стрипается.
    const dir = directory(chat.id)
    expect(fs.existsSync(dir)).toBe(true)
    const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "view.json")
    expect(names.length).toBeGreaterThanOrEqual(1)
    let found = false
    for (const name of names) {
      const archived = await readArchivedContextAsync(chat.id, name.replace(/\.json$/, ""))
      if (archived && String(archived.content) === bigText) {
        found = true
        break
      }
    }
    expect(found).toBe(true)
  })
})
})

describe("из tz13-c6-recall-bash", () => {

const withEnv = (name: string, value: string | undefined) => {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous }
}

let tmpDir: string
let prevEnv: string | undefined

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-c6-recall-"))
  prevEnv = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = tmpDir
})

afterEach(() => {
  if (prevEnv === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = prevEnv
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

/** Читатель артефактов по образцу DelegateHost.readArtifact (менеджер): чанки ResultStore. */
function storeReader(store: ResultStore, chatId: string) {
  return (id: string): string | null => {
    let text = ""
    let offset: number | null = 0
    while (offset !== null) {
      const chunk = store.read(id, offset, undefined, chatId)
      if (!chunk) return text || null
      text += chunk.text
      offset = chunk.nextOffset
    }
    return text
  }
}

describe("живой run_command в контексте агентского чата (ТЗ-3 B1)", () => {
  it("вывод 80 000 символов: дайджест с context__recall, полный вывод читается по 8-hex id", async () => {
    const store = new ResultStore()
    const CHAT = "chat_1"
    // 80 000 символов уникального вывода; FAIL-маркер в середине.
    const script = "const out=[];for(let i=1;i<=2000;i++){out.push(i===1200?'line 1200 FAIL marker alpha':'padding line '+i+' '+'x'.repeat(30))}process.stdout.write(out.join('\\n'))"
    const command = `node -e ${JSON.stringify(script)}`
    const restore = withEnv("MCP_HUB_EXPERIMENT", "bash-filter")
    let digest: string
    try {
      digest = await browserPanelContext.run({ chatId: CHAT }, () =>
        runCommand({ command }, {
          allowedDirectories: [], dirsEnforced: false, recallMode: "agent",
          filterStore: full => store.store("hub__run_command", full, CHAT),
        }))
    } finally { restore() }
    expect(digest).toContain('recall {id:"') // ARCH7 7.6: единый recall
    expect(digest).not.toContain("read_result")
    expect(digest.length).toBeLessThan(80_000 / 2)
    const id = digest.match(/recall \{id:"([0-9a-f]{8})"/)?.[1]
    expect(id).toBeTruthy()
    const read = storeReader(store, CHAT)

    // Ход 4 из ТЗ: начало, хвост, выборка строк, поиск по подстроке.
    const head = recallSource([], { id, offset: 0 }, read, 1_000_000, 60_000)
    expect(head).toContain("padding line 1")
    const tail = recallSource([], { id, offset: 75_000 }, read, 1_000_000, 60_000)
    expect(tail).toContain("символы 75000")
    const lines = recallSource([], { id, unit: "lines", offset: 1200, limit: 20 }, read, 1_000_000, 60_000)
    expect(lines).toContain("line 1200 FAIL marker alpha")
    const pattern = recallSource([], { id, pattern: "FAIL", offset: 0 }, read, 1_000_000, 60_000)
    expect(pattern).toContain("FAIL marker alpha")

    // Несуществующий id и чужой chatId отклоняются (изоляция чатов ResultStore).
    expect(() => recallSource([], { id: "deadbeef" }, read, 1_000_000, 60_000)).toThrow(/Источник недоступен/)
    const foreign = storeReader(store, "chat_other")
    expect(() => recallSource([], { id: id! }, foreign, 1_000_000, 60_000)).toThrow(/Источник недоступен/)
  })

  it("вывод 250 000 символов: середина (100 000..110 000), которой не было в окне, читается целиком", async () => {
    const store = new ResultStore()
    const CHAT = "chat_big"
    // Маркер собирается в рантайме — literal не попадает ни в командную строку (видна в дайджесте), ни в окно.
    const script = "const m=['MIDDLE-','UNIQUE-MARKER-9f1e2d3c'].join('');const out=[];for(let i=1;i<=4000;i++){out.push(i===1000?m:'line '+i+' '+'y'.repeat(50))}process.stdout.write(out.join('\\n'))"
    const command = `node -e ${JSON.stringify(script)}`
    const restore = withEnv("MCP_HUB_EXPERIMENT", "bash-filter")
    let digest: string
    try {
      digest = await browserPanelContext.run({ chatId: CHAT }, () =>
        runCommand({ command }, {
          allowedDirectories: [], dirsEnforced: false, recallMode: "agent",
          filterStore: full => store.store("hub__run_command", full, CHAT),
        }))
    } finally { restore() }
    // Кольцевое окно 50k+150k — середина не попадает в окно, но полный вывод (250k) сохранён.
    expect(digest).not.toContain("MIDDLE-UNIQUE-MARKER-9f1e2d3c")
    const id = digest.match(/recall \{id:"([0-9a-f]{8})"/)?.[1]
    expect(id).toBeTruthy()
    const read = storeReader(store, CHAT)
    const middle = recallSource([], { id, offset: 100_000 }, read, 1_000_000, 120_000)
    expect(middle).toContain("символы 100000")
    const all = read(id!)
    expect(all).toContain("MIDDLE-UNIQUE-MARKER-9f1e2d3c")
  })
})

describe("полный обработчик context__recall в AgentSessionService (ТЗ-3 B1)", () => {
  it("агент вызывает context__recall с 8-hex id — ход завершается успехом, результат в ленте", async () => {
    const store = new ResultStore()
    const CHAT = "chat_svc"
    const marker = "SVC-MARKER-4b5c6d7e"
    const script = `const out=[];for(let i=1;i<=1500;i++){out.push(i===900?'${marker}':'строка '+i+' '+'z'.repeat(30))}process.stdout.write(out.join('\\n'))`
    const command = `node -e ${JSON.stringify(script)}`
    const restore = withEnv("MCP_HUB_EXPERIMENT", "bash-filter")
    let digest: string
    try {
      digest = await browserPanelContext.run({ chatId: CHAT }, () =>
        runCommand({ command }, {
          allowedDirectories: [], dirsEnforced: false, recallMode: "agent",
          filterStore: full => store.store("hub__run_command", full, CHAT),
        }))
    } finally { restore() }
    const id = digest.match(/recall \{id:"([0-9a-f]{8})"/)?.[1]
    expect(id).toBeTruthy()

    const { AgentSessionService } = await import("@/lib/mcp-hub/agent/session")
    const { createProject, createChat, appendMessage } = await import("@/lib/mcp-hub/agent/store")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c6-recall-svc-"))
    const project = createProject({ name: "recall", dir, dirWasPreexisting: false })
    const chat = createChat(project.id)
    appendMessage(chat.id, { role: "user", text: "восстанови вывод", at: Date.now() })

    const completions = [
      { text: "", toolCalls: [{ id: "r1", name: "context__recall", arguments: { id, offset: 60_000 } }] },
      { text: `вот маркер: ${marker}` },
    ]
    let step = 0
    const client = {
      provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete() {
        const current = completions[Math.min(step++, completions.length - 1)]
        return { text: current.text, toolCalls: current.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 }, finishReason: "stop", timing: { ttftMs: 5, genMs: 10 } } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      },
      async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never },
    }
    const lease: EndpointLease = {
      client, providerId: "p", model: "m", keyId: "k", contextTokens: 100_000, maxOutputTokens: 4_000, requestTimeoutMs: 60_000,
      noteStart: () => {}, success: () => {}, failure: () => {},
    }
    const host = {
      async runTool() { return { content: [], isError: false } },
      resolveToolDefs: () => [], isScreenshotTool: () => false,
      storeArtifact: () => "art_1",
      // Как у менеджера: артефакт читается в контексте ТОГО ЖЕ чата, под которым записан.
      readArtifact: (artifactId: string) => storeReader(store, CHAT)(artifactId),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const svc = trackSessionService(new AgentSessionService({ host: host /* contract-cast: частичное поле «host» стенда: сценарий читает лишь его часть */ as never, listTools: () => [], acquire: () => lease /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never }, TEST_SESSION_DEFAULTS))
    // startTurn синхронно создаёт run (иначе subscribe вернул бы null),
    // цикл стартует микрозадачей — подписка успевает до первого события.
    const events: AgentEvent[] = []
    svc.startTurn(chat.id)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 10_000)
      const unsub = svc.subscribe(chat.id, ev => {
        events.push(ev)
        if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) }
      })
      if (!unsub) { clearTimeout(timer); reject(new Error("subscribe вернул null — run не создан")) }
    })
    const recallEnd = events.find(ev => ev.type === "tool-end" && ev.name === "context__recall") as Extract<AgentEvent, { type: "tool-end" }> | undefined
    expect(recallEnd).toBeTruthy()
    expect(recallEnd!.ok).toBe(true)
    expect(String(recallEnd!.result)).toContain("Исторический источник")
    expect(String(recallEnd!.result)).not.toContain("Источник недоступен")
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
})

describe("из tz13-c9-ingest-epoch", () => {

const read = (id: string, file: string): ToolCall => ({ id, name: "fs__read_text_file", arguments: { path: file } })

describe("Ingest (t=0): нормализация при рождении", () => {
  it("чистит ANSI/шум в момент рождения и помечает сообщение ingested", () => {
    const outcome = ingestToolResult({ history: [], call: read("c1", "/p/a.ts"), content: "\u001b[32mok\u001b[0m\nline2", isError: false })
    expect(outcome.content).not.toContain("\u001b[")
    expect(outcome.content).toContain("ok")
    expect(outcome.economyIngested).toBe(true)
  })

  it("повторное чтение неизменившегося файла рождается указателем на раннее сообщение", () => {
    const content = "export const a = 1\nexport const b = 2\n"
    const first = read("c1", "/p/a.ts")
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first] },
      { role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file", economyAt: 1 },
    ]
    const outcome = ingestToolResult({ history, call: read("c2", "/p/a.ts"), content, isError: false })
    expect(outcome.content).toContain("[файл не менялся с вызова #1")
    expect(outcome.content).toContain(`recall:${sourceId(history[1])}`)
    expect(outcome.economySource).toBeTruthy()
    // ТЗ-5 (c13, C12-1): economySource = 16-символьный sourceId сырого
    // сообщения — общий идентификатор с оригиналом. findRecallSource
    // рекурсивно заглядывает в economyOriginals РАНЬШЕ проверки контейнера,
    // поэтому recall по нему возвращает ПОЛНЫЙ текст, а не указатель/кап.
    expect(outcome.economySource).toBe(sourceId({ role: "tool", content, toolCallId: "c2" } as ChatMessage))
    expect(outcome.economySource).toHaveLength(16)
  })

  it("после REPEAT_READ_LIMIT повторов к указателю добавляется предупреждение", () => {
    const content = "x\ny\n"
    const first = read("c1", "/p/a.ts")
    const original: ChatMessage = { role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file", economyAt: 1 }
    const pointer = (n: string): ChatMessage => ({ role: "tool", content: `[файл не менялся с вызова #1; содержимое — recall:${sourceId(original)}]`, toolCallId: n, toolName: "fs__read_text_file", economyAt: 2 })
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first, read("c2", "/p/a.ts"), read("c3", "/p/a.ts")] },
      original, pointer("c2"), pointer("c3"),
    ]
    const outcome = ingestToolResult({ history, call: read("c4", "/p/a.ts"), content, isError: false })
    expect(outcome.content).toContain("[файл не менялся")
    expect(outcome.content).toContain("смени подход")
    // ТЗ-АРХ-1 (§3.5.10): Hermes Anti-Reread Guard — жёсткий отказ на 3-й
    // полный повтор чтения неизменного файла (проводится контурами как
    // isError в loopGuard и записи хода), а не только мягкая заметка.
    expect(outcome.hardRefusal).toBe(true)
  })

  it("ТЗ-АРХ-1 (§3.5.10): до лимита повторов hardRefusal не выставляется", () => {
    const content = "a\nb\n"
    const first = read("c1", "/p/b.ts")
    const original: ChatMessage = { role: "tool", content, toolCallId: "c1", toolName: "fs__read_text_file", economyAt: 1 }
    const history: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [first, read("c2", "/p/b.ts")] },
      original,
      { role: "tool", content: `[файл не менялся с вызова #1; содержимое — recall:${sourceId(original)}]`, toolCallId: "c2", toolName: "fs__read_text_file", economyAt: 2 },
    ]
    const outcome = ingestToolResult({ history, call: read("c3", "/p/b.ts"), content, isError: false })
    expect(outcome.hardRefusal).toBeUndefined()
    expect(outcome.content).toContain("[файл не менялся")
  })

  it("результат recall и правки не нормализуются", () => {
    const recall = ingestToolResult({ history: [], call: { id: "r", name: "context__recall", arguments: { id: "aabbccdd" } }, content: "восстановленный текст", isError: false })
    expect(recall.economyIngested).toBeUndefined()
    expect(recall.content).toBe("восстановленный текст")
    const write = ingestToolResult({ history: [], call: { id: "w", name: "fs__write_file", arguments: { path: "/p/a.ts", content: "x" } }, content: "записано", isError: false })
    expect(write.economyIngested).toBeUndefined()
  })

  // ARCH5 §4.1: идемпотентность миграции → tests/context-archive-migration.test.ts

})
})
