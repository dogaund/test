/**
 * ARCH7 §2.2, стадия 3 `access` (обязательная, падает громко): жёсткий
 * запрет и правила проекта deny/ask/allow (§2.6), галочки хаба (консоль,
 * SYSTEM, выключенный инструмент), флаг делегата для внешних подключений.
 *
 * Запрет монотонен: правило deny и жёсткий запрет отклоняют вызов при любом
 * профиле, режиме и разрешении. Профиль токена read-only (этап 7.4)
 * пропускает только чтения (ось access = plan). Решение ask/allow передаётся стадии confirm.
 * Видимость инструментов политики хода (план, разрешённые серверы проекта,
 * исключения запроса) проверяет водитель чата матрицей ToolCatalog ДО
 * конвейера; та же матрица режет схемы, поэтому здесь её не дублируем.
 */
import { PreExecutionError } from "../../pre-execution-error"
import { BASH_TOOL_NAME } from "../../bash-tool"
import { isSystemTool, SYSTEM_SERVER_NAME, systemToolDisabledMessage } from "../../system-tools"
import { evaluatePermission, hardDenyMessage, hardDenyReason, ruleDenyMessage } from "../permissions"
import { recordPermission } from "../telemetry"
import { readOnlyCallAllowed, readOnlyDenyMessage } from "../read-only"
import { NEXT, type PipelineStage, type StageResult } from "../types"

const errorResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true })

/** Внутренние поля заказа агента-роутера: снаружи их задавать нельзя. */
const INTERNAL_DELEGATE_FIELDS = ["agent_router", "agent_endpoint", "agent_token_economy", "agent_input_budget"] as const

export const accessStage: PipelineStage = {
  id: "access",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = state.target!
    const name = target.kind === "bash" ? BASH_TOOL_NAME : state.name
    const call = { name, arguments: state.args ?? {} }
    const ctx = state.profile.projectDir ? { projectDir: state.profile.projectDir } : {}

    /* --- жёсткий запрет и правила проекта --------------------------------- */
    const hard = hardDenyReason(call, ctx)
    if (hard) {
      recordPermission("hard-deny", hard)
      port.logger.warn(null, `Вызов ${name} отклонён жёстким запретом: ${hard}`)
      throw new PreExecutionError(hardDenyMessage(hard))
    }
    // ARCH7 7.6: правило проекта на прежнее имя (алиас TOOL_ALIASES) действует и после
    // переименования — запрет монотонен (§2.6): deny по любому из имён — отказ.
    // 7.6b: прежнее имя сверяется с прежними аргументами (читатель fs → read_file_range).
    const requested = state.aliasedFrom && target.kind !== "bash"
      ? evaluatePermission(state.profile.permissions, { name: state.aliasedFrom, arguments: state.aliasedArgs ?? state.args ?? {} }, ctx)
      : null
    const current = evaluatePermission(state.profile.permissions, call, ctx)
    // Порядок deny → ask → allow по обоим именам: «разрешить» по новому имени не снимает ask по прежнему.
    const decision = requested?.kind === "deny" ? requested
      : current?.kind === "deny" ? current
      : requested?.kind === "ask" && current?.kind !== "ask" ? requested
      : current ?? requested
    if (decision) recordPermission(decision.kind, decision.rule)
    if (decision?.kind === "deny") {
      port.logger.warn(null, `Вызов ${name} отклонён правилом проекта «${decision.rule}»`)
      throw new PreExecutionError(ruleDenyMessage(decision.rule))
    }
    state.decision = decision

    /* --- профиль токена read-only (ось access = plan, ARCH7 §2.3) ------------ */
    // После deny: запрет монотонен и срабатывает первым при любом профиле.
    if (state.profile.externalAccess === "read-only" && target.kind !== "batch" && target.kind !== "search" && !readOnlyCallAllowed(name, state.args)) {
      recordPermission("read-only", name)
      port.logger.warn(null, `Вызов ${name} отклонён: токен только для чтения`)
      throw new PreExecutionError(readOnlyDenyMessage(name))
    }

    /* --- галочки хаба по цели ------------------------------------------------ */
    switch (target.kind) {
      case "bash":
        // Вторая линия защиты: MCP не запрещает звать неопубликованное имя.
        if (!port.bashEnabled()) {
          port.logger.warn(null, target.viaCallTool
            ? `Вызов ${BASH_TOOL_NAME} через call_tool отклонён: доступ к консоли выключен`
            : `Вызов ${BASH_TOOL_NAME} отклонён: доступ к консоли выключен в настройках`)
          return { result: errorResult(`Доступ к консоли выключен. Включите галочку «Доступ к консоли» в разделе «Настройки» хаба — до этого ${BASH_TOOL_NAME} недоступен.`) }
        }
        return NEXT
      case "nested-call-tool":
        return { result: errorResult("call_tool нельзя вызвать через call_tool: укажите целевой инструмент.") }
      case "native":
        if (isSystemTool(target.name) && !port.isToolEnabled(SYSTEM_SERVER_NAME, target.name)) {
          port.logger.warn(null, target.viaCallTool
            ? `Вызов ${target.name} через call_tool отклонён: инструмент выключен в настройках ${SYSTEM_SERVER_NAME}`
            : `Вызов ${target.name} отклонён: инструмент выключен в настройках сервера ${SYSTEM_SERVER_NAME}`)
          return { result: errorResult(systemToolDisabledMessage(target.name)) }
        }
        return NEXT
      case "delegate":
        if (state.request.external && !port.delegateExternalEnabled()) {
          return { result: errorResult("LLM-воркеры отключены для внешних подключений: hub__delegate/hub__task_status недоступны через /api/mcp.") }
        }
        // agent_router/agent_endpoint меняют выбор пула и эндпоинта — снаружи их не принимаем.
        if (state.request.external && state.args && INTERNAL_DELEGATE_FIELDS.some(field => field in state.args!)) {
          const safe = { ...state.args }
          for (const field of INTERNAL_DELEGATE_FIELDS) delete safe[field]
          state.args = safe
        }
        return NEXT
      case "server":
        if (!port.isToolEnabled(target.server, target.tool)) {
          if (target.transport !== "cli" && target.transport !== "plugin") port.logger.warn(target.server, `Заблокирован вызов ${target.tool}: инструмент выключен в настройках хаба`)
          throw new PreExecutionError(`Инструмент "${target.tool}" выключен в настройках хаба`)
        }
        return NEXT
      default:
        return NEXT
    }
  },
}
