/**
 * ARCH7 §7.1 (этап 7.4): пагинация downstream `tools/list`.
 *
 * Хаб как клиент обязан дочитывать список до конца по `nextCursor`, иначе
 * инструменты крупных серверов молча пропадают. Курсор непрозрачен и живёт
 * только в пределах этого чтения (между сессиями не сохраняется). Защита от
 * зацикливания: повтор курсора или предел страниц — чтение заканчивается на
 * накопленном списке с предупреждением в журнал хаба.
 */

const MAX_TOOL_LIST_PAGES = 100

interface ToolPage<T> {
  tools: T[]
  nextCursor?: string
}

/** Минимальный клиент MCP для чтения списка (SDK Client совместим). */
export interface ToolListClient<T> {
  listTools(params?: { cursor?: string }): Promise<ToolPage<T>>
}

export async function listAllTools<T>(client: ToolListClient<T>, onWarn?: (message: string) => void): Promise<{ tools: T[]; pages: number }> {
  const tools: T[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  let pages = 0
  do {
    // Первая страница — вызов без аргументов, как до этапа.
    const page = await (cursor === undefined ? client.listTools() : client.listTools({ cursor }))
    pages++
    tools.push(...(Array.isArray(page.tools) ? page.tools : []))
    cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined
    if (cursor !== undefined && seen.has(cursor)) {
      onWarn?.(`tools/list: курсор «${cursor.slice(0, 40)}» повторился — чтение остановлено на ${tools.length} инструментах`)
      break
    }
    if (cursor !== undefined) seen.add(cursor)
    if (cursor !== undefined && pages >= MAX_TOOL_LIST_PAGES) {
      onWarn?.(`tools/list: больше ${MAX_TOOL_LIST_PAGES} страниц — чтение остановлено на ${tools.length} инструментах`)
      break
    }
  } while (cursor !== undefined)
  return { tools, pages }
}
