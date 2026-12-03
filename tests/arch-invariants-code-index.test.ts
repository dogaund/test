/**
 * ТЗ-АРХ-1, Этап 0/Этап 5 (§3.14–3.15, Столп 6): регрессионные тесты-ловушки
 * канонизации code-index. Каждый тест фиксирует один инвариант, который раньше
 * нарушался расхождением ручной логики путей/регистра/языков/overlay:
 *
 *  - A-10.1: единый ключ LRU-пула по toCanonicalPath(root).real (симлинки
 *    корня — macOS /var → /private/var, Linux /tmp — не расщепляют сервис);
 *  - A-10.2: rebindEdgesScoped с case-insensitive file:-ключами и чанкингом
 *    IN-списков ≤ 500 (REBIND_CHUNK_SIZE), кросс-языковыми рёбрами;
 *  - A-10.3: importedByOf сравнивает канонические file:-ключи — живые рёбра
 *    dirtyOverlay видны, устаревшие DB-строки файлов overlay вырезаются;
 *  - A-10.4: normalizeLang один раз на входе search; overlay-фильтрация по
 *    row.lang (JS внутри .html не выпадает при lang:"js");
 *  - B-09: walkRoots {files, truncated} — при >20 000 файлов массовое удаление
 *    ghosts запрещено; gitignore dirOnly («build/» не прячет файл src/build);
 *    битые паттерны .gitignore не роняют разбор;
 *  - overlay: ABA-защита (коммит по устаревшей квитанции не вытесняет свежий
 *    граф) и evictOverlay, не трогающий committed:false.
 */
import { describe, expect, it, afterAll, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"

// Аудит тестов ARCH4 (§4): маленький управляемый чанк перепривязки для
// ЭТОГО файла (модули ниже читают env при загрузке); полномасштабные
// фиксации — в stress-профиле (verify-scripts/vitest.stress.config.mts).
// vitest изолирует реестр модулей на файл; после файла env снимается,
// чтобы не протекать в другие тесты того же воркера.
vi.hoisted(() => {
  process.env.MCP_HUB_CODE_INDEX_REBIND_CHUNK = "5"
})

import {
  canonicalFileEdgeKey,
  canonicalFileEdgeKeys,
  isFsCaseSensitive,
  normalizeLang,
  toCanonicalPath,
  type CanonicalLang,
} from "@/lib/mcp-hub/code-index/canonical"
import {
  chunkArray,
  commitFileGraph,
  openCodeGraphDbWrite,
  rebindEdges,
  REBIND_CHUNK_SIZE,
} from "@/lib/mcp-hub/code-index/schema"
import { DirtyOverlayStore } from "@/lib/mcp-hub/code-index/overlay-store"
import { OverlayAwareQueryLayer } from "@/lib/mcp-hub/code-index/query-view"
import { parseFileGraph } from "@/lib/mcp-hub/code-index/indexer-core"
import { type ParsedEdge, type ParsedFileGraph } from "@/lib/mcp-hub/code-index/types"
import { GitignoreStack, parseGitignoreFile } from "@/lib/mcp-hub/code-index/gitignore"
import { collectGhosts, walkRoots } from "@/lib/mcp-hub/code-index/worker-entry"
import { closeCodeIndexes, codeIndexFor, codeIndexServices } from "@/lib/mcp-hub/code-index/service"

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

/** Мини-граф для юнит-тестов overlay (без ФС). */
function makeGraph(absPath: string, relPath: string, edges: ParsedEdge[]): ParsedFileGraph {
  return {
    relPath,
    absPath,
    ext: ".ts",
    primaryLang: "typescript",
    mtimeMs: Date.now(),
    sizeBytes: 1,
    sha256: "test",
    lineCount: 1,
    isMinified: false,
    syntaxOk: true,
    subdocuments: [],
    symbols: [],
    edges,
  }
}

/** Парсинг реального файла в граф (для коммитов в SQLite и overlay). */
function graphOf(root: string, rel: string): ParsedFileGraph {
  const abs = path.join(root, rel)
  const stat = fs.statSync(abs)
  return parseFileGraph({
    absPath: abs,
    relPath: rel.split(path.sep).join("/"),
    projectRoot: root,
    text: fs.readFileSync(abs, "utf8"),
    mtimeMs: stat.mtimeMs,
    sizeBytes: stat.size,
  })
}

afterAll(async () => {
  await closeCodeIndexes()
  delete process.env.MCP_HUB_CODE_INDEX_REBIND_CHUNK
})

/* ------------------------------------------------------------------ */
/* §3.14 canonical.ts: normalizeLang / toCanonicalPath / edge-ключи     */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 §3.14: normalizeLang — полная матрица псевдонимов", () => {
  it("расширения и разговорные имена схлопываются в канонический набор", () => {
    const cases: Array<[string, CanonicalLang]> = [
      ["js", "javascript"],
      ["jsx", "javascript"],
      ["mjs", "javascript"],
      ["cjs", "javascript"],
      ["ts", "typescript"],
      ["tsx", "typescript"],
      ["mts", "typescript"],
      ["cts", "typescript"],
      ["py", "python"],
      ["pyi", "python"],
      ["md", "markdown"],
      ["mdx", "markdown"],
      ["scss", "css"],
      ["less", "css"],
      ["htm", "html"],
      ["vue", "html"],
      ["svelte", "html"],
      // Уже канонические значения проходят насквозь.
      ["javascript", "javascript"],
      ["typescript", "typescript"],
      ["python", "python"],
      ["css", "css"],
      ["html", "html"],
      ["markdown", "markdown"],
      // Регистр и обрезка пробелов не влияют.
      ["JS", "javascript"],
      ["  Py ", "python"],
      ["TypeScript", "typescript"],
    ]
    for (const [raw, expected] of cases) expect(normalizeLang(raw), `normalizeLang("${raw}")`).toBe(expected)
  })

  it("пустое и неизвестное значение отключает фильтр (undefined)", () => {
    expect(normalizeLang(undefined)).toBeUndefined()
    expect(normalizeLang("")).toBeUndefined()
    expect(normalizeLang("   ")).toBeUndefined()
    expect(normalizeLang("rust")).toBeUndefined()
    expect(normalizeLang("go")).toBeUndefined()
    expect(normalizeLang("java")).toBeUndefined()
  })
})

describe("ТЗ-АРХ-1 §3.14: toCanonicalPath — матрица путей Win/macOS/Linux", () => {
  it("real/lower/posixRel; симлинк-каталог резолвляется насквозь (macOS /var, Linux)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "canon-root-"))
    try {
      fs.mkdirSync(path.join(root, "src"), { recursive: true })
      fs.writeFileSync(path.join(root, "src", "MyService.ts"), "export const x = 1\n")
      const canonical = toCanonicalPath(path.join(root, "src", "MyService.ts"), root)
      expect(canonical.real.startsWith(root)).toBe(true)
      expect(canonical.posixRel).toBe("src/MyService.ts")
      expect(canonical.lower).toBe(canonical.real.toLowerCase())

      // Симлинк-каталог: real проходит по ссылке (модель /var → /private/var).
      // realpath резолвит только СУЩЕСТВУЮЩИЙ путь — файл обязан быть на диске.
      const realDir = mkdtempSync(path.join(tmpdir(), "canon-real-"))
      const linkDir = path.join(tmpdir(), `canon-link-${process.pid}-${Date.now()}`)
      fs.writeFileSync(path.join(realDir, "App.tsx"), "export const a = 1\n")
      fs.symlinkSync(realDir, linkDir)
      try {
        const viaLink = toCanonicalPath(path.join(linkDir, "App.tsx"))
        expect(viaLink.real.startsWith(realDir)).toBe(true)
        expect(viaLink.real.startsWith(linkDir)).toBe(false)
      } finally {
        fs.rmSync(realDir, { recursive: true, force: true })
        fs.rmSync(linkDir, { force: true })
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("разный регистр целей: на case-sensitive ФС ссылки НЕ смешиваются (SQLite + overlay)", async () => {
    // Аудит тестов ARCH4 (§2): прежний тест создавал на Linux два РАЗНЫХ
    // файла и требовал ОДИН ключ графа — фиксируя ошибочное склеивание целей.
    // Новый контракт: две реальные цели разного регистра и два импортёра —
    // рёбра не смешиваются ни в SQLite, ни в overlay.
    const root = mkdtempSync(path.join(tmpdir(), "canon-camel-"))
    try {
      fs.mkdirSync(path.join(root, "src"), { recursive: true })
      fs.writeFileSync(path.join(root, "src", "MyService.ts"), "export function camel() { return 1 }\n")
      fs.writeFileSync(path.join(root, "src", "myservice.ts"), "export function lower() { return 2 }\n")
      if (!isFsCaseSensitive(path.join(root, "src"))) {
        // Регистронезависимая ФС (Windows/macOS): это ОДИН файл — отдельно
        // проверяем единую идентичность цели и ключа.
        const one = path.join(root, "src", "MyService.ts")
        const other = path.join(root, "src", "myservice.ts")
        expect(toCanonicalPath(other).real).toBe(toCanonicalPath(one).real)
        expect(canonicalFileEdgeKeys(other)).toEqual(canonicalFileEdgeKeys(one))
        expect(canonicalFileEdgeKeys(one).every(k => k === k.toLowerCase())).toBe(true)
        return
      }
      // Case-sensitive ФС (Linux): ключи целей РАЗНЫЕ, регистр сохраняется.
      const camelAbs = path.join(root, "src", "MyService.ts")
      const lowerAbs = path.join(root, "src", "myservice.ts")
      expect(canonicalFileEdgeKey(camelAbs)).not.toBe(canonicalFileEdgeKey(lowerAbs))
      for (const key of canonicalFileEdgeKeys(camelAbs)) {
        expect(key.startsWith("file:")).toBe(true)
        expect(key).toContain("MyService")
      }
      // Два импортёра — каждый тянет СВОЮ цель.
      fs.writeFileSync(path.join(root, "importerCamel.ts"), "import { camel } from './src/MyService'\nexport function a() { return camel() }\n")
      fs.writeFileSync(path.join(root, "importerLower.ts"), "import { lower } from './src/myservice'\nexport function b() { return lower() }\n")
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      // SQLite: у каждой цели — ТОЛЬКО свой импортёр (прямого смешения нет).
      const camelRefs = await service.getRefs(camelAbs, {})
      expect(camelRefs).toContain("(direct: 1)")
      expect(camelRefs).toContain("importerCamel.ts")
      expect(camelRefs).not.toContain("importerLower.ts")
      const lowerRefs = await service.getRefs(lowerAbs, {})
      expect(lowerRefs).toContain("(direct: 1)")
      expect(lowerRefs).toContain("importerLower.ts")
      expect(lowerRefs).not.toContain("importerCamel.ts")
      // Overlay: свежий граф нового импортёра НЕ протекает в чужую цель.
      fs.writeFileSync(path.join(root, "importerLower2.ts"), "import { lower } from './src/myservice'\nexport function c() { return lower() }\n")
      await service.reindexFilesNow([path.join(root, "importerLower2.ts")])
      await service.waitCommits()
      const camelRefs2 = await service.getRefs(camelAbs, {})
      expect(camelRefs2).not.toContain("importerLower")
      const lowerRefs2 = await service.getRefs(lowerAbs, {})
      expect(lowerRefs2).toContain("(direct: 2)")
      expect(lowerRefs2).not.toContain("importerCamel")
      await service.close()
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("Windows-стиль пути на любой платформе: fallback без исключения, ключи канонические", () => {
    expect(() => toCanonicalPath("C:\\Proj\\App.tsx")).not.toThrow()
    const keys = canonicalFileEdgeKeys("C:\\Proj\\App.tsx")
    expect(keys.length).toBeGreaterThanOrEqual(1)
    for (const key of keys) {
      expect(key.startsWith("file:")).toBe(true)
      expect(key.length).toBeGreaterThan("file:".length)
    }
    // Аудит тестов ARCH4 (§2): нижний регистр ключей — свойство
    // регистронезависимой ФС (Windows/macOS); на Linux регистр сохраняется.
    if (process.platform === "win32" || process.platform === "darwin") {
      for (const key of keys) expect(key).toBe(key.toLowerCase())
    }
  })
})

/* ------------------------------------------------------------------ */
/* A-10.1: единый ключ LRU-пула сервисов                               */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 A-10.1: codeIndexFor — единый канонический ключ пула", () => {
  it("симлинк корня не создаёт второй сервис/БД/overlay; данные видны через ОБА пути", async () => {
    // Аудит тестов ARCH4 (§3): единая проверка пула (сюда слита дублирующая
    // P0-7 из c22-rev2) — одна запись в реестре И реальная видимость
    // DB/overlay через путь симлинка и через реальный путь.
    const realRoot = mkdtempSync(path.join(tmpdir(), "lru-real-"))
    const linkRoot = path.join(tmpdir(), `lru-link-${process.pid}-${Date.now()}`)
    fs.writeFileSync(path.join(realRoot, "app.ts"), "export const a = 1\n")
    fs.writeFileSync(path.join(realRoot, "app.spec.ts"), "import { a } from './app'\nexport const b = a + 1\n")
    fs.symlinkSync(realRoot, linkRoot)
    try {
      const before = codeIndexServices().size
      const viaReal = codeIndexFor(realRoot, settings)
      const viaLink = codeIndexFor(linkRoot, settings)
      // Один и тот же сервис: ключ пула — toCanonicalPath(root).real.
      expect(viaLink).toBe(viaReal)
      expect(codeIndexServices().size).toBe(before + 1)
      expect(viaReal.projectRoot).toBe(fs.realpathSync.native(realRoot))
      // Повторный вызов с трейлинг-разделителем/относительным видом — тот же сервис.
      expect(codeIndexFor(`${realRoot}${path.sep}`, settings)).toBe(viaReal)
      expect(codeIndexFor(path.resolve(realRoot, "."), settings)).toBe(viaReal)
      expect(codeIndexServices().size).toBe(before + 1)
      // Реальная видимость данных: индексация через реальный путь —
      // ОБА пути видят один и тот же индекс (DB после подтверждённого
      // коммита и overlay свежей правки через путь симлинка).
      await viaReal.ensureIndexed()
      const refsReal = await viaReal.getRefs(path.join(realRoot, "app.ts"), {})
      expect(refsReal).toContain("(direct: 1)")
      const refsLink = await viaLink.getRefs(path.join(linkRoot, "app.ts"), {})
      expect(refsLink).toContain("(direct: 1)")
      fs.writeFileSync(path.join(linkRoot, "importerViaLink.ts"), "import { a } from './app'\nexport const c = a + 2\n")
      await viaLink.reindexFilesNow([path.join(linkRoot, "importerViaLink.ts")])
      await viaLink.waitCommits()
      const refsAfter = await viaReal.getRefs(path.join(realRoot, "app.ts"), {})
      expect(refsAfter).toContain("(direct: 2)")
    } finally {
      await closeCodeIndexes()
      fs.rmSync(linkRoot, { force: true })
      fs.rmSync(realRoot, { recursive: true, force: true })
    }
  })
})

/* ------------------------------------------------------------------ */
/* A-10.3: importedByOf поверх SQLite + overlay                        */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 A-10.3: importedByOf — единый вид DB + overlay", () => {
  it("живые рёбра overlay видны по каноническим file:-ключам; устаревшие DB-строки вырезаются", () => {
    const root = mkdtempSync(path.join(tmpdir(), "importedBy-overlay-"))
    try {
      fs.writeFileSync(path.join(root, "target.ts"), "export function t() { return 1 }\n")
      fs.writeFileSync(path.join(root, "importerA.ts"), "import { t } from './target'\nexport function a() { return t() }\n")
      const db = openCodeGraphDbWrite(path.join(root, "graph.sqlite"))
      commitFileGraph(db, graphOf(root, "target.ts"))
      commitFileGraph(db, graphOf(root, "importerA.ts"))
      rebindEdges(db)
      expect(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()).toMatchObject({ value: String(5) })

      const overlay = new DirtyOverlayStore({ max: 32, ttlMs: 120_000 })
      let dbRev = 1
      const layer = new OverlayAwareQueryLayer({
        projectRoot: root,
        db: () => db,
        overlay,
        dbRevision: () => dbRev,
        ensureFresh: async () => {},
      })
      const targetAbs = path.join(root, "target.ts")

      // База: один импортёр из SQLite.
      expect(layer.importedByOf(targetAbs)).toMatchObject({ count: 1 })

      // (1) Новый импортёр существует ТОЛЬКО в overlay — importedByOf его видит
      // (фикс A-10.3: раньше relTarget смешивался с abs-ключом и живое ребро
      // overlay не находилось вовсе).
      fs.writeFileSync(path.join(root, "importerB.ts"), "import { t } from './target'\nexport function b() { return t() }\n")
      overlay.setGraph(graphOf(root, "importerB.ts"))
      const two = layer.importedByOf(targetAbs)
      expect(two.count).toBe(2)
      expect(two.list).toContain("importerA.ts")
      expect(two.list).toContain("importerB.ts")

      // (2) Правка импортёра из БД: свежий граф БЕЗ импорта — его устаревшая
      // DB-строка вырезается (staleFromFiles), дубль не возникает.
      fs.writeFileSync(path.join(root, "importerA.ts"), "export function a() { return 0 }\n")
      overlay.setGraph(graphOf(root, "importerA.ts"))
      const one = layer.importedByOf(targetAbs)
      expect(one.count).toBe(1)
      expect(one.list).toContain("importerB.ts")
      expect(one.list).not.toContain("importerA.ts")

      // (3) Tombstone удаляет overlay-импортёра; после правки A — 0 импортёров
      // (importerA остаётся в overlay свежим графом без импорта).
      overlay.setTombstone(path.join(root, "importerB.ts"))
      expect(layer.importedByOf(targetAbs).count).toBe(0)
      dbRev++
      db.close()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

/* ------------------------------------------------------------------ */
/* Overlay: ABA-защита и вытеснение                                    */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 §3.15.3: overlay ABA + evictOverlay", () => {
  it("ABA: коммит по устаревшей квитанции не вытесняет свежий граф", () => {
    const store = new DirtyOverlayStore({ max: 32, ttlMs: 120_000 })
    const g1 = makeGraph("/p/f.ts", "f.ts", [])
    const g2 = makeGraph("/p/f.ts", "f.ts", [])
    const r1 = store.setGraph(g1)
    const r2 = store.setGraph(g2)
    // Ревизии монотонны.
    expect(r2.rev).toBeGreaterThan(r1.rev)
    expect(store.revision).toBeGreaterThan(r2.rev)
    // Коммит первой квитанции (граф уже замещён) — отказ, запись жива.
    expect(store.commitEntry("/p/f.ts", r1)).toBe(false)
    const entry = store.get("/p/f.ts")
    expect(entry).toBeDefined()
    expect(entry!.deleted).toBe(false)
    expect(entry!.rev).toBe(r2.rev)
    // Актуальная квитанция удаляет запись.
    expect(store.commitEntry("/p/f.ts", r2)).toBe(true)
    expect(store.has("/p/f.ts")).toBe(false)
  })

  it("tombstone ABA: старый токен не удаляет пересозданный tombstone", () => {
    const store = new DirtyOverlayStore({ max: 32, ttlMs: 120_000 })
    const t1 = store.setTombstone("/p/gone.ts")
    const t2 = store.setTombstone("/p/gone.ts")
    expect(store.commitEntry("/p/gone.ts", t1)).toBe(false)
    expect(store.get("/p/gone.ts")?.deleted).toBe(true)
    expect(store.commitEntry("/p/gone.ts", t2)).toBe(true)
    expect(store.has("/p/gone.ts")).toBe(false)
  })

  it("evictOverlay: TTL не трогает pending, но ЖЁСТКИЙ потолок (count+bytes) ограничивает рост (P1-11)", async () => {
    // ТЗ-АРХ-4-АУДИТ (P1-11): раньше «документированное исключение» для
    // pending фактически НЕ ограничивало рост (воспроизведено аудитом:
    // 33 незакоммиченных записи при max=32 жили в RAM бессрочно). Теперь
    // TTL по-прежнему не выселяет pending (данные новее SQLite), но
    // ЖЁСТКИЙ потолок maxPending/maxPendingBytes сбрасывает старейшие —
    // путь пересчитается с ФС (источник истины не теряется).
    const store = new DirtyOverlayStore({ max: 2, ttlMs: 5 })
    const receipts = []
    for (let i = 0; i < 5; i++) {
      receipts.push(store.setGraph(makeGraph(`/p/f${i}.ts`, `f${i}.ts`, [])))
    }
    expect(store.size).toBe(5)
    await new Promise(resolve => setTimeout(resolve, 20)) // TTL давно истёк
    store.evict()
    // Pending ограничен жёстко: остались СВЕЖАЙШИЕ (f4, f3), старейшие сброшены.
    expect(store.pendingCount).toBe(2)
    expect(store.size).toBe(2)
    expect(store.has("/p/f4.ts")).toBe(true)
    expect(store.has("/p/f3.ts")).toBe(true)
    expect(store.pendingDropped).toBeGreaterThanOrEqual(3)
    // После закрепления в SQLite (commitEntry) запись удаляется квитанцией.
    expect(store.commitEntry("/p/f4.ts", receipts[4])).toBe(true)
    expect(store.size).toBe(1)
    // Явная инвалидация по-прежнему доступна (закрытие сервиса/тесты).
    store.delete("/p/f3.ts")
    expect(store.size).toBe(0)
  })
})

/* ------------------------------------------------------------------ */
/* A-10.4: search с нормализованным lang                               */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 A-10.4: search — normalizeLang один раз, фильтр по row.lang", () => {
  it("lang:\"js\" находит и .js-файл, и JS-символ внутри .html (primaryLang не режет)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "lang-js-"))
    try {
      fs.writeFileSync(path.join(root, "app.js"), "export function jsOnlyFn() { return 1 }\n")
      fs.writeFileSync(path.join(root, "page.html"), [
        "<!DOCTYPE html><html><body>",
        "<script>function htmlInlineFn() { return 2 }</script>",
        "</body></html>",
      ].join("\n"))
      fs.writeFileSync(path.join(root, "style.css"), ".btn { color: red; }\n")
      fs.writeFileSync(path.join(root, "notes.md"), "# Заголовок doc\n")
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      // «js» нормализован в «javascript» — фильтр не пуст.
      const js = await service.searchSymbols("jsOnlyFn", { lang: "js" })
      expect(js).toContain("app.js")
      // JS-символ ВНУТРИ .html: primaryLang файла — «html», row.lang строки —
      // «javascript». Фильтр по row.lang находит его (старый фильтр по
      // primaryLang терял JS/CSS внутри .html/.vue/.svelte).
      const inline = await service.searchSymbols("htmlInlineFn", { lang: "js" })
      expect(inline).toContain("page.html")
      // Фильтр lang:"js" не пропускает чужие языки.
      expect(await service.searchSymbols("btn", { lang: "js" })).toContain("не найдено")
      expect(await service.searchSymbols("jsOnlyFn", { lang: "md" })).toContain("не найдено")
      expect(await service.searchSymbols("jsOnlyFn", { lang: "markdown" })).toContain("не найдено")
      // Каноническое значение проходит насквозь.
      expect(await service.searchSymbols("jsOnlyFn", { lang: "javascript" })).toContain("app.js")
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

/* ------------------------------------------------------------------ */
/* A-10.2: чанкинг IN-списков ≤ 500 + сквозные imported_by             */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 A-10.2: rebindEdgesScoped — чанкинг и imported_by", () => {
  it("chunkArray режет любые IN-списки на чанки ≤ REBIND_CHUNK_SIZE", () => {
    // Аудит тестов ARCH4 (§4): в этом файле чанк сужен до 5 (vi.hoisted вверху);
    // продуктовые 500 проверяются в stress-профиле (tests/stress/).
    expect(REBIND_CHUNK_SIZE).toBe(5)
    const chunks = chunkArray(Array.from({ length: 12 }, (_, i) => i), REBIND_CHUNK_SIZE)
    expect(chunks.map(c => c.length)).toEqual([5, 5, 2])
    expect(chunks.flat().length).toBe(12)
    expect(chunkArray([], REBIND_CHUNK_SIZE)).toEqual([])
    expect(chunkArray([1, 2, 3], REBIND_CHUNK_SIZE)).toEqual([[1, 2, 3]])
    expect(chunkArray([1, 2, 3], 0)).toEqual([[1, 2, 3]])
  })

  it("сквозной imported_by: правка ЦЕЛИ не рвёт imported_by (перепривязка на новый file_id)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "refs-target-edit-"))
    try {
      fs.writeFileSync(path.join(root, "a.ts"), "export function foo() { return 1 }\n")
      fs.writeFileSync(path.join(root, "b.ts"), "import { foo } from './a'\nexport function bar() { return foo() }\n")
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      const aAbs = path.join(root, "a.ts")
      let refs = await service.getRefs(aAbs, {})
      expect(refs).toContain("ГРАФ ФАЙЛА")
      expect(refs).toContain("Импортируют (direct: 1): b.ts")
      // Инкрементальная правка цели: a.ts пересоздаётся (новый file_id, сдвиг
      // ординалов символов) — рёбра b.ts обязаны перепривязаться к НОВОМУ id.
      fs.writeFileSync(aAbs, "export function pad() { return 0 }\nexport function foo() { return 2 }\n")
      await service.reindexFilesNow([aAbs])
      refs = await service.getRefs(aAbs, {})
      expect(refs).toContain("Импортируют (direct: 1): b.ts")
      // Правка ИМПОРТЁРА: свежий граф с импортом остаётся виден (overlay).
      fs.writeFileSync(path.join(root, "b.ts"), "// комментарий\nimport { foo } from './a'\nexport function bar() { return foo() + 1 }\n")
      await service.reindexFilesNow([path.join(root, "b.ts")])
      refs = await service.getRefs(aAbs, {})
      expect(refs).toContain("Импортируют (direct: 1): b.ts")
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("массовая правка за пределами чанка не теряет ни одного imported_by (малый управляемый чанк, подтверждённый коммит)", async () => {
    // Аудит тестов ARCH4 (§4): чанк перепривязки сужен до 5 (env на уровне
    // файла, см. vi.hoisted вверху) — 7 файлов прогоняют тот же путь
    // чанкования newFileIds/foreign-ключей, что раньше требовало фиксации
    // 600 файлов (полномасштабная фиксация — в stress-профиле). Готовность
    // SQLite — по подтверждённому коммиту (waitCommits), без sleep(1500).
    const root = mkdtempSync(path.join(tmpdir(), "refs-chunk-"))
    try {
      fs.writeFileSync(path.join(root, "lib.ts"), "export function core() { return 1 }\n")
      for (let i = 0; i < 7; i++) {
        fs.writeFileSync(path.join(root, `imp-${i}.ts`), `import { core } from './lib'\nexport const v${i} = core()\n`)
      }
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      const libAbs = path.join(root, "lib.ts")
      let refs = await service.getRefs(libAbs, {})
      expect(refs).toContain("(direct: 7)")
      // Инкрементальный коммит 7 графов ЧАНКАМИ ≤ 5 — ни одно ребро не теряется.
      expect(REBIND_CHUNK_SIZE).toBe(5)
      for (let i = 0; i < 7; i++) {
        fs.writeFileSync(path.join(root, `imp-${i}.ts`), `import { core } from './lib'\n// правка ${i}\nexport const v${i} = core()\n`)
      }
      await service.reindexFilesNow(Array.from({ length: 7 }, (_, i) => path.join(root, `imp-${i}.ts`)))
      // Сразу после реиндекса живые рёбра видны через overlay.
      refs = await service.getRefs(libAbs, {})
      expect(refs).toContain("(direct: 7)")
      // Подтверждённый коммит: overlay-квитанции сняты, читаем чистый SQLite.
      await service.waitCommits()
      refs = await service.getRefs(libAbs, {})
      expect(refs).toContain("(direct: 7)")
      await service.close()
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)
})

/* ------------------------------------------------------------------ */
/* B-09: gitignore dirOnly + битые паттерны                            */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 B-09: gitignore — dirOnly и устойчивость к битым паттернам", () => {
  it("правило «build/» прячет каталог, но НЕ файл src/build", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gitignore-dirOnly-"))
    try {
      fs.writeFileSync(path.join(root, ".gitignore"), "build/\ngen\n")
      const stack = new GitignoreStack()
      stack.pushDir(root)
      // Каталог build — да.
      expect(stack.ignored(path.join(root, "build"), true)).toBe(true)
      // Файл внутри игнорируемого каталога — да (git-семантика).
      expect(stack.ignored(path.join(root, "build", "x.js"), false)).toBe(true)
      // ФАЙЛ с именем build — НЕТ: dirOnly-правило не прячет файлы напрямую.
      expect(stack.ignored(path.join(root, "src", "build"), false)).toBe(false)
      // Каталог с именем build в подкаталоге — да.
      expect(stack.ignored(path.join(root, "src", "build"), true)).toBe(true)
      // Правило без «/» действует и на файлы, и на каталоги.
      expect(stack.ignored(path.join(root, "gen"), false)).toBe(true)
      expect(stack.ignored(path.join(root, "gen"), true)).toBe(true)
      expect(stack.ignored(path.join(root, "gen", "a.js"), false)).toBe(true)
      // Посторонние пути не задеты.
      expect(stack.ignored(path.join(root, "src", "build.ts"), false)).toBe(false)
      expect(stack.ignored(path.join(root, "keep.ts"), false)).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("битый паттерн пропускается с предупреждением, остальные правила работают", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gitignore-broken-"))
    try {
      // «[z-a]» — недопустимый диапазон символьного класса: new RegExp бросает.
      fs.writeFileSync(path.join(root, ".gitignore"), "[z-a]\n*.log\n")
      const warnings: Array<{ line: string; error: unknown }> = []
      const rules = parseGitignoreFile(path.join(root, ".gitignore"), (line, error) => warnings.push({ line, error }))
      expect(warnings.length).toBe(1)
      expect(warnings[0].line).toBe("[z-a]")
      expect(warnings[0].error).toBeDefined()
      // Рабочее правило выжило.
      expect(rules.length).toBe(1)
      const stack = new GitignoreStack()
      stack.pushDir(root)
      expect(stack.ignored(path.join(root, "app.log"), false)).toBe(true)
      expect(stack.ignored(path.join(root, "app.ts"), false)).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

/* ------------------------------------------------------------------ */
/* B-09: walkRoots {files, truncated} + защита ghosts при > 20k файлов */
/* ------------------------------------------------------------------ */

describe("ТЗ-АРХ-1 B-09: walkRoots truncated + защита ghost-файлов", () => {
  it("truncated с малым управляемым лимитом: плоский и вложенный каталог; живые файлы за потолком НЕ ghosts", () => {
    // Аудит тестов ARCH4 (§4): лимит обхода — явный параметр (маленький и
    // управляемый), вместо фиксации 20 500 файлов (она — в stress-профиле).
    // Гранулярность потолка — вход в каталог (как в продуктовом коде).
    const root = mkdtempSync(path.join(tmpdir(), "walk-small-"))
    try {
      // ТЗ-АРХ-4-АУДИТ (P1-11): лимит проверяется на КАЖДОМ принятом файле —
      // раньше плоский каталог собирался целиком (6 файлов при лимите 4,
      // truncated=false — воспроизведение аудита: 4 файла при лимите 3).
      // Теперь: ровно 4 файла, truncated=true, «необойдённое» не выдаётся
      // за покрытие.
      for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(root, `f${i}.ts`), "x")
      const flat = walkRoots([root], root, 1024 * 1024, 4)
      expect(flat.truncated).toBe(true)
      expect(flat.files.length).toBe(4)
      // Вложенные каталоги: 3 × 2 файла, лимит 4 — обход остановится на входе
      // в третий каталог: ровно 4 файла, truncated=true.
      const nested = mkdtempSync(path.join(tmpdir(), "walk-nested-"))
      try {
        for (const d of ["a", "b", "c"]) {
          fs.mkdirSync(path.join(nested, d))
          for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(nested, d, `f${i}.ts`), "x")
        }
        const deep = walkRoots([nested], nested, 1024 * 1024, 4)
        expect(deep.truncated).toBe(true)
        expect(deep.files.length).toBe(4)
        // truncated=true: массовое удаление «отсутствующих» ЗАПРЕЩЕНО —
        // только подтверждённые fs.existsSync призраки; живые помечаются skippedLive.
        const present = new Set(deep.files.map(file => file.absPath))
        const all: string[] = []
        for (const d of ["a", "b", "c"]) for (const n of fs.readdirSync(path.join(nested, d))) all.push(path.join(nested, d, n))
        const beyond = all.filter(abs => !present.has(abs))
        expect(beyond.length).toBeGreaterThan(0)
        expect(beyond.every(abs => fs.existsSync(abs))).toBe(true)
        const missing = path.join(nested, "gone.ts")
        const verdict = collectGhosts([beyond[0], missing], present, true)
        expect(verdict.ghosts).toEqual([missing])
        expect(verdict.skippedLive).toBe(1)
        // truncated=false: обычная семантика — все отсутствующие считаются призраками.
        const full = collectGhosts([beyond[0], missing], present, false)
        expect(full.ghosts.sort()).toEqual([beyond[0], missing].sort())
        expect(full.skippedLive).toBe(0)
      } finally {
        fs.rmSync(nested, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("collectGhosts: пустые входы и полное покрытие", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ghosts-simple-"))
    try {
      const a = path.join(root, "a.ts")
      fs.writeFileSync(a, "x")
      const present = new Set([a])
      expect(collectGhosts([], present, false)).toEqual({ ghosts: [], skippedLive: 0 })
      expect(collectGhosts([a], present, false)).toEqual({ ghosts: [], skippedLive: 0 })
      expect(collectGhosts([a], present, true)).toEqual({ ghosts: [], skippedLive: 0 })
      const verdict = collectGhosts([a], new Set(), true)
      expect(verdict.ghosts).toEqual([])
      expect(verdict.skippedLive).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
