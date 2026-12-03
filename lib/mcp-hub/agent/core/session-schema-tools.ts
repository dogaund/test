/**
 * ARCH7 §4.2 (этап 7.6): сессионные инструменты в схемах хода — постоянная часть
 * «Состояние» ядра (tasks__set, tasks__advance, notes__write, ask_user, recall)
 * и условная recovery__resolve. notes__read в схемы не входит: заметки и так в
 * <state> каждого запроса; вызов по имени по-прежнему работает.
 * Один список для сессии (toolsForTurn) и снимка схем R29.
 */
import type { ToolDef } from "../../protocol"
import { ASK_USER_TOOL, RECOVERY_TOOL, TASK_TOOL_DEFS } from "./session-tool-defs"
import { NOTES_TOOL_DEFS } from "../notes"
import { CONTEXT_RECALL_TOOL } from "../context-recall"

export function sessionSchemaTools(hasUnresolvedRecovery: boolean): ToolDef[] {
  const notesWrite = NOTES_TOOL_DEFS.filter(tool => tool.name.endsWith("write"))
  return [...TASK_TOOL_DEFS, ...notesWrite, ASK_USER_TOOL, CONTEXT_RECALL_TOOL, ...(hasUnresolvedRecovery ? [RECOVERY_TOOL] : [])]
}
