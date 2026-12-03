/**
 * ARCH7 §3.4 п.1 (этап 7.6): дайджест снимков страниц браузера.
 *
 * Снимок доступности страницы (chrome-devtools take_snapshot, playwright
 * browser_snapshot) — самый крупный одиночный расход: Hacker News даёт ~18K
 * токенов, Wikipedia ~205K. Стадия ingest для класса `snapshot` отдаёт
 * оглавление: заголовки и ориентиры страницы, интерактивные элементы с их
 * ref/uid (по ним модель кликает и вводит текст), не больше 1,5K токенов.
 * Полный снимок уходит в архив, фрагмент дочитывается через
 * recall {id, pattern} (поиск подстроки с исходными номерами строк).
 *
 * Чистая функция: одинаковый снимок даёт побайтно одинаковое оглавление.
 */
import { estimateTextTokens } from "./agent/token-estimate"

/** Бюджет оглавления, токены (§3.4). */
const SNAPSHOT_DIGEST_TOKENS = 1_500

/** Инструменты снимка страницы (полное имя или голое). */
export function isPageSnapshotTool(name: string): boolean {
  return /(?:^|__)(?:take_snapshot|browser_snapshot)$/.test(name)
}

/** Роли, которые несут структуру страницы (заголовки и ориентиры). */
const STRUCTURE_ROLES = new Set(["heading", "banner", "navigation", "main", "contentinfo", "complementary", "region", "form", "search", "dialog", "alertdialog", "alert", "rootwebarea", "document", "table", "list", "tablist", "menu", "menubar", "toolbar"])
/** Интерактивные роли: модель действует по их ref/uid. */
const INTERACTIVE_ROLES = new Set(["button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem", "textarea", "input", "select"])

const ENTRY_RE = /^(?:-\s*)?(?:uid=(\S+)\s+)?([A-Za-z][\w-]*)\b(.*)$/
const NAME_RE = /"((?:[^"\\]|\\.)*)"/
const REF_RE = /\[ref=([^\]\s]+)\]/
const LEVEL_RE = /(?:\[level=(\d)\]|level="?(\d)"?)/

/** Строка оглавления или null, если строка снимка не несёт структуры/действия. */
function digestLine(raw: string): { text: string; interactive: boolean } | null {
  const indent = Math.min(6, Math.floor((raw.length - raw.trimStart().length) / 2))
  const line = raw.trim()
  const match = ENTRY_RE.exec(line)
  if (!match) return null
  const role = match[2].toLowerCase()
  const interactive = INTERACTIVE_ROLES.has(role)
  if (!interactive && !STRUCTURE_ROLES.has(role)) return null
  const rest = match[3] ?? ""
  const name = NAME_RE.exec(rest)?.[1] ?? ""
  const ref = match[1] ?? REF_RE.exec(rest)?.[1]
  if (interactive && !ref) return null
  const level = LEVEL_RE.exec(rest)
  const label = name.length > 70 ? `${name.slice(0, 70)}…` : name
  const levelText = role === "heading" && level ? ` h${level[1] ?? level[2]}` : ""
  return { text: `${"  ".repeat(indent)}${role}${levelText}${label ? ` "${label}"` : ""}${ref ? ` [${ref}]` : ""}`, interactive }
}

/**
 * Оглавление снимка ≤ maxTokens или null, если снимок уже укладывается в
 * бюджет (полный текст дешевле) либо в нём нет распознаваемой структуры.
 * `recallId` — id полного снимка в архиве для подсказки дочитки.
 */
export function snapshotDigest(text: string, recallId: string, maxTokens = SNAPSHOT_DIGEST_TOKENS): string | null {
  const total = estimateTextTokens(text)
  if (total <= maxTokens) return null
  const lines = text.split("\n")
  const picked: string[] = []
  let interactive = 0
  let structure = 0
  const footer = `[Полный снимок (${lines.length} строк) — recall:${recallId}; фрагмент по тексту — recall {id:"${recallId}", pattern:"<текст>"}. Для текущего состояния сделай новый снимок.]`
  let used = estimateTextTokens(footer) + 40
  let omitted = 0
  for (const raw of lines) {
    const entry = digestLine(raw)
    if (!entry) continue
    const cost = estimateTextTokens(entry.text) + 1
    if (used + cost > maxTokens) { omitted++; continue }
    picked.push(entry.text)
    used += cost
    if (entry.interactive) interactive++
    else structure++
  }
  if (!picked.length) return null
  const header = `[Оглавление снимка страницы: ${structure} ориентиров и заголовков, ${interactive} интерактивных элементов с ref${omitted ? `, ещё ${omitted} не вошли в бюджет` : ""} (≈${used} токенов вместо ${total})]`
  return `${header}\n${picked.join("\n")}\n${footer}`
}
