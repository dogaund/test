/**
 * ТЗ «Гибридный мульти-языковой кодовый индекс», Этап I — юнит-тесты ядра
 * парсера: Blank-Masking проекции, html-scanner (RawText/кавычки/шаблоны),
 * css-extractor (inline style + INLINE_OVERRIDES_CSS), js-node-extractor
 * (CJS/ESM/DOM/роуты) и фильтры гигиены (минификация, <svg>, data:).
 */
import { describe, expect, it } from "vitest"
import path from "node:path"
import fs from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { buildBlankMaskedProjection, maskTemplateInsertions } from "../lib/mcp-hub/code-index/blank-mask"
import { scanHtmlDocument } from "../lib/mcp-hub/code-index/html-scanner"
import { analyzeInlineStyle, atomicTargets, detectInlineOverrides, extractCss } from "../lib/mcp-hub/code-index/css-extractor"
import { extractJs } from "../lib/mcp-hub/code-index/js-node-extractor"
import { parseFileGraph } from "../lib/mcp-hub/code-index/indexer-core"
import { resolveImport } from "../lib/mcp-hub/code-index/module-resolver"
import { detectMinified, stripDataUris } from "../lib/mcp-hub/code-index/types"
import { GitignoreStack } from "../lib/mcp-hub/code-index/gitignore"
import { extractMarkdownSections } from "../lib/mcp-hub/code-index/markdown-extractor"
import { extractPython } from "../lib/mcp-hub/code-index/python-extractor"

/** Реальный временный проект: резолверу импортов нужны файлы на диске. */
const projectRoot = mkdtempSync(path.join(tmpdir(), "code-index-parsers-"))
fs.mkdirSync(path.join(projectRoot, "js"), { recursive: true })
fs.mkdirSync(path.join(projectRoot, "css"), { recursive: true })
fs.writeFileSync(path.join(projectRoot, "js", "utils.js"), "export function formatPrice(v) { return v }\n")
fs.writeFileSync(path.join(projectRoot, "js", "modal.mjs"), "export function open() {}\n")
fs.writeFileSync(path.join(projectRoot, "js", "legacy.js"), "console.log('legacy')\n")
fs.writeFileSync(path.join(projectRoot, "css", "base.css"), "body { margin: 0 }\n")
fs.writeFileSync(path.join(projectRoot, "mod.js"), "module.exports = { a: 1, b: 2 }\n")
fs.writeFileSync(path.join(projectRoot, "reexport.js"), "export * from './mod.js'\n")
fs.writeFileSync(path.join(projectRoot, "lazy.js"), "export const x = 1\n")
fs.writeFileSync(path.join(projectRoot, "b.js"), "export const b = 2\n")
fs.writeFileSync(path.join(projectRoot, "index.html"), "<p>разметка</p>\n")

/* ------------------------------------------------------------------ */
/* Фикстура: композитный checkout.html с точной раскладкой строк        */
/* ------------------------------------------------------------------ */

function lineOf(source: string, needle: string): number {
  const index = source.split("\n").findIndex(line => line.includes(needle))
  if (index < 0) throw new Error(`needle не найден: ${needle}`)
  return index + 1
}

function buildCompositeHtml(): string {
  const filler = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `        <!-- filler строка ${from + i} -->`).join("\n")
  const parts: string[] = []
  parts.push(`<!DOCTYPE html>`)
  parts.push(`<html lang="ru">`)
  parts.push(`<head>`)
  parts.push(`  <meta charset="utf-8">`)
  parts.push(`  <title>Чекаут</title>`)
  parts.push(`  <link rel="stylesheet" href="./css/base.css">`)
  parts.push(`  <style>`)
  parts.push(`    :root { --brand: #f50; --surface: #ffffff; }`)
  parts.push(`    .btn-primary { background: var(--brand); padding: 8px 16px; }`)
  parts.push(`    #promo-drawer { display: flex; flex-direction: column; }`)
  parts.push(`    .drawer.is-open { transform: translateX(0); }`)
  parts.push(`  </style>`)
  parts.push(`  <style>`)
  parts.push(`    @keyframes fadeIn { from { opacity: 0 } to { opacity: 1 } }`)
  parts.push(`    @media (max-width: 600px) { .btn-primary { width: 100% } }`)
  parts.push(`  </style>`)
  parts.push(`  <script type="importmap">`)
  parts.push(`    { "imports": { "@ui/modal": "./js/modal.mjs" } }`)
  parts.push(`  </script>`)
  parts.push(`  <script type="application/json" id="boot-data">`)
  parts.push(`    { "userId": 7, "cart": [1, 2, 3] }`)
  parts.push(`  </script>`)
  parts.push(`</head>`)
  parts.push(`<body>`)
  const bodyStart = parts.length
  parts.push(`  <header id="site-header" class="sticky">Навигация</header>`)
  parts.push(`${filler(bodyStart + 1, bodyStart + 9)}`)
  parts.push(`  <form id="checkout-form" action="/api/checkout" method="POST" onsubmit="return validateAndSubmit(event)">`)
  parts.push(`    <label>Промокод <input name="promo" data-testid="promo-input"></label>`)
  parts.push(`    <button id="pay" type="submit" onclick="handlePay(event)">Оплатить</button>`)
  parts.push(`  </form>`)
  parts.push(`  <div id="promo-drawer" class="drawer" style="display: none !important; color: var(--brand); --drawer-w: 380px">`)
  parts.push(`    <user-card data-action="open-drawer">Карточка</user-card>`)
  parts.push(`  </div>`)
  const afterDrawer = parts.length
  parts.push(`${filler(afterDrawer, afterDrawer + 9)}`)
  parts.push(`  <svg id="hero-svg" class="hero"><path d="M0 0"/><path d="M1 1"/></svg>`)
  parts.push(`  <img src="data:image/png;base64,AAAA" alt="пиксель">`)
  parts.push(`  <script src="./js/legacy.js" defer></script>`)
  parts.push(`  <script>`)
  parts.push(`    function openCart() {`)
  parts.push(`      document.getElementById('promo-drawer').classList.add('is-open');`)
  parts.push(`    }`)
  parts.push(`    const tpl = "</script>"; // строка с закрывающим тегом внутри кавычек`)
  parts.push(`    window.bootLog = function () { return 'boot'; };`)
  parts.push(`  </script>`)
  parts.push(`  <script>`)
  parts.push(`    // второй классический блок видит общую область страницы`)
  parts.push(`    openCart();`)
  parts.push(`  </script>`)
  parts.push(`  <script type="module">`)
  parts.push(`    import { formatPrice } from './js/utils.js';`)
  parts.push(`    import { open } from '@ui/modal';`)
  parts.push(`    class PriceCalculator {`)
  parts.push(`      calculate(items) { return items.reduce((sum, item) => sum + item.price, 0); }`)
  parts.push(`    }`)
  parts.push(`    window.PriceCalculator = PriceCalculator;`)
  parts.push(`  </script>`)
  const tail = parts.length
  parts.push(`${filler(tail, tail + 449)}`)
  parts.push(`</body>`)
  parts.push(`</html>`)
  const html = parts.join("\n")
  fs.writeFileSync(path.join(projectRoot, "checkout.html"), html)
  return html
}

/* ------------------------------------------------------------------ */
/* Blank-Masking                                                        */
/* ------------------------------------------------------------------ */

describe("blank-mask", () => {
  it("сохраняет длину и переводы строк 1-в-1 (координаты тождественны)", () => {
    const source = "<div>\n  <script>let a = 1;</script>\n</div>\n<style>p{color:red}</style>"
    const projection = buildBlankMaskedProjection(source, [{ start: source.indexOf("let a"), end: source.indexOf("let a") + 8 }])
    expect(projection.length).toBe(source.length)
    expect(projection.split("\n").length).toBe(source.split("\n").length)
    expect(projection).toContain("let a = ")
    expect(projection).not.toContain("color:red")
  })

  it("маскирует вставки шаблонизаторов идентификатором РОВНО той же длины", () => {
    const original = '<div style="width: <%= w %>px">Привет {{user.name}}</div>'
    const masked = maskTemplateInsertions(original)
    expect(masked.length).toBe(original.length)
    expect(masked).not.toContain("<%")
    expect(masked).not.toContain("{{")
    // Новые строки внутри вставок сохраняются на своих позициях.
    const multiline = "a <%\n  x\n%> b"
    expect(maskTemplateInsertions(multiline).split("\n").length).toBe(multiline.split("\n").length)
  })
})

/* ------------------------------------------------------------------ */
/* html-scanner                                                         */
/* ------------------------------------------------------------------ */

describe("html-scanner", () => {
  const html = buildCompositeHtml()
  const scan = scanHtmlDocument(html)

  it("строка '</script>' внутри JS-строки не обрывает парсинг тега", () => {
    const script = scan.scripts.find(s => s.src !== "./js/legacy.js" && s.role === "classic" && html.slice(s.contentStart, s.contentEnd).includes('tpl'))
    expect(script).toBeDefined()
    // Блок обязан включить ВСЁ содержимое, включая строку с "</script>".
    expect(html.slice(script!.contentStart, script!.contentEnd)).toContain('const tpl = "</script>";')
    // И последующий код (window.bootLog) тоже в этом блоке.
    expect(html.slice(script!.contentStart, script!.contentEnd)).toContain("window.bootLog")
  })

  it("классифицирует script-блоки: classic x2 inline, module, importmap, json", () => {
    expect(scan.scripts.filter(s => s.role === "classic" && !s.src).length).toBe(2)
    expect(scan.scripts.filter(s => s.role === "module").length).toBe(1)
    expect(scan.importmaps.length).toBe(1)
    expect(scan.importmaps[0].map).toEqual({ "@ui/modal": "./js/modal.mjs" })
    expect(scan.jsonBlocks.length).toBe(1)
    expect(scan.jsonBlocks[0].keys).toContain("userId")
  })

  it("извлекает внешние связи: link stylesheet, script src, form action", () => {
    expect(scan.links.some(l => l.kind === "stylesheet" && l.href === "./css/base.css")).toBe(true)
    expect(scan.links.some(l => l.kind === "script" && l.href === "./js/legacy.js")).toBe(true)
    const form = scan.links.find(l => l.kind === "form")
    expect(form?.href).toBe("/api/checkout")
    expect(form?.attrs.method).toBe("POST")
  })

  it("фиксирует значимые DOM-узлы с id/name/data-*/кастомными тегами", () => {
    const ids = scan.elements.map(e => e.id).filter(Boolean)
    expect(ids).toContain("site-header")
    expect(ids).toContain("checkout-form")
    expect(ids).toContain("pay")
    expect(ids).toContain("promo-drawer")
    expect(ids).toContain("hero-svg")
    expect(scan.elements.some(e => e.tag.name === "user-card")).toBe(true)
    // input с name= И data-testid=: приоритет у name, но data-атрибут тоже значим.
    const input = scan.elements.find(e => e.tag.name === "input")
    expect(input).toBeDefined()
    expect(["name", "data"]).toContain(input!.reason)
  })

  it("внутритеговые style и on* попадают в inline-массивы с координатами", () => {
    expect(scan.inlineStyles.length).toBe(1)
    expect(scan.inlineStyles[0].attr.value).toContain("display: none !important")
    const events = scan.inlineHandlers.map(h => h.event)
    expect(events).toContain("click")
    expect(events).toContain("submit")
  })

  it("svg-внутренности не создают элементов (только корень), data: пропускается", () => {
    expect(scan.elements.filter(e => e.tag.name === "path").length).toBe(0)
    expect(scan.elements.some(e => e.id === "hero-svg")).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* css-extractor                                                        */
/* ------------------------------------------------------------------ */

describe("css-extractor", () => {
  it("разбивает селектор на атомарные цели", () => {
    expect(atomicTargets("#promo-drawer, .drawer.is-open")).toContain("#promo-drawer")
    expect(atomicTargets("#promo-drawer, .drawer.is-open")).toContain(".drawer")
    expect(atomicTargets("#promo-drawer, .drawer.is-open")).toContain(".is-open")
  })

  it("извлекает правила, переменные, keyframes и @import с координатами", () => {
    const css = [
      "@import './reset.css';",
      ":root { --brand: #f50; }",
      ".btn-primary { background: var(--brand); }",
      "@keyframes fadeIn { from { opacity: 0 } }",
      "@layer components { .card { padding: 4px } }",
    ].join("\n")
    const result = extractCss(css)
    expect(result.rules.map(r => r.selector)).toContain(".btn-primary")
    expect(result.vars.map(v => v.name)).toContain("--brand")
    expect(result.atRules.some(a => a.kind === "keyframes" && a.name === "fadeIn")).toBe(true)
    expect(result.atRules.find(a => a.kind === "import")?.href).toBe("./reset.css")
    expect(result.atRules.some(a => a.kind === "layer" && a.name === "components")).toBe(true)
    expect(result.rules.find(r => r.selector === ".btn-primary")?.startLine).toBe(3)
  })

  it("анализ inline style: свойства, !important, локальные и читаемые переменные", () => {
    const analysis = analyzeInlineStyle("display: none !important; color: var(--brand); --drawer-w: 380px")
    expect(analysis.props).toContain("display")
    expect(analysis.important).toContain("display")
    expect(analysis.definedVars).toContain("--drawer-w")
    expect(analysis.usedVars).toContain("--brand")
  })

  it("детектор INLINE_OVERRIDES_CSS находит конфликт каскада", () => {
    const rules = extractCss("#promo-drawer { display: flex; }\n.drawer { color: red; }").rules
    const overrides = detectInlineOverrides({ id: "promo-drawer", classes: ["drawer"] }, { props: ["display"], important: ["display"], definedVars: [], usedVars: [] }, 45, rules)
    expect(overrides.length).toBeGreaterThan(0)
    expect(overrides[0].prop).toBe("display")
    expect(overrides[0].ruleSelector).toContain("#promo-drawer")
    expect(overrides[0].inlineLine).toBe(45)
  })
})

/* ------------------------------------------------------------------ */
/* js-node-extractor                                                    */
/* ------------------------------------------------------------------ */

describe("js-node-extractor", () => {
  const extract = (text: string, opts: Partial<Parameters<typeof extractJs>[1]> = {}) =>
    extractJs(text, { fileName: path.join(projectRoot, "app.js"), relPath: "app.js", projectRoot, scriptKind: "js", ...opts })

  it("CJS: require, module.exports, exports.fn", () => {
    const result = extract([
      "const path = require('node:path');",
      "const { a, b } = require('./mod');",
      "exports.handler = async function handler(req) { return a + b; };",
      "module.exports = { version: 1 };",
    ].join("\n"))
    expect(result.edges.some(e => e.edgeKind === "IMPORTS" && e.targetKey === "external_builtin:node:path")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "IMPORTS" && e.targetKey.startsWith("file:") && e.targetKey.endsWith("mod.js"))).toBe(true)
    expect(result.symbols.filter(s => s.kind === "cjs_export").map(s => s.name)).toContain("handler")
    expect(result.symbols.filter(s => s.kind === "cjs_export").map(s => s.name)).toContain("module.exports")
  })

  it("ESM: import/export, export * from, динамический import", () => {
    const result = extract([
      "import defaultExport, { a as b } from './mod.js';",
      "export * from './reexport.js';",
      "export async function run() { const m = await import('./lazy.js'); return m.x; }",
      "export class Service {}",
    ].join("\n"))
    expect(result.edges.filter(e => e.edgeKind === "IMPORTS" && e.targetKey.endsWith("mod.js")).length).toBe(1)
    expect(result.edges.some(e => e.edgeKind === "REEXPORTS" && e.targetKey.endsWith("reexport.js"))).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "IMPORTS" && e.targetKey.endsWith("lazy.js"))).toBe(true)
    expect(result.symbols.find(s => s.name === "run")?.exported).toBe(true)
    expect(result.symbols.find(s => s.name === "Service")?.kind).toBe("class")
  })

  it("DOM API: getElementById, querySelector, classList, setProperty, customElements", () => {
    const result = extract([
      "document.getElementById('promo-drawer');",
      "document.querySelector('.btn-primary');",
      "el.classList.toggle('is-open');",
      "el.style.setProperty('--accent', 'red');",
      "getComputedStyle(el).getPropertyValue('--brand');",
      "customElements.define('user-card', UserCard);",
    ].join("\n"))
    expect(result.edges.some(e => e.edgeKind === "JS_QUERIES_DOM" && e.targetKey === "dom:#promo-drawer")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "JS_QUERIES_DOM" && e.targetKey === "css:.btn-primary")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "JS_TOGGLES_CLASS" && e.targetKey === "css:.is-open")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "JS_MUTATES_CSS_VAR" && e.targetKey === "css_var:--accent")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "USES_CSS_VAR" && e.targetKey === "css_var:--brand")).toBe(true)
    expect(result.edges.some(e => e.edgeKind === "DEFINES_WEB_COMPONENT" && e.targetKey === "tag:user-card")).toBe(true)
    expect(result.symbols.some(s => s.kind === "web_component" && s.name === "user-card")).toBe(true)
  })

  it("сшивка frontend ↔ backend: fetch ↔ app.post", () => {
    const frontend = extract([
      "async function submitOrder(payload) {",
      "  const res = await fetch('/api/orders', { method: 'POST', body: JSON.stringify(payload) });",
      "  return res.json();",
      "}",
    ].join("\n"))
    const backend = extract([
      "const app = require('express')();",
      "app.post('/api/orders', (req, res) => res.json({ ok: true }));",
      "app.get('/api/users', (req, res) => res.json([]));",
    ].join("\n"))
    const clientEdge = frontend.edges.find(e => e.edgeKind === "CLIENT_CALLS_ROUTE")
    expect(clientEdge?.targetKey).toBe("route:POST /api/orders")
    const routeSymbol = backend.symbols.find(s => s.kind === "http_route")
    expect(routeSymbol?.name).toBe("POST /api/orders")
    expect(backend.symbols.some(s => s.kind === "http_route" && s.name === "GET /api/users")).toBe(true)
  })

  it("Node раздаёт HTML: res.sendFile / res.render", () => {
    const result = extract("app.get('/', (req, res) => res.sendFile('index.html'));", { fileName: path.join(projectRoot, "server.js"), relPath: "server.js", projectRoot, scriptKind: "js" })
    expect(result.edges.some(e => e.edgeKind === "NODE_SERVES_HTML" && e.targetKey.endsWith("index.html"))).toBe(true)
  })

  it("window.X = публикует символ в page_global_scope", () => {
    const result = extract("window.openCart = function openCart() {};")
    expect(result.pageGlobals).toContain("openCart")
  })

  it("шаблонные литералы с HTML дают эвристические рёбра", () => {
    const result = extract('const tpl = `<button id="dyn-btn" onclick="payNow()">Купить</button>`;')
    const dynamic = result.edges.filter(e => e.confidence === "heuristic")
    expect(dynamic.some(e => e.edgeKind === "JS_QUERIES_DOM" && e.targetKey === "dom:#dyn-btn")).toBe(true)
    expect(dynamic.some(e => e.edgeKind === "DOM_EVENT_CALLS" && e.targetKey === "global:payNow")).toBe(true)
  })

  it("инлайн-обработчик: вызовы идентификаторов и строковые аргументы", () => {
    const result = extractJs("function __attr__(event){\nevent.preventDefault(); handlePay(event); toggleModal('cart-modal')\n}", { fileName: path.join(projectRoot, "index.html"), relPath: "index.html", projectRoot, scriptKind: "js", inlineHandler: true })
    expect(result.edges.some(e => e.targetKey === "global:handlePay")).toBe(true)
    expect(result.edges.some(e => e.targetKey === "global:toggleModal")).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* module-resolver                                                      */
/* ------------------------------------------------------------------ */

describe("module-resolver", () => {
  it("встроенные модули Node помечаются без обращений к ФС", () => {
    expect(resolveImport(path.join(projectRoot, "a.js"), "node:fs", { projectRoot }).kind).toBe("builtin")
    expect(resolveImport(path.join(projectRoot, "a.js"), "path", { projectRoot }).kind).toBe("builtin")
  })

  it("резолвит относительные импорты с перебором расширений", () => {
    expect(resolveImport(path.join(projectRoot, "a.js"), "./b.js", { projectRoot }).absPath?.endsWith(path.join("b.js"))).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* indexer-core: композитный файл целиком                               */
/* ------------------------------------------------------------------ */

describe("parseFileGraph на композитном .html", () => {
  const html = buildCompositeHtml()
  const graph = parseFileGraph({ absPath: path.join(projectRoot, "checkout.html"), relPath: "checkout.html", projectRoot, text: html, mtimeMs: 1, sizeBytes: html.length })

  it("все start_line..end_line совпадают с оригиналом с точностью до 1 строки", () => {
    expect(graph.lineCount).toBe(html.split("\n").length)
    expect(graph.lineCount).toBeGreaterThanOrEqual(500)
    const formLine = lineOf(html, '<form id="checkout-form"')
    const form = graph.symbols.find(s => s.qualifiedName === "form#checkout-form")
    expect(form).toBeDefined()
    expect(Math.abs(form!.startLine - formLine)).toBeLessThanOrEqual(1)
    const drawerLine = lineOf(html, '<div id="promo-drawer"')
    const drawer = graph.symbols.find(s => s.qualifiedName.startsWith("div#promo-drawer"))
    expect(Math.abs(drawer!.startLine - drawerLine)).toBeLessThanOrEqual(1)
    const openCartLine = lineOf(html, "function openCart()")
    const openCart = graph.symbols.find(s => s.name === "openCart")
    expect(Math.abs(openCart!.startLine - openCartLine)).toBeLessThanOrEqual(1)
    const cssLine = lineOf(html, "#promo-drawer { display: flex;")
    const cssRule = graph.symbols.find(s => s.kind === "css_rule" && s.name.includes("#promo-drawer"))
    expect(Math.abs(cssRule!.startLine - cssLine)).toBeLessThanOrEqual(1)
  })

  it("скрипт с '</script>' в строке даёт ЦЕЛУЮ функцию с точными координатами", () => {
    const tplLine = lineOf(html, 'const tpl = "</script>";')
    const block = graph.subdocuments.filter(s => s.kind === "script_classic")
    expect(block.length).toBe(3) // 2 inline + 1 внешний (script src)
    const symbol = graph.symbols.find(s => s.name === "tpl")
    expect(Math.abs(symbol!.startLine - lineOf(html, "const tpl ="))).toBeLessThanOrEqual(1)
    expect(symbol!.startLine).toBe(tplLine)
  })

  it("INLINE_OVERRIDES_CSS: inline display:none !important против CSS display:flex", () => {
    const override = graph.edges.find(e => e.edgeKind === "INLINE_OVERRIDES_CSS")
    expect(override).toBeDefined()
    expect(override!.targetKey).toContain("#promo-drawer")
  })

  it("importmap резолвится: '@ui/modal' → ./js/modal.mjs", () => {
    const edge = graph.edges.find(e => e.edgeKind === "IMPORTS" && e.targetKey.includes("modal"))
    expect(edge).toBeDefined()
    expect(edge!.targetKey.endsWith("modal.mjs")).toBe(true)
  })

  it("клиентская форма связана с Node-роутом", () => {
    expect(graph.edges.some(e => e.edgeKind === "CLIENT_CALLS_ROUTE" && e.targetKey === "route:POST /api/checkout")).toBe(true)
  })

  it("body_sha256 символа устойчив к сдвигу строк выше", () => {
    const before = graph.symbols.find(s => s.name === "openCart")!
    // Вставляем 15 строк ВЫШЕ (в первый <style>).
    const shifted = html.replace("    .drawer.is-open { transform: translateX(0); }", "    .shift-1 { a: 1 }\n".repeat(15) + "    .drawer.is-open { transform: translateX(0); }")
    const after = parseFileGraph({ absPath: path.join(projectRoot, "checkout.html"), relPath: "checkout.html", projectRoot, text: shifted, mtimeMs: 2, sizeBytes: shifted.length }).symbols.find(s => s.name === "openCart")!
    expect(after.bodySha256).toBe(before.bodySha256)
    expect(after.startLine).toBe(before.startLine + 15)
  })
})

/* ------------------------------------------------------------------ */
/* Фильтры гигиены                                                      */
/* ------------------------------------------------------------------ */

describe("фильтры гигиены", () => {
  it("минифицированный однострочный скрипт отсекается", () => {
    const minified = "var a=1;" + "f();".repeat(15000)
    expect(detectMinified(minified, 1)).toBe(true)
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "bundle.min.js"), relPath: "bundle.min.js", projectRoot, text: minified, mtimeMs: 1, sizeBytes: minified.length })
    expect(graph.isMinified).toBe(true)
    expect(graph.symbols.length).toBe(1)
    expect(graph.symbols[0].kind).toBe("minified_block")
  })

  it("массивный <svg> не разбирается потежно (быстрый пропуск)", () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `<path d="M${i} ${i}"/>`).join("")
    const html = `<html><body><svg id="big">${paths}</svg><p id="after">текст</p></body></html>`
    const started = Date.now()
    const scan = scanHtmlDocument(html)
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "svg.html"), relPath: "svg.html", projectRoot, text: html, mtimeMs: 1, sizeBytes: html.length })
    expect(Date.now() - started).toBeLessThan(50)
    expect(scan.elements.filter(e => e.tag.name === "path").length).toBe(0)
    expect(graph.symbols.some(s => s.name === "#after")).toBe(true)
    expect(graph.symbols.filter(s => s.kind === "html_element" && (s.name === "#big" || s.name === "#big-svg")).length).toBe(1)
  })

  it("шаблоны EJS/Handlebars не роняют парсер и не сдвигают строки", () => {
    const html = [
      "<html><head>",
      "<style>h1 { color: <%= color %> }</style>",
      "<script>const user = {{json user}}; let x = 1;</script>",
      "</head><body>",
      "<div style=\"width: <%= w %>px\" id=\"tpl-div\">{{ title }}</div>",
      "<script>function afterTemplate() { return user; }</script>",
      "</body></html>",
    ].join("\n")
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "page.ejs"), relPath: "page.ejs", projectRoot, text: html, mtimeMs: 1, sizeBytes: html.length })
    // Символы до и после вставок — на своих строках.
    const fn = graph.symbols.find(s => s.name === "afterTemplate")
    expect(Math.abs(fn!.startLine - lineOf(html, "function afterTemplate"))).toBeLessThanOrEqual(1)
    // CSS-правило с маскированной вставкой разобрано.
    expect(graph.symbols.some(s => s.kind === "css_rule")).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* ТЗ-c18 v2, этап D: SFC (.vue/.svelte), SCSS/LESS, Markdown, Python    */
/* ------------------------------------------------------------------ */

describe("SFC-контейнеры .vue/.svelte (этап D)", () => {
  const vue = [
    "<template>",
    '  <button id="buy-btn" class="cta" @click="placeOrder">Купить</button>',
    '  <my-widget data-testid="widget"/>',
    "</template>",
    '<script setup lang="ts">',
    "import { submitOrder } from './api'",
    "async function placeOrder() {",
    "  await submitOrder(1)",
    "}",
    "</script>",
    "<style scoped>",
    "$cta-bg: #f50;",
    ".cta { background: $cta-bg; }",
    "</style>",
  ].join("\n")
  const vueGraph = parseFileGraph({ absPath: path.join(projectRoot, "Checkout.vue"), relPath: "Checkout.vue", projectRoot, text: vue, mtimeMs: 1, sizeBytes: vue.length })

  it("DOM-элементы шаблона и SFC-язык", () => {
    expect(vueGraph.primaryLang).toBe("vue")
    expect(vueGraph.symbols.some(s => s.name === "#buy-btn")).toBe(true)
  })

  it('<script setup lang="ts"> разбирается в TS-режиме с точными строками', () => {
    const fn = vueGraph.symbols.find(s => s.name === "placeOrder")
    expect(fn?.lang).toBe("typescript")
    expect(fn?.startLine).toBe(lineOf(vue, "async function placeOrder"))
  })

  it('@click="handler" рождает DOM_EVENT_CALLS на функцию скрипта', () => {
    expect(vueGraph.symbols.some(s => s.kind === "html_inline_handler" && s.qualifiedName.includes("@click"))).toBe(true)
    expect(vueGraph.edges.some(e => e.edgeKind === "DOM_EVENT_CALLS" && e.targetKey === "global:placeOrder")).toBe(true)
  })

  it("SCSS-переменные <style> и вложенность", () => {
    expect(vueGraph.symbols.some(s => s.kind === "css_var" && s.name === "$cta-bg")).toBe(true)
    expect(vueGraph.symbols.some(s => s.kind === "css_rule" && s.name === ".cta")).toBe(true)
  })

  const svelte = [
    "<script>",
    "  export let name",
    "  function greet() { alert(name) }",
    "</script>",
    '<button on:click={greet}>Привет</button>',
    "<style>button { color: teal; }</style>",
  ].join("\n")
  const svelteGraph = parseFileGraph({ absPath: path.join(projectRoot, "Hello.svelte"), relPath: "Hello.svelte", projectRoot, text: svelte, mtimeMs: 1, sizeBytes: svelte.length })

  it("svelte: on:click={greet} → DOM_EVENT_CALLS", () => {
    expect(svelteGraph.primaryLang).toBe("svelte")
    expect(svelteGraph.symbols.some(s => s.kind === "function" && s.name === "greet")).toBe(true)
    expect(svelteGraph.edges.some(e => e.edgeKind === "DOM_EVENT_CALLS" && e.targetKey === "global:greet")).toBe(true)
  })
})

describe("SCSS/LESS-файлы (этап D)", () => {
  it("scss: $vars верхнего уровня, вложенность, --vars", () => {
    const scss = ["$brand: #f50;", "$surface: #fff;", ".btn {", "  color: $brand;", "  &:hover { opacity: .8; }", "  .icon { width: 16px; }", "}", ":root { --pad: 8px; }"].join("\n")
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "theme.scss"), relPath: "theme.scss", projectRoot, text: scss, mtimeMs: 1, sizeBytes: scss.length })
    expect(graph.primaryLang).toBe("scss")
    expect(graph.symbols.some(s => s.kind === "css_var" && s.name === "$brand")).toBe(true)
    expect(graph.symbols.some(s => s.kind === "css_var" && s.name === "$surface")).toBe(true)
    expect(graph.symbols.some(s => s.kind === "css_rule" && s.name.includes("&:hover"))).toBe(true)
    expect(graph.symbols.some(s => s.kind === "css_var" && s.name === "--pad")).toBe(true)
  })

  it("less: @vars", () => {
    const less = ["@brand: #f50;", ".btn { color: @brand; }"].join("\n")
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "theme.less"), relPath: "theme.less", projectRoot, text: less, mtimeMs: 1, sizeBytes: less.length })
    expect(graph.primaryLang).toBe("less")
    expect(graph.symbols.some(s => s.kind === "css_var" && s.name === "@brand")).toBe(true)
  })
})

describe("Markdown (этап D)", () => {
  const md = [
    "# Гайд",
    "",
    "Вступление.",
    "",
    "## Установка",
    "",
    "```bash",
    "# не заголовок",
    "npm i",
    "```",
    "",
    "## Использование",
    "",
    "Текст.",
    "",
    "### Подраздел",
    "",
    "Ещё текст.",
  ].join("\n")

  it("разделы с границами; заголовки в кодовых заборах не считаются", () => {
    const sections = extractMarkdownSections(md)
    expect(sections.map(s => s.title)).toEqual(["Гайд", "Установка", "Использование", "Подраздел"])
    expect(sections[1]).toMatchObject({ level: 2, title: "Установка", startLine: 5, endLine: 11 })
    expect(sections[3]).toMatchObject({ level: 3, startLine: 16 })
    expect(sections[2].endLine).toBe(18)
  })

  it("parseFileGraph: md_section-символы и markdown-язык", () => {
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "GUIDE.md"), relPath: "GUIDE.md", projectRoot, text: md, mtimeMs: 1, sizeBytes: md.length })
    expect(graph.primaryLang).toBe("markdown")
    expect(graph.symbols.filter(s => s.kind === "md_section").length).toBe(4)
  })
})

describe("Python-экстрактор (этап D)", () => {
  const py = [
    '"""Модуль оплаты заказов."""',
    "",
    "import json",
    "import os.path",
    "from typing import List",
    "",
    "@dataclass",
    "class Order:",
    '    """Заказ покупателя."""',
    "",
    "    def total(self) -> float:",
    "        # сумма позиций",
    "        return sum(i.price for i in self.items)",
    "",
    "    @staticmethod",
    "    def from_json(raw: str) -> Order:",
    "        return Order(items=[])",
    "",
    "async def process(order: Order,",
    "                  retries: int = 3) -> bool:",
    '    """Асинхронная обработка заказа."""',
    "    return True",
    "",
    "def _helper():",
    "    pass",
  ].join("\n")
  const result = extractPython({ absPath: path.join(projectRoot, "orders.py"), relPath: "orders.py", projectRoot, text: py })

  it("классы, методы, декораторы, приватность", () => {
    expect(result.symbols.some(s => s.kind === "class" && s.name === "Order" && s.exported)).toBe(true)
    expect(result.symbols.some(s => s.kind === "method" && s.qualifiedName === "Order.total")).toBe(true)
    const fromJson = result.symbols.find(s => s.qualifiedName === "Order.from_json")
    expect(Array.isArray(fromJson?.meta?.decorators) && (fromJson!.meta!.decorators as string[]).includes("staticmethod")).toBe(true)
    expect(result.symbols.some(s => s.kind === "function" && s.name === "_helper" && !s.exported)).toBe(true)
  })

  it("многострочный def и докстринг", () => {
    const process = result.symbols.find(s => s.name === "process")
    expect(process?.kind).toBe("function")
    expect(process?.signature).toContain("retries")
    expect(process?.meta?.docstring).toContain("обработка")
    expect(process?.endLine).toBe(22)
  })

  it("импорты: внешние модули и локальное разрешение", () => {
    expect(result.edges.some(e => e.targetKey === "external_builtin:json")).toBe(true)
    expect(result.edges.some(e => e.targetKey === "external_builtin:os.path")).toBe(true)
    expect(result.edges.some(e => e.targetKey === "external_builtin:typing")).toBe(true)
    // Локальный файл: резолвим от корня проекта (без package.json).
    fs.writeFileSync(path.join(projectRoot, "js", "utils.py"), "def formatPrice(v):\n    return v\n")
    const local = extractPython({ absPath: path.join(projectRoot, "deep", "orders.py"), relPath: "deep/orders.py", projectRoot, text: "from js.utils import formatPrice\n" })
    expect(local.edges.some(e => e.edgeKind === "IMPORTS" && e.targetKey.startsWith("file:") && e.targetKey.includes("utils.py"))).toBe(true)
  })

  it("стабильные строки и docstring в meta.comments (FTS)", () => {
    const order = result.symbols.find(s => s.name === "Order")
    expect(order?.startLine).toBe(7) // от строки декоратора @dataclass
    expect(order?.meta?.docstring).toContain("Заказ покупателя")
  })
})

describe("медианный детектор минификации (этап A)", () => {
  it("data:base64 в HTML не бракует файл", () => {
    const b64 = "A".repeat(9000)
    const html = [
      "<!DOCTYPE html>",
      "<html><head><style>.a { color: red }</style></head><body>",
      `<img src="data:image/png;base64,${b64}" alt="x">`,
      "<p>текст</p>",
      `<img src="data:image/jpeg;base64,${b64}" alt="y">`,
      "<p>ещё текст</p>",
      "</body></html>",
    ].join("\n")
    expect(detectMinified(html, html.split("\n").length)).toBe(false)
    // И файл индексируется целиком, а не как minified_block.
    const graph = parseFileGraph({ absPath: path.join(projectRoot, "img.html"), relPath: "img.html", projectRoot, text: html, mtimeMs: 1, sizeBytes: html.length })
    expect(graph.isMinified).toBe(false)
    expect(graph.symbols.some(s => s.kind === "css_rule")).toBe(true)
  })

  it("многострочный минифицированный бандл ловится", () => {
    const minified = ["a".repeat(900), "b".repeat(950), "c".repeat(920), "d".repeat(880), "e".repeat(910), "f".repeat(930)].join("\n")
    expect(detectMinified(minified, 6)).toBe(true)
  })

  it("stripDataUris вырезает base64-payload", () => {
    const b64 = "QUJD".repeat(100)
    expect(stripDataUris(`url(data:image/png;base64,${b64})`)).toBe("url(data:<base64>)")
  })
})

describe("мини-парсер .gitignore (этап C)", () => {
  it("каталоги, отрицания, привязка, **, вложенные файлы", () => {
    const root = mkdtempSync(path.join(tmpdir(), "gitignore-parsers-"))
    fs.mkdirSync(path.join(root, "build"), { recursive: true })
    fs.mkdirSync(path.join(root, "docs", "internal"), { recursive: true })
    fs.writeFileSync(path.join(root, ".gitignore"), ["build/", "*.log", "!keep.log", "/vendor", "docs/**/*.draft"].join("\n"))
    fs.writeFileSync(path.join(root, "docs", ".gitignore"), ["internal/"].join("\n"))
    const stack = new GitignoreStack()
    stack.pushDir(root)
    expect(stack.ignored(path.join(root, "build"), true)).toBe(true)
    expect(stack.ignored(path.join(root, "build", "x.js"), false)).toBe(true)
    expect(stack.ignored(path.join(root, "app.log"), false)).toBe(true)
    expect(stack.ignored(path.join(root, "sub", "deep.log"), false)).toBe(true)
    expect(stack.ignored(path.join(root, "keep.log"), false)).toBe(false)
    expect(stack.ignored(path.join(root, "vendor"), true)).toBe(true)
    expect(stack.ignored(path.join(root, "vendor"), false)).toBe(true)
    expect(stack.ignored(path.join(root, "docs", "a", "b.draft"), false)).toBe(true)
    expect(stack.ignored(path.join(root, "src", "main.ts"), false)).toBe(false)
    // Вложенный .gitignore действует только внутри своего каталога.
    stack.pushDir(path.join(root, "docs"))
    expect(stack.ignored(path.join(root, "docs", "internal"), true)).toBe(true)
    expect(stack.ignored(path.join(root, "docs", "guide.md"), false)).toBe(false)
    stack.popDir()
    expect(stack.ignored(path.join(root, "docs", "internal"), true)).toBe(false)
  })
})
