/**
 * [unit] Сжатие контекста: запись, гистерезис, хвост и пользовательские сообщения, аварийный бюджет, формат сводки, серверное сжатие, холодный кэш.
 *
 * ARCH5 §4.2: тематический доменный набор вместо однотестовых микро-файлов
 * (каждый исходный файл — свой describe: хелперы и хуки остаются в своей области).
 */
import { describe, expect, it, vi, afterEach, afterAll } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import os, { tmpdir } from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { compactWriteArguments } from "@/lib/mcp-hub/agent/context-result"
import { compactPhysically, fileSkeleton } from "@/lib/mcp-hub/agent/physical-compaction"
import { estimatedMessageTokens, ContextBudget, inferQualityCeiling, type BudgetSnapshot } from "@/lib/mcp-hub/agent/context-budget"
import { type ChatMessage, type WorkerCompletion, type WorkerLLMClient, type ToolDef, createWorkerClient, type ToolCall, ProviderError } from "@/lib/mcp-hub/delegate/llm-client"
import { protectedContext } from "@/lib/mcp-hub/agent/protected-context"
import { canEmergencyCompact } from "@/lib/mcp-hub/agent/emergency-compaction"
import { ContextPolicy, compactionPaysOff, dynamicStalePayoff, DEFAULT_STALE_ECONOMICS, type StaleEconomics, type ContextPolicyResult } from "@/lib/mcp-hub/agent/context-policy"
import { parseHistorySummary, summaryRequest, generateHistorySummary } from "@/lib/mcp-hub/history-summary"
import { serverCompaction, serverCompactionRange } from "@/lib/mcp-hub/agent/server-compaction"
import { prepareCapabilityBody } from "@/lib/mcp-hub/delegate/capabilities/runtime"
import { validateProvider } from "@/lib/mcp-hub/delegate/providers-config"
import { resolveTokenEconomy, type TokenEconomySettings } from "../lib/mcp-hub/agent/token-economy-settings"
import { protocolHistory } from "@/lib/mcp-hub/agent/protocol-history"
import { sourceId, summaryEligible, replaceGroup } from "@/lib/mcp-hub/agent/summary-selection"
import { refreshFileObservations, staleFileReads } from "@/lib/mcp-hub/agent/file-observations"
import { workerWindow } from "@/lib/mcp-hub/agent/core/context-engine-worker"
import { createNote, noteRecordToolCall, mergeNoteFromLlm } from "@/lib/mcp-hub/agent/core/task-state-note"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import { estimateJsonTokens, estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import { AgentSessionService, type AgentEvent, type EndpointLease } from "@/lib/mcp-hub/agent/session"
import { createProject, createChat, appendMessage, getChat, updateProject, persistChatToDisk } from "@/lib/mcp-hub/agent/store"
import type { AgentProjectSettings, AgentChat } from "@/lib/mcp-hub/agent/types"
import { closeCodeIndexes } from "@/lib/mcp-hub/code-index/service"
import { previewEconomy, type EconomyOptions } from "@/lib/mcp-hub/agent/token-economy"
import { readEconomyMetrics, saveManualCompaction } from "@/lib/mcp-hub/agent/token-economy-store"
import { createTestSessionService, createTestStand } from "./helpers/session-harness"
import { saveContextViewAsync, restoreContextViewAsync, directory as contextDirectory } from "@/lib/mcp-hub/agent/context-archive"
import { applyManualCompaction, compactionScope } from "@/lib/mcp-hub/agent/manual-compaction"
import { collectEvents, fakeHost, mkLease, scriptedClient } from "./helpers/session-fixtures"
import { createTestChat } from "./helpers/session-project"

describe("write-compaction", () => {
it('replaces both old and new strings with change metadata and a bounded diff',()=>{
  const call=compactWriteArguments({id:'write',name:'edit_file',arguments:{path:'a.ts',old_string:'old\nline',new_string:'new\nline\nextra'}},'- old\n+ new\n'.repeat(30))
  expect(call.arguments).toMatchObject({path:'a.ts',change:'+30/−30',recall:'write'})
  expect(call.arguments).not.toHaveProperty('old_string');expect(call.arguments).not.toHaveProperty('new_string')
  expect(String(call.arguments.diff).split('\n').length).toBeLessThanOrEqual(40)
})
})

describe("hysteresis", () => {
it('continues compaction below physical fit until reaching R',()=>{
  const messages:ChatMessage[]=[{role:'system',content:'system'},{role:'user',content:'goal'},...Array.from({length:20},(_,i)=>[{role:'assistant' as const,content:'',toolCalls:[{id:`i${i}`,name:'search',arguments:{query:`q${i}`}}]},{role:'tool' as const,toolCallId:`i${i}`,toolName:'search',content:'result data\n'.repeat(800)}]).flat()]
  const count=(value:ChatMessage[])=>value.reduce((sum,message)=>sum+estimatedMessageTokens(message),0)
  const before=count(messages),result=compactPhysically(messages,{limit:before+1000,target:15000})
  expect(result.after).toBeLessThanOrEqual(15000);expect(result.stages.length).toBeGreaterThan(0)
})
})

describe("tail-and-user-messages", () => {
it('keeps user constraints and at least three latest complete tool batches',()=>{
  const messages:ChatMessage[]=[{role:'system',content:'system'},{role:'user',content:'Do not remove tests'},...Array.from({length:8},(_,i)=>[{role:'assistant' as const,content:'',toolCalls:[{id:`c${i}`,name:'read_file',arguments:{path:`${i}.ts`}}]},{role:'tool' as const,toolCallId:`c${i}`,content:'line\n'.repeat(3000)}]).flat()]
  const indices=protectedContext(messages,40000)
  expect(indices.has(1)).toBe(true)
  for(let i=messages.length-6;i<messages.length;i++)expect(indices.has(i)).toBe(true)
  expect(indices.has(2)).toBe(false)
})
})

describe("emergency-budget", () => {
it('uses the learned physical input budget and never retries more than twice',()=>{
  const b=new ContextBudget({maxContextTokens:200000,maxOutputTokens:32000,vision:'none',toolCalling:'native'})
  b.learnWindow(128000)
  const p=ContextPolicy(b.snapshot(130000),{},'quality')
  expect(p.L).toBeLessThan(128000-16000);expect(p.R).toBeLessThan(p.L)
  expect(canEmergencyCompact({count:0,tokensAfter:0},130000,p.R)).toBe(true)
  expect(canEmergencyCompact({count:2,tokensAfter:1},130000,p.R)).toBe(false)
})
})

describe("summary-text-format", () => {
const text='<summary>\n1. Исходный запрос\nСохранить ограничения пользователя\n7. Текущая работа\nИсправлена ошибка TypeError\n8. Следующий шаг\nПроверить тесты\n</summary>'
it('requires sections 1, 7 and 8 but not src annotations',()=>{expect(parseHistorySummary(text,[]).content).toContain('TypeError');expect(()=>parseHistorySummary(text.replace('8.','9.'),[])).toThrow()})
it('sends text instead of JSON-escaped transcripts',()=>{expect(summaryRequest([{role:'user',content:'line1\nline2'}])[1].content).toContain('line1\nline2');expect(summaryRequest([{role:'user',content:'goal'}])[1].content).toContain('### [msg:')})
it('allows three attempts before structural fallback',async()=>{
  let requests=0
  const messages:ChatMessage[]=[{role:'user',content:'Preserve my constraints'},{role:'assistant',content:'repeated work\n'.repeat(1000)}]
  const result=await generateHistorySummary({messages,contextTokens:200000,allowStructuralFallback:true,modelOutputLimit:16000,signal:new AbortController().signal,generate:async()=>{requests++;return {completion:{text:'invalid',toolCalls:[],finishReason:'stop',usage:{inputTokens:500,outputTokens:10},timing:{ttftMs:null,genMs:null}} as WorkerCompletion}}})
  expect(requests).toBe(3);expect(result.summary.content).toContain('Preserve my constraints')
})
})

describe("server-compaction-range", () => {
it('recompacts a previous pinned summary and preserves a complete recent tool batch',async()=>{
  const messages:ChatMessage[]=[{role:'system',content:'fixed'},{role:'assistant',content:'old summary '.repeat(3000),economySummary:'previous',economyPinned:true},{role:'assistant',content:'old work '.repeat(3000)},{role:'user',content:'current'},{role:'assistant',content:'',toolCalls:[{id:'call',name:'read_file',arguments:{path:'a.ts'}}]},{role:'tool',toolCallId:'call',content:'tail'}]
  expect(serverCompactionRange(messages)).toEqual({start:1,end:3})
  const compact=vi.fn(async()=>({text:'',toolCalls:[],reasoningState:{anthropicCompaction:[{type:'compaction',content:'summary',signature:'KEEP'}]},usage:{inputTokens:100,outputTokens:20},finishReason:'compaction',timing:{ttftMs:null,genMs:null}}))
  const client={provider:{capabilities:{serverCompaction:'anthropic-on-demand'}},compact} as unknown /* contract-cast: частичный стенд «client»: заполнены только поля, нужные сценарию */ as WorkerLLMClient
  const result=await serverCompaction({client,budget:new ContextBudget({maxContextTokens:200000,maxOutputTokens:16000,vision:'none',toolCalling:'native'}),messages,tools:[],signal:new AbortController().signal})
  expect(result?.filter(message=>message.reasoningState?.anthropicCompaction?.length)).toHaveLength(1)
  expect(result?.find(message=>message.role!=='system')?.reasoningState?.anthropicCompaction?.[0]).toMatchObject({signature:'KEEP'})
  expect(result?.slice(-3)).toEqual(messages.slice(-3))
  expect(compact.mock.calls[0]).toBeDefined()
})
})

describe("openai-compaction-slice", () => {
it('slices before compaction and appends state last even without inline support',()=>{
  const provider=validateProvider({id:'openai-slice-test',protocol:'openai',model:'test',baseUrl:'https://proxy.invalid',capabilities:{maxContextTokens:200000,maxOutputTokens:16000,modelsDev:'off'}})!
  const body:Record<string,unknown>={input:[{role:'user',content:'discarded'},{type:'compaction',encrypted_content:'opaque'},{role:'user',content:'new'}]}
  prepareCapabilityBody(body,provider,{messages:[],ephemeralState:'<state>current</state>'})
  expect((body.input as Array<{type?:string}>)[0].type).toBe('compaction')
  expect(JSON.stringify((body.input as unknown[]).at(-1))).toContain('current')
  const messages:ChatMessage[]=[{role:'user',content:'old'.repeat(10000),economyServerCompacted:true},{role:'assistant',content:'',reasoningState:{responsesReasoning:[{type:'compaction',encrypted_content:'opaque'}]}},{role:'user',content:'next'}]
  const b=new ContextBudget(provider.capabilities)
  expect(b.estimate(messages)).toBe(b.estimate(messages.slice(1)))
  expect(compactPhysically(messages,{limit:1}).messages[0]).toBe(messages[0])
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {

describe("P2-01: compactionEngine — однозначные значения, миграция не теряет выбор", () => {
  it("явный 'auto' резолвится в 'provider' (фактическое поведение), а не молча в 'local'", () => {
    // Отрицательный контроль: раньше raw.compactionEngine==='auto' игнорировался
    // строкой `=== 'provider' || === 'local'` → резолвился в дефолт 'local'.
    const resolved = resolveTokenEconomy({ revision: 4, compactionEngine: "auto", rules: true, summary: false, defaultEnabled: false, deduplicate: true, collapseErrors: false, shortenResults: false, keepExchanges: 0, resultTokens: 0, minGainPercent: 0, triggerPercent: 100, targetPercent: 100, minSourceTokens: 0, maxRequests: Infinity, timeoutSeconds: 60, cache: true })
    expect(resolved.compactionEngine).toBe("provider")
  })

  it("явные 'provider' и 'local' сохраняются как есть; без выбора — дефолт 'local'", () => {
    expect(resolveTokenEconomy({ revision: 4, compactionEngine: "local" }).compactionEngine).toBe("local")
    expect(resolveTokenEconomy({ revision: 4, compactionEngine: "provider" }).compactionEngine).toBe("provider")
    expect(resolveTokenEconomy({ revision: 4 }).compactionEngine).toBe("local")
  })
})
})

describe("из audit-c22-compaction", () => {

/* ------------------------------- B-01 ----------------------------------- */

describe("B-01: compactPhysically не блокирует фазу-1 на t=0 ingest", () => {
  // Редкие структурные строки (шапка) + тело-«мясо»: скелет ≤ 15% токенов.
  const bigTs = [
    ...Array.from({ length: 10 }, (_, i) => `export const api${i} = makeApi(${i});`),
    ...Array.from({ length: 300 }, (_, i) => `  doWork(computeValue(${i}), ${"x".repeat(30)}); // строка данных`),
  ].join("\n")
  const rawOriginal: ChatMessage = { role: "tool", content: bigTs, toolCallId: "c1", toolName: "fs__read_file" }
  const ingested: ChatMessage = {
    role: "tool", content: bigTs.slice(0, 6000), toolCallId: "c1", toolName: "fs__read_file",
    economyIngested: true, economyOriginals: [rawOriginal],
  }
  const call: ChatMessage = { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fs__read_file", arguments: { path: "/a.ts" } }] }
  // Хвост-охрана: последние 3 батча с tool-результатами НЕ сжимаются — целевое
  // (c1) должно быть СТАРШЕ трёх последующих батчей, чтобы быть сжимаемым.
  const history = (): ChatMessage[] => [
    { role: "user", content: "task" },
    call,
    ingested,
    { role: "assistant", content: "продолжаю" },
    ...[2, 3, 4].flatMap(n => [
      { role: "assistant", content: "", toolCalls: [{ id: `p${n}`, name: "fs__list_directory", arguments: { path: "/" } }] } as ChatMessage,
      { role: "tool", content: "ok", toolCallId: `p${n}`, toolName: "fs__list_directory" } as ChatMessage,
      { role: "assistant", content: "шаг" } as ChatMessage,
    ]),
  ]

  it("t=0-усечённое чтение сжимается стадией skeletons со скелетом", () => {
    const result = compactPhysically(history(), { replaceStale: true, limit: 10, target: 10 })
    expect(result.stages).toContain("skeletons")
    const replaced = result.messages.find(m => m.role === "tool")!
    expect(replaced.economyEmergency).toBe(true)
    // СЫРОЙ оригинал сохранён (не перезаписан усеченным окном).
    expect(replaced.economyOriginals?.[0]).toBe(rawOriginal)
  })

  it("повторная компакция economyEmergency-сообщения не переписывает его", () => {
    const once = compactPhysically(history(), { replaceStale: true, limit: 10, target: 10 })
    const skeleton = once.messages.find(m => m.role === "tool")!
    const twice = compactPhysically(once.messages, { replaceStale: true, limit: 10, target: 10 })
    const after = twice.messages.find(m => m.role === "tool")!
    expect(after.content).toBe(skeleton.content)
    expect(twice.stages).not.toContain("observations")
  })

  it("archive callback получает СЫРОЙ оригинал, а не усеченное окно", () => {
    const archived: ChatMessage[] = []
    compactPhysically(history(), { replaceStale: true, limit: 10, target: 10, archive: message => archived.push(message) })
    expect(archived.length).toBeGreaterThan(0)
    // В материал архива попадает полный текст из economyOriginals[0].
    expect(archived.some(message => message.content === bigTs)).toBe(true)
  })

  it("вывод run_command воркера (economyOriginals безусловно) попадает в стадию commands", () => {
    const cmdOut = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")
    const raw: ChatMessage = { role: "tool", content: cmdOut, toolCallId: "c9", toolName: "hub__run_command" }
    const workerStyle: ChatMessage = { role: "tool", content: cmdOut, toolCallId: "c9", toolName: "hub__run_command", economyOriginals: [raw] }
    const assistant: ChatMessage = { role: "assistant", content: "", toolCalls: [{ id: "c9", name: "hub__run_command", arguments: { command: "npm test" } }] }
    const tail = [2, 3, 4].flatMap(n => [
      { role: "assistant", content: "", toolCalls: [{ id: `q${n}`, name: "fs__list_directory", arguments: { path: "/" } }] } as ChatMessage,
      { role: "tool", content: "ok", toolCallId: `q${n}`, toolName: "fs__list_directory" } as ChatMessage,
      { role: "assistant", content: "шаг" } as ChatMessage,
    ])
    const result = compactPhysically([{ role: "user", content: "task" }, assistant, workerStyle, ...tail], { replaceStale: true, limit: 10, target: 10 })
    expect(result.stages).toContain("commands")
  })
})

/* ------------------------------- B-03 ----------------------------------- */

describe("B-03 (ТЗ-АРХ-1): холодный кэш/stale-masking ниже порога T", () => {
  const mkMessages = (): ChatMessage[] => [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
  ]
  const tokens = (messages: ChatMessage[]) => messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 4), 0)

  it("stale-masking (replaceStale) выполняется и при высоком лимите — ниже порога T", () => {
    // ТЗ-АРХ-1 (Этап 6.1): обёртка stableEconomyView удалена; инвариант B-03
    // «cold-cache/stale-masking ниже T» переносится на сам компактатор —
    // replaceStale маскирует устаревшие чтения даже когда контекст помещается
    // (fits=true), т.е. ниже порога T. Чтение устарело поздней правкой того
    // же пути (laterWrites-ветка staleFileReads).
    const readTool: ChatMessage = { role: "assistant", content: "", toolCalls: [{ id: "r", name: "fsx__read_file", arguments: { path: "/a.ts" } }] }
    const observation: ChatMessage = { role: "tool", content: "old bytes ".repeat(100), toolCallId: "r", toolName: "fsx__read_file" }
    const messages: ChatMessage[] = [
      { role: "user", content: "old" },
      readTool,
      observation,
      { role: "assistant", content: "", toolCalls: [{ id: "w", name: "fsx__write_file", arguments: { path: "/a.ts", content: "new" } }] },
      { role: "tool", content: "written", toolCallId: "w", toolName: "fsx__write_file" },
      { role: "user", content: "recent" },
      { role: "user", content: "current" },
    ]
    const result = compactPhysically(messages, {
      replaceStale: true, limit: 1_000_000, target: 900_000,
      count: ms => ms.reduce((n, m) => n + m.content.length, 0),
      messageCount: m => m.content.length,
    })
    expect(result.stages).toContain("stale-reads")
    expect(String(result.messages[2].content)).toContain("stale path=/a.ts")
  })

  it("ниже порога без устаревших чтений reduce не меняет ни байта", () => {
    const messages = mkMessages()
    const result = compactPhysically(messages, { limit: 100_000, target: 90_000 })
    expect(JSON.stringify(result.messages)).toBe(JSON.stringify(messages))
    expect(tokens(result.messages)).toBe(tokens(messages))
  })

  it("компактор идемпотентен: повторный прогон результата — те же байты", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "task" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "fs__read_file", arguments: { path: "/f.ts" } }] },
      { role: "tool", content: "x".repeat(5000), toolCallId: "a", toolName: "fs__read_file" },
      { role: "assistant", content: "done" },
    ]
    const once = compactPhysically(messages, { limit: 500, target: 400 })
    const twice = compactPhysically(once.messages, { limit: 500, target: 400 })
    expect(JSON.stringify(twice.messages)).toBe(JSON.stringify(once.messages))
  })
})
})

describe("из tz13-c13-audit-fixes", () => {

// ---------------------------------------------------------------------------
// C12-2: protocolHistory сохраняет t=0-представления (кэш между ходами)
// ---------------------------------------------------------------------------

describe("C12-2: protocolHistory не разворачивает economyIngested", () => {
  it("ingested-сообщение проходит как есть (чистый контент, флаг сохранён)", () => {
    const raw: ChatMessage = { role: "tool", content: "сырой с ANSI \u001b[32mшумом\u001b[0m и мусором", toolCallId: "t1", toolName: "fs__read_text_file" }
    const ingested: ChatMessage = { ...raw, content: "сырой с шумом и мусором", economySource: "aabbccddeeff0011", economyOriginals: [raw], economyIngested: true }
    // Протокольная история — то, что ПОСЛЕ запроса пользователя: без role:"user".
    const result = protocolHistory([
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: { path: "/a" } }] },
      ingested,
      { role: "assistant", content: "готово" },
    ])
    expect(result).toBeTruthy()
    const toolMessage = result!.find(m => m.role === "tool")
    expect(toolMessage?.content).toBe("сырой с шумом и мусором")
    expect(toolMessage?.economyIngested).toBe(true)
    expect(toolMessage?.economyOriginals).toBeUndefined()
    // Анти-пример аудита: пользовательское role:"user" без toolName всё ещё
    // обнуляет протокол — служебные заметки в history не легитимны (C12-4).
    expect(protocolHistory([ingested, { role: "user", content: "служебная заметка" }])).toBeUndefined()
  })

  it("не-ingested представления (view.json/ретро) разворачиваются как раньше", () => {
    const raw: ChatMessage = { role: "tool", content: "полный текст", toolCallId: "t1", toolName: "fs__read_text_file" }
    const replaced: ChatMessage = { ...raw, content: "[recall:abc 5L]", economyOriginals: [raw] }
    const result = protocolHistory([
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: {} }] },
      replaced,
    ])
    expect(result!.find(m => m.role === "tool")?.content).toBe("полный текст")
  })
})

// ---------------------------------------------------------------------------
// C12-5 + Новация 1: суффикс-окупаемость маскирования
// ---------------------------------------------------------------------------

describe("C12-5/Н1: Suffix-Cost Tail-First Masking", () => {
  const basePolicy = { L: 200_000, T: 100_000, R: 40_000, B: 50_000, H: 20_000, C: 8_000, S: 8_000, tailBudget: 10_000, owner: "local", coldCache: false, staleMasking: true, shouldCompact: true, constrained: false, reason: "stale-masking" } as Parameters<typeof compactionPaysOff>[0]

  it("ловушка c12: мелкая экономия при огромном суффиксе ОТКЛОНЯЕТСЯ", () => {
    // Убрали 150 токенов в начале 80k-префикса: перезапись суффикса 78k.
    expect(compactionPaysOff(basePolicy, 80_000, 79_850, 78_000)).toBe(false)
  })

  it("хвостовой срез (суффикс мал) принимается", () => {
    // Убрали 12k токенов, суффикс после первого изменённого — 2k.
    expect(compactionPaysOff(basePolicy, 80_000, 68_000, 2_000)).toBe(true)
  })

  it("граница: 0.1×K×убранное = 0.9×суффикса (K=3)", () => {
    // убранное 6000, суффикс 2000: 0.3×6000=1800 ≥ 0.9×2000=1800 → да
    expect(compactionPaysOff(basePolicy, 80_000, 74_000, 2_000)).toBe(true)
    // убранное 5999, суффикс 2000: 1799.7 < 1800 → нет
    expect(compactionPaysOff(basePolicy, 80_000, 74_001, 2_000)).toBe(false)
  })

  it("прочие причины не зависят от суффикса (переполнение/мёртвый кэш)", () => {
    expect(compactionPaysOff({ ...basePolicy, staleMasking: false }, 80_000, 79_850, 78_000)).toBe(false)
    expect(compactionPaysOff({ ...basePolicy, staleMasking: false, coldCache: true }, 80_000, 79_850, 78_000)).toBe(true)
    expect(compactionPaysOff({ ...basePolicy, staleMasking: false, L: 80_000 }, 80_000, 79_850, 78_000)).toBe(true)
  })

  it("compactPhysically: staleAllow ограничивает маскирование, firstChangedIndex возвращается", async () => {
    // Живая деликатность: файл на диске меняется ПОСЛЕ чтения — так же, как
    // в реальном ходе (refreshFileObservations → staleFileReads).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stale-allow-"))
    const file = path.join(dir, "stale.ts")
    const before = "export const a = 1\n".repeat(40)
    fs.writeFileSync(file, before)
    const stat = fs.statSync(file)
    const staleMessage: ChatMessage = { role: "tool", content: before, toolCallId: "t1", toolName: "fs__read_text_file", economyFileSnapshots: [{ path: file, mtime: stat.mtimeMs, size: stat.size, sha256: createHash("sha256").update(before).digest("hex") }] }
    fs.writeFileSync(file, "export const a = 2\nexport const b = 3\n")
    await refreshFileObservations([staleMessage])
    // Разметка: устаревшее чтение — в начале, за ним большой объём (чтобы
    // защищённый хвост его не накрыл) и три свежих батча (последние 3).
    const padding = { role: "assistant" as const, content: "#".repeat(120_000) }
    const batch = (n: number) => [
      { role: "assistant" as const, content: "", toolCalls: [{ id: `t${n}`, name: "fs__read_text_file", arguments: { path: `/x${n}` } }] },
      { role: "tool" as const, content: `свежий результат ${n}`, toolCallId: `t${n}`, toolName: "fs__read_text_file" },
    ]
    const messages: ChatMessage[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "fs__read_text_file", arguments: { path: file } }] },
      staleMessage,
      padding,
      ...batch(2), ...batch(3), ...batch(4),
      { role: "assistant", content: "готово" },
    ]
    const id = sourceId(staleMessage)
    const all = compactPhysically(messages, { replaceStale: true, losslessOnly: true, limit: 1_000_000 })
    expect(all.stages).toContain("stale-reads")
    expect(all.firstChangedIndex).toBe(1)
    const allowed = compactPhysically(messages, { replaceStale: true, losslessOnly: true, limit: 1_000_000, staleAllow: new Set([id]) })
    expect(allowed.stages).toContain("stale-reads")
    const none = compactPhysically(messages, { replaceStale: true, losslessOnly: true, limit: 1_000_000, staleAllow: new Set(["несуществующий-id"]) })
    expect(none.stages).not.toContain("stale-reads")
    expect(none.firstChangedIndex).toBeUndefined()
  })
})
})

describe("из tz13-c14-audit-fixes", () => {

// ---------------------------------------------------------------------------
// Д2 / ARCH7 7.3: окно эндпоинта профиля worker (бывшая computeThresholds К4)
// ---------------------------------------------------------------------------

describe("Д2: окно профиля worker — настоящая формула (не заглушка)", () => {
  const row = CONTEXT_TABLE.worker
  it("жёсткая граница ниже окна и вычет служебного оверхеда", () => {
    const t = workerWindow(131072, row)
    expect(t.contextTokens).toBe(131072 - row.window.systemOverhead)
    expect(t.hardThreshold).toBe(Math.floor(row.window.safety * t.contextTokens))
    expect(t.hardThreshold).toBeLessThan(t.contextTokens)
    expect(t.budgetLimited).toBe(false)
    expect(t.budgetBelowFloor).toBe(false)
  })

  it("бюджет заметки НЕ равен всему окну: clamp(1,5 % окна, 200, 2000)", () => {
    const t = workerWindow(131072, row)
    expect(t.noteBudgetTokens).toBeLessThanOrEqual(row.note.budgetMax)
    expect(t.noteBudgetTokens).toBeGreaterThanOrEqual(row.note.budgetMin)
    // Регресс заглушки c10–c13: бюджеты были равны ctx (128k+).
    expect(t.noteBudgetTokens).toBeLessThan(t.contextTokens)
  })

  it("Д76: остаток квоты урезает окно, ниже пола — флаг budgetBelowFloor", () => {
    const limited = workerWindow(131072, row, 8000)
    expect(limited.contextTokens).toBe(8000)
    expect(limited.budgetLimited).toBe(true)
    expect(limited.budgetBelowFloor).toBe(false)
    const floor = workerWindow(131072, row, 200)
    // Пол: сжимать ниже 4096 бессмысленно — честная ошибка квоты вместо огрызка.
    expect(floor.contextTokens).toBe(row.window.minEffective)
    expect(floor.budgetBelowFloor).toBe(true)
    expect(floor.budgetLimited).toBe(true)
  })

  it("невалидное окно даёт нули; бесконечный остаток квоты не ограничивает", () => {
    const zero = workerWindow(0, row)
    expect(zero.contextTokens).toBe(0)
    expect(zero.hardThreshold).toBe(0)
    expect(workerWindow(50000, row, Number.POSITIVE_INFINITY)).toEqual(workerWindow(50000, row))
  })
})

// ---------------------------------------------------------------------------
// Д5/V1: dynamicStalePayoff — живая экономика кэша вместо 0.1/0.9
// ---------------------------------------------------------------------------

describe("Д5/V1: dynamicStalePayoff и compactionPaysOff", () => {
  const basePolicy = { L: 200_000, T: 100_000, R: 40_000, B: 50_000, H: 20_000, C: 8_000, S: 8_000, tailBudget: 10_000, owner: "local", coldCache: false, staleMasking: true, shouldCompact: true, constrained: false, reason: "stale-masking" } as Parameters<typeof compactionPaysOff>[0]

  it("дефолт побайтово эквивалентен формуле c13 (Anthropic 0.1/0.9, тёплый кэш)", () => {
    expect(DEFAULT_STALE_ECONOMICS).toEqual({ kRem: 3, readMult: .1, writeMult: 1, pHit: 1 })
    // removed 6000, suffix 2000: 3×0.1×6000 = 1800 ≥ 0.9×2000 → да
    expect(compactionPaysOff(basePolicy, 80_000, 74_000, 2_000)).toBe(true)
    // removed 5999: 1799.7 < 1800 → нет
    expect(compactionPaysOff(basePolicy, 80_000, 74_001, 2_000)).toBe(false)
  })

  it("без кэша (NVIDIA/Groq/Cerebras/vLLM) перезапись бесплатна — чистка всегда", () => {
    const noCache: StaleEconomics = { kRem: 3, readMult: 1, writeMult: 1, pHit: 0 }
    expect(dynamicStalePayoff(150, 78_000, noCache)).toBe(true)
    // Тот же случай через compactionPaysOff с холодным кэшем.
    expect(compactionPaysOff({ ...basePolicy, coldCache: true }, 80_000, 79_850, 78_000)).toBe(true)
  })

  it("OpenAI (0.5/1.0): порог окупаемости втрое мягче Anthropic", () => {
    const openai: StaleEconomics = { kRem: 3, readMult: .5, writeMult: 1, pHit: 1 }
    // save=1.5×removed, rewrite=0.5×suffix → removed ≥ suffix/3.
    // c13 требовал removed ≥ 3×suffix — тут хватает 0.34×:
    expect(dynamicStalePayoff(700, 2_000, openai)).toBe(true)
    expect(dynamicStalePayoff(600, 2_000, openai)).toBe(false)
  })

  it("Anthropic 1h (writeMult 2.0): часовой префикс строго защищён", () => {
    const hour: StaleEconomics = { kRem: 3, readMult: .1, writeMult: 2, pHit: 1 }
    // save=0.3×removed, rewrite=1.9×suffix → нужно removed ≥ 6.33×suffix
    expect(dynamicStalePayoff(6_000, 1_000, hour)).toBe(false)
    expect(dynamicStalePayoff(7_000, 1_000, hour)).toBe(true)
  })

  it("горизонт kRem сжимает требования: финальный шаг бережёт кэш", () => {
    const econ: StaleEconomics = { kRem: 1, readMult: .1, writeMult: 1, pHit: 1 }
    // kRem=1: save=0.1×removed, rewrite=0.9×suffix → нужно removed ≥ 9×suffix —
    // строже дефолта (K=3 требует 3×): перед последним коротким ответом
    // сбрасывать кэш ради маскирования невыгодно.
    expect(dynamicStalePayoff(8_000, 1_000, econ)).toBe(false)
    expect(dynamicStalePayoff(9_000, 1_000, econ)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Порог T_eco: квотное давление TPM (V1) и coldCache на свитче (Д3)
// ---------------------------------------------------------------------------

const snap = (over: Partial<BudgetSnapshot>): BudgetSnapshot => ({
  W: 200_000, Omax: 8_192, Oneed: 16_000, Treq: undefined, epsilon: .02, inputLimit: 100_000,
  estimatedInput: 50_000, growth: 4_000, deficit: 0, free: 0, maxOutputTokens: 8_192,
  byteDeficit: 0, imageViolations: [], fits: true, ...over,
})

describe("V1: квотное давление TPM зажимает порог T", () => {
  it("T ≤ 0.78·Treq/kRem, но не ниже базы F+2S", () => {
    const stats = { growths: [4_000], fixedTokens: 6_000 }
    const free = ContextPolicy(snap({}), {}, "economy", stats)
    // Без минутного лимита — порог из EOQ-лестницы.
    const tpm = ContextPolicy(snap({ Treq: 60_000 }), {}, "economy", stats)
    expect(tpm.T).toBeLessThan(free.T)
    // kRem=3 → 0.78·60000/3 = 15600 < базы → база выигрывает.
    expect(tpm.T).toBe(22_000)
    // kRem=1 (финальный шаг) → 46800 выше базы →ужимает T сильнее free, но мягче kRem=3.
    const last = ContextPolicy(snap({ Treq: 60_000 }), {}, "economy", { ...stats, staleEcon: { kRem: 1 } })
    expect(last.T).toBe(46_800)
  })

  it("quality-режим не зажимается TPM (порог economics-механики)", () => {
    const q = ContextPolicy(snap({ Treq: 6_000 }), {}, "quality", { growths: [4_000], fixedTokens: 6_000 })
    expect(q.T).toBe(Math.min(q.L - q.S, q.L))
  })
})

describe("Д3: coldCache по ключу модели + свитч", () => {
  it("пауза больше TTL — coldCache независимо от номера итерации", () => {
    const now = Date.now()
    const warm = ContextPolicy(snap({}), {}, "economy", { growths: [4_000], fixedTokens: 6_000, lastRequestAt: now - 1_000, now })
    const cold = ContextPolicy(snap({}), {}, "economy", { growths: [4_000], fixedTokens: 6_000, lastRequestAt: now - 301_000, now })
    expect(warm.coldCache).toBe(false)
    expect(cold.coldCache).toBe(true)
  })

  it("свитч модели = lastRequestAt в далёком прошлом → coldCache (механизм cacheSwitchedCold)", () => {
    // session.ts передаёт lastRequestAt=1 при cacheSwitchedCold — модель в этом
    // чате ещё не работала, а история уже есть. 25 лет > любого TTL.
    const now = Date.now()
    const switched = ContextPolicy(snap({}), {}, "economy", { growths: [4_000], fixedTokens: 6_000, lastRequestAt: 1, now })
    expect(switched.coldCache).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Порог Oneed: кламп 0.25·W на малых окнах
// ---------------------------------------------------------------------------

describe("Порог Oneed: малые окна", () => {
  const caps = (W: number) => ({ maxContextTokens: W, maxOutputTokens: W, vision: "none" as const, toolCalling: "native" as const })
  it("дефолт пола вывода не съедает окно 16k–32k", () => {
    const small = new ContextBudget(caps(16_000))
    expect(small.outputNeed).toBeLessThanOrEqual(4_000) // 0.25·16000
    const mid = new ContextBudget(caps(32_000))
    expect(mid.outputNeed).toBeLessThanOrEqual(8_000) // 0.25·32000
  })
  it("на больших окнах пол по-прежнему 16k", () => {
    const big = new ContextBudget(caps(200_000))
    expect(big.outputNeed).toBe(16_000)
  })
})

// ---------------------------------------------------------------------------
// Порог Q: класс модели
// ---------------------------------------------------------------------------

describe("Порог Q: inferQualityCeiling", () => {
  it("слабые открытые модели 128k+ получают потолок 64k", () => {
    expect(inferQualityCeiling("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", 131_072)).toBe(64_000)
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 131_072)).toBe(64_000)
    expect(inferQualityCeiling("google/gemma-4-31b-it", 131_072)).toBe(64_000)
  })
  it("frontier и средние — дефолт (undefined), малые окна не трогаем", () => {
    expect(inferQualityCeiling("openai/gpt-oss-120b", 131_072)).toBeUndefined()
    expect(inferQualityCeiling("nvidia/nemotron-3-ultra-550b-a55b", 1_000_000)).toBeUndefined()
    // c15 (C14-5): граница поднята с 128000 до 64000 — окно 65536 теперь тоже
    // получает потолок (раньше пропускалось строгой проверкой <= 128000).
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 64_000)).toBeUndefined()
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 65_536)).toBe(64_000)
    expect(inferQualityCeiling(undefined, 200_000)).toBeUndefined()
  })
  it("потолок качества реально зажимает T через ContextPolicy", () => {
    const stats = { growths: [4_000], fixedTokens: 6_000 }
    const frontier = ContextPolicy(snap({ W: 1_000_000, inputLimit: 900_000, estimatedInput: 500_000 }), {}, "quality", stats)
    const small = ContextPolicy(snap({ W: 1_000_000, inputLimit: 900_000, estimatedInput: 500_000 }), { qualityCeilingTokens: 64_000 }, "quality", stats)
    expect(small.T).toBeLessThanOrEqual(64_000)
    expect(small.T).toBeLessThan(frontier.T)
  })
})
})

describe("из tz13-c15-followup", () => {

// ---------------------------------------------------------------------------
// C14-1: живой staleEcon доходит до compactionPaysOff и TPM-клампа
// ---------------------------------------------------------------------------

const snap = (over: Partial<BudgetSnapshot>): BudgetSnapshot => ({
  W: 200_000, Omax: 8_192, Oneed: 8_000, Treq: 60_000, epsilon: .02, inputLimit: 180_000,
  estimatedInput: 60_000, growth: 4_000, deficit: 0, free: 120_000, maxOutputTokens: 8_192,
  byteDeficit: 0, imageViolations: [], fits: true, ...over,
})

describe("c15 приёмка: закрытие скрытых дефектов c14", () => {
  it("C14-1: ContextPolicy пробрасывает живой staleEcon (без кэша, pHit=0) в compactionPaysOff", () => {
    // Провайдер без кэша (NVIDIA/Groq/Cerebras/vLLM: mode='none'): pHit = 0,
    // холодного кэша по TTL нет. В c14 stats.staleEcon не передавался из
    // session.ts — policy получал дефолт Anthropic (0.1/1.0, pHit=1) и
    // отвергал маскирование при removed < 3×suffix.
    const policy = ContextPolicy(snap({}), {}, "economy", {
      growths: [4_000],
      fixedTokens: 5_000,
      staleTokens: 12_000,
      staleEcon: { kRem: 1, readMult: 1, writeMult: 1, pHit: 0 },
    })
    // ТЗ-АРХ-1 (A-05, §3.5.1): жёсткий приоритет physical > threshold >
    // cold-cache > stale-masking > none. Вход 60k >= T=46.8k → reason
    // 'threshold' (порог НИКОГДА не затеняется маскированием), а признак
    // staleMasking сохраняется для compactionPaysOff.
    expect(policy.reason).toBe("threshold")
    expect(policy.staleMasking).toBe(true)
    expect(policy.staleEcon).toEqual({ kRem: 1, readMult: 1, writeMult: 1, pHit: 0 })
    // При убранных 4500 токенах и суффиксе 40000 без кэша перезапись бесплатна:
    // сжатие ОБЯЗАНО приниматься (дефолт c13 требовал бы removed ≥ 3×suffix).
    expect(compactionPaysOff(policy, 60_000, 55_500, 40_000)).toBe(true)
    // TPM-потолок учитывает переданный kRem=1: 0.78·60000/1 = 46800.
    expect(policy.T).toBe(46_800)
  })

  it("C14-1: дефолт (без staleEcon) побайтово равен формуле c13 — обратная совместимость", () => {
    const policy = ContextPolicy(snap({ Treq: undefined }), {}, "economy", {
      growths: [4_000],
      fixedTokens: 5_000,
      staleTokens: 12_000,
    })
    expect(policy.staleEcon).toEqual({ kRem: 3, readMult: .1, writeMult: 1, pHit: 1 })
    // Anthropic-экономика: removed 4500 < 3×суффикса 40000 → маскирование отвергнуто.
    expect(compactionPaysOff(policy, 60_000, 55_500, 40_000)).toBe(false)
  })

  it("C14-5: inferQualityCeiling ограничивает слабые модели и на паспортном окне ровно 128000", () => {
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 128_000)).toBe(64_000)
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 131_072)).toBe(64_000)
    expect(inferQualityCeiling("groq/llama-3.1-8b-instant", 64_000)).toBeUndefined()
  })
})
})

describe("из tz13-c16-audit-fixes", () => {

// ---------------------------------------------------------------------------
// P1-2: compact() не теряет prompt_cache_key
// ---------------------------------------------------------------------------

describe("c16 · P1-2: OpenAI Responses compact() несёт ключ шардинга кэша", () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it("request /responses/compact включает prompt_cache_key и prompt_cache_options", async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
      return new Response("upstream error", { status: 500 })
    }) as typeof fetch)
    const provider = {
      id: "openai-test", label: "OpenAI test", model: "gpt-5.7", protocol: "openai",
      baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", useProxy: false,
      limits: { requestTimeoutMs: 30_000 },
      models: [{ id: "gpt-5.7", serverCompaction: "openai-responses" }],
      capabilities: { vision: "none", toolCalling: "native", maxContextTokens: 200_000, maxOutputTokens: 8_192 },
      capabilityOverrides: { promptCache: { cacheKeyParam: "prompt_cache_key" } },
    } /* contract-cast: частичный стенд «provider»: заполнены только поля, нужные сценарию */ as never
    const client = createWorkerClient(provider)
    let captured: Record<string, unknown> | undefined
    await expect(client.compact!({
      messages: [{ role: "user", content: "длинная история сессии" }],
      cacheKey: "chat-c16-compact",
      maxOutputTokens: 512,
      onRequestBody: (body: unknown) => { captured = body as Record<string, unknown> },
    } /* contract-cast: частичный стенд аргумента вызова: заполнены только поля, которые читает сценарий */ as never)).rejects.toThrow()
    // Сам фикс: тело запроса компакции собрано С ключом шардинга — без него
    // OpenAI маршрутизировал /compact мимо тёплого кэша сессии.
    expect(captured?.prompt_cache_key).toBe("chat-c16-compact")
    expect(captured?.prompt_cache_options).toMatchObject({ mode: expect.any(String) })
    expect(fetchCalls[0]?.url).toContain("/responses/compact")
    expect(fetchCalls[0]?.body.prompt_cache_key).toBe("chat-c16-compact")
  })
})

// ---------------------------------------------------------------------------
// P2-10: оценка JSON-схем инструментов
// ---------------------------------------------------------------------------

describe("c16 · P2-10: estimateJsonTokens", () => {
  const schemaJson = JSON.stringify([
    { name: "fs__read_text_file", description: "Читает файл целиком и возвращает содержимое с номерами строк", inputSchema: { type: "object", properties: { path: { type: "string", description: "Абсолютный путь" }, encoding: { type: "string", default: "utf-8" } }, required: ["path"] } },
    { name: "fs__write_file", description: "Записывает файл целиком", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  ])

  it("JSON-коэффициент ~0.3 ток/симв вместо 0.7 — оценка ниже в 1.6–2.4×", () => {
    const json = estimateJsonTokens(schemaJson)
    const text = estimateTextTokens(schemaJson)
    expect(json).toBeLessThan(text * 0.75)
    expect(json).toBeGreaterThan(text * 0.25)
  })

  it("ContextBudget.estimate считает схемы инструментов через JSON-коэффициент", () => {
    const tools = JSON.parse(schemaJson) as ToolDef[]
    const budget = new ContextBudget({ maxContextTokens: 100_000, maxOutputTokens: 4_000, vision: "none", toolCalling: "native" })
    expect(budget.estimate([], tools)).toBe(estimateJsonTokens(JSON.stringify(tools)))
  })
})
})

describe("из tz13-c17-audit-fixes", () => {

// ---------------------------------------------------------------------------
// D-05 (P1): авто-пинки не выдают себя за запрос пользователя
// ---------------------------------------------------------------------------

describe("c17 · D-05 (P1): !economyAutoKick в 5 модулях", () => {
  const profile: TokenEconomySettings = {
    revision: 4, preset: "standard", rules: true, summary: false, defaultEnabled: false, deduplicate: true, collapseErrors: true,
    shortenResults: true, keepExchanges: 2, resultTokens: 1000, minGainPercent: 20, triggerPercent: 70,
    targetPercent: 50, minSourceTokens: 4000, maxRequests: 8, timeoutSeconds: 60, cache: false,
  }

  it("serverCompactionRange: пинок не двигает границу сжатия — ТЗ защищено", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "НАСТОЯЩЕЕ ТЗ" },
      { role: "assistant", content: "", toolCalls: [{ id: "a1", name: "fs__read_file", arguments: {} }] },
      { role: "tool", content: "данные", toolCallId: "a1", toolName: "fs__read_file" },
      { role: "assistant", content: "сделал" },
      { role: "user", content: "Работа ещё не подтверждена как завершённая...", economyAutoKick: true },
      { role: "assistant", content: "продолжаю" },
    ]
    // Старое поведение: currentUser = пинок → range {start:1,end:5} сжимал
    // НАСТОЯЩЕЕ ТЗ с его инструментами. Теперь пинок не считается границей:
    // без inTurn — null (компакция обмена с ТЗ запрещена).
    expect(serverCompactionRange(messages)).toBeNull()
  })

  it("summaryEligible: последний настоящий запрос защищён, пинок не считается обменом", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "Задача 1" },
      { role: "assistant", content: "ок1" },
      { role: "user", content: "Задача 2" },
      { role: "assistant", content: "", toolCalls: [{ id: "b1", name: "fs__read_file", arguments: {} }] },
      { role: "tool", content: "x", toolCallId: "b1", toolName: "fs__read_file" },
      { role: "user", content: "ПИНОК", economyAutoKick: true },
      { role: "assistant", content: "финал" },
    ]
    const eligible = summaryEligible(messages, profile, [])
    // «Задача 2» (настоящий запрос) не уходит в сводку, пока за ней живой пинок.
    expect(eligible[3]).toBe(false)
    // Сам пинок тоже не помечается сжимаемым (последняя реплика обмена).
    expect(eligible[6]).toBe(false)
  })

  it("replaceGroup: архив «прошлых запросов» не содержит текст пинка", () => {
    const task: ChatMessage = { role: "user", content: "НАСТОЯЩЕЕ ТЗ: сделай игру" }
    const kick: ChatMessage = { role: "user", content: "ПИНОК-ТЕКСТ", economyAutoKick: true }
    const summary = { id: "sum1", sourceTokens: 5000, content: "сводка", sourceIds: [sourceId(task), sourceId(kick)], model: "test", createdAt: Date.now(), inputTokens: 1, outputTokens: 1, profileRevision: 1 }
    const replaced = replaceGroup([task, kick, { role: "assistant", content: "готово" }], summary)
    const carrier = replaced.find(m => m.economySummary === "sum1")!
    expect(carrier).toBeTruthy()
    expect(carrier.content).toContain("НАСТОЯЩЕЕ ТЗ")
    expect(carrier.content).not.toContain("ПИНОК-ТЕКСТ")
  })

  // ARCH5 §4.1: пинок при миграции → tests/context-archive-migration.test.ts

})

// ---------------------------------------------------------------------------
// D-10 (P2): потолки списков TaskStateNote в ОЗУ воркера
// ---------------------------------------------------------------------------

describe("c17 · D-10 (P2): потолки заметки (профиль worker)", () => {
  it("pushUnique: filesChanged/toolsUsed/errors ограничены, свежие значения остаются", () => {
    const note = createNote("цель")
    for (let i = 0; i < 60; i++) noteRecordToolCall(note, "fs__write_file", { path: `/file-${i}.ts` }, false)
    expect(note.filesChanged.length).toBeLessThanOrEqual(48)
    expect(note.filesChanged).toContain("/file-59.ts")
    expect(note.filesChanged).not.toContain("/file-0.ts")
    for (let i = 0; i < 40; i++) noteRecordToolCall(note, `tool_${i}`, {}, false)
    expect(note.toolsUsed.length).toBeLessThanOrEqual(32)
    const errNote = createNote("цель")
    for (let i = 0; i < 15; i++) noteRecordToolCall(errNote, "fs__write_file", { path: `/e${i}` }, true, `ошибка ${i}`)
    expect(errNote.errors.length).toBe(10)
    expect(errNote.errors.at(-1)).toContain("ошибка 14")
  })

  it("foldDecisions: окно 6 дословно + одна строка-свёртка старых", () => {
    const note = createNote("цель")
    mergeNoteFromLlm(note, { decisions: Array.from({ length: 20 }, (_, i) => `решение ${i}`) })
    expect(note.decisions.length).toBe(7)
    expect(note.decisions[0]).toContain("ранее принято решений: 14")
    expect(note.decisions.at(-1)).toBe("решение 19")
  })

  it("openQuestions ограничен (verbose LLM не раздувает заметку)", () => {
    const note = createNote("цель")
    mergeNoteFromLlm(note, { openQuestions: Array.from({ length: 30 }, (_, i) => `вопрос ${i}`) })
    expect(note.openQuestions.length).toBe(8)
    expect(note.openQuestions.at(-1)).toBe("вопрос 29")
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
  return createTestStand({ client: mkClient(script, `fake-tz13c21auditfixesc-${++leaseSeq}`), host: mkHost(hostResults), listTools: () => [READ_TOOL, ASK_TOOL], lease: (client) => mkLease(client, contextTokens, `prov-tz13c21auditfixesc-${leaseSeq}`) })
}

function collectUntilDone(svc: AgentSessionService, chatId: string, timeoutMs = 15_000): Promise<AgentEvent[]> { return collectEvents(svc, chatId, timeoutMs) }

/* ------------------ B3 (P1): Suffix-Cost в previewEconomy --------------- */

describe("c21 · B3/P1: previewEconomy не сбрасывает кэш ради мелкого stale", () => {
  const handPolicy = (staleMasking: boolean): ContextPolicyResult => ({
    L: 200_000, T: 100_000, R: 40_000, B: 50_000, H: 20_000, C: 18_000, S: 8_000,
    tailBudget: 10_000, owner: "local", coldCache: false, staleMasking, shouldCompact: true,
    reason: staleMasking ? "stale-masking" : "threshold",
    staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 },
  })

  function staleReadMessage(file: string, content: string, callId: string): ChatMessage {
    return {
      role: "tool",
      content,
      toolCallId: callId,
      economyFileSnapshots: [{ path: file, mtime: 1, size: 1, sha256: "старое-чтение" }],
    }
  }

  it("мелкое устаревшее чтение в глубине префикса: история НЕ переписывается", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "c21-b3-small-"))
    const file = path.join(root, "data.ts")
    fs.writeFileSync(file, "export const changed = 2\n")
    const messages: ChatMessage[] = [
      { role: "user", content: "задача" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: file } }] },
      staleReadMessage(file, "export const changed = 1\n" + "контент чтения\n".repeat(40), "c1"),
      ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `сообщение хвоста ${i} ` + "текст. ".repeat(200) } as import("@/lib/mcp-hub/delegate/llm-client").ChatMessage)),
    ]
    await refreshFileObservations(messages.filter((m) => m.economyFileSnapshots?.length))
    expect(staleFileReads(messages).size).toBe(1)

    const opts: EconomyOptions = {
      chatId: "test-b3-small",
      messages,
      tools: [],
      profile: resolveTokenEconomy(),
      pins: [],
      contextTokens: 200_000,
      maxOutputTokens: 4_000,
      policy: handPolicy(true),
    }
    const result = previewEconomy(opts)
    // Не окупается — история возвращается БЕЗ переписи: содержимое каждого
    // сообщения байт-в-байт исходное (раньше маскирование уже было применено).
    expect(result.messages.map((m) => m.role + "|" + m.content)).toEqual(messages.map((m) => m.role + "|" + m.content))
    expect(result.messages[2].content).toContain("контент чтения")
    expect(result.messages[2].content).not.toContain("stale path=")
  })

  it("крупное устаревшее чтение с коротким суффиксом: маскируется", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "c21-b3-big-"))
    const file = path.join(root, "data.ts")
    fs.writeFileSync(file, "export const changed = 2\n")
    const bigStale = "export const changed = 1\n" + "большое устаревшее чтение\n".repeat(1500)
    const messages: ChatMessage[] = [
      { role: "user", content: "задача" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "fsx__read_file", arguments: { path: file } }] },
      staleReadMessage(file, bigStale, "c1"),
      { role: "user", content: "короткий хвост" },
    ]
    await refreshFileObservations(messages.filter((m) => m.economyFileSnapshots?.length))
    expect(staleFileReads(messages).size).toBe(1)

    const opts: EconomyOptions = {
      chatId: "test-b3-big",
      messages,
      tools: [],
      profile: resolveTokenEconomy(),
      pins: [],
      contextTokens: 200_000,
      maxOutputTokens: 4_000,
      policy: handPolicy(true),
    }
    const result = previewEconomy(opts)
    expect(result.messages).not.toBe(messages)
    expect(result.messages[2].content).toContain("stale")
  })
})

/* ------------------ B7 (P2): метрика estimatedSavedInputTokens ---------- */

describe("c21 · B7/P2: метрика экономии считается до splice", () => {
  it("после компакции раздутой истории estimatedSavedInputTokens > 0", async () => {
    const { chat } = setupSession(undefined, { economy: true })
    // Раздутая история: 8 средних tool-результатов (каждый ПОД arrival-капом
    // C — retrofit их не трогает) суммарно ЗА порогом T → prepareEconomy
    // реально компактирует, и дельта обязана попасть в метрику.
    appendMessage(chat.id, { role: "user", text: "задача", at: Date.now() })
    // Tool-результаты живут в protocolMessages ассистентского хода (store
    // не имеет role:'tool' — см. AgentMessage). Содержимое УНИКАЛЬНО и без
    // повторов строк — иначе ретро-дедуп схлопывает их до порога T.
    const protocol: ChatMessage[] = []
    for (let i = 0; i < 8; i++) {
      const midTool = Array.from({ length: 1500 }, (_, j) => `файл ${i} строка ${j} уникальные данные отчёта`).join("\n")
      protocol.push({ role: "assistant", content: "", toolCalls: [{ id: `old${i}`, name: "fsx__read_file", arguments: { path: `/proj/old-${i}.ts` } }] })
      protocol.push({ role: "tool", content: midTool, toolCallId: `old${i}`, toolName: "fsx__read_file" })
    }
    appendMessage(chat.id, { role: "assistant", text: "изучил данные", protocolMessages: protocol, at: Date.now() })
    appendMessage(chat.id, { role: "user", text: "продолжай", at: Date.now() })
    const { svc } = mkService([{ text: "Готово." }], {}, 40_000)
    svc.startTurn(chat.id)
    await collectUntilDone(svc, chat.id, 30_000)
    const metrics = readEconomyMetrics(chat.id)
    expect(metrics).toBeTruthy()
    // До фикса: messages уже был перезаписан splice — разница всегда ≈0.
    expect((metrics!.estimatedSavedInputTokens ?? 0)).toBeGreaterThan(0)
  })
})
})

describe("из tz13-c6-overflow-inplace", () => {

// c21 (B2/P1): ingest теперь чистит ДО arrival-капа — повторяющиеся строки
// схлопываются чисткой. Уникальные строки держат объём результата.
const BIG_RESULT = Array.from({ length: 4000 }, (_, i) => `payload строка данных наблюдения номер ${i} уникальный фрагмент`).join("\n") // ~150k символов

type Step = { text?: string; toolCalls?: ToolCall[] } | ProviderError

/** Клиент, разыгрывающий сценарий по шагам и считающий свои вызовы. */
function scriptedClient(script: Step[]) {
  const queue = [...script]
  const stats = { complete: 0, thrown: 0 }
  const client: WorkerLLMClient = {
    provider: {} /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete() {
      stats.complete++
      const step = queue.shift()
      if (step instanceof ProviderError) { stats.thrown++; throw step }
      const completion: WorkerCompletion = {
        text: step?.text ?? "",
        toolCalls: step?.toolCalls ?? [],
        usage: { inputTokens: 10, outputTokens: 5 },
        finishReason: "stop",
        timing: { ttftMs: 5, genMs: 10 },
      }
      return completion
    },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never },
  }
  return { client, stats }
}

function mkLease(client: WorkerLLMClient, model: string, contextTokens: number, onFailure: () => void): EndpointLease {
  return {
    client, providerId: "prov", model, keyId: "k", contextTokens, maxOutputTokens: 4_000, requestTimeoutMs: 60_000,
    noteStart: () => {}, success: () => {}, failure: () => onFailure(),
  }
}

const readCall = (id: string, n: number): ToolCall => ({ id, name: "fsx__read_file", arguments: { path: `file${n}.ts` } })

const HOST: DelegateHost = {
  async runTool() { return { content: [{ type: "text", text: BIG_RESULT }], isError: false } },
  resolveToolDefs: () => [], isScreenshotTool: () => false, storeArtifact: () => "a", readArtifact: () => null,
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}

async function drive(svc: AgentSessionService, chatId: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = []
  svc.startTurn(chatId)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout; события: " + events.map(e => e.type).join(","))), 15_000)
    const unsub = svc.subscribe(chatId, ev => {
      events.push(ev)
      if (ev.type === "done") { clearTimeout(timer); unsub?.(); resolve(events) }
    })
    if (!unsub) { clearTimeout(timer); reject(new Error("subscribe null")) }
  })
  return events
}

const notesOf = (events: AgentEvent[]) => events.filter(e => e.type === "note").map(e => String((e as { text?: string }).text))

function setup(userText: string) {
  const { chat, dir } = createTestChat({ prefix: "c6-overflow-", name: "overflow", settings: { confirmMode: "auto" }, userText: userText })
  return { chat, dir }
}

describe("ТЗ-3 (B8): каскад in-place сжатия при 400/413 (не TPM)", () => {
  it("окно 32768: phase-1 сжимает историю, повтор на ТОЙ ЖЕ модели, backup не зовётся, lease не штрафуется", async () => {
    const primary = scriptedClient([
      { toolCalls: [readCall("t1", 1)] },
      { toolCalls: [readCall("t2", 2)] },
      new ProviderError("This model's maximum context length is 32768 tokens. However, you requested 36000 tokens", 400),
      { text: "работа завершена после сжатия" },
    ])
    const backup = scriptedClient([])
    let acquireCalls = 0
    let primaryFailures = 0
    const { chat, dir } = setup("прочитай файлы и заверши работу")
    const svc = createTestSessionService({
      host: HOST,
      listTools: () => [{ name: "fsx__read_file", description: "чтение", inputSchema: { type: "object" } }],
      acquire: () => { acquireCalls++; return acquireCalls === 1 ? mkLease(primary.client, "model-primary", 200_000, () => { primaryFailures++ }) : mkLease(backup.client, "model-backup", 200_000, () => {}) },
    })
    const events = await drive(svc, chat.id)
    const notes = notesOf(events)
    expect(notes.some(t => t.includes("phase-1"))).toBe(true)
    expect(primary.stats.complete).toBe(4) // 2 чтения + ошибка + финал на той же модели
    expect(backup.stats.complete).toBe(0)
    expect(primaryFailures).toBe(0) // здоровый эндпоинт не штрафован
    expect(events.some(e => e.type === "done")).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("реальное окно 8 000: после сжатия не влезает — переключение на model-backup (128 000)", async () => {
    const hugeUser = "инструкция с большим объёмом контекста: " + "данные требования спецификации\n".repeat(2500)
    const primary = scriptedClient([
      { toolCalls: [readCall("t1", 1)] },
      new ProviderError("maximum context length is 8000 tokens, however you requested 21000 tokens", 400),
    ])
    const backup = scriptedClient([{ text: "завершено на backup-модели" }])
    let acquireCalls = 0
    let primaryFailures = 0
    const { chat, dir } = setup(hugeUser)
    const svc = createTestSessionService({
      host: HOST,
      listTools: () => [{ name: "fsx__read_file", description: "чтение", inputSchema: { type: "object" } }],
      acquire: () => { acquireCalls++; return acquireCalls === 1 ? mkLease(primary.client, "model-primary", 8_000, () => { primaryFailures++ }) : mkLease(backup.client, "model-backup", 128_000, () => {}) },
    })
    const events = await drive(svc, chat.id)
    const notes = notesOf(events)
    expect(notes.some(t => t.includes("эндпоинт сменён") && t.includes("model-backup"))).toBe(true)
    expect(backup.stats.complete).toBeGreaterThanOrEqual(1)
    expect(events.some(e => e.type === "done")).toBe(true)
    // Локально не влезает — эндпоинт честно уходит в откат при смене.
    expect(primaryFailures).toBe(1)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("413 TPM (tokens per minute): история не режется — сразу смена эндпоинта", async () => {
    const primary = scriptedClient([
      { toolCalls: [readCall("t1", 1)] },
      new ProviderError("HTTP 413 Request too large: tokens per minute (TPM): Limit 6000, Requested 6911.", 413),
    ])
    const backup = scriptedClient([{ text: "завершено после смены эндпоинта" }])
    let acquireCalls = 0
    let primaryFailures = 0
    const { chat, dir } = setup("прочитай файл и заверши работу")
    const svc = createTestSessionService({
      host: HOST,
      listTools: () => [{ name: "fsx__read_file", description: "чтение", inputSchema: { type: "object" } }],
      acquire: () => { acquireCalls++; return acquireCalls === 1 ? mkLease(primary.client, "model-primary", 200_000, () => { primaryFailures++ }) : mkLease(backup.client, "model-backup", 200_000, () => {}) },
    })
    const events = await drive(svc, chat.id)
    const notes = notesOf(events)
    // Никакого локального сжатия для минутной квоты — сразу смена.
    expect(notes.some(t => t.includes("phase-1"))).toBe(false)
    expect(notes.some(t => t.includes("эндпоинт сменён"))).toBe(true)
    // TPM — реальный лимит пары: эндпоинт честно уходит в откат.
    expect(primaryFailures).toBe(1)
    expect(events.some(e => e.type === "done")).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
})

describe("из tz13-c9-ingest-epoch", () => {

describe("AST-Skeletons: скелет файла при эпохальной компакции", () => {
  const code = Array.from({ length: 200 }, (_, i) =>
    i === 3 ? "import { foo } from './foo'" :
    i === 12 ? "export function bar(a: string): void {" :
    i === 40 ? "export const baz = async () => {" :
    i === 90 ? "class Widget {" :
    `  // filler line ${i}`,
  ).join("\n")

  it("fileSkeleton собирает структурные строки с номерами и капится", () => {
    const skeleton = fileSkeleton(code)
    expect(skeleton).toContain("4: import { foo } from './foo'")
    expect(skeleton).toContain("13: export function bar(a: string): void {")
    expect(skeleton).toContain("41: export const baz = async () => {")
    expect(skeleton).toContain("91: class Widget {")
    expect(skeleton.split("\n").length).toBeLessThanOrEqual(40)
  })

  it("compactPhysically заменяет чтение кода скелетом (стадия skeletons), а не слепой заглушкой", () => {
    const call: ToolCall = { id: "c1", name: "fs__read_text_file", arguments: { path: "/p/a.ts" } }
    const messages: ChatMessage[] = [
      { role: "user", content: "прочитай" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: code, toolCallId: "c1", toolName: "fs__read_text_file" },
      { role: "user", content: "теперь закончи работу" },
      { role: "assistant", content: "готово" },
    ]
    const result = compactPhysically(messages, { limit: 100, target: 100, count: list => list.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0) })
    expect(result.stages).toContain("skeletons")
    const stub = result.messages.find(m => m.role === "tool")!
    expect(stub.content).toContain("скелет:")
    expect(stub.content).toContain("export function bar")
    expect(stub.content).toContain(`recall:${sourceId(messages[2])}`)
  })

  it("некодовые наблюдения получают прежний маркер с якорями", () => {
    const call: ToolCall = { id: "c1", name: "chrome-devtools__take_snapshot", arguments: {} }
    const messages: ChatMessage[] = [
      { role: "user", content: "сними снапшот" },
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: "- button Save\n- textbox Name\n".repeat(30), toolCallId: "c1", toolName: "chrome-devtools__take_snapshot" },
      { role: "user", content: "теперь закончи работу" },
      { role: "assistant", content: "готово" },
    ]
    const result = compactPhysically(messages, { limit: 50, target: 50, count: list => list.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0) })
    expect(result.stages).toContain("observations")
    expect(result.messages.find(m => m.role === "tool")!.content).toContain("recall:")
  })
})

const snap = (inputLimit: number, estimatedInput: number): BudgetSnapshot => ({
  W: inputLimit, Omax: 8000, Oneed: 4000, epsilon: 0, inputLimit, estimatedInput, growth: 0, deficit: 0, free: 0, maxOutputTokens: 4000, byteDeficit: 0, imageViolations: [], fits: true,
})

describe("Break-Even + Cold-Cache: политика компакции", () => {
  const capabilities = { qualityCeilingTokens: 400_000, cacheTtlSeconds: 300 }

  // ARCH5 §4.1: причина stale-masking (оба режима, порог 12k) — матрица arch-invariants-agent «чистое stale-masking ниже порога T»

  it("compactionPaysOff принимает маскирование без требования gain >= H", () => {
    const policy = ContextPolicy(snap(1_000_000, 90_000), capabilities, "quality", { staleTokens: 14_000, fixedTokens: 20_000 })
    expect(compactionPaysOff(policy, 90_000, 82_000)).toBe(true)
  })

  it("мёртвый кэш в экономии сжимает уже выше целевого R, не дожидаясь T", () => {
    const lastRequestAt = Date.now() - 20 * 60 * 1000 // пауза 20 минут > TTL 5
    const cold = ContextPolicy(snap(1_000_000, 200_000), capabilities, "economy", { lastRequestAt, fixedTokens: 20_000 })
    expect(cold.coldCache).toBe(true)
    expect(cold.shouldCompact).toBe(true)
    expect(cold.reason).toBe("cold-cache")
    const warm = ContextPolicy(snap(1_000_000, 200_000), capabilities, "economy", { lastRequestAt: Date.now(), fixedTokens: 20_000 })
    expect(warm.coldCache).toBe(false)
    expect(warm.shouldCompact).toBe(false)
  })
})

describe("S1: автоматические представления не переживают выключенную экономию", () => {
  it("view.json с automatic не применяется при restoreContextView(..., false)", async () => {
    const chatId = "c9s1view"
    const dir = contextDirectory(chatId)
    try {
      const original: ChatMessage = { role: "tool", content: "полный текст".repeat(50), toolCallId: "c1", toolName: "fs__read_text_file" }
      const view: ChatMessage = { ...original, content: "[recall:abc сокращено]", economySource: sourceId(original), economyOriginals: [original] }
      await saveContextViewAsync(chatId, [view], { automatic: true })
      const withEconomy = await restoreContextViewAsync(chatId, [original], true)
      expect(withEconomy.find(m => m.role === "tool")!.content).toContain("[recall:abc")
      const withoutEconomy = await restoreContextViewAsync(chatId, [original], false)
      expect(withoutEconomy.find(m => m.role === "tool")!.content).toContain("полный текст")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("applyManualCompaction пропускает автоматические сводки при выключенной экономии чата", () => {
    const chat = { id: "c9s1chat", tokenEconomy: false, messages: [] } as unknown /* contract-cast: частичный стенд «chat»: заполнены только поля, нужные сценарию */ as AgentChat
    const message: ChatMessage = { role: "tool", content: "полный текст", toolCallId: "t1", toolName: "fs__read_text_file" }
    const summary = { id: "sum1", sourceIds: [sourceId(message)], content: "сводка", automatic: true, model: "test", createdAt: Date.now(), inputTokens: 1, outputTokens: 1, sourceTokens: 1, profileRevision: 1 }
    saveManualCompaction(chat.id, { scope: compactionScope(chat), summaries: [summary], restoredSourceIds: [] })
    const applied = applyManualCompaction(chat, [message])
    expect(applied[0].content).toBe("полный текст")
    const economyChat = { ...chat, tokenEconomy: true } as AgentChat
    const appliedEconomy = applyManualCompaction(economyChat, [message])
    expect(appliedEconomy[0].economySummary).toBe("sum1")
  })
})
})
