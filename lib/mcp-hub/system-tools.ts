/**
 * Виртуальный сервер SYSTEM — галочки для встроенных инструментов хаба.
 *
 * Нативные инструменты (grep_files, read_file_range, recall,
 * rollback_edits) и мета-инструмент call_tool раньше были единственными, у
 * которых не было переключателя: callFromEndpoint обрабатывал их до проверки
 * isToolEnabled, а в дашборде они не показывались вообще. Снаружи это выглядело
 * как «инструмент, который невозможно выключить» — единственное исключение из
 * правила «снята галочка = вызвать нельзя».
 *
 * SYSTEM даёт им обычную механику: настройки лежат в toolSettings["SYSTEM"],
 * галочки рисует та же карточка сервера, снятая галочка убирает инструмент и из
 * tools/list, и из диспетчера. Процесса за этим сервером нет — поэтому в снимке
 * он помечен virtual, без кнопок «Переподключить» и «Выключить сервер».
 */

/** Имя виртуального сервера. Совпадений с реальными именами нет: те задаются в mcp-servers.json. */
export const SYSTEM_SERVER_NAME = "SYSTEM"

/**
 * Состояние по умолчанию — пока пользователь ничего не отмечал: всё включено.
 *
 * call_tool привилегий не даёт. Он вызывает инструменты через ту же callTool,
 * где снятая галочка отклоняет вызов, а имена берутся из search_tools, который
 * ищет только по включённым. То есть это способ позвать инструмент, не тратя
 * токены на его описание в tools/list, а не обход настроек.
 */
export const SYSTEM_TOOL_DEFAULTS: Record<string, boolean> = {
  grep_files: true,
  read_file_range: true,
  // ARCH7 7.2: единый инструмент дочитки; сохранённые галочки read_result читаются через алиас.
  recall: true,
  rollback_edits: true,
  // ТЗ-3 (B11): пакетные правки — базовый инструмент, как в Codex CLI.
  apply_patch: true,
  call_tool: true,
  // ТЗ «Гибридный кодовый индекс»: символьная навигация Web/Node за 0 МБ ОЗУ.
  // Выключаются главной галочкой codeIndex в разделе «Поведение агента» ИЛИ
  // индивидуально здесь (как у остальных встроенных инструментов).
  // ТЗ-c18 v2 (этап B): code_refs поглотил code_symbol + code_impact.
  code_outline: true,
  code_search: true,
  code_refs: true,
}

/** Порядок в карточке: сначала читающие, call_tool последним. */
export const SYSTEM_TOOL_NAMES = Object.keys(SYSTEM_TOOL_DEFAULTS)

/** Управляется ли инструмент галочками SYSTEM. */
export function isSystemTool(name: string): boolean {
  return Object.hasOwn(SYSTEM_TOOL_DEFAULTS, name)
}

/**
 * Состояние галочки: явный выбор пользователя, иначе дефолт из таблицы.
 *
 * Таблица нужна не ради текущих значений (сейчас все true, как у обычных
 * серверов), а как единственное место, где дефолт задаётся: если какой-то
 * встроенный инструмент однажды понадобится выключить по умолчанию, правка
 * будет там, а не размазана по диспетчеру.
 */
export function resolveSystemToolEnabled(
  tool: string,
  settings: { enabledTools?: string[] | null; disabledTools?: string[] } | undefined,
): boolean {
  // Галочки, сохранённые под старым именем (read_result → recall), продолжают действовать.
  const names = [tool, ...(LEGACY_SYSTEM_NAMES[tool] ?? [])]
  if (Array.isArray(settings?.enabledTools)) return names.some(name => settings.enabledTools!.includes(name))
  if (names.some(name => settings?.disabledTools?.includes(name))) return false
  return SYSTEM_TOOL_DEFAULTS[tool] ?? true
}

/** Прежние имена встроенных инструментов (ARCH7 7.2, TOOL_ALIASES) для сохранённых галочек. */
const LEGACY_SYSTEM_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze({ recall: ["read_result"] })

/** Текст отказа: называет и причину, и место, где снимается запрет. */
export function systemToolDisabledMessage(tool: string): string {
  return (
    `Инструмент ${tool} выключен в настройках хаба (сервер ${SYSTEM_SERVER_NAME}). ` +
    `Отметьте его галочкой в карточке ${SYSTEM_SERVER_NAME} — до этого вызов через /api/mcp недоступен.`
  )
}
