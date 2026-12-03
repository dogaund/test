/**
 * ARCH5 §3.5: состояние прохода и примитивы извлечения JS/TS
 * (js-node-extractor.ts) — координаты, регистрация символов/рёбер,
 * сигнатуры, модификаторы, строковые аргументы вызовов, резолвинг импортов.
 * Чистые функции над ExtractState: без диска и глобального состояния.
 */
import type * as TsType from "typescript"
import type { Confidence, ParsedEdge, ParsedSymbol } from "./types"
import { bodySha256, makeSymbolId } from "./types"
import { resolveImport, type ResolveResult } from "./module-resolver"

export interface JsExtractOptions {
  /** Путь файла на диске (для относительного резолвинга импортов). */
  fileName: string
  /** Путь относительно корня проекта — для стабильных symbolId. */
  relPath: string
  scriptKind: "js" | "ts" | "jsx" | "tsx"
  /** importmap страницы (для module-скриптов HTML). */
  importmap?: Record<string, string> | null
  projectRoot: string
  /** Классический скрипт HTML: верхний уровень паблики в page_global_scope. */
  pageGlobalScope?: boolean
  /** Префикс квалифицированных имён (дизамбигуация блоков одного файла). */
  scopePrefix?: string
  /** true для инлайн-обработчиков: парсим тело function __attr__(event){...}. */
  inlineHandler?: boolean
}

export interface ExtractState {
  opts: JsExtractOptions
  ts: typeof TsType
  sourceFile: TsType.SourceFile
  text: string
  symbols: ParsedSymbol[]
  edges: ParsedEdge[]
  pageGlobals: string[]
  /** Локально объявленные имена → symbolId (для точных CALLS в файле). */
  declared: Map<string, string[]>
  /** Кол-во символов каждого kind для ординалов symbolId. */
  ordinals: Map<string, number>
  syntaxOk: boolean
}

export function lineOf(state: ExtractState, pos: number): number {
  return state.sourceFile.getLineAndCharacterOfPosition(pos).line + 1
}

function colOf(state: ExtractState, pos: number): number {
  return state.sourceFile.getLineAndCharacterOfPosition(pos).character + 1
}

export function pushSymbol(
  state: ExtractState,
  fields: {
    kind: string
    name: string
    qualifiedName: string
    start: number
    end: number
    signature: string
    lang: ParsedSymbol["lang"]
    exported: boolean
    subdocKind?: string
    parentSymbolId?: string
    meta?: Record<string, unknown>
  },
): ParsedSymbol {
  // Аудит c22 (P1-5): ключ ординалов — kind::qualifiedName (стабильные
  // symbolId при вставке символов выше; см. GraphBuilder.symbol).
  const ordinalKey = `${fields.kind}::${fields.qualifiedName}`
  const ordinal = (state.ordinals.get(ordinalKey) ?? 0) + 1
  state.ordinals.set(ordinalKey, ordinal)
  const symbolId = makeSymbolId(state.opts.relPath, fields.kind, fields.qualifiedName, ordinal)
  const symbol: ParsedSymbol = {
    symbolId,
    lang: fields.lang,
    kind: fields.kind,
    name: fields.name,
    qualifiedName: fields.qualifiedName,
    subdocKind: fields.subdocKind,
    parentSymbolId: fields.parentSymbolId,
    exported: fields.exported,
    startLine: lineOf(state, fields.start),
    endLine: lineOf(state, fields.end),
    startCol: colOf(state, fields.start),
    endCol: colOf(state, fields.end),
    signature: fields.signature.slice(0, 200),
    bodySha256: bodySha256(state.text.slice(fields.start, fields.end)),
    meta: fields.meta,
  }
  state.symbols.push(symbol)
  return symbol
}

export function pushEdge(
  state: ExtractState,
  edge: {
    fromSymbolId?: string
    toSymbolId?: string
    targetKey: string
    edgeKind: ParsedEdge["edgeKind"]
    confidence?: Confidence
    callLine: number
  },
): void {
  state.edges.push({
    fromSymbolId: edge.fromSymbolId,
    toSymbolId: edge.toSymbolId,
    targetKey: edge.targetKey,
    edgeKind: edge.edgeKind,
    confidence: edge.confidence ?? "exact",
    callLine: edge.callLine,
  })
}

export function nodeText(state: ExtractState, node: TsType.Node): string {
  return node.getText(state.sourceFile)
}

/** Компактная сигнатура параметров функции: имена + опциональные типы. */
export function paramsSignature(state: ExtractState, parameters: readonly TsType.ParameterDeclaration[]): string {
  const parts = parameters.slice(0, 6).map(p => {
    const name = p.name.getText(state.sourceFile)
    const type = p.type ? `: ${p.type.getText(state.sourceFile)}` : ""
    const optional = p.questionToken ? "?" : ""
    return `${name}${optional}${type.length > 30 ? "" : type}`
  })
  const ellipsis = parameters.length > 6 ? ", …" : ""
  return `(${parts.join(", ")}${ellipsis})`
}

export function isExported(state: ExtractState, node: TsType.Node): boolean {
  return state.ts.canHaveModifiers(node)
    ? (state.ts.getModifiers(node) ?? []).some(m => m.kind === state.ts.SyntaxKind.ExportKeyword)
    : false
}

export function hasAsyncKeyword(state: ExtractState, node: TsType.Node): boolean {
  return state.ts.canHaveModifiers(node)
    ? (state.ts.getModifiers(node) ?? []).some(m => m.kind === state.ts.SyntaxKind.AsyncKeyword)
    : false
}

export function stringArg(state: ExtractState, call: TsType.CallExpression, index: number): string | undefined {
  const arg = call.arguments[index]
  if (arg && state.ts.isStringLiteralLike(arg)) return arg.text
  return undefined
}

/** Значение property method в объектном литерале: { method: 'POST' }. */
export function methodFromObjectArg(state: ExtractState, call: TsType.CallExpression, index: number): string | undefined {
  const arg = call.arguments[index]
  if (!arg || !state.ts.isObjectLiteralExpression(arg)) return undefined
  for (const prop of arg.properties) {
    if (state.ts.isPropertyAssignment(prop) && state.ts.isIdentifier(prop.name) && prop.name.text === "method") {
      if (state.ts.isStringLiteralLike(prop.initializer)) return prop.initializer.text.toUpperCase()
      if (state.ts.isIdentifier(prop.initializer)) return prop.initializer.text.toUpperCase()
    }
  }
  return undefined
}

export function resolveSpec(state: ExtractState, spec: string): ResolveResult {
  return resolveImport(state.opts.fileName, spec, {
    projectRoot: state.opts.projectRoot,
    importmap: state.opts.importmap,
  })
}
