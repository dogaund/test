/**
 * Резолвинг путей импортов Node.js/browser:
 *  - ESM: import ... from './mod.js', bare-спецификаторы, importmap;
 *  - CJS: require('./mod'), package.json "exports"/"imports"/"main"/"type";
 *  - tsconfig/jsconfig paths (#alias, compilerOptions.paths, baseUrl);
 *  - ТЗ-c18 v2 §4.1 (аудит c19, P1): JSONC через ts.parseConfigFileTextToJson
 *    (комментарии в tsconfig больше не молча ломают @/*), поддержка extends
 *    (глубина до 4), TS ESM-переписывание ./foo.js → ./foo.ts/.tsx/.mts и
 *    mtime-инвалидация кэшей tsconfig/package.json;
 *  - tz13-c20 (P0): кэш каталогов конфигов разделён по имени искомого файла
 *    (package.json ↔ tsconfig.json больше не подменяют друг друга), а
 *    mtime-валидация tsconfig охватывает ВСЮ цепочку extends (P2);
 *  - tz13-c20 (замечание вне рамок аудита): #imports из package.json —
 *    полная структура значений: строка, массив-фоллбэк, объект условий
 *    (node/import/require/default), цепочки "#a" → "#b"; цели резолвятся
 *    относительно КАТАЛОГА package.json (Node-семантика), точный ключ
 *    прежде паттернов; bare-цель фиксируется как внешний пакет;
 *  - перебор расширений .js/.mjs/.cjs/.ts/.tsx/.jsx/.json и /index.*;
 *  - встроенные модули (node:fs, fs, path...) → external_builtin без обращений к ФС.
 *
 * Все результаты кэшируются по (fromDir, spec); чтение package.json/tsconfig —
 * по каталогу с проверкой mtime (правка конфига подхватывается без перезапуска).
 */
import fs from "node:fs"
import path from "node:path"
import type * as TsType from "typescript"

export interface ResolveContext {
  projectRoot: string
  /** importmap из <script type="importmap"> HTML-файла (только для его модулей). */
  importmap?: Record<string, string> | null
}

export interface ResolveResult {
  kind: "builtin" | "file" | "external" | "unresolved"
  /** Абсолютный путь для kind=file. */
  absPath?: string
  /** Спецификатор для builtin/external. */
  spec?: string
}

const BUILTINS = new Set([
  "assert", "buffer", "child_process", "cluster", "console", "constants", "crypto",
  "dgram", "dns", "domain", "events", "fs", "http", "http2", "https", "inspector",
  "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring",
  "readline", "repl", "stream", "string_decoder", "timers", "tls", "tty", "url",
  "util", "v8", "vm", "worker_threads", "zlib", "test", "wasi", "diagnostics_channel",
])

/**
 * ТЗ-c18 v2 §4.1: порядок расширений для бесрасширенных путей — TS-файлы
 * ПЕРЕД JS (в TS-проекте `import './mod'` почти всегда указывает на mod.ts).
 */
const EXT_CANDIDATES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]

interface PackageJsonInfo {
  type?: string
  main?: string
  exports?: unknown
  /** Subpath imports ("#x"): строка | массив-фоллбэк | объект условий. */
  imports?: Record<string, unknown>
}

interface TsconfigInfo {
  paths: Array<[string, string[]]>
  baseUrl?: string
  /** Каталог файла, объявившего paths (для резолвинга без baseUrl). */
  pathsDir: string
}

/** Кэш с mtime-инвалидацией (ТЗ-c18 v2 §4.1: правка конфига подхватывается). */
interface MtimeEntry<T> {
  mtimeMs: number
  value: T
}

const packageJsonCache = new Map<string, MtimeEntry<PackageJsonInfo | null>>()
/** tsconfig-кэш хранит ВСЮ цепочку extends (tz13-c20, P2): валидность
 *  проверяется по mtime каждого файла цепочки, а не только дочернего конфига. */
const tsconfigCache = new Map<string, { chain: Array<[file: string, mtimeMs: number]>; info: TsconfigInfo | null }>()
/**
 * Отрицательный/положительный кэш уровня каталога (файл конфига найден/нет).
 * tz13-c20 (P0): ключ включает имя искомого конфига (names[0]) — раньше
 * nearestPackageJson и nearestTsconfig делили один Map с ключом только по
 * каталогу: первым вызванный cache'ировал свой файл, второй получал ЧУЖОЙ
 * (package.json вместо tsconfig.json) — paths/@/* молча отваливались.
 */
const configDirCache = new Map<string, string | null>()

function configDirKey(primaryName: string, dir: string): string {
  return `${primaryName}\0${dir}`
}

let tsModule: typeof TsType | undefined | false

/**
 * Ленивая загрузка компилятора TypeScript (как js-node-extractor.loadTypescript):
 * createRequire — НЕ виден вебпеку, 8-МБ компилятор не вшивается в чанк;
 * в скомпилированном CJS-воркере разрешается обычным require.
 */
function loadTypescript(): typeof TsType | undefined {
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

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return -1
  }
}

/**
 * JSONC-разбор: сперва ts.parseConfigFileTextToJson (комментарии, trailing
 * запятые — штатный парсер конфигов TS), при недоступности компилятора —
 * собственный срезатель комментариев (строки учитываются).
 */
function parseJsonc(file: string, text: string): Record<string, unknown> | null {
  const ts = loadTypescript()
  if (ts) {
    try {
      const parsed = ts.parseConfigFileTextToJson(file, text)
      if (parsed.error) return null
      return (parsed.config ?? null) as Record<string, unknown> | null
    } catch {
      return null
    }
  }
  return stripJsoncComments(text)
}

/** Фоллбэк-парсер JSONC без typescript: // и /\*\* comments, строки не трогаем. */
function stripJsoncComments(text: string): Record<string, unknown> | null {
  let out = ""
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * Результат резолва цели extends: найденный файл либо кандидаты, которых нет.
 * (относительный путь либо bare-пакет из node_modules, поиск вверх ≤ 6 уровней,
 * без полного резолвинга exports — только <pkg>/tsconfig.json и <pkg>.json)
 */
interface ExtendsResolution {
  file?: string
  /** Проверенные и отсутствующие кандидаты (tz13-c20, P2: фиксируются с
   *  mtime −1 — появление любого из них позже инвалидирует кэш цепочки). */
  missing: string[]
}

function resolveExtendsRef(fromDir: string, ext: string): ExtendsResolution {
  const missing: string[] = []
  if (ext.startsWith("./") || ext.startsWith("../") || path.isAbsolute(ext)) {
    const direct = path.resolve(fromDir, ext)
    if (fs.existsSync(direct)) return { file: direct, missing }
    missing.push(direct)
    if (fs.existsSync(`${direct}.json`)) return { file: `${direct}.json`, missing }
    missing.push(`${direct}.json`)
    return { missing }
  }
  let current = fromDir
  for (let hop = 0; hop < 6; hop++) {
    for (const candidate of [
      path.join(current, "node_modules", ext),
      path.join(current, "node_modules", ext, "tsconfig.json"),
      `${path.join(current, "node_modules", ext)}.json`,
    ]) {
      if (fs.existsSync(candidate)) return { file: candidate, missing }
      missing.push(candidate)
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return { missing }
}

/** Прочитанные файлы цепочки extends с их mtime (tz13-c20, P2). */
interface TsconfigChainRead {
  info: TsconfigInfo | null
  chain: Array<[file: string, mtimeMs: number]>
}

/**
 * Чтение tsconfig с цепочкой extends (ТЗ-c18 v2 §4.1: глубина до 4).
 * Приоритет — конфигу-наследнику: его paths/baseUrl перекрывают базовые;
 * baseUrl резолвится в АБСОЛЮТНЫЙ путь относительно файла, где объявлен.
 * tz13-c20 (P2): возвращает и файлы цепочки с mtime — кэш валидируется по
 * всей цепочке (правка базового конфига из extends тоже подхватывается).
 */
function readTsconfigChain(file: string): TsconfigChainRead {
  let paths: Array<[string, string[]]> | undefined
  let baseUrl: string | undefined
  let pathsDir: string | undefined
  let current: string | undefined = file
  const seen = new Set<string>()
  const chain: Array<[string, number]> = []
  for (let hop = 0; hop < 5 && current; hop++) {
    if (seen.has(current)) break
    seen.add(current)
    let text: string
    try {
      text = fs.readFileSync(current, "utf8")
    } catch {
      break
    }
    chain.push([current, mtimeOf(current)])
    const raw = parseJsonc(current, text)
    if (!raw) break
    const compiler = (raw.compilerOptions ?? {}) as {
      paths?: Record<string, string[]>
      baseUrl?: string
      extends?: unknown
    }
    // Наследник приоритетнее: незафиксированные поля берём из него.
    if (paths === undefined && compiler.paths && typeof compiler.paths === "object") {
      paths = Object.entries(compiler.paths).filter(([, v]) => Array.isArray(v)) as Array<[string, string[]]>
      pathsDir = path.dirname(current)
    }
    if (baseUrl === undefined && typeof compiler.baseUrl === "string" && compiler.baseUrl) {
      baseUrl = path.resolve(path.dirname(current), compiler.baseUrl)
    }
    const ext = typeof raw.extends === "string" ? raw.extends : undefined
    if (!ext) break
    const resolution = resolveExtendsRef(path.dirname(current), ext)
    if (resolution.file) {
      current = resolution.file
    } else {
      // Цель extends сейчас отсутствует: кандидаты фиксируются с mtime −1,
      // чтобы её ПОЯВЛЕНИЕ позже инвалидировало кэш цепочки.
      for (const miss of resolution.missing) chain.push([miss, -1])
      break
    }
  }
  const info: TsconfigInfo | null =
    paths === undefined && baseUrl === undefined ? null : { paths: paths ?? [], baseUrl, pathsDir: pathsDir ?? path.dirname(file) }
  return { info, chain }
}

/** Кэшированное чтение с mtime-проверкой (ТЗ-c18 v2 §4.1). */
function cachedRead<T>(cache: Map<string, MtimeEntry<T | null>>, file: string, read: () => T | null): T | null {
  const mtimeMs = mtimeOf(file)
  const cached = cache.get(file)
  if (cached && cached.mtimeMs === mtimeMs) return cached.value
  const value = read()
  cache.set(file, { mtimeMs, value })
  return value
}

/** Кэшированное чтение package.json с mtime-проверкой (ТЗ-c18 v2 §4.1). */
function cachedReadPackageJson(file: string): PackageJsonInfo | null {
  return cachedRead(packageJsonCache, file, () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as PackageJsonInfo
    } catch {
      return null
    }
  })
}

/**
 * Поиск ближайшего конфига вверх от каталога. Кэш уровня каталога устраняет
 * повторные existsSync в горячем пути (тысячи резолвов на индексацию).
 * c20 (фикс черновика c19): запись в кэше означает результат для ВСЕЙ
 * цепочки вверх (файл либо «нет нигде до корня»), а не для одного каталога —
 * раньше отрицательная запись «в этом каталоге конфига нет» обрывала поиск
 * на следующем вызове, и подкаталоги переставали видеть родительский
 * tsconfig (paths молча отваливались). Найденный файл дополнительно
 * проверяется по mtime в файловом кэше.
 */
function nearestConfigFile(dir: string, names: [string, ...string[]]): string | null {
  // tz13-c20 (P0): ключ кэша — (имя конфига, каталог): package.json и
  // tsconfig.json ведут НЕЗАВИСНЫЕ цепочки вверх, не перезаписывая друг друга.
  const keyOf = (d: string) => configDirKey(names[0], d)
  const visited: string[] = []
  let current = dir
  for (let hop = 0; hop < 24; hop++) {
    const cached = configDirCache.get(keyOf(current))
    if (cached !== undefined) {
      if (cached === null) {
        // Отрицательный кэш: конфига нет нигде вверх по дереву. Но в самом
        // запрошенном каталоге его могли создать после кэширования — одна
        // дешёвая проверка ловит типовой случай вложенного конфига.
        const direct = names.map(name => path.join(dir, name)).find(file => fs.existsSync(file))
        if (direct) {
          configDirCache.set(keyOf(dir), direct)
          return direct
        }
        return null
      }
      if (fs.existsSync(cached)) {
        // Результат достоверен и для всех пройденных ниже каталогов.
        for (const v of visited) configDirCache.set(keyOf(v), cached)
        return cached
      }
      // Файл удалили/переименовали — карта недостоверна, перестраиваем.
      configDirCache.clear()
    }
    visited.push(current)
    const found = names.map(name => path.join(current, name)).find(file => fs.existsSync(file))
    if (found) {
      for (const v of visited) configDirCache.set(keyOf(v), found)
      return found
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  // До корня не нашли ничего — «нет конфига» достоверно для всей цепочки.
  for (const v of visited) configDirCache.set(keyOf(v), null)
  return null
}

/**
 * Ближайший package.json от каталога: путь файла + разобранные поля.
 * Путь нужен резолверу #imports — цели резолвятся относительно КАТАЛОГА
 * package.json (Node-семантика), а не каталога импортирующего файла.
 */
function nearestPackageJson(dir: string): { file: string; info: PackageJsonInfo | null } | null {
  const file = nearestConfigFile(dir, ["package.json"])
  if (!file) return null
  return { file, info: cachedReadPackageJson(file) }
}

/** Активные условия объекта-цели #imports (Node-семантика; статический
 * анализатор видит import и require одновременно — оба условия активны). */
const PKG_IMPORT_CONDITIONS = new Set(["node", "import", "require", "node-addons", "default"])

/** Кандидат цели #imports: путь относительно package.json либо bare-спецификатор. */
interface ImportTargetCandidate {
  spec: string
  /** true — не файловый путь (внешний пакет либо "./"-опущенный относительный). */
  bare: boolean
}

/**
 * Развернуть значение цели #imports в линейный список кандидатов (tz13-c20,
 * замечание вне рамок аудита → фикс): строка | массив-фоллбэк | объект
 * условий {node|import|require|default|…}. Node-условия перебираются первым
 * проходом в порядке объявления, прочие (browser/types/custom) — вторым;
 * null в массиве (спец-значение «отключить альтернативу») пропускается;
 * вложенность структур ограничена тремя уровнями.
 */
function importTargetCandidates(value: unknown, suffix: string, out: ImportTargetCandidate[], depth: number): void {
  if (value == null || depth > 3) return
  if (typeof value === "string") {
    const spec = value.endsWith("*") ? value.slice(0, -1) + suffix : value
    out.push({
      spec,
      bare: !(spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith("#")),
    })
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) importTargetCandidates(item, suffix, out, depth + 1)
    return
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
    for (const [cond, v] of entries) {
      if (PKG_IMPORT_CONDITIONS.has(cond)) importTargetCandidates(v, suffix, out, depth + 1)
    }
    for (const [cond, v] of entries) {
      if (!PKG_IMPORT_CONDITIONS.has(cond)) importTargetCandidates(v, suffix, out, depth + 1)
    }
  }
}

/**
 * Резолвинг #спецификатора по imports-карте package.json. Точный ключ
 * прежде паттернов, среди паттернов — специфичнейший (длиннейший префикс).
 * Цепочки "#a" → "#b" идут по той же карте (защита от циклов — seen).
 * Возвращает undefined, если карта не дала ни одного резолва: вызывающий
 * продолжает по importmap/tsconfig как раньше.
 */
function resolveSubpathImport(pkgDir: string, imports: Record<string, unknown>, spec: string, seen: Set<string>, depth: number): ResolveResult | undefined {
  if (depth > 4 || seen.has(spec)) return undefined
  seen.add(spec)
  const entries = Object.entries(imports)
  let target: unknown
  let suffix = ""
  const exact = entries.find(([key]) => key === spec)
  if (exact) {
    target = exact[1]
  } else {
    let best: [string, unknown] | undefined
    for (const entry of entries) {
      if (entry[0].endsWith("/*") && spec.startsWith(entry[0].slice(0, -1))) {
        if (!best || entry[0].length > best[0].length) best = entry
      }
    }
    if (!best) return undefined
    target = best[1]
    suffix = spec.slice(best[0].length - 1)
  }
  const candidates: ImportTargetCandidate[] = []
  importTargetCandidates(target, suffix, candidates, 0)
  for (const cand of candidates) {
    if (!cand.spec) continue
    // Цель — другой #импорт той же карты (Node допускает цепочки).
    if (cand.spec.startsWith("#")) {
      const chained = resolveSubpathImport(pkgDir, imports, cand.spec, seen, depth + 1)
      if (chained) return chained
      continue
    }
    const base = path.resolve(pkgDir, cand.spec)
    // TS ESM-конвенция: './impl.js' указывает на исходник impl.ts (как для
    // относительных путей — ранее ветка #imports это не применяла).
    const rewritten = tryTsEsmRewrite(base)
    if (rewritten) return { kind: "file", absPath: rewritten }
    const resolved = tryFile(base)
    if (resolved) return { kind: "file", absPath: resolved }
    // bare-спецификатор: node_modules не читаем (ФС-протекция) — фиксируем
    // перенаправление на внешний пакет терминально (Node-семантика: первая
    // «резолвящаяся» альтернатива останавливает перебор).
    if (cand.bare) return { kind: "external", spec: cand.spec }
  }
  return undefined
}

/** tsconfig/jsconfig paths от каталога (кэш + mtime ВСЕЙ цепочки extends). */
function nearestTsconfig(dir: string): TsconfigInfo | null {
  const file = nearestConfigFile(dir, ["tsconfig.json", "jsconfig.json"])
  if (!file) return null
  const cached = tsconfigCache.get(file)
  if (cached) {
    // tz13-c20 (P2): свежесть проверяется по каждому файлу цепочки extends —
    // раньше проверялся только дочерний tsconfig.json, и правка базового
    // конфига молча отдавала устаревшие paths (до перезапуска хаба).
    let fresh = true
    for (const [chainFile, mtimeMs] of cached.chain) {
      if (mtimeOf(chainFile) !== mtimeMs) {
        fresh = false
        break
      }
    }
    if (fresh) return cached.info
  }
  const { info, chain } = readTsconfigChain(file)
  tsconfigCache.set(file, { chain, info })
  return info
}

function tryFile(base: string): string | undefined {
  for (const ext of EXT_CANDIDATES) {
    const candidate = base + ext
    try {
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return candidate
    } catch { /* нет файла — следующий кандидат */ }
  }
  for (const ext of EXT_CANDIDATES.slice(1)) {
    const candidate = path.join(base, "index" + ext)
    try {
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return candidate
    } catch { /* нет index — следующий кандидат */ }
  }
  return undefined
}

/**
 * ТЗ-c18 v2 §4.1: TypeScript ESM-переписывание — `./foo.js` резолвится в
 * foo.ts/.tsx/.mts ПЕРЕД literal foo.js (в TS-проектах исходник .ts, а
 * спецификатор импорта по конвенции ES-модулей обязан быть .js).
 */
function tryTsEsmRewrite(base: string): string | undefined {
  const match = /^(.*)(\.[cm]?js)$/i.exec(base)
  if (!match) return undefined
  const stem = match[1]
  const jsExt = match[2].toLowerCase()
  const candidates = jsExt === ".js" ? [".ts", ".tsx", ".mts"] : jsExt === ".mjs" ? [".mts"] : [".cts"]
  for (const ext of candidates) {
    try {
      if (fs.statSync(stem + ext).isFile()) return stem + ext
    } catch { /* следующий кандидат */ }
  }
  return undefined
}

/** Резолвинг одного спецификатора импорта из файла fromFile. */
export function resolveImport(fromFile: string, spec: string, ctx: ResolveContext): ResolveResult {
  if (!spec) return { kind: "unresolved" }
  // Встроенные модули Node.js.
  const bareSpec = spec.startsWith("node:") ? spec.slice(5) : spec
  if (spec.startsWith("node:") || BUILTINS.has(bareSpec)) {
    return { kind: "builtin", spec }
  }
  const fromDir = path.dirname(fromFile)

  // Относительные и абсолютные пути.
  if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") || /^[A-Za-z]:[\\/]/.test(spec)) {
    const base = path.resolve(fromDir, spec)
    // TS ESM-переписывание ДО literal .js (ТЗ-c18 v2 §4.1).
    const rewritten = tryTsEsmRewrite(base)
    if (rewritten) return { kind: "file", absPath: rewritten }
    const resolved = tryFile(base)
    return resolved ? { kind: "file", absPath: resolved } : { kind: "unresolved", spec }
  }

  // #imports из package.json (private imports): строка, массив-фоллбэк,
  // объект условий и цепочки "#a" → "#b" (tz13-c20, вне рамок аудита → фикс;
  // раньше нестроковые цели молча пропускались, а базой был каталог файла).
  if (spec.startsWith("#")) {
    const pkg = nearestPackageJson(fromDir)
    const imports = pkg?.info?.imports
    if (imports && typeof imports === "object") {
      const resolved = resolveSubpathImport(path.dirname(pkg.file), imports, spec, new Set<string>(), 0)
      if (resolved) return resolved
    }
  }

  // importmap из HTML (bare-спецификаторы браузерных модулей).
  if (ctx.importmap) {
    const mapped = ctx.importmap[spec]
    if (typeof mapped === "string") {
      if (mapped.startsWith("./") || mapped.startsWith("../") || mapped.startsWith("/")) {
        const base = path.resolve(path.dirname(fromFile), mapped)
        const resolved = tryFile(base)
        if (resolved) return { kind: "file", absPath: resolved }
      }
      return { kind: "external", spec: mapped }
    }
    for (const [pattern, target] of Object.entries(ctx.importmap)) {
      if (pattern.endsWith("/*") && spec.startsWith(pattern.slice(0, -1)) && typeof target === "string") {
        const mapped = target.replace(/\*$/, spec.slice(pattern.length - 1))
        const base = path.resolve(path.dirname(fromFile), mapped)
        const resolved = tryFile(base)
        if (resolved) return { kind: "file", absPath: resolved }
        return { kind: "external", spec: mapped }
      }
    }
  }

  // tsconfig/jsconfig paths (extends + baseUrl уже развёрнуты в цепочке).
  const tsconfig = nearestTsconfig(fromDir)
  if (tsconfig?.paths?.length) {
    // ТЗ §4.1: паттерны по убыванию длины префикса (специфичнее — раньше).
    const ordered = [...tsconfig.paths].sort((a, b) => b[0].length - a[0].length)
    const baseUrlDir = tsconfig.baseUrl ?? tsconfig.pathsDir
    for (const [pattern, replacements] of ordered) {
      if (pattern === spec || (pattern.endsWith("/*") && spec.startsWith(pattern.slice(0, -1)))) {
        const suffix = pattern.endsWith("*") ? spec.slice(pattern.length - 1) : ""
        for (const replacement of replacements ?? []) {
          const joined = replacement.endsWith("*") ? replacement.replace(/\*$/, suffix) : replacement
          const base = path.resolve(baseUrlDir, joined)
          const resolved = tryFile(base)
          if (resolved) return { kind: "file", absPath: resolved }
        }
      }
    }
  }

  // bare-спецификатор: node_modules не резолвим во внешние пакеты (ФС-протекция),
  // но main-поле локального пакета из projectRoot использовать можно.
  return { kind: "external", spec }
}

/** Очистка кэшей резолвера (после правки package.json/tsconfig). */
export function clearResolverCaches(): void {
  packageJsonCache.clear()
  tsconfigCache.clear()
  configDirCache.clear()
}
