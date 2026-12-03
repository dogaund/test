import type { ToolCall } from "../../protocol"
import type { ActiveRun, AgentEvent } from "../session-types"
import type { AgentChat } from "../types"
import { classifyWriteCall } from "../../delegate/file-edits"
import { getProject } from "../store"
import { browserPanelContext } from "../browser-panel-context"
import { renderLineDiff } from "../session-utils"
import type { DelegateHost } from "../../delegate/host"

export interface ConfirmFlowDeps {
  host: { currentDiff?: DelegateHost["currentDiff"] }
  commit: () => void
  emit: (event: AgentEvent) => void
}

/**
 * ТЗ-АРХ-3 (§3.2.2): приостановка хода до ответа пользователя на
 * подтверждение — вынесена из session.ts (бюджет строк KPI §3.0).
 */
export async function runConfirmFlow(
  deps: ConfirmFlowDeps,
  run: ActiveRun,
  chat: AgentChat,
  call: ToolCall,
  argsJson: string,
  taskId: string,
): Promise<{ approved: boolean; alwaysAllow?: boolean }> {
    // Дифф-превью для файловых правок: что уже изменилось у файла в этом ходе.
    // Содержимое НОВОЙ правки ещё не записано (мы стоим ДО runTool), поэтому
    // это контекст «что агент уже наделал с файлом», а не превью будущего.
    // ТЗ-4 (аудит c6, N-02): apply_patch — дифф по всем путям заголовков патча.
    // Ревизия c8 (N-02, хвост): относительные пути apply_patch резолвятся от
    // каталога проекта чата (вызов вне host.runTool — контекст навешиваем).
    let diffPreview: string | undefined
    const confirmArgs = (call.arguments as Record<string, unknown> | undefined) ?? {}
    const confirmTargets: string[] = typeof confirmArgs.path === "string" ? [confirmArgs.path] : (classifyWriteCall(call.name, confirmArgs)?.paths ?? [])
    const confirmProject = getProject(chat.projectId)
    if (confirmTargets.length && deps.host.currentDiff) {
      const parts: string[] = []
      if (confirmProject) {
        browserPanelContext.run({ chatId: chat.id, allowedServers: confirmProject.settings.toolServers, projectDir: confirmProject.dir, caller: "agent" }, () => {
          for (const target of confirmTargets) {
            const diff = deps.host.currentDiff!(taskId, target)
            if (diff?.hunks.length) parts.push(confirmTargets.length > 1 ? `${target}:\n${renderLineDiff(diff)}` : renderLineDiff(diff))
          }
        })
      }
      if (parts.length) diffPreview = parts.join("\n")
    }

    chat.messages.push({
      role: "confirm-request",
      callId: call.id,
      toolName: call.name,
      args: argsJson,
      diffPreview,
      at: Date.now(),
    })
    chat.runStatus = "awaiting-confirm"
    deps.commit()
    deps.emit( { type: "confirm-request", callId: call.id, toolName: call.name, args: argsJson, diffPreview })

    return new Promise((resolve) => {
      run.waiting = {
        callId: call.id,
        resolve: (answer) => {
          chat.messages.push({
            role: "confirm-answer",
            callId: call.id,
            approved: answer.approved,
            alwaysAllow: answer.alwaysAllow,
            at: Date.now(),
          })
          chat.runStatus = "running"
          deps.commit()
          resolve(answer)
        },
      }
    })
}
