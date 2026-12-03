/**
 * ARCH7 §2.3, §2.6 (этап 7.4): профиль токена `read-only` — только
 * инструменты чтения, та же классификация, что у оси access = plan
 * (ToolCatalog/classify: isReadOnlyTool / isReadOnlyCall с развёрткой обёрток).
 *
 * Разрешено: чтения серверов и встроенные чтения хаба, recall (дочитка архива),
 * search_tools, call_tool/batch_call (каждый шаг проверяется отдельно как
 * вызов). Запрещено: консоль, делегирование, любая недоказанно безобидная запись.
 */
import { isReadOnlyCall, isReadOnlyTool } from "../agent/classify"

/** Обёртки, которые сами ничего не меняют: их шаги проходят конвейер по отдельности. */
const WRAPPERS = new Set(["search_tools", "call_tool", "batch_call", "recall"])

/** Видимость инструмента в tools/list для токена read-only. */
export function readOnlyToolVisible(name: string, description?: string): boolean {
  return WRAPPERS.has(name) || isReadOnlyTool(name, description)
}

/** Разрешён ли вызов (после стадии resolve: call_tool уже развёрнут). */
export function readOnlyCallAllowed(name: string, args: Record<string, unknown> | undefined): boolean {
  if (WRAPPERS.has(name)) return true
  return isReadOnlyCall({ name, arguments: args ?? {} })
}

export function readOnlyDenyMessage(name: string): string {
  return `Токен только для чтения (профиль read-only): вызов ${name} меняет состояние или не доказан как чтение. Доступны инструменты чтения, поиска и recall.`
}
