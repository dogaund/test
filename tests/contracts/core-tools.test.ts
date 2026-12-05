/**
 * ARCH7 §4, §3.3, §3.4 (этап 7.6): контрактные тесты ядра инструментов, кэша и
 * дайджестов. Пишутся для прогона у пользователя (в песочнице сборки тесты не
 * исполняются — протокол этапа).
 *
 *  1. R29: снимок схем ядра совпадает с кодом и укладывается в бюджет
 *     (MCP_HUB_CORE_SCHEMAS=write — перезапись снимка, `pnpm guard:schemas`);
 *  2. TOOL_OVERLAPS / CORE_DIRECT_TOOLS / пороговый lazy-tools / браузерный набор;
 *  3. алиасы TOOL_ALIASES (code_impact → code_refs(depth: 2), context__recall → recall);
 *  4. единый читатель read_file_range и порог Skeleton Guard для полного чтения;
 *  5. инвариант Delta-Read «база видна модели»;
 *  6. дайджест снимков страниц;
 *  7. apply_patch: проверка синтаксиса до записи;
 *  8. repo map: персонализированный PageRank;
 *  9. маскирование пачками (clearAtLeast), порог по росту после компакции,
 *     автопродолжение в пределах TTL;
 * 10. входящий resource_link одной строкой.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { buildCoreSchemaSnapshot, CORE_SCHEMA_POLICIES, coreSchemaSourcesHash } from "../../scripts/core-schema-snapshot"
import {
  CORE_PROMPT_BUDGET_TOKENS, CORE_VISIBLE_MAX, DEFER_THRESHOLD_TOKENS, READ_FULL_MAX_LINES, TOOL_OVERLAPS, canonicalCoreServer, hiddenByOverlap, isRecallToolName, isCoreDirectTool,
} from "@/lib/mcp-hub/defaults/core-tools"
import { buildAgentCoreSet, formatDeferredGroups } from "@/lib/mcp-hub/tool-core-set"
import type { AggregatedTool, ExposedTool } from "@/lib/mcp-hub/meta-tools"
import { TOOL_ALIASES, aliasArguments, canonicalToolAlias } from "@/lib/mcp-hub/pipeline/aliases"
import { readFileRange } from "@/lib/mcp-hub/native-tools"
import { extractSkeletonReadTargets, skeletonThreshold } from "@/lib/mcp-hub/agent/core/tool-guards"
import { baseVisibleToModel } from "@/lib/mcp-hub/agent/core/ingest-delta-read"
import { isPageSnapshotTool, snapshotDigest } from "@/lib/mcp-hub/snapshot-digest"
import { patchSyntaxRegressions } from "@/lib/mcp-hub/patch-syntax-gate"
import { isPreExecutionError } from "@/lib/mcp-hub/pre-execution-error"
import { personalizedPageRank } from "@/lib/mcp-hub/code-index/repo-rank"
import { computeStaleAllow } from "@/lib/mcp-hub/agent/core/context-fsm"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import { ContextPolicy } from "@/lib/mcp-hub/agent/context-policy"
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import { reduceGoal, type TurnFinishedFacts } from "@/lib/mcp-hub/agent/core/goal/machine"
import { resourceLinkLine } from "@/lib/mcp-hub/pipeline/result-text"
import { estimateTextTokens } from "@/lib/mcp-hub/agent/token-estimate"
import type { ChatMessage } from "@/lib/mcp-hub/protocol"
import { goalOf } from "@/lib/mcp-hub/agent/core/goal/record"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const SNAPSHOT_FILE = path.join(ROOT, "scripts/guards/baselines/core-schemas.json")

describe("R29: схемы ядра + системный промпт ≤ 3K токенов, ≤ 20 видимых (4 политики)", () => {
  it("снимок совпадает с кодом (перезапись: MCP_HUB_CORE_SCHEMAS=write / pnpm guard:schemas)", () => {
    const fresh = buildCoreSchemaSnapshot(ROOT)
    if (process.env.MCP_HUB_CORE_SCHEMAS === "write") fs.writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(fresh, null, 2)}\n`)
    const saved: unknown = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"))
    expect(saved).toEqual(fresh)
    expect(fresh.sourcesHash).toBe(coreSchemaSourcesHash(ROOT))
  })

  it("каждая политика в бюджете; план — только чтение (без apply_patch / fs__write_file)", () => {
    const snap = buildCoreSchemaSnapshot(ROOT)
    for (const key of CORE_SCHEMA_POLICIES) {
      const row = snap.policies[key]!
      expect(row.total, key).toBeLessThanOrEqual(CORE_PROMPT_BUDGET_TOKENS)
      expect(row.visible, key).toBeLessThanOrEqual(CORE_VISIBLE_MAX)
      expect(new Set(row.tools).size).toBe(row.tools.length)
    }
    const normal = snap.policies["quality/normal"]!.tools
    for (const name of ["grep_files", "read_file_range", "code_search", "code_symbol", "code_outline", "code_refs", "apply_patch", "batch_call", "tasks__set", "tasks__advance", "notes__write", "ask_user", "recall", "fs__write_file"]) expect(normal).toContain(name)
    for (const name of ["repo_map", "notes__read", "fs__read_text_file", "fs__search_files", "fs__directory_tree", "fs__edit_file", "code_impact", "context__recall", "read_result"]) expect(normal).not.toContain(name)
    const plan = snap.policies["quality/plan"]!.tools
    expect(plan).not.toContain("apply_patch")
    expect(plan).not.toContain("fs__write_file")
  })
})

const tool = (server: string, name: string, schema: Record<string, unknown> = { type: "object", properties: { p: { type: "string" } } }): AggregatedTool => ({ name, description: `${server} ${name}`, inputSchema: schema, server, prefixedName: `${server}__${name}` })
const native = (...names: string[]): ExposedTool[] => names.map(name => ({ name, description: name, inputSchema: { type: "object" } }))
const NATIVE = native("grep_files", "read_file_range", "code_outline", "code_search", "code_refs", "code_symbol", "apply_patch", "batch_call", "repo_map", "recall")
const baseInput = (aggregated: AggregatedTool[], over: Partial<Parameters<typeof buildAgentCoreSet>[0]> = {}) => ({
  aggregated, native: NATIVE, prefixOf: (server: string) => server, lazy: true, threshold: true, playwrightPanel: false,
  estimate: () => 100, metaEnabled: () => true, ...over,
})

describe("ядро §4.2: TOOL_OVERLAPS, прямые инструменты, пороговый lazy-tools", () => {
  it("реестр: дубли функций указывают на инструменты ядра; fs → filesystem", () => {
    expect(canonicalCoreServer("fs")).toBe("filesystem")
    expect(hiddenByOverlap("fs", "read_text_file", name => name === "read_file_range")).toBe(true)
    expect(hiddenByOverlap("serena", "find_referencing_symbols", name => name === "code_refs")).toBe(true)
    expect(TOOL_OVERLAPS["git__git_status"]).toBe("run_command")
    expect(isCoreDirectTool("fs", "write_file")).toBe(true)
    // Заменитель не виден (индекс выключен / консоль выключена) — дубль остаётся.
    expect(hiddenByOverlap("filesystem", "list_directory", name => name === "code_outline")).toBe(true)
    expect(hiddenByOverlap("filesystem", "list_directory", () => false)).toBe(false)
    expect(hiddenByOverlap("git", "git_status", name => name === "run_command")).toBe(true)
  })

  it("индекс включён, консоль выключена: fs__write_file и git status/diff прямо; дубли и хвост — отложены", () => {
    const set = buildAgentCoreSet(baseInput([tool("filesystem", "read_text_file"), tool("filesystem", "write_file"), tool("filesystem", "list_directory"), tool("filesystem", "move_file"), tool("git", "git_status"), tool("git", "git_diff"), tool("git", "git_commit")]))
    const names = set.tools.map(t => t.name)
    expect(names.slice(0, 2)).toEqual(["search_tools", "call_tool"])
    for (const name of ["filesystem__write_file", "git__git_status", "git__git_diff", "grep_files", "code_symbol"]) expect(names).toContain(name)
    for (const name of ["filesystem__read_text_file", "filesystem__list_directory", "filesystem__move_file", "git__git_commit", "repo_map", "recall"]) expect(names).not.toContain(name)
    expect(formatDeferredGroups(set.deferred)).toContain("- filesystem: 3 (list_directory, move_file, read_text_file)")
  })

  it("индекс выключен: fs__list_directory и serena__find_symbol возвращаются (условная часть §4.2)", () => {
    const set = buildAgentCoreSet(baseInput([tool("filesystem", "list_directory"), tool("serena", "find_symbol")], { native: native("grep_files", "read_file_range", "apply_patch", "batch_call") }))
    const names = set.tools.map(t => t.name)
    expect(names).toContain("filesystem__list_directory")
    expect(names).toContain("serena__find_symbol")
    expect(names).not.toContain("search_tools")
  })

  it("консоль включена: git status/diff скрыты run_command", () => {
    const set = buildAgentCoreSet(baseInput([tool("git", "git_status"), tool("git", "git_diff")], { native: [...NATIVE, ...native("run_command")] }))
    const names = set.tools.map(t => t.name)
    expect(names).toContain("run_command")
    expect(names).not.toContain("git__git_status")
  })

  it(`сторонние серверы: прямо при ≤ ${DEFER_THRESHOLD_TOKENS} токенов схем, отложены выше порога; без lazy-threshold — всегда`, () => {
    const third = [tool("context7", "resolve-library-id"), tool("context7", "get-library-docs")]
    const small = buildAgentCoreSet(baseInput(third, { estimate: () => 1000 })).tools.map(t => t.name)
    expect(small).toContain("context7__get-library-docs")
    expect(small).not.toContain("search_tools")
    const large = buildAgentCoreSet(baseInput(third, { estimate: () => 6000 })).tools.map(t => t.name)
    expect(large).not.toContain("context7__get-library-docs")
    expect(large).toContain("search_tools")
    const always = buildAgentCoreSet(baseInput(third, { estimate: () => 1000, threshold: false })).tools.map(t => t.name)
    expect(always).not.toContain("context7__get-library-docs")
  })

  it("срабатывание X2: thresholdDeferred — только когда порог отложил сторонние схемы", () => {
    const third = [tool("context7", "resolve-library-id"), tool("context7", "get-library-docs")]
    expect(buildAgentCoreSet(baseInput(third, { estimate: () => 1000 }))).toMatchObject({ thresholdDeferred: false, thirdPartyTokens: 2000 })
    expect(buildAgentCoreSet(baseInput(third, { estimate: () => 6000 }))).toMatchObject({ thresholdDeferred: true, thirdPartyTokens: 12000 })
    // Без lazy-threshold откладывается всегда — это не срабатывание порога.
    expect(buildAgentCoreSet(baseInput(third, { estimate: () => 6000, threshold: false })).thresholdDeferred).toBe(false)
    expect(buildAgentCoreSet(baseInput([])).thirdPartyTokens).toBe(0)
  })

  it("X18 lazy-code-index: схемы индекса — в отложенной группы code-index, дубли индекса по-прежнему скрыты", () => {
    const aggregated = [tool("filesystem", "list_directory"), tool("filesystem", "write_file")]
    const off = buildAgentCoreSet(baseInput(aggregated)).tools.map(t => t.name)
    for (const name of ["code_outline", "code_search", "code_refs", "code_symbol"]) expect(off).toContain(name)
    const set = buildAgentCoreSet(baseInput(aggregated, { lazyCodeIndex: true }))
    const names = set.tools.map(t => t.name)
    for (const name of ["code_outline", "code_search", "code_refs", "code_symbol"]) expect(names).not.toContain(name)
    expect(names).toContain("search_tools")
    expect(names).not.toContain("filesystem__list_directory")
    expect(set.deferred.get("code-index")?.map(t => t.prefixedName).sort()).toEqual(["code_outline", "code_refs", "code_search", "code_symbol"])
    expect(formatDeferredGroups(set.deferred)).toContain("у группы code-index — голое имя")
    expect(formatDeferredGroups(buildAgentCoreSet(baseInput([tool("filesystem", "move_file")])).deferred)).not.toContain("code-index")
  })

  it("браузер: один набор — chrome-devtools по умолчанию, playwright при включённой панели", () => {
    const browsers = [tool("chrome-devtools", "navigate_page"), tool("chrome-devtools", "take_snapshot"), tool("playwright", "browser_navigate"), tool("playwright", "browser_snapshot")]
    const cdt = buildAgentCoreSet(baseInput(browsers)).tools.map(t => t.name)
    expect(cdt).toContain("chrome-devtools__take_snapshot")
    expect(cdt).not.toContain("playwright__browser_snapshot")
    const pw = buildAgentCoreSet(baseInput(browsers, { playwrightPanel: true })).tools.map(t => t.name)
    expect(pw).toContain("playwright__browser_snapshot")
    expect(pw).not.toContain("chrome-devtools__take_snapshot")
  })

  it("состав детерминирован: повторная сборка байт-в-байт", () => {
    const input = baseInput([tool("git", "git_log"), tool("filesystem", "write_file"), tool("git", "git_status")])
    expect(JSON.stringify(buildAgentCoreSet(input).tools)).toBe(JSON.stringify(buildAgentCoreSet(input).tools))
  })
})

describe("TOOL_ALIASES (§4.1): старое имя работает, в схемы не попадает", () => {
  it("code_impact → code_refs(depth: 2); context__recall и прочие → recall", () => {
    expect(canonicalToolAlias("code_impact")).toBe("code_refs")
    expect(aliasArguments("code_impact", "code_refs", { target: "#x" })).toEqual({ depth: 2, target: "#x" })
    expect(aliasArguments("code_impact", "code_refs", { target: "#x", depth: 3 })).toEqual({ depth: 3, target: "#x" })
    for (const legacy of ["context__recall", "read_result", "hub__read_result", "hub__recall"]) {
      expect(isRecallToolName(legacy)).toBe(true)
      expect(canonicalToolAlias(legacy)).toBe("recall")
    }
    // fs-чтения не перенаправляются: правила deny на fs__read_text_file(шаблон) остаются в силе.
    expect(TOOL_ALIASES.fs__read_text_file).toBeUndefined()
  })
})

describe("единый читатель read_file_range (§4.2)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-reader-"))
  const small = path.join(dir, "small.ts")
  const big = path.join(dir, "big.ts")
  fs.writeFileSync(small, Array.from({ length: 300 }, (_, i) => `const a${i} = ${i}`).join("\n"))
  fs.writeFileSync(big, Array.from({ length: READ_FULL_MAX_LINES + 200 }, (_, i) => `const b${i} = ${i}`).join("\n"))

  it("без диапазона: файл ≤ 400 строк целиком; крупнее — целиком (whole) или первое окно 120 (window)", async () => {
    expect(await readFileRange({ path: small }, [], dir)).toContain("конец файла (300 строк)")
    expect(await readFileRange({ path: big }, [], dir, { fullRead: "whole" })).toContain(`конец файла (${READ_FULL_MAX_LINES + 200} строк)`)
    const windowed = await readFileRange({ path: big }, [], dir, { fullRead: "window" })
    expect(windowed).toContain(`Файл длиннее ${READ_FULL_MAX_LINES} строк: показаны строки 1–120`)
    expect(windowed).toContain("code_outline")
  })

  it("offset без limit — окно 120 строк (окно 200, X5, удалено 2026-12-05); tail — последние строки", async () => {
    expect(await readFileRange({ path: big, offset: 10 }, [], dir)).toContain("Показаны строки 10–129")
    expect(await readFileRange({ path: small, tail: 5 }, [], dir)).toContain("Показаны строки 296–300")
  })

  it("Skeleton Guard: полное чтение без диапазона — кандидат; порог полного чтения max(настройка, 400)", () => {
    const full = extractSkeletonReadTargets({ id: "1", name: "read_file_range", arguments: { path: "a.ts" } }, 250)
    expect(full).toEqual({ rawPaths: ["a.ts"], isMulti: false, fullRead: true })
    expect(extractSkeletonReadTargets({ id: "2", name: "read_file_range", arguments: { path: "a.ts", offset: 1 } }, 250)).toBeNull()
    expect(skeletonThreshold(250, true)).toBe(READ_FULL_MAX_LINES)
    expect(skeletonThreshold(250, false)).toBe(250)
    expect(skeletonThreshold(1000, true)).toBe(1000)
  })
})

describe("Delta-Read (§3.1): дельта только при видимой базовой версии", () => {
  it("указатель recall, кап поступления и маскирование — не база; дельта цепочки — база", () => {
    const raw: ChatMessage = { role: "tool", content: "line1\nline2", toolCallId: "r1" }
    expect(baseVisibleToModel(raw)).toBe(true)
    expect(baseVisibleToModel({ ...raw, content: "[файл не менялся с вызова #1; содержимое — recall:abc]", economyOriginals: [raw] })).toBe(false)
    expect(baseVisibleToModel({ ...raw, economyStale: true })).toBe(false)
    expect(baseVisibleToModel({ ...raw, content: "[Delta-Read#1: файл менялся …]", economyOriginals: [raw] })).toBe(true)
    expect(baseVisibleToModel({ ...raw, economyOriginals: [raw] })).toBe(true)
  })
})

describe("снимки страниц (§3.4): оглавление ≤ 1,5K токенов, полный снимок — recall", () => {
  it("chrome-devtools и playwright: заголовки, ориентиры и интерактивные элементы с ref", () => {
    expect(isPageSnapshotTool("cdt__take_snapshot")).toBe(true)
    expect(isPageSnapshotTool("playwright__browser_snapshot")).toBe(true)
    expect(isPageSnapshotTool("fs__read_text_file")).toBe(false)
    const cdt = ["uid=1_0 RootWebArea \"Shop\"", ...Array.from({ length: 900 }, (_, i) => i % 3 === 0 ? `  uid=1_${i + 1} button "Купить ${i}"` : i % 3 === 1 ? `  uid=1_${i + 1} StaticText "описание товара номер ${i} с длинным текстом"` : `  uid=1_${i + 1} heading "Раздел ${i}" level="2"`)].join("\n")
    const digest = snapshotDigest(cdt, "abc123")!
    expect(digest).toBeTruthy()
    expect(estimateTextTokens(digest)).toBeLessThanOrEqual(1_500 + 50)
    expect(digest).toContain('button "Купить 0" [1_1]')
    expect(digest).toContain("heading h2")
    expect(digest).not.toContain("StaticText")
    expect(digest).toContain('recall {id:"abc123", pattern:')
    const pw = Array.from({ length: 700 }, (_, i) => `- link "Ссылка ${i}" [ref=e${i}]:\n  - /url: /page/${i}`).join("\n")
    expect(snapshotDigest(pw, "def456")).toContain('link "Ссылка 0" [e0]')
    expect(snapshotDigest("uid=1 button \"ok\"", "x")).toBeNull()
  })
})

describe("apply_patch: проверка синтаксиса до записи (§4.2, X6)", () => {
  const io = (files: Record<string, string>) => ({ exists: (p: string) => p in files, read: (p: string) => files[p]! })

  it("новая синтаксическая ошибка — отказ PreExecutionError с 3 строками контекста; файлы не трогаются", () => {
    let error: unknown
    try { patchSyntaxRegressions([{ path: "/p/a.ts", content: "export function f() {\n  return 1\n\nexport const x = 2\n" }], io({ "/p/a.ts": "export function f() {\n  return 1\n}\n" })) } catch (e) { error = e }
    expect(isPreExecutionError(error)).toBe(true)
    expect(String(error instanceof Error ? error.message : error)).toContain("/p/a.ts:")
    expect(String(error instanceof Error ? error.message : error)).toContain("ни один файл не изменён")
  })

  it("файл, сломанный до правки, и форматы без парсера не блокируются; JSON проверяется", () => {
    expect(() => patchSyntaxRegressions([{ path: "/p/b.ts", content: "let = ;" }], io({ "/p/b.ts": "let = ;;" }))).not.toThrow()
    expect(() => patchSyntaxRegressions([{ path: "/p/c.go", content: "func (" }], io({}))).not.toThrow()
    expect(() => patchSyntaxRegressions([{ path: "/p/d.json", content: "{\"a\": }" }], io({}))).toThrow()
    expect(() => patchSyntaxRegressions([{ path: "/p/e.ts", remove: true }], io({ "/p/e.ts": "x" }))).not.toThrow()
  })
})

describe("repo map (§4.3): персонализированный PageRank", () => {
  it("импортируемый центр выше листьев; фокус смещает ранг к своим файлам", () => {
    const edges: Array<[number, number]> = [[2, 1], [3, 1], [4, 1], [5, 4]]
    const plain = personalizedPageRank([1, 2, 3, 4, 5], edges)
    expect(plain.get(1)!).toBeGreaterThan(plain.get(2)!)
    const focused = personalizedPageRank([1, 2, 3, 4, 5], edges, new Set([5]))
    expect(focused.get(4)!).toBeGreaterThan(plain.get(4)!)
  })
})

describe("кэш (§3.3): пачки маскирования, порог по росту, TTL продолжения", () => {
  const msg = (id: string, size: number): ChatMessage => ({ role: "tool", content: "x".repeat(size), toolCallId: id, economySource: id })

  it(`маскирование пачками: меньше clearAtLeast (${8000}) токенов — ничего; пачка — всё; холодный кэш — сразу`, () => {
    expect(CONTEXT_TABLE.quality.clearAtLeast).toBe(8000)
    const messages = [msg("a", 4000), msg("b", 4000)]
    const econ = { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 }
    const count = (m: ChatMessage) => m.content.length
    const one = computeStaleAllow({ messages, candidateIds: ["b"], countMessage: count, freeRewrite: false, staleEcon: econ, clearAtLeast: 8000 })
    expect(one.staleAllow.size).toBe(0)
    const both = computeStaleAllow({ messages, candidateIds: ["a", "b"], countMessage: count, freeRewrite: false, staleEcon: econ, clearAtLeast: 8000 })
    expect(both.staleTokens).toBeGreaterThanOrEqual(8000)
    const cold = computeStaleAllow({ messages, candidateIds: ["b"], countMessage: count, freeRewrite: true, staleEcon: econ, clearAtLeast: 8000 })
    expect(cold.staleAllow.has("b")).toBe(true)
  })

  it("порог по росту после компакции: сохранённый префикс выше R не вызывает компакцию снова (body_after_prefix)", () => {
    const budget = new ContextBudget({ maxContextTokens: 100_000, maxOutputTokens: 4_000, vision: "none", toolCalling: "native" })
    const base = ContextPolicy(budget.snapshot(10_000), budget.capabilities, "economy")
    const retained = base.R + 2_000
    const justAfter = ContextPolicy(budget.snapshot(retained + 1_000), budget.capabilities, "economy", { retainedAfterCompaction: retained })
    expect(justAfter.reason === "threshold").toBe(false)
    const grown = ContextPolicy(budget.snapshot(retained + Math.max(base.S, base.T - base.R) + 10), budget.capabilities, "economy", { retainedAfterCompaction: retained })
    expect(grown.shouldCompact).toBe(true)
  })

  it("автопродолжение: пауза не дольше остатка TTL кэша (X8); ожидание 429 — своё окно", () => {
    const facts = (over: Partial<TurnFinishedFacts>): TurnFinishedFacts => ({ continueAcrossTurns: true, planTurn: false, stopped: false, failed: false, transient: false, rateLimit: false, rateLimitWaitMs: 0, accepted: false, realProgress: false, progressKey: "k", actions: "ok", ...over })
    const record = goalOf({})
    const now = 1_000_000
    const stagnant = { ...record, phase: { ...record.phase, status: "waiting_continue" as const, stagnant: 3, progressKey: "k", kicks: 1 } }
    const capped = reduceGoal({ record: stagnant }, { type: "TURN_FINISHED", facts: facts({ cacheTtlRemainingMs: 60_000 }) }, { now })
    expect((capped.record.phase.nextAt ?? 0) - now).toBeLessThanOrEqual(60_000)
    const free = reduceGoal({ record: stagnant }, { type: "TURN_FINISHED", facts: facts({}) }, { now })
    expect((free.record.phase.nextAt ?? 0) - now).toBeGreaterThan(60_000)
  })
})

describe("resource_link (§7.1, долг 7.4): одной строкой с размером", () => {
  it("имя, адрес, тип и размер; встроенный resource с текстом — текст", () => {
    expect(resourceLinkLine({ type: "resource_link", uri: "mcp-hub://archive/r1", name: "вывод", mimeType: "text/plain", size: 2048 })).toBe("[ресурс «вывод»: mcp-hub://archive/r1 (text/plain, 2 КБ)]")
    expect(resourceLinkLine({ type: "resource", resource: { uri: "file:///a", text: "привет" } })).toBe("привет")
    expect(resourceLinkLine({ type: "text", text: "x" })).toBeNull()
  })
})
