/**
 * ARCH7 §2.6 (этапы 7.6, 7.6b): формат хуков проекта (project.settings.hooks) и
 * его проверка — без зависимостей от Node, поэтому одна и та же проверка
 * работает в API (updateProject) и в редакторе хуков UI (показ ошибок до
 * сохранения). Формат повторяет Claude Code:
 *   { "PostToolUse": [ { "matcher": "apply_patch|fs__write_file",
 *       "hooks": [ { "type": "command", "command": "pnpm prettier --write $FILE", "timeout": 30 } ] } ] }
 * Исполнение хуков — pipeline/hooks.ts.
 */

export type HookEventName = "PreToolUse" | "PostToolUse" | "PostToolBatch" | "SessionStart"
export const HOOK_EVENTS: readonly HookEventName[] = Object.freeze(["PreToolUse", "PostToolUse", "PostToolBatch", "SessionStart"])

export interface HookCommand {
  type: "command"
  command: string
  /** Секунды (по умолчанию 30, максимум 600). */
  timeout?: number
}

export interface HookMatcherGroup {
  /** Регулярное выражение по имени инструмента; у SessionStart — источник ("compact"). */
  matcher?: string
  hooks: HookCommand[]
}

export type ProjectHooks = Partial<Record<HookEventName, HookMatcherGroup[]>>

/** Таймаут команды хука по умолчанию и максимум, секунды. */
export const HOOK_DEFAULT_TIMEOUT_S = 30
export const HOOK_MAX_TIMEOUT_S = 600

/** Источник события SessionStart, который хаб поддерживает (после компакции). */
export const SESSION_START_SOURCE = "compact"

/** Проверка настроек проекта при сохранении (null — сброс). Бросает Error с путём поля. */
export function validateProjectHooks(raw: unknown): ProjectHooks | undefined {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("hooks: ожидается объект { PreToolUse, PostToolUse, PostToolBatch, SessionStart }")
  const out: ProjectHooks = {}
  for (const [event, groups] of Object.entries(raw as Record<string, unknown>)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) throw new Error(`hooks: неизвестное событие «${event}» (допустимы ${HOOK_EVENTS.join(", ")})`)
    if (!Array.isArray(groups)) throw new Error(`hooks.${event}: ожидается массив групп { matcher, hooks }`)
    out[event as HookEventName] = groups.map((group, index) => {
      if (!group || typeof group !== "object") throw new Error(`hooks.${event}[${index}]: ожидается объект`)
      const g = group as { matcher?: unknown; hooks?: unknown }
      if (g.matcher !== undefined && typeof g.matcher !== "string") throw new Error(`hooks.${event}[${index}].matcher: ожидается строка`)
      if (typeof g.matcher === "string" && g.matcher && g.matcher !== "*") {
        let re: RegExp
        try { re = new RegExp(`^(?:${g.matcher})$`) } catch { throw new Error(`hooks.${event}[${index}].matcher: некорректное регулярное выражение`) }
        // 7.6b: SessionStart у хаба наступает только после компакции — matcher, не подходящий к «compact», не сработает никогда.
        if (event === "SessionStart" && !re.test(SESSION_START_SOURCE)) throw new Error(`hooks.SessionStart[${index}].matcher: поддерживается только источник «${SESSION_START_SOURCE}» (после компакции контекста)`)
      }
      if (!Array.isArray(g.hooks) || !g.hooks.length) throw new Error(`hooks.${event}[${index}].hooks: ожидается непустой массив команд`)
      const hooks = g.hooks.map((hook, j) => {
        const h = hook as { type?: unknown; command?: unknown; timeout?: unknown }
        if (!h || h.type !== "command" || typeof h.command !== "string" || !h.command.trim()) throw new Error(`hooks.${event}[${index}].hooks[${j}]: ожидается { "type": "command", "command": "…" }`)
        if (h.timeout !== undefined && (typeof h.timeout !== "number" || !(h.timeout > 0))) throw new Error(`hooks.${event}[${index}].hooks[${j}].timeout: секунды > 0`)
        return { type: "command" as const, command: h.command, ...(typeof h.timeout === "number" ? { timeout: Math.min(HOOK_MAX_TIMEOUT_S, h.timeout) } : {}) }
      })
      return { ...(typeof g.matcher === "string" ? { matcher: g.matcher } : {}), hooks }
    })
  }
  return out
}
