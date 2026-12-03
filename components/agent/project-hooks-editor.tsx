"use client"
/**
 * ARCH7 §2.6 (этап 7.6b): редактор хуков проекта (PreToolUse / PostToolUse /
 * PostToolBatch / SessionStart:compact) поверх существующего формата
 * project.settings.hooks (формат Claude Code). Строка — команда хука; соседние
 * строки одного события с одинаковым matcher сохраняются одной группой, поэтому
 * несохранённый формат не меняется. Проверка — та же функция, что у API
 * (validateProjectHooks): ошибка с путём поля показывается до сохранения.
 * Режим JSON — правка настроек как есть.
 */
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { HOOK_DEFAULT_TIMEOUT_S, HOOK_EVENTS, SESSION_START_SOURCE, validateProjectHooks, type HookEventName, type ProjectHooks } from "@/lib/mcp-hub/pipeline/hooks-format"

export interface HookRow {
  event: HookEventName
  matcher: string
  command: string
  /** Секунды строкой (пусто — по умолчанию). */
  timeout: string
}

export interface HookFailureView {
  at: number
  event: string
  command: string
  exitCode: number | null
  timedOut: boolean
  message: string
}

const EVENT_HELP: Record<HookEventName, string> = {
  PreToolUse: "До вызова: код 2 или permissionDecision «deny» — отказ; updatedInput — новые аргументы (запреты проекта действуют).",
  PostToolUse: "После вызова: вывод (форматтер, линтер) дописывается к результату инструмента.",
  PostToolBatch: "Один прогон после пачки параллельных вызовов; вывод — к последнему результату.",
  SessionStart: "После компакции контекста (источник compact): вывод возвращается в <state>.",
}

/** Хуки → строки редактора (порядок групп и команд сохраняется). */
export function hookRowsOf(hooks: ProjectHooks | undefined): HookRow[] {
  const rows: HookRow[] = []
  for (const event of HOOK_EVENTS) {
    for (const group of hooks?.[event] ?? []) {
      for (const hook of group.hooks) rows.push({ event, matcher: group.matcher ?? "", command: hook.command, timeout: hook.timeout === undefined ? "" : String(hook.timeout) })
    }
  }
  return rows
}

/** Строки → сырые хуки (до проверки): соседние строки события с одинаковым matcher — одна группа. */
export function hooksOfRows(rows: readonly HookRow[]): Record<string, unknown> {
  const out: Record<string, Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>> = {}
  for (const event of HOOK_EVENTS) {
    const groups: Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }> = []
    let lastMatcher: string | null = null
    for (const row of rows.filter(item => item.event === event)) {
      const matcher = event === "SessionStart" ? SESSION_START_SOURCE : row.matcher.trim()
      const timeout = row.timeout.trim()
      const hook: Record<string, unknown> = { type: "command", command: row.command, ...(timeout ? { timeout: Number(timeout) } : {}) }
      if (groups.length && lastMatcher === matcher) groups[groups.length - 1]!.hooks.push(hook)
      else groups.push({ ...(matcher ? { matcher } : {}), hooks: [hook] })
      lastMatcher = matcher
    }
    if (groups.length) out[event] = groups
  }
  return out
}

/** Проверка строк: хуки для сохранения (undefined — хуков нет) или текст ошибки. */
export function checkHookRows(rows: readonly HookRow[]): { hooks?: ProjectHooks; error?: string } {
  const bad = rows.findIndex(row => row.timeout.trim() && !(Number(row.timeout) > 0))
  if (bad !== -1) return { error: `Строка ${bad + 1}: таймаут — число секунд больше 0` }
  try {
    const hooks = validateProjectHooks(hooksOfRows(rows))
    return hooks && Object.keys(hooks).length ? { hooks } : {}
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

export function ProjectHooksEditor({ initial, failures, disabled, onChange }: {
  initial: ProjectHooks | undefined
  failures: readonly HookFailureView[]
  disabled?: boolean
  /** hooks: undefined — хуков нет (сброс); error — сохранять нельзя. */
  onChange: (next: { hooks?: ProjectHooks; error?: string }) => void
}) {
  const [rows, setRows] = useState<HookRow[]>(() => hookRowsOf(initial))
  const [jsonMode, setJsonMode] = useState(false)
  const [jsonText, setJsonText] = useState("")
  const [error, setError] = useState<string | undefined>(undefined)

  const apply = (next: HookRow[]) => {
    setRows(next)
    const checked = checkHookRows(next)
    setError(checked.error)
    onChange(checked)
  }
  const update = (index: number, patch: Partial<HookRow>) => apply(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  const openJson = () => {
    const checked = checkHookRows(rows)
    setJsonText(JSON.stringify(checked.hooks ?? hooksOfRows(rows), null, 2))
    setJsonMode(true)
  }
  const applyJson = (text: string) => {
    setJsonText(text)
    let parsed: unknown
    try { parsed = text.trim() ? JSON.parse(text) : null } catch (e) {
      const message = `JSON: ${e instanceof Error ? e.message : String(e)}`
      setError(message)
      onChange({ error: message })
      return
    }
    try {
      const hooks = validateProjectHooks(parsed)
      setRows(hookRowsOf(hooks))
      setError(undefined)
      onChange(hooks && Object.keys(hooks).length ? { hooks } : {})
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message)
      onChange({ error: message })
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Команда получает JSON события на stdin; переменные MCP_HUB_HOOK_EVENT, MCP_HUB_TOOL_NAME, MCP_HUB_PROJECT_DIR. Таймаут по умолчанию {HOOK_DEFAULT_TIMEOUT_S} с.</p>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => (jsonMode ? setJsonMode(false) : openJson())}>{jsonMode ? "Таблица" : "JSON"}</Button>
      </div>
      {jsonMode ? (
        <textarea
          aria-label="Хуки проекта (JSON)"
          className="min-h-40 w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
          value={jsonText}
          disabled={disabled}
          onChange={e => applyJson(e.target.value)}
        />
      ) : (
        <div className="space-y-2">
          {rows.map((row, index) => (
            <div key={index} className="grid grid-cols-[9rem_1fr_1fr_4.5rem_auto] items-center gap-1.5">
              <select aria-label={`Событие хука ${index + 1}`} className="h-8 rounded-md border border-input bg-background px-1 text-xs" disabled={disabled} value={row.event} title={EVENT_HELP[row.event]} onChange={e => update(index, { event: e.target.value as HookEventName })}>
                {HOOK_EVENTS.map(event => <option key={event} value={event}>{event === "SessionStart" ? "SessionStart:compact" : event}</option>)}
              </select>
              <input aria-label={`Matcher хука ${index + 1}`} className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs" disabled={disabled || row.event === "SessionStart"} placeholder={row.event === "SessionStart" ? SESSION_START_SOURCE : "apply_patch|fs__write_file (пусто — все)"} value={row.event === "SessionStart" ? SESSION_START_SOURCE : row.matcher} onChange={e => update(index, { matcher: e.target.value })} />
              <input aria-label={`Команда хука ${index + 1}`} className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs" disabled={disabled} placeholder="npx prettier --check ." value={row.command} onChange={e => update(index, { command: e.target.value })} />
              <input aria-label={`Таймаут хука ${index + 1}, с`} className="h-8 rounded-md border border-input bg-background px-2 text-xs" disabled={disabled} inputMode="numeric" placeholder={String(HOOK_DEFAULT_TIMEOUT_S)} value={row.timeout} onChange={e => update(index, { timeout: e.target.value })} />
              <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={`Удалить хук ${index + 1}`} onClick={() => apply(rows.filter((_, i) => i !== index))}>✕</Button>
            </div>
          ))}
          {rows.length === 0 && <p className="text-xs text-muted-foreground">Хуков нет.</p>}
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => apply([...rows, { event: "PostToolUse", matcher: "apply_patch", command: "", timeout: "" }])}>Добавить хук</Button>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {failures.length > 0 && (
        <details className="rounded border p-2 text-xs">
          <summary className="cursor-pointer">Последние сбои хуков: {failures.length}</summary>
          <ul className="mt-1 space-y-1">
            {failures.slice().reverse().map((failure, index) => (
              <li key={index} className="font-mono">
                {new Date(failure.at).toLocaleTimeString()} {failure.event} «{failure.command.length > 60 ? `${failure.command.slice(0, 60)}…` : failure.command}» — {failure.timedOut ? "таймаут" : `код ${failure.exitCode ?? "—"}`}{failure.message ? `: ${failure.message}` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
