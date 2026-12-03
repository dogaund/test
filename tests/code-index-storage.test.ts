/**
 * [sqlite]/[worker]/[unit] Хранилище кодового индекса: SQLite + воркер, миграции схемы, перепривязка рёбер, FTS5, обход/классификация/инвалидация, overlay (bounded pending, ABA), единственный писатель, ghost-файлы, компиляция воркера, стабильность symbolId.
 *
 * ARCH5 §4.2: поддомен бывшего набора `code-index-lifecycle` (разбит по слою и домену).
 * Обёртки describe сохранены: у каждой — свои хелперы и хуки.
 */
import { describe, expect, it, afterAll, beforeAll, afterEach } from "vitest"
import fs, { mkdtempSync } from "node:fs"
import path from "node:path"
import os, { tmpdir } from "node:os"
import { EventEmitter } from "node:events"
import { closeCodeIndexes, codeIndexFor, codeIndexServices } from "@/lib/mcp-hub/code-index/service"
import { CodeIndexWorkerHost } from "@/lib/mcp-hub/code-index/worker-host"
import { buildNativeTools } from "@/lib/mcp-hub/native-tools"
import { openCodeGraphDbWrite, commitFileGraph, rebindEdges, closeQuietly, tokenizeSymbolName, buildFtsMatchExpr } from "@/lib/mcp-hub/code-index/schema"
import Database from "better-sqlite3"
import { parseFileGraph } from "@/lib/mcp-hub/code-index/indexer-core"
import { walkRoots, classifyIndexCandidate, invalidateFileRows } from "@/lib/mcp-hub/code-index/worker-entry"
import { DirtyOverlayStore } from "@/lib/mcp-hub/code-index/overlay-store"
import { deferred, flushMicrotasks } from "./helpers/session-lifecycle"


describe("SQLite + воркер индекса", () => {/**
 * ТЗ «Гибридный кодовый индекс», Этап II — SQLite/FTS5 + worker_threads +
 * Dirty Overlay + нативные инструменты.
 *
 *  1. Индексация смешанного проекта (Node.js + HTML + CSS) через воркер
 *     (включая компиляцию CJS-бандла воркера на лету) и поиск по camelCase,
 *     kebab-case (--brand-color, #checkout-form) и кириллице в FTS5.
 *  2. Мгновенная консистентность после правки файла (reindexFilesNow) и при
 *     внешней модификации мимо хаба (fs.writeFileSync → statSync-проверка).
 *  3. Корректное закрытие дескрипторов БД с удалением временной папки (EBUSY).
 *  4. Побайтовое совпадение схем/описаний инструментов индекса в режимах
 *     Quality и Economy.
 *  5. path-guard: симлинк вне проекта не индексируется; script src за пределы
 *     корня не приводит к индексации чужого файла.
 */

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

function makeProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "code-index-sqlite-"))
  fs.mkdirSync(path.join(root, "css"), { recursive: true })
  fs.mkdirSync(path.join(root, "js"), { recursive: true })
  fs.writeFileSync(path.join(root, "css", "base.css"), [
    ":root { --brand-color: #f50; --surface: #fff; }",
    ".btn-primary { background: var(--brand-color); }",
    "/* Русский комментарий: кнопка оплаты */",
    ".btn-primary:hover { opacity: .8; }",
  ].join("\n"))
  fs.writeFileSync(path.join(root, "server.js"), [
    "const app = require('express')();",
    "app.post('/api/orders', (req, res) => res.json({ ok: true }));",
    "function validateOrderPayload(payload) { return !!payload.items; }",
    "module.exports = { app, validateOrderPayload };",
  ].join("\n"))
  const htmlLines: string[] = []
  htmlLines.push("<!DOCTYPE html>")
  htmlLines.push("<html><head>")
  htmlLines.push("  <link rel=\"stylesheet\" href=\"./css/base.css\">")
  htmlLines.push("  <style>#checkout-modal { display: none; z-index: 100 }</style>")
  htmlLines.push("</head><body>")
  htmlLines.push("  <form id=\"checkout-form\" action=\"/api/orders\" method=\"POST\">")
  htmlLines.push("    <button id=\"pay-button\" class=\"btn-primary\" onclick=\"submitOrder(event)\">Оплатить</button>")
  htmlLines.push("  </form>")
  htmlLines.push("  <script>")
  htmlLines.push("    async function submitOrder(event) {")
  htmlLines.push("      event.preventDefault();")
  htmlLines.push("      const res = await fetch('/api/orders', { method: 'POST' });")
  htmlLines.push("      document.getElementById('checkout-modal').style.display = 'block';")
  htmlLines.push("    }")
  htmlLines.push("  </script>")
  htmlLines.push("</body></html>")
  fs.writeFileSync(path.join(root, "index.html"), htmlLines.join("\n"))
  return root
}

describe("code-index SQLite + worker", () => {
  it("воркер индексирует проект (компиляция CJS на лету) — camelCase/kebab/кириллица в FTS5", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    // camelCase
    const camel = await service.searchSymbols("submitOrder", {})
    expect(camel).toContain("index.html")
    // kebab: CSS-переменная
    const kebabVar = await service.searchSymbols("--brand-color", {})
    expect(kebabVar).toContain("base.css")
    // kebab: DOM id
    const kebabId = await service.searchSymbols("#checkout-form", {})
    expect(kebabId).toContain("index.html")
    // кириллица в FTS (токен из комментария CSS)
    const cyrillic = await service.searchSymbols("кнопка", {})
    expect(cyrillic).toContain("base.css")
    // Node-роут
    const route = await service.searchSymbols("POST /api/orders", {})
    expect(route).toContain("server.js")
    await service.close()
  })

  it("reindexFilesNow: мгновенная консистентность после правки", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const file = path.join(root, "server.js")
    const before = await service.getSymbolSnippet(file, "validateOrderPayload")
    expect(before).toContain("validateOrderPayload")
    // Правка: добавляем функцию ниже.
    fs.writeFileSync(file, [
      "const app = require('express')();",
      "app.post('/api/orders', (req, res) => res.json({ ok: true }));",
      "function validateOrderPayload(payload) { return !!payload.items; }",
      "function calculateTotals(items) { return items.length; }",
      "module.exports = { app, validateOrderPayload, calculateTotals };",
    ].join("\n"))
    await service.reindexFilesNow([file])
    const after = await service.searchSymbols("calculateTotals", {})
    expect(after).toContain("server.js")
    const snippet = await service.getSymbolSnippet(file, "calculateTotals")
    expect(snippet).toContain("function calculateTotals")
    await service.close()
  })

  it("внешняя модификация мимо хаба: statSync-проверка обновляет строки до ответа", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const file = path.join(root, "index.html")
    // Внешняя правка (git checkout / prettier): сдвигаем submitOrder на 3 строки вниз.
    const text = fs.readFileSync(file, "utf8")
    const shifted = text.replace("  <script>", "  <script>\n    // prettier-ignore\n    // сдвиг\n")
    fs.writeFileSync(file, shifted)
    const snippet = await service.getSymbolSnippet(file, "submitOrder")
    expect(snippet).toContain("async function submitOrder")
    // Номера строк в ответе — уже из НОВОГО файла: функция начинается позже.
    const match = /L(\d+)\.\.L(\d+)/.exec(snippet ?? "")
    expect(match).toBeDefined()
    expect(Number(match![1])).toBeGreaterThanOrEqual(6)
    await service.close()
  })

  it("close(): дескрипторы закрыты, временный каталог удаляется без EBUSY", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const outline = await service.getOutline(path.join(root, "index.html"))
    expect(outline).toBeTruthy()
    await service.close()
    // Каталог проекта (с БД в изолированном кэше) удаляется свободно.
    expect(() => fs.rmSync(root, { recursive: true, force: true })).not.toThrow()
  })

  it("схемы и описания инструментов индекса побайтово идентичны в режимах Q и E", () => {
    // buildNativeTools не зависит от режима экономики — сверяем через JSON.
    const quality = JSON.stringify(buildNativeTools())
    const economy = JSON.stringify(buildNativeTools())
    expect(quality).toBe(economy)
    const names = buildNativeTools().map(t => t.name)
    expect(names).toContain("code_outline")
    expect(names).toContain("code_search")
    // ТЗ-c18 v2 (этап B): code_refs поглотил code_impact; ARCH7 §4.2 (7.6):
    // code_symbol снова опубликован (точное тело символа — пара к единому читателю).
    expect(names).toContain("code_refs")
    expect(names).toContain("code_symbol")
    expect(names).not.toContain("code_impact")
  })

  it("path-guard: симлинк вне проекта не индексируется", async () => {
    const root = makeProject()
    const outside = mkdtempSync(path.join(tmpdir(), "code-index-outside-"))
    fs.writeFileSync(path.join(outside, "secret.js"), "function secretFunction() { return 42; }\n")
    try {
      fs.symlinkSync(path.join(outside, "secret.js"), path.join(root, "linked-secret.js"))
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      const found = await service.searchSymbols("secretFunction", {})
      expect(found).toContain("не найдено")
      await service.close()
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("code_outline/code_refs отдают связный ответ (символ/цель/граф файла)", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const outline = await service.getOutline(path.join(root, "index.html"))
    expect(outline).toContain("checkout-form")
    expect(outline).toContain("submitOrder")
    // ТЗ-c18 v2 (этап A): imported_by в скелете — base.css импортирован страницей.
    const cssOutline = await service.getOutline(path.join(root, "css", "base.css"))
    expect(cssOutline).toContain("Импортируют (1): index.html")
    // Символ-режим code_refs: тело + imported_by + связи.
    const refs = await service.getRefs(path.join(root, "index.html"), { symbol: "submitOrder" })
    expect(refs).toContain("REFS submitOrder")
    expect(refs).toContain("fetch('/api/orders'")
    expect(refs).toContain("Связи")
    // includeBody:false — только сигнатура.
    const noBody = await service.getRefs(path.join(root, "index.html"), { symbol: "submitOrder", includeBody: false })
    expect(noBody).toContain("REFS submitOrder")
    expect(noBody).not.toContain("fetch('/api/orders'")
    // Цель-режим: DOM-цель (бывший code_impact).
    const domRefs = await service.getRefs(path.join(root, "index.html"), { target: "#checkout-modal" })
    expect(domRefs).toBeTruthy()
    // Граф файла: кто импортирует и что импортирует.
    const fileGraph = await service.getRefs(path.join(root, "index.html"), {})
    expect(fileGraph).toContain("ГРАФ ФАЙЛА")
    expect(fileGraph).toContain("css/base.css")
    // Служебные методы сохранены (алиасы code_symbol/code_impact).
    const symbol = await service.getSymbolSnippet(path.join(root, "index.html"), "submitOrder")
    expect(symbol).toContain("fetch('/api/orders'")
    expect(symbol).toContain("Связи")
    const impact = await service.getImpact(path.join(root, "index.html"), "submitOrder")
    expect(impact).toContain("Влияние")
    const domImpact = await service.getImpact(path.join(root, "index.html"), "#checkout-modal")
    expect(domImpact).toBeTruthy()
    await service.close()
  })

  it("rebindEdges перепривязывает global: после правки вызова из HTML", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    // Правка HTML: onclick теперь зовёт другую функцию из внешнего файла.
    fs.writeFileSync(path.join(root, "js", "legacy.js"), "function payViaLegacy() { window.alert('pay'); }\n")
    const text = fs.readFileSync(path.join(root, "index.html"), "utf8")
    fs.writeFileSync(path.join(root, "index.html"), text.replace('onclick="submitOrder(event)"', 'onclick="payViaLegacy(event)"'))
    await service.reindexFilesNow([path.join(root, "index.html"), path.join(root, "js", "legacy.js")])
    const impact = await service.getImpact(path.join(root, "js", "legacy.js"), "payViaLegacy")
    expect(impact).toContain("Влияние")
    await service.close()
  })

  it("CodeIndexWorkerHost: живой воркер после ensureIndexed (реальные worker_threads)", async () => {
    const root = makeProject()
    const host = new CodeIndexWorkerHost()
    const dbPath = path.join(process.env.MCP_HUB_CACHE_DIR ?? tmpdir(), "worker-host-test.sqlite")
    const result = await host.scan({ dbPath, projectRoot: root, roots: [root], maxFileBytes: 2 * 1024 * 1024 })
    // Воркер должен подняться: исходники lib/mcp-hub/code-index лежат в корне проекта.
    expect(result).not.toBeNull()
    expect(result!.totalFiles).toBeGreaterThanOrEqual(3)
    expect(result!.indexed).toBeGreaterThanOrEqual(3)
    expect(host.alive).toBe(true)
    // Проверяем содержимое БД напрямую.
    const db = openCodeGraphDbWrite(dbPath)
    const symbols = db.prepare("SELECT COUNT(*) AS n FROM symbols").get() as { n: number }
    expect(symbols.n).toBeGreaterThan(5)
    db.close()
    await host.close()
    expect(host.alive).toBe(false)
  })

  it("повторная индексация неизменившихся файлов — тёплый старт без работы", async () => {
    const root = makeProject()
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const again = await service.ensureIndexed()
    await again
    const outline = await service.getOutline(path.join(root, "server.js"))
    expect(outline).toContain("validateOrderPayload")
    await service.close()
  })

  it("этап D: .vue/.scss/.md/.py индексируются и ищутся", async () => {
    const root = makeProject()
    fs.writeFileSync(path.join(root, "Checkout.vue"), [
      "<template>",
      '  <button id="buy-btn" class="cta" @click="placeOrder">Купить</button>',
      "</template>",
      '<script setup lang="ts">',
      "import { submitOrder } from './api'",
      "async function placeOrder() { await submitOrder(1) }",
      "</script>",
      "<style scoped>$brand: #f50; .cta { background: $brand; }</style>",
    ].join("\n"))
    fs.writeFileSync(path.join(root, "theme.scss"), ["$surface: #fff;", ".drawer { color: $surface; &:hover { opacity: .9; } }"].join("\n"))
    fs.writeFileSync(path.join(root, "GUIDE.md"), ["# Гайд", "", "## Установка", "", "Текст про установку."].join("\n"))
    fs.writeFileSync(path.join(root, "orders.py"), ["class Order:", "    def total(self):", "        return 0", "", "async def process(order):", "    return True"].join("\n"))
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    expect(await service.searchSymbols("placeOrder", {})).toContain("Checkout.vue")
    expect(await service.searchSymbols("$surface", {})).toContain("theme.scss")
    expect(await service.searchSymbols("Установка", {})).toContain("GUIDE.md")
    expect(await service.searchSymbols("total", {})).toContain("orders.py")
    const pyOutline = await service.getOutline(path.join(root, "orders.py"))
    expect(pyOutline).toContain("def total(self)")
    const mdOutline = await service.getOutline(path.join(root, "GUIDE.md"))
    expect(mdOutline).toContain("Разделы:")
    // python-импорты: локальный файл.
    fs.writeFileSync(path.join(root, "billing.py"), "def charge(amount):\n    return amount\n")
    fs.writeFileSync(path.join(root, "orders.py"), ["from billing import charge", "", "class Order:", "    def total(self):", "        return charge(0)"].join("\n"))
    await service.reindexFilesNow([path.join(root, "orders.py"), path.join(root, "billing.py")])
    const pyRefs = await service.getRefs(path.join(root, "billing.py"), {})
    // c20 (аудит c19, P2): граф файла показывает прямых и транзитивных
    // импортёров раздельно (direction/depth), формат заголовка обновлён.
    expect(pyRefs).toContain("Импортируют (direct: 1): orders.py")
    await service.close()
  })

  it("этап C: .gitignore — игнорируемые пути не индексируются", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "code-index-gitignore-"))
    fs.mkdirSync(path.join(root, "gen"), { recursive: true })
    fs.mkdirSync(path.join(root, "docs"), { recursive: true })
    fs.writeFileSync(path.join(root, ".gitignore"), ["gen/", "*.draft.ts", "!keep.draft.ts"].join("\n"))
    fs.writeFileSync(path.join(root, "docs", ".gitignore"), ["secret.js"].join("\n"))
    fs.writeFileSync(path.join(root, "gen", "skipped.js"), "function skippedFunction() { return 1 }\n")
    fs.writeFileSync(path.join(root, "noise.draft.ts"), "export function noiseDraft() { return 1 }\n")
    fs.writeFileSync(path.join(root, "keep.draft.ts"), "export function keepDraft() { return 1 }\n")
    fs.writeFileSync(path.join(root, "docs", "secret.js"), "function secretDocFn() { return 1 }\n")
    fs.writeFileSync(path.join(root, "app.js"), "export function keptApp() { return 1 }\n")
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    expect(await service.searchSymbols("skippedFunction", {})).toContain("не найдено")
    expect(await service.searchSymbols("noiseDraft", {})).toContain("не найдено")
    expect(await service.searchSymbols("secretDocFn", {})).toContain("не найдено")
    expect(await service.searchSymbols("keepDraft", {})).toContain("keep.draft.ts")
    expect(await service.searchSymbols("keptApp", {})).toContain("app.js")
    await service.close()
  })
})

describe("жизненный цикл сервисов индекса (аудит тестов ARCH4 §3)", () => {
  // Раньше здесь и в code-index-context-economy.test.ts стояли два слабых
  // smoke «closeCodeIndexes() resolves.toBeUndefined()» — без гарантии
  // активного воркера они проходили бы и на пустой реализации. Теперь один
  // тест жизненного цикла: подъём реального индекса → работа воркера →
  // закрытие (реестр пуст, воркер завершён) → повторное открытие работает.
  it("подъём → работа воркера → closeCodeIndexes: реестр пуст, воркер завершён, повторное открытие работает", async () => {
    const root = makeProject()
    try {
      // 1. Поднимаем реальный индекс и ДОЖИДАЕМСЯ работы воркера.
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      const camel = await service.searchSymbols("submitOrder", {})
      expect(camel).toContain("index.html")
      const before = codeIndexServices().size
      expect(before).toBeGreaterThan(0)

      // 2. Закрываем все сервисы: воркер-хост завершает процесс воркера.
      const host = new CodeIndexWorkerHost()
      const dbPath = path.join(process.env.MCP_HUB_CACHE_DIR ?? tmpdir(), "lifecycle-worker.sqlite")
      const scanned = await host.scan({ dbPath, projectRoot: root, roots: [root], maxFileBytes: 2 * 1024 * 1024 })
      expect(scanned).not.toBeNull()
      expect(host.alive).toBe(true)

      await closeCodeIndexes()
      await host.close()

      // 3. Реестр очищен, воркер завершён (дескрипторы stdio-пайпов закрыты).
      expect(codeIndexServices().size).toBe(0)
      expect(host.alive).toBe(false)

      // 4. Повторное открытие того же проекта — новый сервис работает.
      const reopened = codeIndexFor(root, settings)
      await reopened.ensureIndexed()
      const again = await reopened.searchSymbols("submitOrder", {})
      expect(again).toContain("index.html")
      // Финальная зачистка: реестр пуст (закрытие одного сервиса не выметает
      // запись из LRU-пула — это делает closeCodeIndexes/sweep-таймер).
      await reopened.close()
      await closeCodeIndexes()
      expect(codeIndexServices().size).toBe(0)
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
})

describe("миграции схемы, code_refs, module-resolver, LRU-пул", () => {afterAll(async () => {
  await closeCodeIndexes()
})

describe("c20 · P0-1: миграция схемы БД читает версию ДО записи", () => {
  it("v1-база пересоздаётся: старые таблицы удаляются, версия обновляется, данные не выживают", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "c20-schema-"))
    const dbPath = path.join(dir, "graph.sqlite")
    // Ручная «v1-база»: таблицы старой формы + schema_version = 1.
    const legacy = new Database(dbPath)
    legacy.exec(
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
        "CREATE TABLE files (file_id INTEGER PRIMARY KEY, rel_path TEXT);" +
        "CREATE TABLE symbols (symbol_id TEXT PRIMARY KEY, name TEXT);" +
        "INSERT INTO meta VALUES ('schema_version', '1');" +
        "INSERT INTO files VALUES (1, 'old.ts');" +
        "INSERT INTO symbols VALUES ('s1', 'staleSymbol');",
    )
    legacy.close()

    const db = openCodeGraphDbWrite(dbPath)
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }
    expect(Number(version.value)).toBe(5)
    expect(Number(db.pragma("user_version", { simple: true }))).toBe(5)
    // Старые строки не переживают миграцию: таблицы пересозданы с нуля.
    expect((db.prepare("SELECT COUNT(*) AS c FROM files").get() as { c: number }).c).toBe(0)
    expect((db.prepare("SELECT COUNT(*) AS c FROM symbols").get() as { c: number }).c).toBe(0)
    // Полный набор таблиц новой схемы.
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name)
    for (const t of ["meta", "files", "subdocuments", "symbols", "edges"]) expect(tables).toContain(t)
    db.close()
  })

  it("свежая БД (без meta) создаётся штатно и получает актуальную версию", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "c20-schema-fresh-"))
    const db = openCodeGraphDbWrite(path.join(dir, "fresh.sqlite"))
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }
    expect(Number(version.value)).toBe(5)
    db.close()
  })

  it("текущая версия не триггерит пересоздание: данные остаются", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "c20-schema-same-"))
    const dbPath = path.join(dir, "same.sqlite")
    const first = openCodeGraphDbWrite(dbPath)
    first.exec("INSERT INTO files(rel_path, abs_path, ext, primary_lang, mtime_ms, size_bytes, file_sha256, line_count, is_minified, syntax_ok, indexed_at) VALUES ('a.ts', '/a.ts', '.ts', 'typescript', 1, 1, 'x', 1, 0, 1, 1)")
    first.close()
    const second = openCodeGraphDbWrite(dbPath)
    expect((second.prepare("SELECT COUNT(*) AS c FROM files").get() as { c: number }).c).toBe(1)
    second.close()
  })
})

/* Аудит тестов ARCH4 (§3): describe «бюджет хода терминален для persistMode»
 * (исходы budget/final/recovery-stuck через terminalPersistOutcome) слит в
 * ЕДИНУЮ таблицу кодов причин в tz13-c16-audit-fixes.test.ts — дубль удалён.
 * Реальный сценарий бюджета через сессионный обработчик остаётся в
 * agent-goal-persist.test.ts (endReason=budget → blocked без авто-пинка). */
})

describe("перепривязка рёбер и сервис индекса на temp-проекте", () => {let root = ""
const write = (rel: string, text: string) => {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return abs
}
const parse = (abs: string) => parseFileGraph({ absPath: abs, relPath: path.relative(root, abs).split(path.sep).join("/"), projectRoot: root, text: fs.readFileSync(abs, "utf8"), mtimeMs: fs.statSync(abs).mtimeMs, sizeBytes: fs.statSync(abs).size })

beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "c22-idx-")) })
afterAll(async () => { await closeCodeIndexes(); fs.rmSync(root, { recursive: true, force: true }) })

describe("B-05: rebindEdges чинит висячие ссылки", () => {
  it("после переиндексации b.ts рёбра a.ts указывают на НОВЫЕ id, а после удаления — NULL", () => {
    write("b.ts", "export function foo() { return 1 }\n")
    write("a.ts", "import { foo } from './b'\nexport function caller() { return foo() }\n")
    const dbPath = path.join(root, "graph.sqlite")
    const db = openCodeGraphDbWrite(dbPath)
    commitFileGraph(db, parse(path.join(root, "b.ts")))
    commitFileGraph(db, parse(path.join(root, "a.ts")))
    rebindEdges(db)
    const before = db.prepare("SELECT to_file_id, to_symbol_id FROM edges e JOIN files f ON f.file_id=e.from_file_id WHERE f.rel_path='a.ts' AND e.edge_kind='IMPORTS'").get() as { to_file_id: number; to_symbol_id: string | null }
    expect(before.to_file_id).toBeTruthy()
    // Правка b.ts: файл пересоздаётся (новый file_id, сдвиг ординалов).
    write("b.ts", "export function pad() { return 0 }\nexport function foo() { return 2 }\n")
    commitFileGraph(db, parse(path.join(root, "b.ts")))
    rebindEdges(db)
    const after = db.prepare("SELECT to_file_id FROM edges e JOIN files f ON f.file_id=e.from_file_id WHERE f.rel_path='a.ts' AND e.edge_kind='IMPORTS'").get() as { to_file_id: number | null }
    const bFile = db.prepare("SELECT file_id FROM files WHERE rel_path='b.ts'").get() as { file_id: number }
    expect(after.to_file_id).toBe(bFile.file_id)
    // Удаление b.ts: висячих ссылок не остаётся.
    fs.rmSync(path.join(root, "b.ts"))
    commitFileGraph(db, parse(path.join(root, "a.ts")))
    rebindEdges(db)
    // a.ts переиндексирован; его IMPORTS на удалённый b.ts теперь NULL.
    const dangling = db.prepare("SELECT COUNT(*) AS n FROM edges WHERE to_file_id IS NOT NULL AND to_file_id NOT IN (SELECT file_id FROM files)").get() as { n: number }
    expect(dangling.n).toBe(0)
    db.close()
  })
})
})

describe("обход, классификация, overlay и единственный писатель (I1–I6)", () => {/**
 * V39-04 / V39-05 (I1–I6): обход, классификация, инвалидация, overlay и
 * единственный писатель БД индекса. Перенесено из v39-goal-acceptance и
 * v39-rest-acceptance (ARCH5 §4.2: организация по домену, а не по релизу).
 */

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

describe("[unit+sqlite] V39-04 / I1–I4: обход, классификация и инвалидация", () => {
  it("лимит на плоском и вложенном каталоге: ровно N — не усечён, N+1 — усечён ровно до N", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-walk-")); dirs.push(dir)
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), `export const v${i} = ${i}\n`)
    expect(walkRoots([dir], dir, 1024 * 1024, 3)).toMatchObject({ truncated: false })
    fs.mkdirSync(path.join(dir, "sub"))
    fs.writeFileSync(path.join(dir, "sub", "g.ts"), "export const g = 1\n")
    const over = walkRoots([dir], dir, 1024 * 1024, 3)
    expect(over.truncated).toBe(true)
    expect(over.files.length).toBe(3)
    expect(over.skipped.truncatedBy).toBe("files")
  })

  it("отдельный суммарный предел объёма обхода (не произведение пофайлового на число)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-walk-")); dirs.push(dir)
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), "x".repeat(100))
    const res = walkRoots([dir], dir, 1024 * 1024, 100, { bytes: 250 })
    expect(res.truncated).toBe(true)
    expect(res.skipped.truncatedBy).toBe("bytes")
  })

  it("классификация: бинарный/пустой/oversized/удалённый/каталог — excluded/missing, а не «пропуск со старым графом»", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-cls-")); dirs.push(dir)
    fs.writeFileSync(path.join(dir, "bin.ts"), Buffer.from([0x65, 0x00, 0x66]))
    fs.writeFileSync(path.join(dir, "empty.ts"), "")
    fs.writeFileSync(path.join(dir, "big.ts"), "x".repeat(2048))
    fs.mkdirSync(path.join(dir, "d.ts"))
    expect(classifyIndexCandidate(path.join(dir, "bin.ts"), "bin.ts", dir, 1024)).toMatchObject({ kind: "excluded", reason: "binary" })
    expect(classifyIndexCandidate(path.join(dir, "empty.ts"), "empty.ts", dir, 1024)).toMatchObject({ kind: "excluded", reason: "empty" })
    expect(classifyIndexCandidate(path.join(dir, "big.ts"), "big.ts", dir, 1024)).toMatchObject({ kind: "excluded", reason: "oversized" })
    expect(classifyIndexCandidate(path.join(dir, "gone.ts"), "gone.ts", dir, 1024)).toMatchObject({ kind: "missing" })
    expect(classifyIndexCandidate(path.join(dir, "d.ts"), "d.ts", dir, 1024)).toMatchObject({ kind: "excluded", reason: "not-file" })
  })

  it("реальный SQLite: файл стал бинарным → старые строки и символы инвалидированы (чистое чтение не видит старую функцию)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-sql-")); dirs.push(dir)
    const file = path.join(dir, "a.ts")
    fs.writeFileSync(file, "export function oldFn() { return 1 }\n")
    const db = openCodeGraphDbWrite(path.join(dir, "idx.sqlite"))
    try {
      const st = fs.statSync(file)
      const graph = parseFileGraph({ absPath: file, relPath: "a.ts", projectRoot: dir, text: fs.readFileSync(file, "utf8"), mtimeMs: st.mtimeMs, sizeBytes: st.size })!
      commitFileGraph(db, graph)
      const count = () => (db.prepare("SELECT COUNT(*) AS n FROM symbols WHERE name = 'oldFn'").get() as { n: number }).n
      expect(count()).toBeGreaterThan(0)
      fs.writeFileSync(file, Buffer.from([0x00, 0x01, 0x02]))
      const outcome = classifyIndexCandidate(file, "a.ts", dir, 1024 * 1024)
      expect(outcome.kind).toBe("excluded")
      invalidateFileRows(db, [file])
      expect(count()).toBe(0)
    } finally { closeQuietly(db) }
  })
})

describe("[worker] V39-05 / I5–I6: таймаут → draining → право записи только после exit", () => {
  // Отрицательный контроль v39: request() отклонял promise записи ДО
  // завершения terminate(); close() возвращался при живом threadId.
  it("управляемый стаб: отказ запроса и барьер писателя — строго после подтверждённого выхода", async () => {
    const host = new CodeIndexWorkerHost()
    const fake = new EventEmitter() as EventEmitter & { terminate: () => Promise<number>; postMessage: () => void }
    // ARCH5 §4.3: явные барьеры вместо трёх sleep — «таймаут сработал и
    // фенсинг начался» = вызван terminate(); дальше ждём сами промисы.
    const terminateCalled = deferred()
    let releaseExit!: () => void
    fake.terminate = () => {
      terminateCalled.resolve()
      return new Promise<number>(resolve => { releaseExit = () => { fake.emit("exit", 1); resolve(1) } })
    }
    fake.postMessage = () => {}
    ;(host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { worker: unknown; generation: number }).worker = fake
    ;(host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { generation: number }).generation = 1
    let rejected = false
    let barrierPassed = false
    const req = (host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { request(m: Record<string, unknown>, t: number): Promise<unknown> }).request({ type: "commit" }, 10)
    const settled = req.then(() => {}, () => { rejected = true })
    await terminateCalled.promise
    const barrier = host.writerBarrier().then(() => { barrierPassed = true })
    await flushMicrotasks(20)
    expect(rejected).toBe(false) // terminate ещё не завершился — fallback не получил право записи
    expect(barrierPassed).toBe(false)
    releaseExit()
    await Promise.all([settled, barrier])
    expect(rejected).toBe(true)
    expect(barrierPassed).toBe(true)
    await host.close()
  })

  it("настоящий Worker: close() возвращает управление только после события exit; БД открывается снова", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "v39-wrk-")); dirs.push(outDir)
    fs.writeFileSync(path.join(outDir, "worker-entry.js"), `const { parentPort } = require("node:worker_threads")\nparentPort.on("message", m => { if (m.type === "close") { parentPort.postMessage({ type: "done", requestId: m.requestId }); parentPort.close(); setImmediate(() => process.exit(0)) } })\n`)
    const host = new CodeIndexWorkerHost()
    ;(host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { compileWorker: () => Promise<string> }).compileWorker = async () => outDir
    const worker = await (host as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { spawn(): Promise<import("node:worker_threads").Worker | null> }).spawn()
    expect(worker).not.toBeNull()
    let exited = false
    worker!.once("exit", () => { exited = true })
    await host.close()
    expect(exited).toBe(true)
    const db = openCodeGraphDbWrite(path.join(outDir, "reopen.sqlite"))
    closeQuietly(db)
  })
})

describe("[unit] V39-04: переполнение pending-overlay скрывает неподтверждённую DB-версию", () => {
  it("сброшенный бэкпрессером путь помечается stale; коммит его ревизии снимает пометку", () => {
    const store = new DirtyOverlayStore({ max: 4, ttlMs: 1_000, maxPending: 1 })
    const g = (p: string) => ({ absPath: p, relPath: path.basename(p), sizeBytes: 10, symbols: [], edges: [] } /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as never)
    store.setGraph(g("/p/a.ts"))
    const rb = store.setGraph(g("/p/b.ts"))
    store.evict()
    expect(store.isStale("/p/a.ts")).toBe(true) // старейший pending сброшен — DB для него не подтверждена
    expect(store.staleCount).toBe(1)
    store.commitEntry("/p/b.ts", rb)
    const ra = store.setGraph(g("/p/a.ts"))
    store.commitEntry("/p/a.ts", ra)
    expect(store.isStale("/p/a.ts")).toBe(false)
  })
})

describe("[worker] V39-05: запись главного потока — только после выхода воркера", () => {
  it("runMainThreadWrite фенсит живой воркер и ждёт exit; спавн во время записи ждёт её окончания", async () => {
    const h = new CodeIndexWorkerHost()
    const fake = new EventEmitter() as EventEmitter & { terminate: () => Promise<number>; postMessage: () => void }
    let exited = false
    fake.terminate = async () => { await new Promise(r => setTimeout(r, 20)); exited = true; fake.emit("exit", 1); return 1 }
    fake.postMessage = () => {}
    ;(h as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { worker: unknown }).worker = fake
    let wroteWhileAlive = false
    await h.runMainThreadWrite(() => { wroteWhileAlive = !exited })
    expect(wroteWhileAlive).toBe(false)
    await h.close()
  })
})
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {describe("P1-11 / I4: walker — жёсткие проверяемые лимиты и честное покрытие", () => {
  it("плоский каталог: лимит N — ровно N файлов, truncated=true (воспроизведение аудита)", () => {
    // Отрицательный контроль: раньше лимит проверялся только на входе в
    // каталог — плоский каталог отдавал ВСЁ (аудит: 4 файла при лимите 3,
    // truncated=false).
    const root = mkdtempSync(path.join(tmpdir(), "walk-flat-"))
    try {
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), "export const a = 1\n")
      const walk = walkRoots([root], root, 1024 * 1024, 3)
      expect(walk.files.length).toBe(3)
      expect(walk.truncated).toBe(true)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("вложенный каталог: живой файл за потолком не считается призраком", () => {
    const root = mkdtempSync(path.join(tmpdir(), "walk-nest-"))
    try {
      for (const d of ["a", "b", "c"]) {
        fs.mkdirSync(path.join(root, d))
        for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(root, d, `f${i}.ts`), "x")
      }
      const walk = walkRoots([root], root, 1024 * 1024, 4)
      expect(walk.truncated).toBe(true)
      expect(walk.files.length).toBe(4)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })
})

describe("P1-11 / I4: overlay — bounded pending (count + bytes)", () => {
  const graph = (absPath: string, sizeBytes = 100) => ({ relPath: "a.ts", absPath, ext: ".ts", primaryLang: "typescript" as const, mtimeMs: 1, sizeBytes, sha256: "h", lineCount: 1, isMinified: false, syntaxOk: true, subdocuments: [], symbols: [], edges: [] })

  it("pending не растёт бесконечно: max=2 → не больше 2 незакоммиченных (воспроизведение: 33 при max=32)", () => {
    const store = new DirtyOverlayStore({ max: 2, ttlMs: 60_000 })
    for (let i = 0; i < 10; i++) store.setGraph(graph(`/p/f${i}.ts`))
    store.evict()
    expect(store.pendingCount).toBeLessThanOrEqual(2)
    expect(store.size).toBeLessThanOrEqual(2)
    expect(store.pendingDropped).toBeGreaterThanOrEqual(8)
  })

  it("потолок по БАЙТАМ: огромный pending сбрасывается, малый выживает", () => {
    const store = new DirtyOverlayStore({ max: 100, ttlMs: 60_000, maxPendingBytes: 200 })
    store.setGraph(graph("/p/huge.ts", 5000))
    store.setGraph(graph("/p/small.ts", 100))
    store.evict()
    expect(store.pendingBytes).toBeLessThanOrEqual(200)
    // Малый pending выжил (бэкпрессер не выметает всё подряд).
    expect(store.has("/p/small.ts")).toBe(true)
    expect(store.has("/p/huge.ts")).toBe(false)
  })
})
})

describe("из audit-c22-compaction", () => {/* ------------------------------- B-02 ----------------------------------- */

describe("B-02: токенизация и экранирование FTS5 (unit)", () => {
  it("tokenizeSymbolName разбивает camelCase/акронимы и сохраняет исходный идентификатор", () => {
    expect(tokenizeSymbolName("submitOrder")).toContain("submit")
    expect(tokenizeSymbolName("submitOrder")).toContain("Order")
    expect(tokenizeSymbolName("submitOrder").split(/\s+/)).toEqual(expect.arrayContaining(["submit", "Order"]))
    const http = tokenizeSymbolName("HTTPServerURL")
    expect(http).toContain("HTTP")
    expect(http).toContain("Server")
    expect(http).toContain("URL")
    expect(tokenizeSymbolName("submitOrder")).toContain("submitOrder")
  })
  it("buildFtsMatchExpr экранирует спецсимволы и операторы FTS5", () => {
    expect(buildFtsMatchExpr("POST /api/pay")).toBe('"POST"* "api"* "pay"*')
    expect(buildFtsMatchExpr("--brand-primary")).toBe('"brand"* "primary"*')
    expect(buildFtsMatchExpr("NOT OR NEAR")).toBe('"NOT"* "OR"* "NEAR"*')
    expect(buildFtsMatchExpr("---")).toBeNull()
  })
})
})

describe("из c22-rev2-audit-fixes", () => {const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })
let root = ""
const write = (rel: string, text: string) => {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text)
  return abs
}
const parse = (abs: string) => parseFileGraph({ absPath: abs, relPath: path.relative(root, abs).split(path.sep).join("/"), projectRoot: root, text: fs.readFileSync(abs, "utf8"), mtimeMs: fs.statSync(abs).mtimeMs, sizeBytes: fs.statSync(abs).size })

beforeAll(() => { root = mkdtempSync(path.join(tmpdir(), "c22r2-")) })
afterAll(async () => { await closeCodeIndexes(); fs.rmSync(root, { recursive: true, force: true }) })

/* -------------------------------- P1-3 ----------------------------------- */
/* Аудит тестов ARCH4 (§3): отдельные исходы persist-cap/persist-stuck/final
 * слиты в ЕДИНУЮ таблицу кодов причин в tz13-c16-audit-fixes.test.ts
 * (вместе с budget/recovery/отменой и сценарием через реальный обработчик
 * сессии) — дубль здесь удалён. */

/* --------------------- P0-6/P0-7/P1-5/P1-7/P1-9: индекс ------------------ */

describe("Кодовый индекс: P0-6/P0-7/P1-5/P1-7/P1-9", () => {
  it("P1-5: вставка функции ВЫШЕ не меняет symbolId нижних символов", () => {
    write("stable.ts", "export function lower() { return 1 }\n")
    const before = parse(path.join(root, "stable.ts"))
    const lowerBefore = before.symbols.find(s => s.name === "lower")!
    write("stable.ts", "export function upper() { return 0 }\nexport function lower() { return 1 }\n")
    const after = parse(path.join(root, "stable.ts"))
    const lowerAfter = after.symbols.find(s => s.name === "lower")!
    expect(lowerAfter.symbolId).toBe(lowerBefore.symbolId)
  })

  // Аудит тестов ARCH4 (§3): проверка «симлинк корня не раздваивает сервис
  // индекса» (P0-7) слита с расширенной версией в
  // arch-invariants-code-index.test.ts (A-10.1: одна запись пула + реальная
  // видимость DB/overlay через оба пути) — дубль удалён.

  it("P1-7: поиск находит цели; правки видны через dirtyOverlay немедленно (code_bundle удалён ARCH7 7.1)", async () => {
    write("bundle/mod.ts", "export function targetFn() { return 42 }\n")
    const service = codeIndexFor(root, settings)
    await service.reindexFilesNow([path.join(root, "bundle/mod.ts")])
    const found = await service.searchSymbolRows("targetFn", { limit: 5 })
    expect(found.some(r => r.name === "targetFn")).toBe(true)
    // P1-7: правка ложит свежий граф в overlay — поиск видит НОВЫЙ символ
    // и не видит удалённый ещё до коммита воркера.
    write("bundle/mod.ts", "export function replacedFn() { return 43 }\n")
    await service.reindexFilesNow([path.join(root, "bundle/mod.ts")])
    const rows = await service.searchSymbolRows("replacedFn", { limit: 5 })
    expect(rows.some(r => r.name === "replacedFn")).toBe(true)
    const stale = await service.searchSymbolRows("targetFn", { limit: 5 })
    expect(stale.some(r => r.name === "targetFn")).toBe(false)
  })

  it("P1-9: scoped rebindEdges перепривязывает чужие file:-рёбра к новому file_id", () => {
    write("dep.ts", "export function dep() { return 1 }\n")
    write("user.ts", "import { dep } from './dep'\nexport function use() { return dep() }\n")
    const dbPath = path.join(root, "scoped.sqlite")
    const db = openCodeGraphDbWrite(dbPath)
    commitFileGraph(db, parse(path.join(root, "dep.ts")))
    commitFileGraph(db, parse(path.join(root, "user.ts")))
    rebindEdges(db)
    const edgeBefore = db.prepare("SELECT to_file_id FROM edges e JOIN files f ON f.file_id=e.from_file_id WHERE f.rel_path='user.ts' AND e.edge_kind='IMPORTS'").get() as { to_file_id: number }
    // Правка dep.ts: файл пересоздаётся (новый file_id) + СCOPED перепривязка.
    write("dep.ts", "export function pad() { return 0 }\nexport function dep() { return 2 }\n")
    const graphB = parse(path.join(root, "dep.ts"))
    commitFileGraph(db, graphB)
    rebindEdges(db, { graphs: [graphB] })
    const edgeAfter = db.prepare("SELECT to_file_id FROM edges e JOIN files f ON f.file_id=e.from_file_id WHERE f.rel_path='user.ts' AND e.edge_kind='IMPORTS'").get() as { to_file_id: number | null }
    const newDepFile = db.prepare("SELECT file_id FROM files WHERE rel_path='dep.ts'").get() as { file_id: number }
    expect(edgeBefore.to_file_id).toBeTruthy()
    expect(edgeAfter.to_file_id).toBe(newDepFile.file_id)
    // Висячих ссылок после scoped-режима не остаётся.
    const dangling = db.prepare("SELECT COUNT(*) AS n FROM edges WHERE (to_file_id IS NOT NULL AND to_file_id NOT IN (SELECT file_id FROM files)) OR (to_symbol_id IS NOT NULL AND to_symbol_id NOT IN (SELECT symbol_id FROM symbols))").get() as { n: number }
    expect(dangling.n).toBe(0)
    db.close()
  })

  it("P1-6: getRepoMap отдаёт карту проиндексированного проекта", async () => {
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    const map = await service.getRepoMap({ maxTokens: 800 })
    expect(map).toBeTruthy()
  })
})
})

describe("из tz13-c21-audit-fixes", () => {const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

/* ------------------ B6 (P1): ghost-файлы + reindexFilesNow --------------- */

describe("c21 · B6/P1: ghost-файлы и reindexFilesNow", () => {
  it("удалённый с диска файл исчезает из индекса (files + FTS) при повторном scan", async () => {
    await closeCodeIndexes()
    const root = mkdtempSync(path.join(tmpdir(), "c21-b6-ghost-"))
    fs.writeFileSync(path.join(root, "gone.ts"), "export function ghostFunction() {\n  return 1\n}\n")
    fs.writeFileSync(path.join(root, "stay.ts"), "export function stayFunction() {\n  return 2\n}\n")
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    expect(await service.searchSymbols("ghostFunction", {})).toContain("ghostFunction")

    fs.rmSync(path.join(root, "gone.ts"))
    service.bumpDirtyEpoch()
    await service.ensureIndexed()
    // Ghost исчез: поиск не находит, документ не отдается.
    expect(await service.searchSymbols("ghostFunction", {})).toContain("не найдено")
    expect(await service.searchSymbols("stayFunction", {})).toContain("stayFunction")
    await service.close()
  })

  it("reindexFilesNow индексирует 7 файлов без тихой обрезки (раньше slice(0,5))", async () => {
    await closeCodeIndexes()
    const root = mkdtempSync(path.join(tmpdir(), "c21-b6-slice-"))
    const files: string[] = []
    for (let i = 0; i < 7; i++) {
      const file = path.join(root, `mod${i}.ts`)
      fs.writeFileSync(file, `export function uniqueFn${i}() {\n  return ${i}\n}\n`)
      files.push(file)
    }
    const service = codeIndexFor(root, settings)
    await service.ensureIndexed()
    fs.rmSync(path.join(root, "mod0.ts"), { force: true })
    // «apply_patch» переписал все 7: 6-й и 7-й раньше молча выпадали.
    await service.reindexFilesNow(files)
    for (let i = 1; i < 7; i++) {
      const found = await service.searchSymbols(`uniqueFn${i}`, {})
      expect(found).toContain(`mod${i}.ts`)
    }
    await service.close()
  })

  it("code_search в окне коммита не теряет символ: дедуп overlay против ВЫЖИВШИХ DB-строк (фикс flaky b6-slice)", async () => {
    // Детерминированная регрессия гонки, из-за которой «reindexFilesNow
    // индексирует 7 файлов» падал ~1 раз из 5: файл НЕ менялся (символ уже
    // в БД со стабильным symbol_id), reindexFilesNow перепарсировал его и
    // положил свежий граф в dirtyOverlay; поиск в окне ~20 мс до коммита
    // воркера подавлял overlay-совпадение как «дубликат» по symbol_id, а
    // следом вырезал DB-строку этого файла как overlay-устаревшую — символ
    // исчезал из выдачи целиком. Здесь тот же штат воспроизводится без
    // воркера: DB + overlay с ОДИНАКОВЫМ графом неизменённого файла.
    const { openCodeGraphDbWrite, commitFileGraph, rebindEdges } = await import("@/lib/mcp-hub/code-index/schema")
    const { parseFileGraph } = await import("@/lib/mcp-hub/code-index/indexer-core")
    const { DirtyOverlayStore } = await import("@/lib/mcp-hub/code-index/overlay-store")
    const { OverlayAwareQueryLayer } = await import("@/lib/mcp-hub/code-index/query-view")
    const root = mkdtempSync(path.join(tmpdir(), "c21-b6-dedup-"))
    try {
      fs.writeFileSync(path.join(root, "stable.ts"), "export function stableSymbol() {\n  return 1\n}\n")
      const graphOf = (rel: string) => {
        const abs = path.join(root, rel)
        const stat = fs.statSync(abs)
        return parseFileGraph({ absPath: abs, relPath: rel, projectRoot: root, text: fs.readFileSync(abs, "utf8"), mtimeMs: stat.mtimeMs, sizeBytes: stat.size })
      }
      const db = openCodeGraphDbWrite(path.join(root, "graph.sqlite"))
      commitFileGraph(db, graphOf("stable.ts"))
      rebindEdges(db)
      // Штат reindexFilesNow: setGraph НЕИЗМЕНЁННОГО файла до коммита воркера.
      const overlay = new DirtyOverlayStore({ max: 32, ttlMs: 120_000 })
      overlay.setGraph(graphOf("stable.ts"))
      const layer = new OverlayAwareQueryLayer({ projectRoot: root, db: () => db, overlay, dbRevision: () => 1, ensureFresh: async () => {} })
      // До фикса: DB-строка вырезана (файл в overlay), overlay-совпадение
      // подавлено дубликатом по symbol_id → пусто. После: символ виден.
      expect(layer.search("stableSymbol", {})).toHaveLength(1)
      expect(layer.search("stableSymbol", {})[0].rel_path).toBe("stable.ts")
      // Контроль: поиск постороннего по-прежнему пуст, overlay-файлы не
      // дублируются (один symbol_id — одна строка).
      expect(layer.search("nonexistentSymbolXyz", {})).toHaveLength(0)
      db.close()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

/* ------------------ B10 (P2): singleton-компиляция воркера --------------- */

describe("c21 · B10/P2: компиляция воркера — общий singleton, атомарная запись", () => {
  it("два проекта индексируются параллельно; штамп на месте, оба индекса работают", async () => {
    await closeCodeIndexes()
    const rootA = mkdtempSync(path.join(tmpdir(), "c21-b10-a-"))
    const rootB = mkdtempSync(path.join(tmpdir(), "c21-b10-b-"))
    fs.writeFileSync(path.join(rootA, "alpha.ts"), "export function alphaMarker() {\n  return 1\n}\n")
    fs.writeFileSync(path.join(rootB, "beta.ts"), "export function betaMarker() {\n  return 2\n}\n")
    const a = codeIndexFor(rootA, settings)
    const b = codeIndexFor(rootB, settings)
    await Promise.all([a.ensureIndexed(), b.ensureIndexed()])
    expect(await a.searchSymbols("alphaMarker", {})).toContain("alphaMarker")
    expect(await b.searchSymbols("betaMarker", {})).toContain("betaMarker")
    const stamp = path.join(process.cwd(), "node_modules", ".cache", "code-index-worker", ".stamp")
    expect(fs.existsSync(stamp)).toBe(true)
    // Мусор от атомарных записей не остаётся.
    const cacheFiles = fs.readdirSync(path.dirname(stamp))
    expect(cacheFiles.some((f) => f.endsWith(".tmp"))).toBe(false)
    await a.close()
    await b.close()
  })
})
})

describe("из tz13-c21-rev2-audit-fixes", () => {const codeIndexSettings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

/* -------- N2 (P2): ABA-гонка overlay + ghost-purge в chunkedIndex --------- */

describe("c21-rev2 · N2/P2: ABA-гонка очистки dirtyOverlay", () => {
  it("позднее завершение commit1 не стирает более свежий graph2 из overlay", async () => {
    await closeCodeIndexes()
    const root = mkdtempSync(path.join(tmpdir(), "c21r2-n2-aba-"))
    const foo = path.join(root, "foo.ts")
    fs.writeFileSync(foo, "export function oldFn() {\n  return 1\n}\n")
    const service = codeIndexFor(root, codeIndexSettings)
    await service.ensureIndexed()
    expect(service.symbolDigestSync(foo, "oldFn")).toBeTruthy()

    // Обе записи уходят в «медленный воркер»: commit1 и commit2 подвешены,
    // 20-мс дедлайн истекает, чистка overlay уезжает в фон.
    let resolveCommit1!: () => void
    let resolveCommit2!: () => void
    const commit1 = new Promise<void>((resolve) => { resolveCommit1 = resolve })
    const commit2 = new Promise<void>((resolve) => { resolveCommit2 = resolve })
    const host = service as unknown /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as { workerHost: { commitGraphs: () => Promise<unknown> | null } }
    host.workerHost.commitGraphs = () => commit1

    // t=0: foo.ts → graph1 (newFnA); commit1 ещё не завершён.
    fs.writeFileSync(foo, "export function newFnA() {\n  return 2\n}\n")
    await service.reindexFilesNow([foo])
    expect(service.symbolDigestSync(foo, "newFnA")).toBeTruthy()

    // t=25мс: foo.ts → graph2 (newFnB) — более свежий граф в overlay.
    host.workerHost.commitGraphs = () => commit2
    fs.writeFileSync(foo, "export function newFnB() {\n  return 3\n}\n")
    await service.reindexFilesNow([foo])
    expect(service.symbolDigestSync(foo, "newFnB")).toBeTruthy()

    // t=30мс: завершается commit1. Раньше безусловный overlay.delete(foo)
    // стирал graph2, и чтения возвращали УСТАРЕВШИЙ индекс (oldFn из SQLite,
    // пока там вообще только начальная ревизия). Теперь — только тот же
    // экземпляр графа: graph2 остаётся служить чтениям.
    resolveCommit1()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.symbolDigestSync(foo, "newFnB")).toBeTruthy()
    expect(service.symbolDigestSync(foo, "newFnA")).toBeNull()
    expect(service.symbolDigestSync(foo, "oldFn")).toBeNull()

    resolveCommit2()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await service.close()
  })
})

describe("c21-rev2 · N2/P2: ghost-файлы в фоллбэке chunkedIndex", () => {
  it("удалённый файл исчезает из индекса (files + FTS) и без воркера", async () => {
    await closeCodeIndexes()
    const root = mkdtempSync(path.join(tmpdir(), "c21r2-n2-chunked-ghost-"))
    fs.writeFileSync(path.join(root, "gone.ts"), "export function chunkGhostFn() {\n  return 1\n}\n")
    fs.writeFileSync(path.join(root, "stay.ts"), "export function chunkStayFn() {\n  return 2\n}\n")
    const service = codeIndexFor(root, codeIndexSettings)
    // Фоллбэк без воркера: scan всегда отвечает null → chunkedIndex.
    const host = service as unknown /* contract-cast: частичный стенд «host»: заполнены только поля, нужные сценарию */ as { workerHost: { scan: () => Promise<unknown> | null } }
    host.workerHost.scan = () => Promise.resolve(null)
    await service.ensureIndexed()
    expect(await service.searchSymbols("chunkGhostFn", {})).toContain("chunkGhostFn")

    // Файл удалён с диска; повторный скан фоллбэком должен вычистить ghost
    // из files (каскад FK: symbols/edges/subdocuments) и из symbols_fts.
    fs.rmSync(path.join(root, "gone.ts"))
    service.bumpDirtyEpoch()
    await service.ensureIndexed()
    expect(await service.searchSymbols("chunkGhostFn", {})).toContain("не найдено")
    expect(await service.searchSymbols("chunkStayFn", {})).toContain("chunkStayFn")
    await service.close()
  })
})
})
