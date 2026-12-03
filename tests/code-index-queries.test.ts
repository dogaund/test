/**
 * [sqlite]/[unit] Запросы к кодовому индексу: code_refs и параметры, module-resolver (JSONC, extends, #imports, mtime), LRU/idle-TTL пул сервисов, сервис на temp-проекте, SQL-фильтры до LIMIT, покрытие «не найдено ≠ проверено», гибридный роутер, repo_map, symbolsIntactAfterShift.
 *
 * ARCH5 §4.2: поддомен бывшего набора `code-index-lifecycle` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, expect, it, afterAll, beforeAll, vi } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "node:os"
import { closeCodeIndexes, codeIndexFor, codeIndexServices, CODE_INDEX_POOL } from "@/lib/mcp-hub/code-index/service"
import { buildNativeTools, CODE_INDEX_TOOL_NAMES, NATIVE_TOOL_NAMES } from "@/lib/mcp-hub/native-tools"
import { openCodeGraphDbWrite, commitFileGraph, rebindEdges } from "@/lib/mcp-hub/code-index/schema"
import { clearResolverCaches, resolveImport } from "@/lib/mcp-hub/code-index/module-resolver"
import { parseFileGraph } from "@/lib/mcp-hub/code-index/indexer-core"
import { routeByExtension } from "../lib/mcp-hub/code-index/hybrid-code-router"
import { isReadOnlyTool } from "@/lib/mcp-hub/agent/classify"
import { EXPLORE_TOOL_WHITELIST } from "@/lib/mcp-hub/delegate/meta"
import type { ChatMessage } from "@/lib/mcp-hub/delegate/llm-client"
import { refreshFileObservations, staleFileReads } from "@/lib/mcp-hub/agent/file-observations"

describe("миграции схемы, code_refs, module-resolver, LRU-пул", () => {/**
 * c20 (аудит «MCP Hub tz13-c19 и ТЗ-c18»): приёмочные тесты фиксов
 * кодового индекса и persistMode.
 *
 *  P0-1 — миграция схемы БД: schema_version/user_version читаются ДО записи
 *         новой версии, v1-база пересоздаётся, старые данные не выживают.
 *  P1-1 — code_refs({symbol}) без path: глобальный поиск определений по
 *         symbols + edges (агент не откатывается на grep_files).
 *  P1-2 — module-resolver: JSONC-комментарии в tsconfig, цепочка extends,
 *         TS ESM-переписывание ./foo.js → foo.ts, mtime-инвалидация кэшей.
 *  P1-4 — LRU-пул сервисов индекса: максимум 4 проекта, idle-TTL 10 минут.
 *  P2-2 — прокидка параметров схем: exportedOnly/includeImports у
 *         code_outline, path/exportedOnly у code_search, direction/depth/
 *         includeLexical и алиасы import { X as Y } у code_refs.
 */

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

describe("c20 · P1-1/P2-2: code_refs и прокидка параметров", () => {
  function makeRefsProject(): string {
    const root = mkdtempSync(path.join(tmpdir(), "c20-refs-"))
    fs.mkdirSync(path.join(root, "lib"), { recursive: true })
    fs.writeFileSync(path.join(root, "lib", "utils.ts"), [
      "export function formatPrice(cents: number): string {",
      "  return (cents / 100).toFixed(2);",
      "}",
      "export const TAX_RATE = 0.2;",
    ].join("\n"))
    fs.writeFileSync(path.join(root, "lib", "internal.ts"), [
      "function hiddenHelper(value: number): number {",
      "  return value * 2;",
      "}",
      "export function publicApi(value: number): number {",
      "  return hiddenHelper(value);",
      "}",
    ].join("\n"))
    fs.writeFileSync(path.join(root, "cart.ts"), [
      'import { formatPrice } from "./lib/utils";',
      "export function cartTotal(cents: number): string {",
      "  return formatPrice(cents);",
      "}",
    ].join("\n"))
    fs.writeFileSync(path.join(root, "checkout.ts"), [
      'import { formatPrice as money } from "./lib/utils";',
      "export function renderReceipt(cents: number): string {",
      "  return money(cents);",
      "}",
    ].join("\n"))
    // Транзитивный уровень d2: app.ts тянет cart.ts, который тянет lib/utils.ts.
    fs.writeFileSync(path.join(root, "app.ts"), [
      'import { cartTotal } from "./cart";',
      "export function renderApp(cents: number): string {",
      "  return cartTotal(cents);",
      "}",
    ].join("\n"))
    return root
  }

  it("P1-1: {symbol} без path — единственное определение даёт полный вид (тело + связи)", async () => {
    const root = makeRefsProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const refs = await service.getRefs(undefined, { symbol: "formatPrice" })
    expect(refs).toBeTruthy()
    expect(refs!).toContain("REFS formatPrice")
    expect(refs!).toContain("lib/utils.ts")
    // Тело символа (3 строки — в пределах авто-лимита 120).
    expect(refs!).toContain("(cents / 100).toFixed(2);")
    // Импортёры и связи: cart.ts и checkout.ts видны.
    expect(refs!).toContain("cart.ts")
    expect(refs!).toContain("checkout.ts")
    await service.close()
  })

  it("P1-1: несколько определений — список DEFINITIONS + подсказка уточнить", async () => {
    const root = makeRefsProject()
    fs.writeFileSync(path.join(root, "pricing.ts"), 'export function formatPrice(cents: number): string {\n  return "€" + cents;\n}\n')
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const refs = await service.getRefs(undefined, { symbol: "formatPrice" })
    expect(refs).toBeTruthy()
    expect(refs!).toContain("определений в проекте: 2")
    expect(refs!).toContain("DEFINITIONS:")
    expect(refs!).toContain("lib/utils.ts")
    expect(refs!).toContain("pricing.ts")
    await service.close()
  })

  it("P1-1: несуществующий символ — детерминированная подсказка, не null-тишина", async () => {
    const root = makeRefsProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const refs = await service.getRefs(undefined, { symbol: "noSuchSymbolAnywhere" })
    expect(refs).toContain("не найден в индексе проекта")
    await service.close()
  })

  it("P2-2: алиас import { X as Y } показывается в графе символа", async () => {
    const root = makeRefsProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const refs = await service.getRefs(path.join(root, "lib", "utils.ts"), { symbol: "formatPrice" })
    expect(refs).toBeTruthy()
    expect(refs!).toContain("АЛИАСЫ ИМПОРТЁРОВ")
    expect(refs!).toContain("money")
    expect(refs!).toContain("(alias of formatPrice)")
    await service.close()
  })

  it("P2-2: direction=dependencies скрывает импортёров; depth даёт транзитивность", async () => {
    const root = makeRefsProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const deps = await service.getRefs(path.join(root, "lib", "utils.ts"), { direction: "dependencies" })
    expect(deps).toBeTruthy()
    expect(deps!).not.toContain("Импортируют")
    const dependents = await service.getRefs(path.join(root, "lib", "utils.ts"), { direction: "dependents", depth: 3 })
    expect(dependents).toBeTruthy()
    expect(dependents!).toContain("Импортируют (direct: 2)")
    expect(dependents!).not.toContain("Зависимости (")
    // Транзитивный уровень d2: checkout.ts тянет cart.ts, который тянет utils.ts.
    expect(dependents!).toContain("[d2]")
    await service.close()
  })

  it("P2-2: code_outline — exportedOnly прячет неэкспортированные, includeImports убирает связи", async () => {
    const root = makeRefsProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const plain = await service.getOutline(path.join(root, "lib", "internal.ts"))
    expect(plain).toContain("hiddenHelper")
    const exported = await service.getOutline(path.join(root, "lib", "internal.ts"), { exportedOnly: true })
    expect(exported).toContain("publicApi")
    expect(exported).not.toContain("hiddenHelper")
    const withImports = await service.getOutline(path.join(root, "cart.ts"))
    expect(withImports).toContain("Внешние связи:")
    const noImports = await service.getOutline(path.join(root, "cart.ts"), { includeImports: false })
    expect(noImports).not.toContain("Внешние связи:")
    await service.close()
  })

  it("P2-2: code_search — path сужает поиск, exportedOnly фильтрует", async () => {
    const root = makeRefsProject()
    fs.writeFileSync(path.join(root, "pricing.ts"), 'export function formatPrice(cents: number): string {\n  return "€" + cents;\n}\n')
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const all = await service.searchSymbols("formatPrice", {})
    expect(all).toContain("lib/utils.ts")
    expect(all).toContain("pricing.ts")
    const inLib = await service.searchSymbols("formatPrice", { path: "lib" })
    expect(inLib).toContain("utils.ts")
    expect(inLib).not.toContain("pricing.ts")
    const helper = await service.searchSymbols("hiddenHelper", {})
    expect(helper).toContain("internal.ts")
    const helperExported = await service.searchSymbols("hiddenHelper", { exportedOnly: true })
    expect(helperExported).toContain("не найдено")
    await service.close()
  })
})

describe("c20 · P1-2: module-resolver (JSONC, extends, TS ESM, mtime)", () => {
  it("комментарии в tsconfig не ломают paths; extends и baseUrl наследуются", () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-resolver-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { baseUrl: "." } }, null, 2))
    fs.writeFileSync(path.join(root, "tsconfig.json"), [
      "{",
      "  // JSONC: комментарии в конфиге раньше молча ломали JSON.parse и paths",
      "  \"extends\": \"./tsconfig.base.json\",",
      "  \"compilerOptions\": {",
      "    \"baseUrl\": \".\",",
      "    \"paths\": { \"@/*\": [\"src/*\"] }",
      "  }",
      "}",
    ].join("\n"))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "impl.ts"), "export const impl = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    const alias = resolveImport(from, "@/widget", { projectRoot: root })
    expect(alias.kind).toBe("file")
    expect(alias.absPath).toContain("widget.ts")
    // TS ESM-конвенция: './impl.js' указывает на исходник impl.ts.
    const esm = resolveImport(from, "./impl.js", { projectRoot: root })
    expect(esm.kind).toBe("file")
    expect(esm.absPath).toContain("impl.ts")
  })

  it("mtime-инвалидация: правка tsconfig подхватывается без перезапуска", () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-resolver-mtime-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("file")

    // Правим конфиг: теперь только @x/*. mtime принудительно сдвигаем в будущее
    // (внутри одной миллисекунды кэш имел право считать файл неизменным).
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@x/*": ["src/*"] } } }, null, 2))
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(root, "tsconfig.json"), future, future)

    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("external")
    expect(resolveImport(from, "@x/other", { projectRoot: root }).kind).toBe("file")
  })
})

describe("c20 · P1-4: LRU-пул сервисов индекса", () => {
  it("максимум 4 проекта одновременно, лишние вытесняются (LRU)", async () => {
    await closeCodeIndexes()
    const roots: string[] = []
    for (let i = 0; i < 6; i++) {
      const root = mkdtempSync(path.join(tmpdir(), `c20-pool-${i}-`))
      fs.writeFileSync(path.join(root, `mod${i}.ts`), `export const marker${i} = ${i}\n`)
      roots.push(root)
    }
    for (const root of roots) {
      await codeIndexFor(root, settings).ensureIndexed()
    }
    const registry = codeIndexServices()
    expect(CODE_INDEX_POOL.max).toBe(4)
    expect(CODE_INDEX_POOL.idleTtlMs).toBe(10 * 60_000)
    expect(registry.size).toBeLessThanOrEqual(CODE_INDEX_POOL.max)
    // Вытесненные корни действительно покинули реестр.
    const remaining = new Set(registry.keys())
    for (const root of roots.slice(0, 2)) expect(remaining.has(root)).toBe(false)
    await closeCodeIndexes()
    expect(codeIndexServices().size).toBe(0)
  })
})

/* Аудит тестов ARCH4 (§3): describe «бюджет хода терминален для persistMode»
 * (исходы budget/final/recovery-stuck через terminalPersistOutcome) слит в
 * ЕДИНУЮ таблицу кодов причин в tz13-c16-audit-fixes.test.ts — дубль удалён.
 * Реальный сценарий бюджета через сессионный обработчик остаётся в
 * agent-goal-persist.test.ts (endReason=budget → blocked без авто-пинка). */
})

describe("перепривязка рёбер и сервис индекса на temp-проекте", () => {/**
 * tz13-c22, Этап 2 (кодовый индекс): приёмочные тесты B-05…B-09, B-17
 * и E-03/E-06a. Реальная SQLite на temp-каталоге, без воркера (fallback).
 */

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })
let root = ""
const write = (rel: string, text: string) => {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return abs
}
const parse = (abs: string) => parseFileGraph({ absPath: abs, relPath: path.relative(root, abs).split(path.sep).join("/"), projectRoot: root, text: fs.readFileSync(abs, "utf8"), mtimeMs: fs.statSync(abs).mtimeMs, sizeBytes: fs.statSync(abs).size })

beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "c22-idx-")) })
afterAll(async () => { await closeCodeIndexes(); fs.rmSync(root, { recursive: true, force: true }) })

describe("B-06/B-07/B-08/B-09/B-17: сервис индекса на temp-проекте", () => {
  it("B-06: удалённый файл исчезает из поиска/оглавления немедленно", async () => {
    write("temp.ts", "export function tempFn() { return 42 }\n")
    const service = codeIndexFor(root, settings)
    await service.reindexFilesNow([path.join(root, "temp.ts")])
    await service.ensureIndexed()
    expect(await service.searchSymbols("tempFn", { limit: 5 })).toContain("temp.ts")
    expect(await service.getOutline("temp.ts")).toBeTruthy()
    fs.rmSync(path.join(root, "temp.ts"))
    await service.reindexFilesNow([path.join(root, "temp.ts")])
    expect(await service.searchSymbols("tempFn", { limit: 5 })).not.toContain("temp.ts")
    expect(await service.getOutline("temp.ts")).toBeNull()
  })

  it("B-08: getOutline одиночного файла не ждёт полного скана (замедленный ensureIndexed)", async () => {
    write("slow1.ts", "export const a = 1;\n")
    write("slow2.ts", "export const b = 2;\n")
    const service = codeIndexFor(root, settings)
    // Первый файл индексируем точечно, второй оставляем «холодным».
    await service.reindexFilesNow([path.join(root, "slow1.ts")])
    const started = Date.now()
    const outline = await service.getOutline("slow1.ts")
    expect(outline).toBeTruthy()
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it("B-09a: import-aware резолв global: — CALLS идёт к импортированному символу", () => {
    write("modA.ts", "export function render() { return 'A' }\n")
    write("modB.ts", "export function render() { return 'B' }\n")
    write("consumer.ts", "import { render } from './modB'\nexport function view() { return render() }\n")
    const dbPath = path.join(root, "graph2.sqlite")
    const db = openCodeGraphDbWrite(dbPath)
    for (const rel of ["modA.ts", "modB.ts", "consumer.ts"]) commitFileGraph(db, parse(path.join(root, rel)))
    rebindEdges(db)
    const calls = db.prepare(
      "SELECT tf.rel_path AS target FROM edges e JOIN files f ON f.file_id=e.from_file_id JOIN files tf ON tf.file_id=e.to_file_id WHERE f.rel_path='consumer.ts' AND e.edge_kind='CALLS' AND e.to_symbol_id IS NOT NULL",
    ).all() as Array<{ target: string }>
    expect(calls.some(row => row.target === "modB.ts")).toBe(true)
    expect(calls.some(row => row.target === "modA.ts")).toBe(false)
    db.close()
  })

  it("B-09b: includeBody:true жёстко ограничен 120 строками с маркером обрезки", async () => {
    const long = ["export function big() {", ...Array.from({ length: 250 }, (_, i) => `  const x${i} = ${i};`), "}", ""].join("\n")
    write("big.ts", long)
    const service = codeIndexFor(root, settings)
    await service.reindexFilesNow([path.join(root, "big.ts")])
    const refs = await service.getRefs("big.ts", { symbol: "big", includeBody: true, maxRefs: 5 })
    expect(refs).toBeTruthy()
    expect((refs!.match(/^\s*\d+\s/gm) ?? []).length).toBeLessThanOrEqual(125)
    expect(refs).toContain("тело обрезано")
  })

  it("B-17: symbolicFocusedExcerpt укладывается в бюджет по estimateTextTokens", async () => {
    const dense = ["// Комментарий на русском: кнопка оплаты", "export function dense() {"]
    for (let i = 0; i < 120; i++) dense.push(`  const value${i} = compute(${i}, «данные»); // кириллица`)
    dense.push("}", "")
    write("dense.ts", dense.join("\n"))
    const service = codeIndexFor(root, settings)
    await service.reindexFilesNow([path.join(root, "dense.ts")])
    service.bumpDirtyEpoch()
    const excerpt = await service.symbolicFocusedExcerpt("dense.ts", [[1, 30]], 2000)
    expect(excerpt).toBeTruthy()
    const estimate = (await import("@/lib/mcp-hub/agent/token-estimate")).estimateTextTokens
    expect(estimate(excerpt!)).toBeLessThanOrEqual(900)
  })

  it("E-03b: getRepoMap укладывается в maxTokens и ставит центральные модули выше листовых", async () => {
    write("hub-center.ts", "export function core() { return 1 }\n")
    for (let i = 0; i < 6; i++) write(`leaf-${i}.ts`, `import { core } from './hub-center'\nexport const leaf${i} = core()\n`)
    const service = codeIndexFor(root, settings)
    service.bumpDirtyEpoch()
    await service.reindexFilesNow([path.join(root, "hub-center.ts"), ...Array.from({ length: 6 }, (_, i) => path.join(root, `leaf-${i}.ts`))])
    const map = await service.getRepoMap({ maxTokens: 700 })
    expect(map).toBeTruthy()
    const estimate = (await import("@/lib/mcp-hub/agent/token-estimate")).estimateTextTokens
    expect(estimate(map!)).toBeLessThanOrEqual(700)
    expect(map!.indexOf("hub-center.ts")).toBeLessThan(map!.indexOf("leaf-0.ts"))
  })

  it("B-02: schema v3 мигрирует старую БД", () => {
    const dbPath = path.join(root, "old-v2.sqlite")
    const db = openCodeGraphDbWrite(dbPath)
    db.pragma("user_version = 2")
    db.close()
    const reopened = openCodeGraphDbWrite(dbPath)
    expect(reopened.pragma("user_version", { simple: true })).toBe(5)
    reopened.close()
  })
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {describe("P1-09 / I2: статус покрытия индекса — «не найдено» ≠ «проверено»", () => {
  it("coverage() отражает dirty-эпоху (stale) и не перетирается завершившимся сканом", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "cov-"))
    try {
      fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1\n")
      const service = codeIndexFor(root, () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 }))
      // До скана: stale (никогда не сканировался / dirty-эпоха).
      expect(["stale", "building", "partial"]).toContain(service.coverage())
      await service.ensureIndexed()
      await service.waitCommits()
      expect(service.coverage()).toBe("fresh")
      // Консольная команда переписала файлы: dirty-эпоха снова stale.
      service.bumpDirtyEpoch()
      expect(service.coverage()).toBe("stale")
      closeCodeIndexes()
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("пустой поиск при не-fresh покрытии помечен честно (не «просто не найдено»)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "search-"))
    try {
      fs.writeFileSync(path.join(root, "a.ts"), "export const alpha = 1\n")
      const service = codeIndexFor(root, () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 }))
      const text = await service.searchSymbols("zzzNope", {})
      expect(text).toContain("zzzNope")
      if (service.coverage() !== "fresh") {
        expect(text).toContain("не доказывает отсутствия")
      }
      closeCodeIndexes()
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})

describe("P2-02: гибридный роутер — честный redirect вместо обещания проксирования", () => {
  it("external-контур: сообщение говорит ПРЯМОЙ вызов, а не «проксирован»", () => {
    const decision = routeByExtension("/proj/main.go", { externalCodeMcpEnabled: true })
    expect(decision.contour).toBe("external")
    expect(decision.message).toContain("не проксируется")
    expect(decision.message).toContain("grep_files")
  })

  it("без внешнего MCP: hint с рабочей альтернативой", () => {
    const decision = routeByExtension("/proj/main.rs", { externalCodeMcpEnabled: false })
    expect(decision.contour).toBe("hint")
    expect(decision.message).toContain("grep_files")
  })
})
})

describe("из c22-rev2-audit-fixes", () => {let root = ""

beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "c22r2-")) })
afterAll(async () => { await closeCodeIndexes(); fs.rmSync(root, { recursive: true, force: true }) })

/* -------------------------------- P0-3/P1-6 ------------------------------ */

describe("P1-6: repo_map — контракт инструмента", () => {
  it("repo_map объявлен как нативный read-only инструмент кодового индекса", () => {
    expect(NATIVE_TOOL_NAMES.has("repo_map")).toBe(true)
    expect(CODE_INDEX_TOOL_NAMES.has("repo_map")).toBe(true)
    const def = buildNativeTools().find(t => t.name === "repo_map")
    expect(def).toBeTruthy()
    expect(def!.description).toContain("REPO MAP")
    expect(isReadOnlyTool("repo_map")).toBe(true)
    expect(EXPLORE_TOOL_WHITELIST).toContain("repo_map")
  })

})
})

describe("из tz13-c20-audit-fixes", () => {const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

/* ----------------------------- P0: configDirCache ----------------------- */

describe("tz13-c20 · P0: configDirCache не смешивает package.json и tsconfig.json", () => {
  function mixedProject(): string {
    const root = mkdtempSync(path.join(tmpdir(), "c20-p0-mixed-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p0", imports: { "#lib/*": "src/*" } }, null, 2))
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1\n")
    fs.writeFileSync(path.join(root, "app.ts"), "export const app = 1\n")
    return root
  }

  it("package.json закэширован первым — tsconfig paths всё ещё резолвятся (и наоборот)", () => {
    const root = mixedProject()
    clearResolverCaches()
    const from = path.join(root, "app.ts")
    // Шаг 1: #imports — в кэш каталога попадает package.json.
    const priv = resolveImport(from, "#lib/widget", { projectRoot: root })
    expect(priv.kind).toBe("file")
    expect(priv.absPath).toContain("widget.ts")
    // Шаг 2: tsconfig paths — раньше кэш отдавал package.json вместо tsconfig.json.
    const alias = resolveImport(from, "@/widget", { projectRoot: root })
    expect(alias.kind).toBe("file")
    expect(alias.absPath).toContain("widget.ts")

    // Обратный порядок на свежем проекте: tsconfig первым, package.json вторым.
    const root2 = mixedProject()
    clearResolverCaches()
    const from2 = path.join(root2, "app.ts")
    expect(resolveImport(from2, "@/widget", { projectRoot: root2 }).kind).toBe("file")
    const priv2 = resolveImport(from2, "#lib/widget", { projectRoot: root2 })
    expect(priv2.kind).toBe("file")
    expect(priv2.absPath).toContain("widget.ts")
  })

  it("отрицательный кэш одного конфига не вытесняет положительный другого (подкаталог)", () => {
    // Только tsconfig.json: отрицательный поиск package.json не должен
    // ломать резолвинг @/* из подкаталога.
    const root = mkdtempSync(path.join(tmpdir(), "c20-p0-ts-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("file")
    // Поиск package.json уходит до корня ФС и кэширует «нет» для всей цепочки.
    expect(resolveImport(from, "#lib/widget", { projectRoot: root }).kind).toBe("external")
    // Раньше отрицательная запись вытесняла tsconfig: @/other отваливался.
    expect(resolveImport(from, "@/other", { projectRoot: root }).kind).toBe("file")
  })

  it("отрицательный кэш tsconfig не вытесняет package.json #imports (подкаталог)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-p0-pkg-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    // Цель резолвится от каталога package.json (Node-семантика, см. followup
    // ниже): файлы в src/ → "./src/*", а не "./*" от каталога файла.
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p0", imports: { "#lib/*": "./src/*" } }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    expect(resolveImport(from, "#lib/widget", { projectRoot: root }).kind).toBe("file")
    // Поиск tsconfig уходит до корня ФС и кэширует «нет».
    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("external")
    // Раньше отрицательная запись вытесняла package.json: #lib/other отваливался.
    expect(resolveImport(from, "#lib/other", { projectRoot: root }).kind).toBe("file")
  })
})

/* ----- Followup (вне рамок аудита): #imports — полные значения целей ----- */

describe("tz13-c20 · followup: #imports поддерживает массивы, условия и цепочки", () => {
  function pkgProject(imports: Record<string, unknown>): string {
    const root = mkdtempSync(path.join(tmpdir(), "c20-imp-"))
    fs.mkdirSync(path.join(root, "src", "nested"), { recursive: true })
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p", imports }, null, 2))
    return root
  }

  it("массив-фоллбэк: первая резолвящаяся альтернатива, null пропускается", () => {
    const root = pkgProject({ "#cfg": ["./src/missing.ts", null, "./src/real.ts"] })
    fs.writeFileSync(path.join(root, "src", "real.ts"), "export const real = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const r = resolveImport(path.join(root, "src", "app.ts"), "#cfg", { projectRoot: root })
    expect(r.kind).toBe("file")
    expect(r.absPath).toContain("real.ts")
  })

  it("объект условий: node прежде browser; default — фоллбэк при промахе node", () => {
    const root = pkgProject({
      "#dep": { node: "./src/node-impl.ts", browser: "./src/web.ts", default: "./src/fb.ts" },
      "#fb": { node: "./src/missing.ts", default: "./src/fb.ts" },
    })
    fs.writeFileSync(path.join(root, "src", "node-impl.ts"), "export const a = 1\n")
    fs.writeFileSync(path.join(root, "src", "web.ts"), "export const b = 1\n")
    fs.writeFileSync(path.join(root, "src", "fb.ts"), "export const c = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    const dep = resolveImport(from, "#dep", { projectRoot: root })
    expect(dep.kind).toBe("file")
    expect(dep.absPath).toContain("node-impl.ts")
    const fb = resolveImport(from, "#fb", { projectRoot: root })
    expect(fb.kind).toBe("file")
    expect(fb.absPath).toContain("fb.ts")
  })

  it("цепочка \"#a\" → \"#b\" резолвится; цикл не зацикливается", () => {
    const root = pkgProject({ "#a": "#b", "#b": "./src/b.ts", "#x": "#y", "#y": "#x" })
    fs.writeFileSync(path.join(root, "src", "b.ts"), "export const b = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    const chain = resolveImport(from, "#a", { projectRoot: root })
    expect(chain.kind).toBe("file")
    expect(chain.absPath).toContain("b.ts")
    // Цикл #x → #y → #x обрезается seen-множеством: спецификатор уходит
    // во внешние (раньше нестроковая цель молча пропускалась — тоже external).
    const cycle = resolveImport(from, "#x", { projectRoot: root })
    expect(cycle.kind).toBe("external")
  })

  it("цели резолвятся от каталога package.json, а не от импортирующего файла", () => {
    const root = pkgProject({ "#lib/*": "./src/*" })
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const w = 1\n")
    fs.writeFileSync(path.join(root, "src", "nested", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    // Файл вложен в src/nested — цель всё равно считается от корня пакета:
    // раньше базой был каталог файла (src/nested/widget — промах).
    const r = resolveImport(path.join(root, "src", "nested", "app.ts"), "#lib/widget", { projectRoot: root })
    expect(r.kind).toBe("file")
    expect(r.absPath).toBe(path.join(root, "src", "widget.ts"))
  })

  it("bare-цель перенаправляется на внешний пакет; точный ключ прежде паттерна", () => {
    const root = pkgProject({ "#lib/widget": "./src/exact.ts", "#lib/*": "./src/pattern/*", "#dep": "lodash-es" })
    fs.mkdirSync(path.join(root, "src", "pattern"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "exact.ts"), "export const e = 1\n")
    fs.writeFileSync(path.join(root, "src", "pattern", "widget.ts"), "export const p = 1\n")
    fs.writeFileSync(path.join(root, "src", "pattern", "other.ts"), "export const o = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "src", "app.ts")
    const ext = resolveImport(from, "#dep", { projectRoot: root })
    expect(ext.kind).toBe("external")
    expect(ext.spec).toBe("lodash-es")
    // Точный ключ #lib/widget выигрывает у паттерна #lib/* (Node-семантика).
    const exact = resolveImport(from, "#lib/widget", { projectRoot: root })
    expect(exact.kind).toBe("file")
    expect(exact.absPath).toContain("exact.ts")
    // Паттерн по-прежнему работает для остальных спецификаторов.
    const pat = resolveImport(from, "#lib/other", { projectRoot: root })
    expect(pat.kind).toBe("file")
    expect(pat.absPath).toContain("pattern")
  })

  it("TS ESM-цель './impl.js' находит исходник impl.ts (как относительные)", () => {
    const root = pkgProject({ "#impl": "./src/impl.js" })
    fs.writeFileSync(path.join(root, "src", "impl.ts"), "export const impl = 1\n")
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const r = resolveImport(path.join(root, "src", "app.ts"), "#impl", { projectRoot: root })
    expect(r.kind).toBe("file")
    expect(r.absPath).toContain("impl.ts")
  })
})

/* --------------------- P2: mtime всей цепочки extends -------------------- */

describe("tz13-c20 · P2: mtime-валидация всей цепочки extends", () => {
  it("правка БАЗОВОГО tsconfig (extends) инвалидирует кэш без перезапуска", () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-ext-mtime-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    // paths живут только в базовом конфиге — дочерний лишь наследует.
    fs.writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2))
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json" }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "src", "other.ts"), "export const other = 1\n")
    fs.writeFileSync(path.join(root, "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "app.ts")
    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("file")

    // Правим БАЗОВЫЙ конфиг: mtime дочернего не меняется. Раньше кэш
    // валидировался только по дочернему tsconfig.json и молча отдавал
    // устаревшие paths.
    fs.writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@x/*": ["src/*"] } } }, null, 2))
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(root, "tsconfig.base.json"), future, future)

    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("external")
    expect(resolveImport(from, "@x/other", { projectRoot: root }).kind).toBe("file")
  })

  it("появление отсутствовавшей цели extends инвалидирует кэш", () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-ext-miss-"))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    // Цель extends пока не существует — paths нет ни в одном конфиге.
    fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./tsconfig.base.json" }, null, 2))
    fs.writeFileSync(path.join(root, "src", "widget.ts"), "export const widget = 1\n")
    fs.writeFileSync(path.join(root, "app.ts"), "export const app = 1\n")
    clearResolverCaches()
    const from = path.join(root, "app.ts")
    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("external")

    // Базовый конфиг появился: кэш цепочки обязан это заметить.
    fs.writeFileSync(path.join(root, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }, null, 2))
    const future = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(root, "tsconfig.base.json"), future, future)

    expect(resolveImport(from, "@/widget", { projectRoot: root }).kind).toBe("file")
  })
})

/* ------------------- P1: folderOverview — глубина до LIMIT -------------- */

describe("tz13-c20 · P1: folderOverview фильтрует глубину в SQL до LIMIT", () => {
  function deepProject(): string {
    const root = mkdtempSync(path.join(tmpdir(), "c20-depth-"))
    fs.mkdirSync(path.join(root, "hub"), { recursive: true })
    // 6 «глубоких» хабов (глубина 2), каждый импортирован ровно двумя
    // другими → in_degree 2 — они доминируют в топе по in_degree.
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(root, "hub", `h${i}.ts`), `export const h${i} = ${i}\n`)
    }
    for (let i = 0; i < 6; i++) {
      const a = (i + 1) % 6
      const b = (i + 2) % 6
      fs.writeFileSync(path.join(root, "hub", `u${i}.ts`), `import { h${a} } from "./h${a}";\nimport { h${b} } from "./h${b}";\nexport const u${i} = 1\n`)
    }
    // Мелкие файлы в самом корне (глубина 1) с in_degree ≤ 1.
    fs.writeFileSync(path.join(root, "r1.ts"), "export const r1 = 1\n")
    fs.writeFileSync(path.join(root, "r2.ts"), 'import { r1 } from "./r1";\nexport const r2 = 1\n')
    fs.writeFileSync(path.join(root, "r3.ts"), "export const r3 = 1\n")
    return root
  }

  it("maxDepth=1 при доминировании глубоких файлов: обзор не пуст (раньше null)", async () => {
    const root = deepProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    // maxFiles=5: раньше LIMIT 5 брал топ по in_degree (5 хабов глубины 2),
    // JS-фильтр глубины вычищал его до пустоты → ложно null.
    const overview = await service.getOutline(root, { maxDepth: 1, maxFiles: 5 })
    expect(overview).toBeTruthy()
    expect(overview!).toContain("r1.ts")
    expect(overview!).toContain("r2.ts")
    expect(overview!).not.toContain("hub/")
    expect(overview!).toContain("глубина ≤ 1")
    await service.close()
  })

  it("maxDepth=2 включает хабы; сортировка центральных модулей по in_degree", async () => {
    const root = deepProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const overview = await service.getOutline(root, { maxDepth: 2, maxFiles: 40 })
    expect(overview).toBeTruthy()
    expect(overview!).toContain("hub/h0.ts")
    expect(overview!).toContain("Центральные модули")
    await service.close()
  })
})

/* --------------- P1: searchSymbols — фильтры в SQL до LIMIT ------------- */

describe("tz13-c20 · P1: searchSymbols применяет path/exportedOnly в SQL до LIMIT", () => {
  function frequentProject(): string {
    const root = mkdtempSync(path.join(tmpdir(), "c20-freq-"))
    fs.mkdirSync(path.join(root, "lib"), { recursive: true })
    // 10 коротких exact-«dup» символов вне lib — в FTS ранжируются ВЫШЕ
    // длинного имени (BM25 штрафует длину колонки), топ-N забит ими.
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(root, `n${i}.ts`), "export function dup() { return 1 }\n")
    }
    fs.writeFileSync(path.join(root, "lib", "inner.ts"), "export function duplicateUserPasswordHelper() { return 2 }\n")
    fs.writeFileSync(path.join(root, "exp.ts"), "export function duplicateUserPasswordHelperExported() { return 3 }\n")
    return root
  }

  it("path=lib: символ находится, хотя топ FTS забит более релевантными дублями", async () => {
    const root = frequentProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    // limit=1 → LIMIT 3: раньше топ-3 нефильтрованных совпадений не содержал
    // lib/inner.ts, JS-фильтр пути вычищал всё → ложно «не найдено».
    const found = await service.searchSymbols("dup", { path: "lib", limit: 1 })
    expect(found).toContain("Найдено символов: 1")
    expect(found).toContain("lib/inner.ts")
    expect(found).toContain("duplicateUserPasswordHelper")
    await service.close()
  })

  it("exportedOnly: экспортированный символ находится сквозь частые неэкспортированные", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "c20-freq-exp-"))
    for (let i = 0; i < 10; i++) {
      fs.writeFileSync(path.join(root, `n${i}.ts`), "function dup() { return 1 }\n")
    }
    fs.writeFileSync(path.join(root, "exp.ts"), "export function duplicateUserPasswordHelper() { return 3 }\n")
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const found = await service.searchSymbols("dup", { exportedOnly: true, limit: 1 })
    expect(found).toContain("Найдено символов: 1")
    expect(found).toContain("exp.ts")
    // Контроль: без фильтра неэкспортированные тоже видны.
    const all = await service.searchSymbols("dup", { limit: 50 })
    expect(all).toContain("Найдено символов:")
    await service.close()
  })
})

/* --------------- P2: evictIdleCodeIndexServices — периодический sweep ---- */

describe("tz13-c20 · P2: idle-TTL вытесняет службу без добавления нового проекта", () => {
  it("sweep-таймер закрывает простаивающий индекс по истечении TTL", async () => {
    vi.useFakeTimers()
    try {
      await closeCodeIndexes()
      const root = mkdtempSync(path.join(tmpdir(), "c20-sweep-"))
      fs.writeFileSync(path.join(root, "mod.ts"), "export const mod = 1\n")
      codeIndexFor(root, settings)
      expect(codeIndexServices().size).toBe(1)
      // Раньше эвикция вызывалась только при создании НОВОЙ службы: при
      // ≤ 4 проектах простаивающий индекс жил вечно. Продвигаем время за
      // TTL — sweep сам закрывает службу.
      vi.advanceTimersByTime(CODE_INDEX_POOL.idleTtlMs + CODE_INDEX_POOL.sweepIntervalMs + 1000)
      expect(codeIndexServices().size).toBe(0)
      await closeCodeIndexes()
    } finally {
      vi.useRealTimers()
    }
  })
})
})

describe("из tz13-c21-audit-fixes", () => {const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

/* ----------------------------- B1 (P0): projectRoot --------------------- */

describe("c21 · B1/P0: symbolsIntactAfterShift — корень проекта, а не подкаталог", () => {
  it("сдвиг строк выше символа не устаревляет чтение; сервис-призрак подкаталога не создаётся", async () => {
    await closeCodeIndexes()
    const root = mkdtempSync(path.join(tmpdir(), "c21-b1-"))
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true })
    fs.writeFileSync(path.join(root, "src", "deep", "widget.ts"), "export function widget() {\n  return 1\n}\n")
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const file = path.join(root, "src", "deep", "widget.ts")
    const symbols = await service.getSymbolsInRange(file, 1, 10)
    expect(symbols.length).toBeGreaterThan(0)

    const snapshot: NonNullable<ChatMessage["economyFileSnapshots"]>[number] = {
      path: file,
      mtime: 1,
      size: 10,
      sha256: "старый-срез",
      start: 0,
      end: 10,
      projectRoot: root,
      symbolIds: symbols.map(s => ({ id: s.id, qualifiedName: s.qualifiedName, bodySha256: s.bodySha256 })),
    }
    // Сдвиг строк ВЫШЕ символа: mtime/size/sha среза меняются, тело — нет.
    fs.writeFileSync(file, "// сдвигаю номера строк ниже\n\nexport function widget() {\n  return 1\n}\n")
    const withImmunity: ChatMessage = { role: "tool", content: "read widget", toolCallId: "t1", economyFileSnapshots: [snapshot] }
    // Контроль без символьной привязки: то же чтение обязано устареть.
    const withoutImmunity: ChatMessage = { role: "tool", content: "read widget plain", toolCallId: "t2", economyFileSnapshots: [{ ...snapshot, symbolIds: undefined }] }
    await refreshFileObservations([withImmunity, withoutImmunity])

    const stale = staleFileReads([withImmunity, withoutImmunity])
    expect(stale.size).toBe(1)
    expect([...stale.keys()]).not.toContain(expect.anything())

    // LRU-пул: только корень проекта —(dirname раньше плодил призраки-сервисы
    // на подкаталогах, вытеснявшие реальный индекс).
    expect(codeIndexServices().size).toBe(1)
    expect([...codeIndexServices().keys()]).toEqual([root])
    expect(CODE_INDEX_POOL.max).toBe(4)
    await service.close()
  })
})
})
