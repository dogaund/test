/**
 * ARCH7 §2.6 (этап 7.2): правила доступа проекта `deny / ask / allow` и
 * неотключаемый жёсткий запрет — чистые функции, общие для стадий `access`
 * и `confirm` конвейера всех трёх водителей (чат, воркер, внешний клиент).
 *
 * Порядок по образцу Claude Code: deny → ask → allow. Запрет монотонен —
 * ни режим, ни хук, ни разрешение его не снимают. Синтаксис правила:
 * `tool` (голое имя: инструмент не попадает в схемы хода) или
 * `tool(шаблон)` (рантайм-проверка подходящих вызовов), например
 * `bash(git push *)`, `fs__write_file(.env)`, `fs__*`.
 *
 *  - имя инструмента сравнивается с полным именем вызова и с его голой частью
 *    после `__`; `bash` означает любой консольный инструмент;
 *  - шаблон консольного инструмента сравнивается с КАЖДОЙ подкомандой
 *    (`&&`, `||`, `;`, `|`, перевод строки, `$(…)`, обратные кавычки);
 *    `git push *` совпадает и с `git push`; неразбираемая команда при наличии
 *    консольных правил требует подтверждения;
 *  - шаблон файлового инструмента сравнивается с путями аргументов: как
 *    есть, относительно проекта и (для шаблона без `/`) с именем файла;
 *    `*` не пересекает `/`, `**` — пересекает;
 *  - прочие инструменты — с JSON аргументов.
 */
import os from "node:os"
import path from "node:path"
import { classifyWriteCall } from "../delegate/file-edits"

export interface PermissionRules {
  readonly deny?: readonly string[]
  readonly ask?: readonly string[]
  readonly allow?: readonly string[]
}

export interface ParsedRule { readonly raw: string; readonly tool: string; readonly pattern: string | null }

export type PermissionDecision = { readonly kind: "deny" | "ask" | "allow"; readonly rule: string } | null

export interface PermissionCall { readonly name: string; readonly arguments?: Record<string, unknown> }

export interface PermissionContext {
  /** Каталог проекта: база относительных путей и граница «за пределами проекта». */
  readonly projectDir?: string
  /** Домашний каталог (по умолчанию os.homedir()). */
  readonly home?: string
}

const RULE_RE = /^([A-Za-z0-9_*.\-]+)(?:\(([\s\S]*)\))?$/
const SHELL_TOOL_RE = /^(?:run_command|bash|exec_command|execute_command|shell|shell_command|run_shell_command|run_terminal_cmd)$/i
const PATH_KEYS = ["path", "paths", "file", "file_path", "filePath", "filepath", "source", "destination", "target", "directory", "dir"] as const

export function parseRule(raw: string): ParsedRule {
  const text = raw.trim()
  const match = RULE_RE.exec(text)
  if (!match) throw new Error(`Правило доступа «${raw}»: ожидается tool или tool(шаблон)`)
  const pattern = match[2] === undefined ? null : match[2].trim()
  if (pattern === "") throw new Error(`Правило доступа «${raw}»: пустой шаблон — уберите скобки, чтобы правило действовало на весь инструмент`)
  return Object.freeze({ raw: text, tool: match[1]!, pattern })
}

/** Проверка правил из настроек проекта: бросает Error с понятным текстом. */
export function validatePermissionRules(raw: unknown): PermissionRules | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("permissions: ожидается объект { deny, ask, allow }")
  const out: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "deny" && key !== "ask" && key !== "allow") throw new Error(`permissions: неизвестный раздел «${key}» (допустимы deny, ask, allow)`)
    if (!Array.isArray(value) || !value.every(item => typeof item === "string")) throw new Error(`permissions.${key}: ожидается массив строк`)
    for (const item of value) parseRule(item)
    out[key] = value.map(item => item.trim()).filter(Boolean)
  }
  return out
}

export const toolParts = (name: string): { server: string; tool: string } => {
  const at = name.lastIndexOf("__")
  return at <= 0 ? { server: "", tool: name } : { server: name.slice(0, at), tool: name.slice(at + 2) }
}

export const isShellTool = (name: string): boolean => SHELL_TOOL_RE.test(toolParts(name).tool)

function globToRegExp(glob: string, crossSlash: boolean): RegExp {
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === "*") {
      if (glob[i + 1] === "*") { out += "[\\s\\S]*"; i++ }
      else out += crossSlash ? "[\\s\\S]*" : "[^/]*"
    } else if (ch === "?") out += crossSlash ? "[\\s\\S]" : "[^/]"
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${out}$`)
}

function toolMatches(rule: ParsedRule, name: string): boolean {
  if (rule.tool === "bash") return isShellTool(name)
  const re = globToRegExp(rule.tool, true)
  return re.test(name) || re.test(toolParts(name).tool)
}

/* ---------------- разбор консольной команды ---------------- */

/**
 * Подкоманды составной команды. null — команда не разбирается (незакрытая
 * кавычка или скобка): вызывающий обязан запросить подтверждение.
 */
export function splitShellCommand(command: string): string[] | null {
  const out: string[] = []
  const nested: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) { current += ch + command[++i]; continue }
      if (ch === quote) quote = null
      if (quote === '"' && ch === "$" && command[i + 1] === "(") {
        const end = matchParen(command, i + 1)
        if (end < 0) return null
        nested.push(command.slice(i + 2, end))
        current += command.slice(i, end + 1)
        i = end
        continue
      }
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === "\\" && i + 1 < command.length) { current += ch + command[++i]; continue }
    if (ch === "$" && command[i + 1] === "(") {
      const end = matchParen(command, i + 1)
      if (end < 0) return null
      nested.push(command.slice(i + 2, end))
      current += command.slice(i, end + 1)
      i = end
      continue
    }
    if (ch === "`") {
      const end = command.indexOf("`", i + 1)
      if (end < 0) return null
      nested.push(command.slice(i + 1, end))
      current += command.slice(i, end + 1)
      i = end
      continue
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      // `&&`, `||`, `|`, `;`, перевод строки; одиночный `&` (фон) — тоже граница.
      if ((ch === "&" || ch === "|") && command[i + 1] === ch) i++
      if (current.trim()) out.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  if (quote) return null
  if (current.trim()) out.push(current.trim())
  for (const inner of nested) {
    const parts = splitShellCommand(inner)
    if (!parts) return null
    out.push(...parts)
  }
  return out
}

function matchParen(text: string, open: number): number {
  let depth = 0
  let quote: "'" | '"' | null = null
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!
    if (quote) { if (ch === quote) quote = null; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === "(") depth++
    else if (ch === ")" && --depth === 0) return i
  }
  return -1
}

/** Слова подкоманды (кавычки сняты); переменные окружения не раскрываются. */
function shellWords(subcommand: string): string[] {
  const words: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let has = false
  for (let i = 0; i < subcommand.length; i++) {
    const ch = subcommand[i]!
    if (quote) { if (ch === quote) quote = null; else current += ch; continue }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue }
    if (ch === "\\" && i + 1 < subcommand.length) { current += subcommand[++i]; has = true; continue }
    if (/\s/.test(ch)) { if (has || current) words.push(current); current = ""; has = false; continue }
    current += ch
    has = true
  }
  if (has || current) words.push(current)
  return words
}

function commandOf(call: PermissionCall): string {
  const args = call.arguments ?? {}
  for (const key of ["command", "cmd", "script"]) if (typeof args[key] === "string") return args[key] as string
  return ""
}

/* ---------------- пути аргументов ---------------- */

function pathArgs(call: PermissionCall): string[] {
  const args = call.arguments ?? {}
  const out = new Set<string>(classifyWriteCall(call.name, args)?.paths ?? [])
  for (const key of PATH_KEYS) {
    const value = args[key]
    for (const item of Array.isArray(value) ? value : [value]) if (typeof item === "string" && item.trim()) out.add(item.trim())
  }
  return [...out]
}

function pathMatches(pattern: string, raw: string, ctx: PermissionContext): boolean {
  const re = globToRegExp(pattern, false)
  const abs = ctx.projectDir ? path.resolve(ctx.projectDir, raw) : path.resolve(raw)
  const rel = ctx.projectDir ? path.relative(ctx.projectDir, abs).split(path.sep).join("/") : raw
  const candidates = [raw, abs.split(path.sep).join("/"), rel, rel.replace(/^\.\//, "")]
  if (!pattern.includes("/")) candidates.push(path.basename(abs))
  return candidates.some(candidate => re.test(candidate))
}

function shellPatternMatches(pattern: string, subcommand: string): boolean {
  // `git push *` совпадает и с самим `git push`: хвост « *» — необязательные аргументы.
  const normalized = subcommand.replace(/\s+/g, " ").trim()
  if (/ \*$/.test(pattern) && globToRegExp(pattern.slice(0, -2), true).test(normalized)) return true
  return globToRegExp(pattern, true).test(normalized)
}

/* ---------------- решение по правилам ---------------- */

function parsedRules(list: readonly string[] | undefined): ParsedRule[] {
  const out: ParsedRule[] = []
  for (const raw of list ?? []) { try { out.push(parseRule(raw)) } catch { /* невалидное правило отсекает validatePermissionRules при сохранении */ } }
  return out
}

/** Субъекты вызова, с которыми сравнивается шаблон: подкоманды, пути или JSON аргументов; null — команда не разбирается. */
function subjectsOf(call: PermissionCall): { kind: "shell" | "path" | "args"; values: string[] } | null {
  if (isShellTool(call.name)) {
    const parts = splitShellCommand(commandOf(call))
    return parts ? { kind: "shell", values: parts } : null
  }
  const paths = pathArgs(call)
  if (paths.length) return { kind: "path", values: paths }
  return { kind: "args", values: [JSON.stringify(call.arguments ?? {})] }
}

/** Какие субъекты вызова покрывает правило (true по индексу); "unparsed" — консольная команда не разбирается. */
function ruleHits(rule: ParsedRule, call: PermissionCall, subjects: ReturnType<typeof subjectsOf>, ctx: PermissionContext): boolean[] | "unparsed" {
  if (!toolMatches(rule, call.name)) return []
  if (rule.pattern === null || rule.pattern === "*") return subjects ? subjects.values.map(() => true) : [true]
  if (!subjects) return "unparsed"
  const pattern = rule.pattern
  return subjects.values.map(value =>
    subjects.kind === "shell" ? shellPatternMatches(pattern, value) : subjects.kind === "path" ? pathMatches(pattern, value, ctx) : globToRegExp(pattern, true).test(value))
}

/**
 * Решение по правилам проекта для одного вызова: deny → ask → allow.
 * Запрет и подтверждение — если правило задевает хотя бы одну подкоманду/путь;
 * разрешение — только если КАЖДУЮ подкоманду/путь покрывает какое-то правило allow.
 */
export function evaluatePermission(rules: PermissionRules | undefined, call: PermissionCall, ctx: PermissionContext = {}): PermissionDecision {
  if (!rules) return null
  const deny = parsedRules(rules.deny), ask = parsedRules(rules.ask), allow = parsedRules(rules.allow)
  const subjects = subjectsOf(call)
  let unparsed: string | null = null
  for (const rule of deny) {
    const hits = ruleHits(rule, call, subjects, ctx)
    if (hits === "unparsed") { unparsed ??= rule.raw; continue }
    if (hits.some(Boolean)) return { kind: "deny", rule: rule.raw }
  }
  for (const rule of ask) {
    const hits = ruleHits(rule, call, subjects, ctx)
    if (hits === "unparsed") { unparsed ??= rule.raw; continue }
    if (hits.some(Boolean)) return { kind: "ask", rule: rule.raw }
  }
  for (const rule of allow) if (unparsed === null && ruleHits(rule, call, subjects, ctx) === "unparsed") unparsed = rule.raw
  if (unparsed !== null) return { kind: "ask", rule: `${unparsed} (команда не разбирается)` }
  const count = subjects ? subjects.values.length : 1
  const covered = new Array<boolean>(count).fill(false)
  let first: string | null = null
  for (const rule of allow) {
    const hits = ruleHits(rule, call, subjects, ctx)
    if (hits === "unparsed" || !hits.some(Boolean)) continue
    first ??= rule.raw
    hits.forEach((hit, index) => { if (hit) covered[index] = true })
  }
  return first !== null && covered.every(Boolean) ? { kind: "allow", rule: first } : null
}

/** Решение по нескольким вызовам (обёртки batch_call/call_tool): deny > ask > allow (allow — только если разрешены все). */
export function evaluatePermissionAll(rules: PermissionRules | undefined, calls: readonly PermissionCall[], ctx: PermissionContext = {}): PermissionDecision {
  if (!rules || !calls.length) return null
  const decisions = calls.map(call => evaluatePermission(rules, call, ctx))
  return decisions.find(d => d?.kind === "deny") ?? decisions.find(d => d?.kind === "ask") ?? (decisions.every(d => d?.kind === "allow") ? decisions[0]! : null)
}

/** Инструменты, запрещённые голым именем: не попадают в схемы хода (ToolCatalog). */
export function bareDeniedTools(rules: PermissionRules | undefined): ParsedRule[] {
  return parsedRules(rules?.deny).filter(rule => rule.pattern === null)
}

export function schemaDeniedByRules(rules: PermissionRules | undefined, toolName: string): boolean {
  return bareDeniedTools(rules).some(rule => toolMatches(rule, toolName))
}

/* ---------------- жёсткий запрет ---------------- */

const DANGEROUS_RM_FLAG = /^-(?:[a-zA-Z]*[rRf][a-zA-Z]*)$|^--(?:recursive|force)$/

/**
 * Неотключаемый жёсткий запрет (не настраивается пользователем): удаление и
 * запись в корень диска, домашний каталог и служебную папку `.git`,
 * рекурсивное удаление за пределами проекта, разметка и затирание устройств.
 */
export function hardDenyReason(call: PermissionCall, ctx: PermissionContext = {}): string | null {
  const home = path.resolve(ctx.home ?? os.homedir())
  const critical = (abs: string): string | null => {
    const resolved = path.resolve(abs)
    if (resolved === path.parse(resolved).root) return "корень диска"
    if (resolved === home) return "домашний каталог"
    if (resolved.split(path.sep).includes(".git")) return "служебная папка .git"
    return null
  }
  if (isShellTool(call.name)) {
    const command = commandOf(call)
    const parts = splitShellCommand(command)
    if (!parts) return /\brm\s+-[a-zA-Z]*[rRf][a-zA-Z]*\s+(?:\/|~|\$HOME)(?:\s|\/?\*?$)/.test(command) ? "рекурсивное удаление корня или домашнего каталога" : null
    const cwdArg = call.arguments?.cwd
    const base = typeof cwdArg === "string" && cwdArg ? path.resolve(ctx.projectDir ?? ".", cwdArg) : ctx.projectDir
    for (const part of parts) {
      const words = shellWords(part)
      while (words[0] === "sudo" || words[0] === "command" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")) words.shift()
      const cmd = words[0] ?? ""
      if (/^mkfs(?:\.|$)/.test(cmd)) return `разметка устройства (${cmd})`
      if (cmd === "dd" && words.some(word => /^of=\/dev\//.test(word))) return "запись на устройство (dd of=/dev/…)"
      const recursive = words.slice(1).some(word => DANGEROUS_RM_FLAG.test(word) && /[rR]|recursive/.test(word))
      if (cmd === "rm" || ((cmd === "chmod" || cmd === "chown") && recursive)) {
        if (cmd === "rm" && !words.slice(1).some(word => DANGEROUS_RM_FLAG.test(word))) continue
        for (const target of words.slice(1).filter(word => !word.startsWith("-"))) {
          if (cmd !== "rm" && !target.includes("/") && !target.startsWith("~") && !target.startsWith("$")) continue
          const expanded = target.replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home).replace(/\/\*$/, "")
          if (expanded === "*" || expanded === "") continue
          const abs = base ? path.resolve(base, expanded) : path.resolve(expanded)
          const reason = critical(abs)
          if (reason) return `${cmd} над: ${reason}`
          if (cmd === "rm" && ctx.projectDir && recursive) {
            const rel = path.relative(path.resolve(ctx.projectDir), abs)
            if (rel.startsWith("..") || path.isAbsolute(rel)) return "рекурсивное удаление за пределами проекта"
          }
        }
      }
    }
    return null
  }
  const writes = classifyWriteCall(call.name, call.arguments ?? {})?.paths ?? []
  for (const target of writes) {
    const abs = ctx.projectDir ? path.resolve(ctx.projectDir, target) : path.resolve(target)
    const reason = critical(abs)
    if (reason) return `запись в: ${reason}`
  }
  return null
}

export function hardDenyMessage(reason: string): string {
  return `Жёсткий запрет хаба: ${reason}. Это ограничение не настраивается и действует при любом режиме и профиле доступа.`
}

export function ruleDenyMessage(rule: string): string {
  return `Запрещено правилом проекта «${rule}» (deny). Запрет не снимается режимом, хуком или разрешением.`
}

export function ruleDontAskMessage(rule: string): string {
  return `Нужно подтверждение по правилу проекта «${rule}» (ask), но у этого потребителя подтверждения выключены (режим dontAsk) — вызов отклонён. Выполните задачу без этого действия или попросите пользователя выполнить его вручную.`
}
