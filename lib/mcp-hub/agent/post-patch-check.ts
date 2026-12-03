/**
 * ТЗ-5 (c13, новация 2 «Zero-RTT Post-Patch Micro-Check»): мгновенная
 * проверка синтаксиса файлов, затронутых успешной правкой (apply_patch/write).
 * Диагностика (3–5 строк) дописывается прямо в ответ инструмента — модель
 * видит сломанный синтаксис ТЕМ ЖЕ ответом, не тратя итерацию на отдельный
 * запуск команды (который в режиме ROUTER ещё и блокируется файрволом).
 *
 * Бюджет скорости: ≤ 250 мс на файл, суммарный дедлайн на пачку, ≤ 3 файлов.
 *  - .js/.mjs/.cjs — `node --check` (авторитетный вердикт парсера V8);
 *  - .json — JSON.parse;
 *  - .ts/.tsx/.mts/.cts/.jsx — c16 (аудит c15, P2-9): авторитетный вердикт
 *    парсера TypeScript (transpileModule + reportDiagnostics), если
 *    компилятор доступен в окружении; иначе — улучшенный сканер баланса
 *    скобок, который различает regex-литералы и деление и ОТКАЗЫВАЕТСЯ от
 *    разбора .tsx/.jsx с JSX-разметкой (апострофы в JSX-тексте вроде
 *    <div>Don't…</div> раньше «открывали строку» до следующей кавычки и
 *    съедали реальные закрывающие скобки — ложные предупреждения провоцировали
 *    модель на ненужные повторные патчи);
 *  - прочие расширения — пропускаются (без ложных срабатываний).
 *
 * Модуль НИКОГДА не бросает и не меняет результат правки: только текст заметки.
 */
import { execFile } from "node:child_process"
import fs from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { promisify } from "node:util"
import postcss from "postcss"
import { scanHtmlDocument } from "../code-index/html-scanner"
import { projectedSubdocument } from "../code-index/blank-mask"

const execFileAsync = promisify(execFile)

/** Максимум файлов на одну проверку (правка с 10+ файлами — уже не «точечная»). */
export const POST_PATCH_CHECK_MAX_FILES = 3
/** Бюджет одного node --check. */
const NODE_CHECK_TIMEOUT_MS = 250
/** Суммарный бюджет на пачку файлов. */
const PACK_DEADLINE_MS = 500
/** Файлы крупнее не читаем. */
const MAX_FILE_BYTES = 512 * 1024

const NODE_CHECK_RE = /\.(?:js|mjs|cjs)$/i
const TS_SCAN_RE = /\.(?:ts|tsx|mts|cts|jsx)$/i
const JSON_RE = /\.json$/i
/** ТЗ «Гибридный кодовый индекс», Этап III: микропроверка HTML и CSS. */
const HTML_CHECK_RE = /\.(?:html?|ejs|hbs)$/i
const CSS_CHECK_RE = /\.css$/i

/**
 * c16 (аудит c15, P2-9): ленивая загрузка компилятора TypeScript из
 * node_modules РАБОЧЕГО окружения (createRequire по cwd — бандлеры Next не
 * вшивают ~8 МБ компилятора в серверный чанк). Нет компилятора — работаем
 * фоллбэк-сканером; кэшируется один раз.
 */
let tsModule: typeof import("typescript") | undefined | false
function loadTypescript(): typeof import("typescript") | undefined {
  if (tsModule === undefined) {
    try {
      const req = createRequire(path.join(process.cwd(), "node_modules"))
      tsModule = req("typescript") as typeof import("typescript")
    } catch {
      tsModule = false
    }
  }
  return tsModule || undefined
}

/**
 * Авторитетный синтаксический вердикт: transpileModule с reportDiagnostics
 * репортит именно СИНТАКСИЧЕСКИЕ ошибки (парсер, без проверки типов) —
 * JSX-апострофы, regex-литералы, шаблонные строки и комментарии разбираются
 * честно. Один файл ≤512 КБ разбирается за единицы миллисекунд.
 */
function tsSyntaxProblem(text: string, name: string, jsx: boolean): string | undefined {
  const found = tsSyntaxDiagnostic(text, name, jsx)
  return found ? `${name}:${found.line}: ${found.message}` : undefined
}

/** Первая синтаксическая ошибка парсера TypeScript: строка (с 1) и текст; undefined — ошибок нет или компилятора нет. */
function tsSyntaxDiagnostic(text: string, name: string, jsx: boolean): { line: number; message: string } | undefined {
  const ts = loadTypescript()
  if (!ts) return undefined
  try {
    const result = ts.transpileModule(text, {
      fileName: name,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        // jsx указывается ТОЛЬКО для .tsx/.jsx: JsxEmit.None (0) — невалидное
        // значение опции, transpileModule репортит его как ошибку компиляции.
        ...(jsx ? { jsx: ts.JsxEmit.ReactJSX, allowJs: true } : {}),
      },
    })
    const first = result.diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error)
    if (!first) return undefined
    const position = typeof first.start === "number" ? first.file?.getLineAndCharacterOfPosition(first.start) : undefined
    const line = position ? position.line + 1 : 1
    return { line, message: ts.flattenDiagnosticMessageText(first.messageText, " ").slice(0, 160) }
  } catch {
    return undefined
  }
}

/**
 * ARCH7 §4.2 (этап 7.6, X6): синтаксис текста В ПАМЯТИ — для проверки apply_patch
 * ДО записи. JS/TS/JSX/TSX — парсер TypeScript (allowJs), JSON — JSON.parse,
 * CSS — postcss. `null` — ошибок нет; `undefined` — формат не проверяется
 * (или нет компилятора): решение «пропустить», а не «ошибка».
 */
export function inMemorySyntaxProblem(text: string, filePath: string): { line: number; message: string } | null | undefined {
  const name = path.basename(filePath)
  if (JSON_RE.test(name)) {
    try { JSON.parse(text); return null } catch (error) {
      const message = error instanceof Error ? error.message.split("\n")[0] : "битый документ"
      const at = /position (\d+)/.exec(message)
      const line = at ? text.slice(0, Number(at[1])).split("\n").length : 1
      return { line, message: `JSON — ${message}` }
    }
  }
  if (NODE_CHECK_RE.test(name) || TS_SCAN_RE.test(name)) {
    if (!loadTypescript()) return undefined
    const jsx = /\.(?:tsx|jsx)$/i.test(name) || (NODE_CHECK_RE.test(name) && looksLikeJsx(text))
    return tsSyntaxDiagnostic(text, NODE_CHECK_RE.test(name) && !jsx ? name.replace(/\.(?:m|c)?js$/i, ".js") : name, jsx) ?? null
  }
  if (CSS_CHECK_RE.test(name)) {
    const problem = cssSyntaxProblem(text, name)
    if (!problem) return null
    const at = /^[^:]*:(\d+): (.*)$/.exec(problem)
    return { line: at ? Number(at[1]) : 1, message: at ? at[2] : problem }
  }
  return undefined
}

/** Признак JSX-разметки: парные закрывающие теги, компоненты с заглавной, фрагменты. Экспорт — для тестов. */
export function looksLikeJsx(text: string): boolean {
  return /<\/[A-Za-z][^>]*>/.test(text) || /<[A-Z][A-Za-z0-9]*(?:\s|\/>|>)/.test(text) || /<>{1,2}/.test(text)
}

/**
 * Вырезает строки, комментарии и regex-литералы; возвращает очищенный текст.
 * c16 (аудит c15, P2-9): различает `/`-деление и `/`-начало regex-литерала по
 * предыдущему значимому символу (после `( , = : [ ! & | ? { ;` и перевода
 * строки regex разрешён), поддерживает символьные классы `[...]` внутри
 * regex; апостроф внутри regex/строки больше не съедает код.
 * Экспорт — для тестов фоллбэк-сканера.
 */
export function stripStringsAndComments(text: string): string {
  let out = ""
  let index = 0
  let lastSignificant = ""
  const at = (position: number) => text[position]
  const regexAllowedHere = () => lastSignificant === "" || "(,=:[!&|?{};+-*%^<>~".includes(lastSignificant)
  while (index < text.length) {
    const current = at(index)
    const next = at(index + 1)
    if (current === "/" && next === "/") {
      while (index < text.length && at(index) !== "\n") index++
      continue
    }
    if (current === "/" && next === "*") {
      index += 2
      while (index < text.length && !(at(index) === "*" && at(index + 1) === "/")) {
        if (at(index) === "\n") out += "\n"
        index++
      }
      index += 2
      continue
    }
    if (current === "/" && regexAllowedHere()) {
      // regex-литерал: пропускаем до незакавыченного '/' (учитывая классы [...])
      index++
      let inClass = false
      let closed = false
      while (index < text.length) {
        const char = at(index)
        if (char === "\\") { index += 2; continue }
        if (char === "\n") break // «незакрытый regex» — скорее всего, это было деление
        if (char === "[") inClass = true
        else if (char === "]") inClass = false
        else if (char === "/" && !inClass) { index++; closed = true; break }
        index++
      }
      if (!closed) continue // не regex — перепарсим этот слэш как обычный символ ниже
      out += " "
      lastSignificant = "/"
      continue
    }
    if (current === '"' || current === "'" || current === "`") {
      const quote = current
      index++
      while (index < text.length && at(index) !== quote) {
        if (at(index) === "\\") index++
        else if (at(index) === "\n") out += "\n"
        index++
      }
      index++
      out += " "
      lastSignificant = quote
      continue
    }
    out += current
    if (current === "\n" || (current !== " " && current !== "\t" && current !== "\r")) {
      // перевод строки обнуляет контекст (ASI): regex на новой строке разрешён
      lastSignificant = current === "\n" || current === "\r" ? "" : current
    }
    index++
  }
  return out
}

/** Баланс скобок TS/JSX: {[( и )]} со стеком; возвращает строку первой проблемы. Экспорт — для тестов. */
export function bracketScan(cleaned: string): string | undefined {
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" }
  const stack: Array<{ brace: string; line: number }> = []
  let line = 1
  for (let index = 0; index < cleaned.length; index++) {
    const char = cleaned[index]
    if (char === "\n") { line++; continue }
    if (char === "(" || char === "[" || char === "{") stack.push({ brace: char, line })
    else if (char === ")" || char === "]" || char === "}") {
      const top = stack.pop()
      if (!top || top.brace !== pairs[char]) {
        return `строка ${line}: непарная «${char}»` + (top ? ` (ожидалась «${pairs[char] === top.brace ? char : Object.entries(pairs).find(([, open]) => open === top.brace)?.[0] ?? "?"}»)` : "")
      }
    }
  }
  if (stack.length) {
    const unclosed = stack[0]
    return `строка ${unclosed.line}: «${unclosed.brace}» не закрыта`
  }
  return undefined
}

function lineOfError(message: string): number {
  // node --check: первая строка stderr — «путь:строка» или «путь:строка:колонка».
  const first = message.split("\n").find(part => part.trim().length > 0) ?? ""
  const position = /:(\d+)(?::\d+)?\s*$/.exec(first.trim()) ?? /:(\d+):/.exec(message)
  if (!position) return 1
  const line = Number(position[1])
  return Number.isFinite(line) && line >= 1 ? line : 1
}

/** Проверяемый синтаксис: только знакомые форматы — без ложных срабатываний на прочем. */
function isCheckableSyntax(name: string): boolean {
  return NODE_CHECK_RE.test(name) || TS_SCAN_RE.test(name) || JSON_RE.test(name) || HTML_CHECK_RE.test(name) || CSS_CHECK_RE.test(name)
}

/**
 * CSS-проблема (незакрытый блок, строка, url(...)): postcss даёт точную строку.
 * Возвращает текст проблемы или undefined (OK/пропуск).
 */
function cssSyntaxProblem(css: string, name: string): string | undefined {
  try {
    postcss.parse(css)
    return undefined
  } catch (error) {
    const err = error as { line?: number; reason?: string; message?: string }
    const line = typeof err.line === "number" && err.line >= 1 ? err.line : 1
    const reason = (err.reason ?? err.message ?? "синтаксическая ошибка CSS").split("\n")[0].slice(0, 140)
    return `${name}:${line}: ${reason}`
  }
}

/**
 * ТЗ «Гибридный кодовый индекс», Этап III: микропроверка .html/.htm/.ejs/.hbs.
 * Все внутренние <script> прогоняются через tsSyntaxProblem по Blank-Masking
 * проекции — НОМЕРА СТРОК ТОЖДЕСТВЕННЫ строкам исходного .html; <style> — через
 * postcss; плюс баланс парных RawText-тегов. Устойчиво к апострофам в тексте
 * (<p>Don't worry</p>) — текст вне script/style не парсится как JS/CSS вовсе.
 */
function htmlSyntaxProblems(text: string, name: string): string[] {
  const problems: string[] = []
  const scan = scanHtmlDocument(text)
  // 1. Встроенные <script> (classic и module): точные строки исходного файла.
  for (const script of scan.scripts) {
    const projection = projectedSubdocument(text, { start: script.contentStart, end: script.contentEnd })
    const problem = tsSyntaxProblem(projection, name, false)
    if (problem) {
      problems.push(`${problem} в блоке <script>${script.src ? ` src="${script.src.slice(0, 40)}"` : ""}> (проверь правку)`)
      if (problems.length >= 3) return problems
    }
  }
  // 2. Встроенные <style>: незакрытые блоки/строки через postcss.
  for (const style of scan.styles) {
    const projection = projectedSubdocument(text, { start: style.contentStart, end: style.contentEnd })
    const problem = cssSyntaxProblem(projection, name)
    if (problem) {
      problems.push(`${problem} в блоке <style> (проверь правку)`)
      if (problems.length >= 3) return problems
    }
  }
  // 3. Баланс парных RawText-тегов: незакрытый <script>/<style> до конца файла.
  for (const script of scan.scripts) {
    if (script.contentEnd >= text.length && !/<\/script\s*>/i.test(text.slice(Math.max(0, text.length - 30)))) {
      problems.push(`${name}:${script.startLine}: тег <script> не закрыт до конца файла (проверь правку)`)
      if (problems.length >= 3) return problems
    }
  }
  for (const style of scan.styles) {
    if (style.contentEnd >= text.length && !/<\/style\s*>/i.test(text.slice(Math.max(0, text.length - 30)))) {
      problems.push(`${name}:${style.startLine}: тег <style> не закрыт до конца файла (проверь правку)`)
      if (problems.length >= 3) return problems
    }
  }
  return problems
}

/** Проверяет один файл; возвращает текст проблемы или undefined (OK/пропуск). */
async function checkFile(dir: string, file: string): Promise<string | undefined> {
  const full = path.resolve(dir, file)
  let text: string
  try {
    const stat = await fs.promises.stat(full)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined
    text = await fs.promises.readFile(full, "utf8")
  } catch {
    return undefined
  }
  const name = path.basename(file)
  if (JSON_RE.test(name)) {
    try {
      JSON.parse(text)
      return undefined
    } catch (error) {
      return `${name}: JSON — ${error instanceof Error ? error.message.split("\n")[0] : "битый документ"}`
    }
  }
  if (NODE_CHECK_RE.test(name)) {
    try {
      await execFileAsync(process.execPath, ["--check", full], { timeout: NODE_CHECK_TIMEOUT_MS })
      return undefined
    } catch (error) {
      const err = error as { stderr?: string | Buffer; message: string }
      const message = typeof err.stderr === "string" && err.stderr ? err.stderr : err.message
      const first = message.split("\n").find(part => /error/i.test(part)) ?? message.split("\n").find(part => part.trim().length > 0) ?? ""
      return `${name}:${lineOfError(message)}: ${first.trim().slice(0, 160)}`
    }
  }
  if (TS_SCAN_RE.test(name)) {
    const jsx = /\.(?:tsx|jsx)$/i.test(name)
    // c16 (аудит c15, P2-9): сначала авторитетный парсер TypeScript.
    const syntax = tsSyntaxProblem(text, name, jsx)
    if (syntax) return `${syntax} (проверь правку)`
    // Фоллбэк без компилятора: наивный кавычечный сканер для .tsx/.jsx с
    // JSX-разметкой ОТКЛЮЧЁН (апострофы в тексте разметки не парсятся
    // регэкспом) — лучше пропустить замечание, чем позвать ложное.
    if (jsx && looksLikeJsx(text)) return undefined
    const problem = bracketScan(stripStringsAndComments(text))
    return problem ? `${name}: похоже на дисбаланс скобок — ${problem} (проверь правку)` : undefined
  }
  // ТЗ «Гибридный кодовый индекс»: .css одним postcss-проходом.
  if (CSS_CHECK_RE.test(name)) {
    const problem = cssSyntaxProblem(text, name)
    return problem ? `${problem} (проверь правку)` : undefined
  }
  // ТЗ «Гибридный кодовый индекс»: композитный .html — все <script>/<style>
  // с точными строками исходного файла + баланс RawText-тегов.
  if (HTML_CHECK_RE.test(name)) {
    const problems = htmlSyntaxProblems(text, name)
    return problems.length ? problems.join(" · ") : undefined
  }
  return undefined
}

/**
 * Заметка для ответа инструмента: строка «OK» или 3–5 строк диагностики.
 * Пустая строка — проверять было нечего (нет проверяемых файлов).
 */
export async function postPatchSyntaxNotes(dir: string, files: string[]): Promise<string> {
  const deadline = Date.now() + PACK_DEADLINE_MS
  const problems: string[] = []
  let checked = 0
  // Только знакомые форматы и не больше POST_PATCH_CHECK_MAX_FILES — правка
  // с большим числом файлов уже не «точечная», ей нужен нормальный прогон.
  const targets = files.filter(file => isCheckableSyntax(path.basename(file))).slice(0, POST_PATCH_CHECK_MAX_FILES)
  for (const file of targets) {
    if (Date.now() > deadline) break
    try {
      const problem = await checkFile(dir, file)
      checked++
      if (problem) problems.push(problem)
    } catch {
      /* проверка не должна ронять правку */
    }
  }
  if (!checked) return ""
  if (!problems.length) return `[микро-проверка синтаксиса: OK — ${checked} файл(ов) проверены сразу после правки; отдельную команду для проверки синтаксиса можно не запускать]`
  return `[микро-проверка синтаксиса сразу после правки — ${problems.length} проблем(а):\n${problems.slice(0, 5).map(problem => `  • ${problem}`).join("\n")}\nИсправь синтаксис следующей правкой]`
}
