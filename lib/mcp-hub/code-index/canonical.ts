/**
 * Канонические Value Objects кодового индекса (ТЗ-АРХ-1 §3.14, Столп 6).
 *
 * Единая точка нормализации путей и языков на границе индекса: каждый ключ
 * LRU-пула, каждое сравнение `file:`-рёбер и каждый lang-фильтр проходят
 * через этот модуль — расходящаяся ручная логика (A-10.1…A-10.4) физически
 * не может вернуться.
 *
 *  - `toCanonicalPath`: fs.realpathSync.native с fallback path.resolve —
 *    паритет на macOS (/var → /private/var), Linux (симлинки) и Windows.
 *  - `lower`: ключ case-insensitive сравнений ИМЁН файлов пула/кэша
 *    (Windows-регистр).
 *  - `fileEdgeKey`: ЕДИНЫЙ ключ file:-рёбер — регистр по свойству ФС цели
 *    (аудит тестов ARCH4: на Linux MyService.ts и myservice.ts — разные цели,
 *    на Windows/macOS — одна).
 *  - `normalizeLang`: js/jsx/mjs/cjs → javascript; ts/tsx/mts/cts →
 *    typescript; py/pyi → python; md/mdx → markdown; scss/less → css;
 *    htm/vue/svelte → html. Уже канонические значения проходят насквозь.
 */
import fs from "node:fs"
import path from "node:path"

/**
 * Канонизированный абсолютный путь. */
export interface CanonicalPath {
  /** Реальный (symlink-резолвленный) абсолютный путь. */
  readonly real: string
  /** real.toLowerCase() — ключ case-insensitive СРАВНЕНИЙ ИМЕН ФАЙЛОВ пула/кэша
   *  (Windows-регистр). Для file:-рёбер использовать fileEdgeKey — см. ниже. */
  readonly lower: string
  /** real относительно root (POSIX-разделители); без root — POSIX-вид real. */
  readonly posixRel: string
}

/** Канонический язык символа/фильтра (ТЗ §3.14). */
export type CanonicalLang = "javascript" | "typescript" | "python" | "css" | "html" | "markdown"

/** Расширения → канонический язык (полная матрица ТЗ §3.14). */
const LANG_BY_EXT: Readonly<Record<string, CanonicalLang>> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  pyi: "python",
  md: "markdown",
  mdx: "markdown",
  scss: "css",
  less: "css",
  css: "css",
  htm: "html",
  html: "html",
  ejs: "html",
  hbs: "html",
  vue: "html",
  svelte: "html",
}

/**
 * Нормализация языка: псевдонимы расширений и разговорные имена («js»,
 * «ts», «py») схлопываются в канонический набор. Уже каноническое значение
 * проходит насквозь; неизвестное → undefined (фильтр не применяется).
 */
export function normalizeLang(raw: string | undefined): CanonicalLang | undefined {
  if (!raw) return undefined
  const key = raw.trim().toLowerCase()
  if (!key) return undefined
  if (isCanonicalLangValue(key)) return key
  return LANG_BY_EXT[key]
}

function isCanonicalLangValue(key: string): key is CanonicalLang {
  return key === "javascript" || key === "typescript" || key === "python" || key === "css" || key === "html" || key === "markdown"
}

/**
 * Канонизация абсолютного пути: fs.realpathSync.native (нативные realpath,
 * быстрее и точнее на macOS/WSL), при недоступности — цепочка fallback'ов
 * вплоть до path.resolve. Никогда не бросает.
 */
export function toCanonicalPath(absPath: string, root?: string): CanonicalPath {
  let real = absPath
  try {
    real = fs.realpathSync.native(absPath)
  } catch {
    try {
      real = fs.realpathSync(absPath)
    } catch {
      real = path.resolve(absPath)
    }
  }
  const posixReal = real.split(path.sep).join("/")
  let posixRel = posixReal
  if (root) {
    const realRoot = (() => {
      try {
        return fs.realpathSync.native(root)
      } catch {
        return path.resolve(root)
      }
    })()
    posixRel = path.posix.relative(realRoot.split(path.sep).join("/"), posixReal)
  }
  return { real, lower: real.toLowerCase(), posixRel }
}

/**
 * Регистрозависимость файловой системы, содержащей каталог (аудит тестов
 * ARCH4 §2). Проба: stat каталога и его «зеркального по регистру» варианта —
 * один inode под другим регистром → ФС регистронезависима (Windows/macOS),
 * ENOENT или другой inode → регистрозависима (Linux). Результат кешируется
 * по каталогу (пробы статов не должны попадать в горячий путь).
 */
const fsCaseCache = new Map<string, boolean>()

function flipCaseLastSegment(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf(path.sep))
  const base = idx >= 0 ? p.slice(idx + 1) : p
  if (!/[a-z]/i.test(base)) return p
  const flipped = base.toLocaleLowerCase("en-US") === base
    ? base.toLocaleUpperCase("en-US")
    : base.toLocaleLowerCase("en-US")
  return idx >= 0 ? p.slice(0, idx + 1) + flipped : flipped
}

export function isFsCaseSensitive(dir: string): boolean {
  const cached = fsCaseCache.get(dir)
  if (cached !== undefined) return cached
  // Платформенное умолчание: Windows/macOS — insensitive, прочее — sensitive.
  let result = process.platform === "win32" || process.platform === "darwin" ? false : true
  try {
    const a = fs.statSync(dir)
    const probe = flipCaseLastSegment(dir)
    if (probe !== dir) {
      try {
        const b = fs.statSync(probe)
        result = !(a.ino === b.ino && a.dev === b.dev)
      } catch {
        result = true
      }
    }
  } catch {
    // Сам каталог недоступен — остаётся платформенное умолчание.
  }
  if (fsCaseCache.size > 1024) fsCaseCache.clear()
  fsCaseCache.set(dir, result)
  return result
}

/** Тело file:-ключа (без префикса) по правилу регистра ФС каталога-цели. */
export function fileEdgeKeyBody(absPath: string): string {
  return isFsCaseSensitive(path.dirname(absPath)) ? absPath : absPath.toLowerCase()
}

/**
 * ЕДИНЫЙ примитив ключа файлового ребра `file:<body>` (аудит тестов ARCH4 §2):
 * на регистрозависимой ФС (Linux) MyService.ts и myservice.ts — РАЗНЫЕ цели
 * (регистр сохраняется), на регистронезависимой (Windows/macOS) — одна цель
 * (ключ в нижнем регистре). Раньше ключ ВСЕГДА приводился к нижнему регистру —
 * на Linux это ошибочно склеивало разные файлы в графе.
 */
export function fileEdgeKey(absPath: string): string {
  return `file:${fileEdgeKeyBody(path.resolve(absPath))}`
}

/**
 * Канонический (realpath) ключ файлового ребра — тот же регистровый принцип,
 * что и у fileEdgeKey.
 */
export function canonicalFileEdgeKey(absPath: string): string {
  const real = toCanonicalPath(absPath).real
  return `file:${fileEdgeKeyBody(real)}`
}

/**
 * Все допустимые ключи файлового ребра для пути: resolve-вариант И
 * realpath-канонический. Рёбра пишутся парсерами через fileEdgeKey (resolve,
 * без realpath), поэтому строгое сравнение только по realpath теряло бы
 * совпадения на symlink-корнях (macOS /var, WSL). Дедуплицировано.
 */
export function canonicalFileEdgeKeys(absPath: string): string[] {
  const keys = new Set<string>([fileEdgeKey(absPath), canonicalFileEdgeKey(absPath)])
  return [...keys]
}
