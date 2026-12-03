import { errorWindows } from './error-patterns'
import type { ToolCall } from '../protocol'
import { estimateTextTokens } from './token-estimate'
export const errorLines = (text: string) => errorWindows(text).lines
export function contextMarker(id: string, size: number, shown: string, description = 'source'): string {
  return `[recall:${id} ${description} chars=${size} ${shown.replace(/\s+/g,' ').slice(0,160)}]`
}
export function compactWriteArguments(call: ToolCall, diff?: string): ToolCall {
  const args = call.arguments
  const old = args.old_string ?? args.old_text ?? args.oldText ?? args.oldString
  const next = args.new_string ?? args.new_text ?? args.newText ?? args.newString ?? args.content ?? args.contents ?? args.text
  const lines = (value: unknown) => typeof value === 'string' && value.length ? value.split('\n').length : 0
  const path = args.path ?? args.file_path ?? args.filePath ?? args.filename
  const added = diff ? diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).length : lines(next)
  const removed = diff ? diff.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---')).length : lines(old)
  return { ...call, arguments: { path, change: `+${added}/−${removed}`, ...(diff ? { diff: diff.split('\n').slice(0, 40).join('\n') } : {}), recall: call.id } }
}
export type ResultKind = 'command' | 'file' | 'list' | 'text' | 'json' | 'browser'
export function resultKind(name: string, text = ''): ResultKind {
  return /run_command|bash|exec_command|execute_command/.test(name) ? 'command' : /read.*file/.test(name) ? 'file' : /grep|glob|search|list/.test(name) ? 'list' : /snapshot|browser|dom/.test(name) ? 'browser' : /^\s*[\[{]/.test(text) ? 'json' : 'text'
}
function prefixWithin(text: string, limit: number, count: (text: string) => number): string {
  let low = 0, high = text.length
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (count(text.slice(0, mid)) <= limit) low = mid; else high = mid - 1 }
  if (low < text.length && /[\uD800-\uDBFF]/.test(text[low - 1] ?? '')) low--
  return text.slice(0, low)
}
export function resultWindow(text: string, budgetTokens: number, id: string, kind: ResultKind = 'text', count = estimateTextTokens, details: { path?: string; startLine?: number; command?: string; exitCode?: number } = {}): { text: string; end: number } {
  if (count(text) <= budgetTokens) return { text, end: text.length }
  const lines = text.split('\n'), errors = errorWindows(text), original = count(text)
  const marker = `[recall:${id} tokens=${original} lines=${lines.length} errors=${errors.count}]`
  const free = Math.max(0, budgetTokens - count(marker) - 12)
  const take = (value: string, fraction: number) => prefixWithin(value, Math.floor(free * fraction), count)
  const head = lines.map((line, index) => `${index + 1}: ${line}`).join('\n')
  let body: string
  if (kind === 'command') {
    const evidence = errors.lines.join('\n')
    const evidenceHead = take(evidence, .2), evidenceTail = take(errors.lines.slice().reverse().join('\n'), .2).split('\n').reverse().join('\n')
    const tail = lines.slice(-20).map((line, index, array) => `${lines.length - array.length + index + 1}: ${line}`).join('\n')
    const command = details.command ? `$ ${details.command}${details.exitCode !== undefined ? `\nexit code: ${details.exitCode}` : ''}` : ''
    const ending = [...new Set([...errors.summaries, tail])].join('\n')
    const mandatory = take(ending, .4)
    body = [take([command, head].filter(Boolean).join('\n'), .2), evidenceHead, evidenceTail, mandatory].filter(Boolean).join('\n…\n')
    const warningBudget = Math.max(0, free - count(body))
    if (warningBudget > 20 && errors.warnings.length) body += '\nПредупреждения:\n' + prefixWithin(errors.warnings.join('\n'), warningBudget - 12, count)
  } else if (kind === 'json') {
    try {
      const value = JSON.parse(text)
      const truncated: string[] = []
      const describe = (item: unknown, location: string, depth = 0): unknown => {
        if (typeof item === 'string' && item.length > 160) { truncated.push(location); return item.slice(0, 160) + '…' }
        if (Array.isArray(item)) { if (item.length > 1) truncated.push(location); return { length: item.length, first: item.slice(0, 1).map((entry, index) => describe(entry, `${location}[${index}]`, depth + 1)) } }
        if (item && typeof item === 'object') {
          if (depth > 3) { truncated.push(location); return { keys: Object.keys(item) } }
          return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, describe(entry, `${location}.${key}`, depth + 1)]))
        }
        return item
      }
      const preview = describe(value, '$')
      body = JSON.stringify({ preview, truncated }, null, 2)
      if (count(body) > free) body = JSON.stringify({ keys: value && typeof value === 'object' ? Object.keys(value).slice(0, 20) : [], truncated: ['$'], recall: id })
      if (count(body) > free) body = JSON.stringify({ truncated: ['$'] })
    } catch { body = take(head, 1) }
  } else if (kind === 'browser') {
    const interactive = lines.filter(line => /heading|button|link|textbox|checkbox|combobox|input|select/i.test(line)).join('\n')
    body = [take(interactive, .6), take(head, .4)].join('\n')
  } else if (kind === 'file') {
    const initial = take(head, .6), nextLine = (details.startLine ?? 1) + Math.max(1, initial.split('\n').length - 1)
    const continuation = `продолжить: read_file_range ${JSON.stringify({ path: details.path ?? '<путь исходного файла>', offset: nextLine, limit: 200 })}`
    body = initial + '\n…\n' + take(lines.map((line, index) => `${index + 1}: ${line}`).reverse().join('\n'), .3).split('\n').reverse().join('\n') + '\n' + take(continuation, .1)
  } else if (kind === 'list') {
    const groups = new Map<string, string[]>()
    for (const line of lines) {
      const match = /^(.+?):(\d+)(?::|\s)/.exec(line), file = match?.[1] ?? line
      const matches = groups.get(file) ?? []
      matches.push(line)
      groups.set(file, matches)
    }
    body = take(`Всего совпадений: ${lines.filter(line => line.trim()).length}; файлов: ${groups.size}\n` + [...groups].map(([file, matches]) => `${file} (${matches.length})\n${matches.join('\n')}`).join('\n'), 1)
  } else body = take(head, 1)
  const rendered = `${marker}\n${body}`
  const fitted = count(rendered) <= budgetTokens ? rendered : prefixWithin(rendered, budgetTokens, count)
  return { text: fitted, end: kind === 'command' ? text.length : Math.min(text.length, body.length) }
}
