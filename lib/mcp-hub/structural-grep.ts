/**
 * ARCH7 §7.2, §8.3 X10 (этап 7.6b): структурный поиск как режим grep_files
 * (`mode: "ast"`) — методика `structural-grep`, по умолчанию выключена
 * (решение — живой A/B X10, 7.7: −15 % разведочных вызовов на рефакторинге).
 *
 * Без новых зависимостей: ast-grep не подключается. TS/JS разбирает уже
 * имеющийся компилятор typescript (ленивая загрузка из node_modules рабочего
 * окружения, как у проверки синтаксиса после правки). Для остальных языков —
 * честный отказ: такие файлы пропускаются и считаются, а модель получает
 * подсказку искать их текстовым режимом (regex).
 *
 * Синтаксис шаблона — как у ast-grep: фрагмент кода с метапеременными.
 *   $NAME — любой один узел (повтор того же имени — тот же текст);
 *   $_    — любой узел без привязки;
 *   $$$   — любая последовательность узлов (аргументы, элементы, операторы).
 * Пример: `fetch($URL, $$$)`, `useEffect($FN, [])`, `export function $NAME($$$) { $$$ }`.
 */
import { createRequire } from "node:module"
import path from "node:path"
import type * as TsType from "typescript"
import type { StructuralMatcher } from "./native-tools"

/** Расширения, которые разбирает typescript. */
const TS_JS_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i
const SINGLE_META_RE = /^\$(?:[A-Z][A-Z0-9_]*|_)$/
const MULTI_META_RE = /^\$\$\$[A-Z0-9_]*$/

let tsModule: typeof TsType | undefined | false
function loadTypescript(): typeof TsType | undefined {
  if (tsModule === undefined) {
    try {
      tsModule = createRequire(path.join(process.cwd(), "node_modules"))("typescript") as typeof TsType
    } catch {
      tsModule = false
    }
  }
  return tsModule || undefined
}

type Binds = Map<string, string>

/**
 * Шаблон → сопоставитель для grep_files или строка отказа (нет компилятора,
 * шаблон не разбирается, больше одного оператора).
 */
export function compileStructuralPattern(pattern: string): StructuralMatcher | string {
  const ts = loadTypescript()
  if (!ts) return "Структурный поиск недоступен: компилятор typescript не найден в node_modules. Используйте grep_files без mode (regex)."
  const psf = ts.createSourceFile("pattern.tsx", pattern, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const diagnostics: unknown = Reflect.get(psf, "parseDiagnostics")
  if (Array.isArray(diagnostics) && diagnostics.length) return `Шаблон не разбирается как TS/JS: «${pattern}». Пример: fetch($URL, $$$)`
  if (psf.statements.length !== 1) return "Шаблон — одно выражение, объявление или оператор (например: fetch($URL, $$$))"
  const statement = psf.statements[0]!
  const root: TsType.Node = ts.isExpressionStatement(statement) ? statement.expression : statement

  const text = (node: TsType.Node, sf: TsType.SourceFile) => node.getText(sf)
  const metaOf = (node: TsType.Node): "single" | "multi" | null => {
    if (!ts.isIdentifier(node)) return null
    if (MULTI_META_RE.test(node.text)) return "multi"
    return SINGLE_META_RE.test(node.text) ? "single" : null
  }
  /** Метапеременная, обёрнутая парсером: оператор-выражение ($$$ среди операторов блока) или параметр ($$$ в списке параметров). */
  const metaNode = (node: TsType.Node): TsType.Node => {
    if (ts.isExpressionStatement(node) && metaOf(node.expression)) return node.expression
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && metaOf(node.name) && !node.type && !node.initializer && !node.dotDotDotToken && !node.questionToken) return node.name
    return node
  }
  const isComma = (node: TsType.Node | undefined) => node?.kind === ts.SyntaxKind.CommaToken
  const isMulti = (node: TsType.Node | undefined) => node !== undefined && metaOf(metaNode(node)) === "multi"

  const match = (p: TsType.Node, n: TsType.Node, nsf: TsType.SourceFile, binds: Binds): boolean => {
    if (metaOf(p) === "single" && ts.isIdentifier(p)) {
      const name = p.text
      if (name === "$_") return true
      const value = text(n, nsf)
      const prev = binds.get(name)
      if (prev !== undefined && prev !== value) return false
      binds.set(name, value)
      return true
    }
    if (p.kind !== n.kind) return false
    const pc = p.getChildren(psf)
    const nc = n.getChildren(nsf)
    if (!pc.length && !nc.length) return text(p, psf) === text(n, nsf)
    return matchList(pc, 0, nc, 0, nsf, binds)
  }

  const matchList = (pc: readonly TsType.Node[], i: number, nc: readonly TsType.Node[], j: number, nsf: TsType.SourceFile, binds: Binds): boolean => {
    if (i === pc.length) return j === nc.length
    const attempt = (pi: number, nj: number): boolean => {
      const trial = new Map(binds)
      if (!matchList(pc, pi, nc, nj, nsf, trial)) return false
      for (const [key, value] of trial) binds.set(key, value)
      return true
    }
    const p = metaNode(pc[i]!)
    if (metaOf(p) === "multi") {
      // $$$ из нуля элементов забирает и соседнюю запятую шаблона: fetch($URL, $$$) ~ fetch(url).
      if (isComma(pc[i + 1]) && attempt(i + 2, j)) return true
      for (let k = j; k <= nc.length; k++) if (attempt(i + 1, k)) return true
      return false
    }
    if (isComma(p) && isMulti(pc[i + 1]) && attempt(i + 2, j)) return true
    if (j >= nc.length) return false
    const trial = new Map(binds)
    if (!match(p, nc[j]!, nsf, trial) || !matchList(pc, i + 1, nc, j + 1, nsf, trial)) return false
    for (const [key, value] of trial) binds.set(key, value)
    return true
  }

  return {
    label: `структурный шаблон \`${pattern}\` (TS/JS)`,
    accepts: fileName => TS_JS_RE.test(fileName),
    matchFile(source, fileName) {
      const nsf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
      const lines = new Set<number>()
      const visit = (node: TsType.Node) => {
        if (node.kind === root.kind && match(root, node, nsf, new Map())) lines.add(nsf.getLineAndCharacterOfPosition(node.getStart(nsf)).line + 1)
        ts.forEachChild(node, visit)
      }
      visit(nsf)
      return [...lines].sort((a, b) => a - b)
    },
  }
}
