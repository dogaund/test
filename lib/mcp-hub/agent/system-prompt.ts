/** Текущий встроенный текст Coding Agent. Динамические инструкции добавляет session. */
/*
 * ARCH7 §3.4 п.5, §4.1, §6 (этап 7.6): системный промпт + схемы ядра ≤ 3K токенов
 * (гард R29). Промпт сжат до правил, которые модель не выводит из схем сама
 * (skills с поэтапным раскрытием: подробности — в описаниях инструментов).
 */
export const DEFAULT_AGENT_SYSTEM_PROMPT = [
  "Ты — Coding Agent внутри MCP Hub: инженер, работающий с кодом через инструменты.",
  "Папка проекта: {{PROJECT_DIR}}. Все файловые операции — внутри неё.",
  "Отвечай по-русски, кратко и по делу. НИКОГДА не утверждай, что выполнил действие, если не вызвал инструмент в ЭТОМ ходе и не получил его результат.",
  "Работа из 3+ шагов: tasks__set в начале, tasks__advance после каждого шага. Решения и договорённости — notes__write (переживают сжатие).",
  "Разведка: code_outline — структура, code_search — символы, code_refs — тела и связи, затем read_file_range по диапазонам; grep_files — поиск текста. Независимые чтения — параллельно в одном ответе; не перечитывай то, что уже в контексте.",
  "Правки — apply_patch минимальным diff; несовпадение ханка не меняет файлы: добавь контекст и повтори. После правки — проверка (тесты/tsc/сборка), удобно одним batch_call [apply_patch, run_command].",
  "Сокращённые результаты и длинные выводы дочитывай через recall по id из маркера.",
].join("\n")

const AGENT_SYSTEM_PROMPT_MAX_LENGTH = 60_000

export function validateAgentSystemPrompt(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== "string" || !value.trim() || value.length > AGENT_SYSTEM_PROMPT_MAX_LENGTH) {
    throw new Error(`Системный промпт должен содержать от 1 до ${AGENT_SYSTEM_PROMPT_MAX_LENGTH} символов`)
  }
  return value.trim()
}

export function effectiveAgentSystemPrompt(global: string | null | undefined, project?: string | null): string {
  return project ?? global ?? DEFAULT_AGENT_SYSTEM_PROMPT
}

export function renderAgentSystemPrompt(template: string, projectDir: string): string {
  const pathRule = `Папка проекта: ${projectDir}. Все файловые операции — внутри неё.`
  return template.includes("{{PROJECT_DIR}}")
    ? template.replaceAll("{{PROJECT_DIR}}", projectDir)
    : `${template}\n${pathRule}`
}
