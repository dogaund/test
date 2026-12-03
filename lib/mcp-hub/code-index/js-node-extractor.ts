/**
 * Извлечение символов и рёбер из JS/MJS/CJS/JSX/TS/TSX, блоков <script>
 * (classic и module) и внутритеговых обработчиков on*="..." на базе
 * ts.createSourceFile (быстрый синтаксический AST, без createProgram и
 * TypeChecker).
 *
 * Охват:
 *  - ESM: import/export (в т.ч. export * from, динамический import());
 *  - CommonJS: require(), module.exports, exports.fn, Object.assign(exports);
 *  - window.X = ... — публикация в page_global_scope HTML-страницы;
 *  - вызовы функций: точные рёбра CALLS внутри файла + target_key global:name;
 *  - DOM API: getElementById/querySelector(All)/closest → JS_QUERIES_DOM;
 *    classList.add/remove/toggle → JS_TOGGLES_CLASS;
 *    style.setProperty/getComputedStyle → JS_MUTATES_CSS_VAR;
 *    customElements.define → DEFINES_WEB_COMPONENT;
 *  - Node-роуты: app.get('/api/x')/router.post/export async function POST →
 *    http_route; res.sendFile/res.render/express.static → NODE_SERVES_HTML;
 *  - фронтенд: fetch('/api/x', {method})/axios.post → CLIENT_CALLS_ROUTE;
 *  - шаблонные литералы с HTML-разметкой → эвристический dynamic_dom_template.
 *
 * Координаты: для блоков внутри .html вызывающая сторона передаёт
 * Blank-Masking проекцию — все line/col тождественны исходному файлу.
 */
import path from "node:path"
import type * as TsType from "typescript"
import type { ParsedEdge, ParsedSymbol } from "./types"
import {
  type ExtractState, type JsExtractOptions,
  lineOf, pushSymbol, pushEdge, nodeText, paramsSignature, isExported, hasAsyncKeyword, stringArg, methodFromObjectArg, resolveSpec,
} from "./js-extract-state"

export type { JsExtractOptions } from "./js-extract-state"
import { fileEdgeKey } from "./canonical"
import { scanHtmlDocument } from "./html-scanner"

let tsModule: typeof TsType | undefined | false

/**
 * Ленивая загрузка компилятора TypeScript из node_modules окружения.
 * createRequire по cwd/node_modules — НЕ виден вебпаку (как в post-patch-check),
 * поэтому 8-МБ компилятор не вшивается в серверный чанк. В скомпилированном
 * CJS-воркере тот же вызов разрешается обычным require от корня проекта.
 */
export function loadTypescript(): typeof TsType | undefined {
  if (tsModule === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { createRequire } = require("node:module") as typeof import("node:module")
      const req = createRequire(path.join(process.cwd(), "node_modules"))
      tsModule = req("typescript") as typeof TsType
    } catch {
      tsModule = false
    }
  }
  return tsModule || undefined
}

export interface JsExtractResult {
  symbols: ParsedSymbol[]
  edges: ParsedEdge[]
  pageGlobals: string[]
  syntaxOk: boolean
}

const HTTP_VERBS = new Set(["get", "post", "put", "delete", "patch", "head", "options", "all"])
const ROUTE_RECEIVERS = new Set(["app", "router", "server", "api", "fastify", "r", "route", "routes", "controller"])

/* ------------------------------------------------------------------------ */
/* Проход 1: объявления символов                                             */
/* ------------------------------------------------------------------------ */

function collectDeclarations(state: ExtractState, node: TsType.Node, parentClass?: string, parentSymbolId?: string): void {
  const ts = state.ts
  // Верхний уровень и члены классов: ЛОКАЛЬНЫЕ переменные внутри тел функций
  // символами не становятся — otherwise скелет 600-строчного файла шумит
  // каждой промежуточной const. Тела функций покрываются их собственным
  // диапазоном start_line..end_line.
  const visit = (current: TsType.Node, cls?: string, clsId?: string, insideFunction = false) => {
    if (ts.isFunctionDeclaration(current) && current.name) {
      const name = current.name.text
      const sym = pushSymbol(state, {
        kind: "function",
        name,
        qualifiedName: cls ? `${cls}.${name}` : name,
        start: current.getStart(state.sourceFile),
        end: current.end,
        signature: `${hasAsyncKeyword(state, current) ? "async " : ""}function ${name}${paramsSignature(state, current.parameters)}`,
        lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
        exported: isExported(state, current) || state.opts.pageGlobalScope === true,
        parentSymbolId: clsId,
      })
      registerDeclared(state, name, sym.symbolId)
      return // тело не обходим: локальные — не символы
    } else if (ts.isClassDeclaration(current) && current.name) {
      const name = current.name.text
      const heritage = current.heritageClauses?.[0]?.types?.[0]?.getText(state.sourceFile)
      const sym = pushSymbol(state, {
        kind: "class",
        name,
        qualifiedName: cls ? `${cls}.${name}` : name,
        start: current.getStart(state.sourceFile),
        end: current.end,
        signature: `class ${name}${heritage ? ` extends ${heritage.slice(0, 60)}` : ""}`,
        lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
        exported: isExported(state, current) || state.opts.pageGlobalScope === true,
        parentSymbolId: clsId,
      })
      registerDeclared(state, name, sym.symbolId)
      for (const member of current.members) {
        if (ts.isMethodDeclaration(member) && member.name) {
          const methodName = member.name.getText(state.sourceFile)
          const m = pushSymbol(state, {
            kind: "method",
            name: methodName,
            qualifiedName: `${name}.${methodName}`,
            start: member.getStart(state.sourceFile),
            end: member.end,
            signature: `${hasAsyncKeyword(state, member) ? "async " : ""}${methodName}${paramsSignature(state, member.parameters)}`,
            lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
            exported: false,
            subdocKind: state.opts.inlineHandler ? "inline_handler" : undefined,
            parentSymbolId: sym.symbolId,
          })
          registerDeclared(state, methodName, m.symbolId)
        } else if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
          const fieldName = member.name.text
          const arrowish = member.initializer && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
          if (arrowish) {
            const m = pushSymbol(state, {
              kind: "method",
              name: fieldName,
              qualifiedName: `${name}.${fieldName}`,
              start: member.getStart(state.sourceFile),
              end: member.end,
              signature: `${fieldName}${paramsSignature(state, (member.initializer as TsType.ArrowFunction).parameters ?? [])}`,
              lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
              exported: false,
              parentSymbolId: sym.symbolId,
            })
            registerDeclared(state, fieldName, m.symbolId)
          }
        }
      }
      return // члены класса обработаны; глубже не идём
    } else if (ts.isVariableStatement(current) && !insideFunction) {
      const exportedFlag = isExported(state, current) || state.opts.pageGlobalScope === true
      for (const decl of current.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const name = decl.name.text
          const initText = decl.initializer ? nodeText(state, decl.initializer).slice(0, 80) : ""
          const kindHint = decl.initializer
            ? ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)
              ? "arrow-fn"
              : ts.isCallExpression(decl.initializer) && ts.isIdentifier(decl.initializer.expression) && decl.initializer.expression.text === "require"
                ? "cjs-import"
                : ts.isObjectLiteralExpression(decl.initializer)
                  ? "object"
                  : "value"
            : "value"
          const sym = pushSymbol(state, {
            kind: "variable",
            name,
            qualifiedName: cls ? `${cls}.${name}` : name,
            start: current.getStart(state.sourceFile),
            end: current.end,
            signature: `${current.declarationList.flags & ts.NodeFlags.Const ? "const" : current.declarationList.flags & ts.NodeFlags.Let ? "let" : "var"} ${name}${initText ? ` = ${kindHint === "object" ? "{…}" : initText.slice(0, 60)}` : ""}`,
            lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
            exported: exportedFlag,
            parentSymbolId: clsId,
            meta: { initializer: kindHint },
          })
          registerDeclared(state, name, sym.symbolId)
        } else if (ts.isObjectBindingPattern(decl.name)) {
          // const { a, b } = require('./mod') — обрабатывается в проходе 2 (IMPORTS).
        }
      }
      return // инициализаторы (стрелочные тела) не обходим
    }
    // Внутри тел функций объявления не собираем (только проходим глубже
    // ради классов/неймспейсов верхнего уровня ниже).
    ts.forEachChild(current, child => visit(child, cls, clsId, insideFunction || ts.isFunctionLike(current)))
  }
  visit(node, parentClass, parentSymbolId)
}

function registerDeclared(state: ExtractState, name: string, symbolId: string): void {
  const list = state.declared.get(name) ?? []
  list.push(symbolId)
  state.declared.set(name, list)
}

/* ------------------------------------------------------------------------ */
/* Проход 2: рёбра (вызовы, импорты, DOM, роуты)                            */
/* ------------------------------------------------------------------------ */

function collectEdges(state: ExtractState, node: TsType.Node): void {
  const ts = state.ts
  const visit = (current: TsType.Node) => {
    // import ... from '...'
    if (ts.isImportDeclaration(current) && ts.isStringLiteralLike(current.moduleSpecifier)) {
      const spec = current.moduleSpecifier.text
      const resolved = resolveSpec(state, spec)
      pushEdge(state, {
        targetKey: resolved.kind === "file" ? fileEdgeKey(resolved.absPath ?? "") : `external_builtin:${spec}`,
        edgeKind: "IMPORTS",
        callLine: lineOf(state, current.getStart(state.sourceFile)),
      })
    }
    // export * from '...'
    else if (ts.isExportDeclaration(current) && current.moduleSpecifier && ts.isStringLiteralLike(current.moduleSpecifier)) {
      const spec = current.moduleSpecifier.text
      const resolved = resolveSpec(state, spec)
      pushEdge(state, {
        targetKey: resolved.kind === "file" ? fileEdgeKey(resolved.absPath ?? "") : `external_builtin:${spec}`,
        edgeKind: "REEXPORTS",
        callLine: lineOf(state, current.getStart(state.sourceFile)),
      })
    }
    // require('./mod') / import('./mod')
    else if (ts.isCallExpression(current)) {
      collectCallEdges(state, current)
    }
    // window.X = ... / module.exports = ... / exports.fn = ...
    else if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      collectAssignmentEdges(state, current)
    }
    // class X extends ... / customElements.define(...) обрабатываются в call-edges
    ts.forEachChild(current, visit)
  }
  visit(node)
}

function collectCallEdges(state: ExtractState, call: TsType.CallExpression): void {
  const ts = state.ts
  const callLine = lineOf(state, call.getStart(state.sourceFile))
  const expression = call.expression

  // Динамический import('...'): expression — ImportKeyword.
  if (expression.kind === ts.SyntaxKind.ImportKeyword) {
    const spec = stringArg(state, call, 0)
    if (spec) {
      const resolved = resolveSpec(state, spec)
      pushEdge(state, {
        targetKey: resolved.kind === "file" ? fileEdgeKey(resolved.absPath ?? "") : `external_builtin:${spec}`,
        edgeKind: "IMPORTS",
        confidence: resolved.kind === "file" ? "exact" : "heuristic",
        callLine,
      })
    }
    return
  }

  // require('...') и динамический import('...')
  if (ts.isIdentifier(expression)) {
    const name = expression.text
    if (name === "require") {
      const spec = stringArg(state, call, 0)
      if (spec) {
        const resolved = resolveSpec(state, spec)
        pushEdge(state, {
          targetKey: resolved.kind === "file" ? fileEdgeKey(resolved.absPath ?? "") : `external_builtin:${spec}`,
          edgeKind: "IMPORTS",
          callLine,
        })
      } else {
        pushEdge(state, { targetKey: "global:require(dynamic)", edgeKind: "IMPORTS", confidence: "heuristic", callLine })
      }
      return
    }
    // Простой вызов идентификатора: CALLS global:name.
    if (name !== "fetch" && name !== "parseInt" && name !== "setTimeout" && !isBuiltinGlobal(name)) {
      pushEdge(state, { targetKey: `global:${name}`, edgeKind: "CALLS", callLine })
    }
    if (name === "fetch") collectFetchRoute(state, call, callLine)
    return
  }

  if (!ts.isPropertyAccessExpression(expression)) {
    if (ts.isCallExpression(expression)) { /* каскад — идём глубже через forEachChild */ }
    return
  }

  const method = expression.name.text
  const receiverText = expression.expression.getText(state.sourceFile)
  const receiverNode = expression.expression

  // document.getElementById('x') / querySelector('#x') / querySelectorAll('.c') / closest('[data]')
  if (method === "getElementById" && receiverText.includes("document")) {
    const id = stringArg(state, call, 0)
    if (id) pushEdge(state, { targetKey: `dom:#${id}`, edgeKind: "JS_QUERIES_DOM", callLine })
    return
  }
  if ((method === "querySelector" || method === "querySelectorAll" || method === "closest")) {
    const arg = call.arguments[0]
    if (arg && ts.isStringLiteralLike(arg)) {
      const sel = arg.text.trim()
      const key = selectorToKey(sel)
      if (key) pushEdge(state, { targetKey: key, edgeKind: "JS_QUERIES_DOM", callLine })
    } else if (arg && ts.isTemplateExpression(arg)) {
      // `.tab-${x}` → префиксный паттерн .tab-*
      const head = arg.head.text.trim()
      if (head.startsWith(".") || head.startsWith("#")) {
        pushEdge(state, { targetKey: `css:${head}*`, edgeKind: "JS_QUERIES_DOM", confidence: "heuristic", callLine })
      }
    }
    return
  }
  // classList.add/remove/toggle/contains('active')
  if (["add", "remove", "toggle", "contains"].includes(method) && /classList$/.test(receiverText)) {
    const cls = stringArg(state, call, 0)
    if (cls && /^[\w-]+$/.test(cls)) pushEdge(state, { targetKey: `css:.${cls}`, edgeKind: "JS_TOGGLES_CLASS", callLine })
    return
  }
  // style.setProperty('--x', v) / getComputedStyle(el).getPropertyValue('--x')
  if (method === "setProperty" && /style$/.test(receiverText)) {
    const cssVar = stringArg(state, call, 0)
    if (cssVar?.startsWith("--")) pushEdge(state, { targetKey: `css_var:${cssVar}`, edgeKind: "JS_MUTATES_CSS_VAR", callLine })
    return
  }
  if (method === "getPropertyValue" && /getComputedStyle/.test(receiverText)) {
    const cssVar = stringArg(state, call, 0)
    if (cssVar?.startsWith("--")) pushEdge(state, { targetKey: `css_var:${cssVar}`, edgeKind: "USES_CSS_VAR", callLine })
    return
  }
  // customElements.define('user-card', UserCard)
  if (method === "define" && /customElements$/.test(receiverText)) {
    const tagName = stringArg(state, call, 0)
    if (tagName) {
      pushEdge(state, { targetKey: `tag:${tagName}`, edgeKind: "DEFINES_WEB_COMPONENT", callLine })
      pushSymbol(state, {
        kind: "web_component",
        name: tagName,
        qualifiedName: `<${tagName}>`,
        start: call.getStart(state.sourceFile),
        end: call.end,
        signature: `customElements.define("${tagName}", …)`,
        lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
        exported: true,
      })
    }
    return
  }
  // Express/Fastify-роуты: app.get('/api/x', handler)
  if (HTTP_VERBS.has(method) && ts.isIdentifier(receiverNode) && ROUTE_RECEIVERS.has(receiverNode.text)) {
    const routePath = stringArg(state, call, 0)
    if (routePath?.startsWith("/")) {
      const normalizedName = `${method.toUpperCase()} ${routePath}`
      const sym = pushSymbol(state, {
        kind: "http_route",
        name: normalizedName,
        qualifiedName: normalizedName,
        start: call.getStart(state.sourceFile),
        end: call.end,
        signature: `${receiverNode.text}.${method}("${routePath}", …)`,
        lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
        exported: true,
      })
      pushEdge(state, { fromSymbolId: sym.symbolId, targetKey: `route:${normalizedName}`, edgeKind: "CALLS", callLine })
    }
    return
  }
  // res.sendFile('index.html') / res.render('checkout') / express.static('public')
  if ((method === "sendFile" || method === "render" || method === "static")) {
    const target = stringArg(state, call, 0)
    if (target && /\.(?:html?|ejs|hbs)$/i.test(target)) {
      pushEdge(state, { targetKey: fileEdgeKey(path.resolve(path.dirname(state.opts.fileName), target)), edgeKind: "NODE_SERVES_HTML", confidence: "scoped", callLine })
    }
    return
  }
  // axios.post('/api/x') / api.get(...)
  if (["get", "post", "put", "delete", "patch"].includes(method) && ts.isIdentifier(receiverNode) && /axios|api|http|client/i.test(receiverNode.text)) {
    const routePath = stringArg(state, call, 0)
    if (routePath?.startsWith("/")) {
      pushEdge(state, { targetKey: `route:${method.toUpperCase()} ${routePath}`, edgeKind: "CLIENT_CALLS_ROUTE", callLine })
    }
    return
  }
  // Метод на нетипизированном объекте: service.execute() — эвристика.
  if (ts.isIdentifier(receiverNode) && /^[a-z][\w]*$/.test(receiverNode.text) && method !== "then" && method !== "catch" && method !== "finally") {
    pushEdge(state, { targetKey: `global:${receiverNode.text}.${method}`, edgeKind: "CALLS", confidence: "heuristic", callLine })
  }
}

function collectFetchRoute(state: ExtractState, call: TsType.CallExpression, callLine: number): void {
  const ts = state.ts
  const first = call.arguments[0]
  if (!first) return
  let url: string | undefined
  if (ts.isStringLiteralLike(first)) url = first.text
  else if (ts.isTemplateExpression(first) && first.head.text.startsWith("/")) url = first.head.text
  if (!url || !url.startsWith("/")) return
  const method = methodFromObjectArg(state, call, 1) ?? "GET"
  pushEdge(state, { targetKey: `route:${method} ${url}`, edgeKind: "CLIENT_CALLS_ROUTE", callLine })
}

function collectAssignmentEdges(state: ExtractState, expr: TsType.BinaryExpression): void {
  const ts = state.ts
  const left = expr.left
  const callLine = lineOf(state, expr.getStart(state.sourceFile))
  if (!ts.isPropertyAccessExpression(left)) return
  const objectText = left.expression.getText(state.sourceFile)
  const propName = left.name.text

  // window.fn = fn / globalThis.fn = fn — публикация в page scope.
  if (/^(?:window|globalThis|self)$/.test(objectText)) {
    state.pageGlobals.push(propName)
    pushEdge(state, { targetKey: `global:${propName}`, edgeKind: "REEXPORTS", callLine })
  }
  // module.exports = ... / exports.fn = ...
  else if (objectText === "module" && propName === "exports") {
    pushSymbol(state, {
      kind: "cjs_export",
      name: "module.exports",
      qualifiedName: "module.exports",
      start: expr.getStart(state.sourceFile),
      end: expr.end,
      signature: `module.exports = ${nodeText(state, expr.right).slice(0, 80)}`,
      lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
      exported: true,
    })
  } else if (objectText === "exports" || objectText.startsWith("module.exports")) {
    pushSymbol(state, {
      kind: "cjs_export",
      name: propName,
      qualifiedName: `exports.${propName}`,
      start: expr.getStart(state.sourceFile),
      end: expr.end,
      signature: `exports.${propName} = ${nodeText(state, expr.right).slice(0, 60)}`,
      lang: state.opts.scriptKind.startsWith("ts") ? "typescript" : "javascript",
      exported: true,
    })
  }
}

function selectorToKey(selector: string): string | undefined {
  const trimmed = selector.trim()
  if (trimmed.startsWith("#")) return `dom:${trimmed.split(/[\s>+~.[]/)[0]}`
  if (trimmed.startsWith(".") || trimmed.startsWith("[")) return `css:${trimmed.split(/[\s>+~]/)[0]}`
  if (/^[a-z][\w-]*$/i.test(trimmed)) return `css:${trimmed}`
  return undefined
}

const BUILTIN_GLOBALS = new Set([
  "console", "Math", "JSON", "Object", "Array", "String", "Number", "Boolean", "Promise",
  "Map", "Set", "WeakMap", "WeakSet", "Date", "RegExp", "Error", "TypeError", "RangeError",
  "Symbol", "Proxy", "Reflect", "BigInt", "isNaN", "isFinite", "parseFloat", "encodeURIComponent",
  "decodeURIComponent", "alert", "confirm", "prompt", "requestAnimationFrame", "cancelAnimationFrame",
  "structuredClone", "queueMicrotask", "reportError", "localStorage", "sessionStorage", "crypto",
])

function isBuiltinGlobal(name: string): boolean {
  return BUILTIN_GLOBALS.has(name)
}

/* ------------------------------------------------------------------------ */
/* Шаблонные литералы с HTML (dynamic_dom_template, эвристика)               */
/* ------------------------------------------------------------------------ */

function collectTemplateDomEdges(state: ExtractState, node: TsType.Node): void {
  const ts = state.ts
  const visit = (current: TsType.Node) => {
    if ((ts.isNoSubstitutionTemplateLiteral(current) || ts.isTemplateExpression(current))) {
      const text = current.getText(state.sourceFile)
      const raw = ts.isNoSubstitutionTemplateLiteral(current) ? current.text : current.head.text
      const merged = ts.isTemplateExpression(current)
        ? current.templateSpans.reduce((acc, span) => acc + span.literal.text, raw)
        : raw
      if (/<[a-z][\s\S]*?(?:\bid\s*=|\bon\w+\s*=|\bclass\s*=)/i.test(merged) && text.length > 20) {
        const callLine = lineOf(state, current.getStart(state.sourceFile))
        try {
          const scan = scanHtmlDocument(merged)
          for (const element of scan.elements) {
            if (element.id) pushEdge(state, { targetKey: `dom:#${element.id}`, edgeKind: "JS_QUERIES_DOM", confidence: "heuristic", callLine })
          }
          for (const handler of scan.inlineHandlers) {
            const target = handler.attr.value.replace(/\(.*$/, "").trim()
            if (/^[a-z_$][\w$]*$/i.test(target)) {
              pushEdge(state, { targetKey: `global:${target}`, edgeKind: "DOM_EVENT_CALLS", confidence: "heuristic", callLine })
            }
          }
        } catch { /* мусорный шаблон — пропускаем */ }
      }
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
}

/* ------------------------------------------------------------------------ */
/* Публичное API                                                             */
/* ------------------------------------------------------------------------ */

export function extractJs(text: string, opts: JsExtractOptions): JsExtractResult {
  const ts = loadTypescript()
  if (!ts) return { symbols: [], edges: [], pageGlobals: [], syntaxOk: false }
  const scriptKindMap = {
    js: ts.ScriptKind.JS,
    jsx: ts.ScriptKind.JSX,
    ts: ts.ScriptKind.TS,
    tsx: ts.ScriptKind.TSX,
  } as const
  const sourceFile = ts.createSourceFile(opts.fileName, text, ts.ScriptTarget.Latest, true, scriptKindMap[opts.scriptKind])
  const state: ExtractState = {
    opts,
    ts,
    sourceFile,
    text,
    symbols: [],
    edges: [],
    pageGlobals: [],
    declared: new Map(),
    ordinals: new Map(),
    syntaxOk: true,
  }

  // Синтаксические ошибки: парсер TS восстанавливается, но помечаем файл.
  // (parseDiagnostics у SourceFile скрыты в API — используем наличие маркеров
  // восстановления: для наших целей достаточно флага «partial» от вызывающего.)

  collectDeclarations(state, sourceFile)
  collectEdges(state, sourceFile)
  collectTemplateDomEdges(state, sourceFile)

  // Next.js App Router: export async function POST(req) в **/route.ts(x).
  if (/(?:^|[\\/])route\.(?:ts|tsx|js|jsx)$/i.test(opts.relPath)) {
    for (const symbol of state.symbols) {
      if (symbol.kind === "function" && HTTP_VERBS.has(symbol.name.toLowerCase())) {
        symbol.kind = "http_route"
        symbol.name = `${symbol.name.toUpperCase()} /${path.dirname(opts.relPath).replace(/.*[\\/]app[\\/]/, "").replace(/\\/g, "/").replace(/\/?\((?:group)\)/g, "").replace(/\[([^\]]+)\]/g, ":$1")}`.replace(/\/+$/, "") || "/"
        symbol.qualifiedName = symbol.name
        symbol.exported = true
        pushEdge(state, { fromSymbolId: symbol.symbolId, targetKey: `route:${symbol.name}`, edgeKind: "CALLS", callLine: symbol.startLine })
      }
    }
  }

  // Внутрифайловое разрешение global:name → to_symbol_id (классические скрипты
  // одной страницы и вызовы внутри одного модуля).
  for (const edge of state.edges) {
    if (edge.edgeKind === "CALLS" || edge.edgeKind === "DOM_EVENT_CALLS") {
      const name = edge.targetKey.startsWith("global:") ? edge.targetKey.slice("global:".length) : undefined
      if (!name || name.includes(".")) continue
      const targets = state.declared.get(name)
      if (targets?.length) edge.toSymbolId = targets[0]
    }
  }

  return { symbols: state.symbols, edges: state.edges, pageGlobals: state.pageGlobals, syntaxOk: state.syntaxOk }
}

/**
 * Разбор внутритегового обработчика on*="...": значение атрибута
 * оборачивается в `function __attr__(event){ ... }` и разбирается тем же
 * экстрактором. Извлекаются вызываемые идентификаторы и строковые аргументы.
 */
export function extractInlineHandler(
  attrValue: string,
  opts: Omit<JsExtractOptions, "scriptKind"> & { scriptKind?: "js" },
): JsExtractResult {
  // ТЗ-c18 v2 (этап D): Vue @click="handlePay" и Svelte on:click={handlePay} —
  // голая ссылка на обработчик; превращаем её в вызов, чтобы родилось ребро
  // DOM_EVENT_CALLS global:handlePay (стрелки и составные выражения — как есть).
  const masked = attrValue.replace(/<%[\s\S]*?%>|{{[\s\S]*?}}/g, m => " ".repeat(m.length))
  const bare = masked.trim().replace(/^[{]+/, "").replace(/[}]+$/, "").trim()
  const body = /^[A-Za-z_$][\w$]*$/.test(bare) && bare !== "event" ? `${bare}()` : masked
  const wrapped = `function __attr__(event){\n${body}\n}`
  return extractJs(wrapped, { ...opts, scriptKind: "js", inlineHandler: true })
}
