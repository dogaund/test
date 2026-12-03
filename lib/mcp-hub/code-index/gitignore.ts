/**
 * Мини-парсер .gitignore (ТЗ-c18 v2, этап C) — ~120 строк, 0 внешних зависимостей.
 *
 * Поддержка: комментарии (#), отрицания (!path), каталоги (dir/), корневая
 * привязка (/path), джокеры * / ** / ?, символьные классы [a-z]/[!a-z],
 * экранирование (\!, \#), вложенные .gitignore (правила действуют от каталога
 * файла вниз). Инвариант ZIP-обновлений: pnpm install не нужен.
 *
 * Сознательное ограничение: git спускается в игнорируемый каталог, если
 * отрицание внутри может вернуть файл; мы не спускаем — для обхода индексатора
 * это консервативно (пропуск лишнего вместо индексации лишнего).
 */
import fs from "node:fs"
import path from "node:path"

interface GitRule {
  negative: boolean
  dirOnly: boolean
  re: RegExp
}

/** Один сегмент паттерна (без '/') → фрагмент regex. */
function segToRegex(seg: string): string {
  let out = ""
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]
    if (ch === "\\" && i + 1 < seg.length) { out += seg[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); continue }
    if (ch === "*") { out += "[^/]*"; continue }
    if (ch === "?") { out += "[^/]"; continue }
    if (ch === "[") {
      const end = seg.indexOf("]", i + 1)
      if (end > i + 1) {
        let cls = seg.slice(i + 1, end)
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`
        out += `[${cls}]`
        i = end
        continue
      }
      out += "\\["
      continue
    }
    out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  }
  return out
}

/** Сборка исходника regex (без якорей) из сегментов паттерна с семантикой **. */
function buildRegexSource(parts: string[]): string {
  let regex = ""
  let skipSlash = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === "**") {
      if (i === 0 && i < parts.length - 1) { regex += "(?:[^/]+/)*"; skipSlash = true }
      else if (i === parts.length - 1) { if (regex) regex += "/"; regex += ".*"; skipSlash = false }
      else { regex += "(?:/[^/]+)*"; skipSlash = true }
      continue
    }
    if (regex && !skipSlash) regex += "/"
    regex += segToRegex(part)
    skipSlash = false
  }
  return regex
}

/** Разбор одной строки .gitignore в правило (null — пустая строка/комментарий).
 * ТЗ-АРХ-1 §3.15.5 (B-09): компиляция каждого паттерна обёрнута в try/catch —
 * битая строка (например, символьный класс «[z-a]») пропускается с
 * предупреждением, а не роняет индексацию всего проекта. */
function parseRule(line: string, onPatternError?: (line: string, error: unknown) => void): GitRule | null {
  const raw = line.replace(/(?<!\\)\s+$/, "")
  if (!raw || raw.startsWith("#")) return null
  let body = raw
  let negative = false
  if (body.startsWith("!")) { negative = true; body = body.slice(1) }
  else if (body.startsWith("\\!") || body.startsWith("\\#")) body = body.slice(1)
  let dirOnly = false
  if (body.endsWith("/") && !body.endsWith("\\/")) { dirOnly = true; body = body.slice(0, -1) }
  if (!body) return null
  const anchored = body.startsWith("/") || body.slice(0, -1).includes("/")
  const clean = body.replace(/^\/+/, "")
  const parts = clean.split("/")
  const source = buildRegexSource(parts)
  let re: RegExp
  try {
    re = anchored ? new RegExp(`^${source}$`) : new RegExp(`^(?:.*/)?${source}$`)
  } catch (error) {
    onPatternError?.(raw, error)
    return null
  }
  return { negative, dirOnly, re }
}

/** Разбор файла .gitignore; правила привязаны к каталогу base. */
export function parseGitignoreFile(file: string, onPatternError?: (line: string, error: unknown) => void): GitRule[] {
  let text: string
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 256 * 1024) return []
    text = fs.readFileSync(file, "utf8")
  } catch {
    return []
  }
  const rules: GitRule[] = []
  for (const line of text.split(/\r?\n/)) {
    const rule = parseRule(line, onPatternError)
    if (rule) rules.push(rule)
  }
  return rules
}

/** Соответствует ли правило пути rel (posix, относительно каталога .gitignore).
 * ТЗ-АРХ-1 §3.15.5 (фикс B-09): dirOnly-правило («build/») строго закрывает
 * только каталоги. Файл src/build не совпадает с «build/» напрямую — правило
 * прячет его лишь через совпавший РОДИТЕЛЬСКИЙ каталог (git-семантика:
 * игнорируемый каталог тянет за собой всё содержимое). */
function ruleMatches(rule: GitRule, rel: string, isDir: boolean): boolean {
  // Прямое совпадение: правило без «/» на конце действует и на файлы, и на
  // каталоги; dirOnly — только на каталоги.
  if (isDir || !rule.dirOnly) {
    if (rule.re.test(rel)) return true
  }
  // Родительский каталог: игнорируемый каталог прячет всё внутри.
  const parts = rel.split("/")
  for (let i = 1; i < parts.length; i++) {
    if (rule.re.test(parts.slice(0, i).join("/"))) return true
  }
  return false
}

/**
 * Стек .gitignore для обхода дерева: pushDir при входе в каталог (подхватывает
 * его .gitignore), popDir при выходе; вердикт — последнее совпавшее правило
 * (git-семантика: отрицания возвращают файл, вложенные файлы перекрывают
 * корневые).
 */
export class GitignoreStack {
  private levels: Array<{ base: string; rules: GitRule[] }> = []

  /** Читает base/.gitignore (если есть) и добавляет уровень. */
  pushDir(base: string, onPatternError?: (line: string, error: unknown) => void): void {
    this.levels.push({ base, rules: parseGitignoreFile(path.join(base, ".gitignore"), onPatternError) })
  }

  popDir(): void {
    this.levels.pop()
  }

  /** Игнорируется ли путь с учётом всех уровней стека. */
  ignored(absPath: string, isDir: boolean): boolean {
    let verdict = false
    for (const level of this.levels) {
      const rel = path.relative(level.base, absPath).split(path.sep).join("/")
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue
      for (const rule of level.rules) {
        if (ruleMatches(rule, rel, isDir)) verdict = !rule.negative
      }
    }
    return verdict
  }
}
