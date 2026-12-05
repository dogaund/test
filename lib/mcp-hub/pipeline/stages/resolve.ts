/**
 * ARCH7 §2.2, стадия 1 `resolve`: разбор имени — алиасы (TOOL_ALIASES,
 * `read_file → read_text_file`), развёртка `call_tool`, голые имена без
 * префикса, классификация цели (встроенный инструмент или server__tool).
 *
 * Перенесено из McpHubManager.callFromEndpoint/callTool без изменения
 * текстов отказов (Р для чата и воркера).
 *
 * Этап 7.6b (§4.2): у агента (чат, воркер) fs__read_text_file / fs__read_file
 * исполняет единый читатель read_file_range (AGENT_READER_ALIASES); внешнему
 * клиенту — filesystem-сервер, как до этапа (§2.3). Перенос не делается, если
 * исходный инструмент выключен в хабе (отказ остаётся прежним) или снята галочка
 * SYSTEM у read_file_range.
 */
import { PreExecutionError } from "../../pre-execution-error"
import { BASH_TOOL_NAME } from "../../bash-tool"
import { CODE_INDEX_TOOL_NAMES, NATIVE_TOOL_NAMES } from "../../native-tools"
import { DELEGATE_TOOL_NAMES } from "../../delegate/meta"
import { isSystemTool, SYSTEM_SERVER_NAME } from "../../system-tools"
import { aliasArguments, canonicalToolAlias, readerAliasArguments } from "../aliases"
import { agentReaderAlias } from "../../defaults/core-tools"
import { recordAlias } from "../telemetry"
import { NEXT, type CallTarget, type HubPipelinePort, type PipelineStage, type PipelineState, type StageResult } from "../types"

/** Встроенная цель по имени (null — имя server__tool). */
function builtinTarget(name: string, viaCallTool: boolean): CallTarget | null {
  if (name === BASH_TOOL_NAME) return { kind: "bash", viaCallTool }
  // Внутри call_tool встроенными считаются только инструменты под галочками
  // SYSTEM (и консоль): прочие голые имена разрешаются среди серверов.
  if (viaCallTool) {
    if (name === "call_tool") return { kind: "nested-call-tool" }
    // X18 lazy-code-index: схемы индекса отложены в группу code-index, вызов — call_tool голым именем.
    return isSystemTool(name) || CODE_INDEX_TOOL_NAMES.has(name) ? { kind: "native", name, viaCallTool } : null
  }
  if (NATIVE_TOOL_NAMES.has(name)) return { kind: "native", name, viaCallTool }
  if (name === "batch_call") return { kind: "batch" }
  if (DELEGATE_TOOL_NAMES.has(name)) return { kind: "delegate", name }
  if (name === "search_tools") return { kind: "search" }
  return null
}

function resolveServerTarget(state: PipelineState, port: HubPipelinePort): CallTarget {
  const prefixedName = state.name
  const sep = prefixedName.indexOf("__")
  if (sep === -1) {
    // ТЗ-3 (B4): среди разрешённых в проекте серверов есть инструмент с таким
    // голым именем — сразу называем точное правильное имя.
    const match = port.bareNameCandidates(prefixedName)[0]
    throw new PreExecutionError(
      `Некорректное имя инструмента: "${prefixedName}" (ожидается формат server__tool)${match ? `. Используйте "${match}"` : ""}`,
    )
  }
  const server = port.resolvePrefix(prefixedName.slice(0, sep))
  let tool = prefixedName.slice(sep + 2)
  // ТЗ-4 (аудит c6, идея 1): read_file — deprecated-синоним read_text_file.
  if (tool === "read_file" && !port.isToolEnabled(server, "read_file") && port.isToolEnabled(server, "read_text_file")) {
    port.logger.info(server, "read_file → read_text_file (deprecated-синоним)")
    tool = "read_text_file"
  }
  const view = port.server(server)
  if (!view) throw new PreExecutionError(`Сервер "${server}" не найден`)
  return { kind: "server", server, tool, transport: view.transport }
}

/** ARCH7 7.6: алиас имени + перенос аргументов старого инструмента (code_impact → code_refs(depth: 2)). */
function applyAlias(state: PipelineState, name: string, args: Record<string, unknown> | undefined): { name: string; args: Record<string, unknown> | undefined } {
  const canonical = canonicalToolAlias(name)
  if (canonical !== name) state.aliasedFrom = name
  return { name: canonical, args: aliasArguments(name, canonical, args) }
}

/**
 * ARCH7 7.6b (§4.2): читатель filesystem-сервера у агента → read_file_range.
 * null — перенос не нужен (внешний клиент, консоль UI, другое имя) или
 * невозможен (исходный инструмент выключен, снята галочка read_file_range, нет path).
 */
function agentReaderTarget(state: PipelineState, port: HubPipelinePort, viaCallTool: boolean): CallTarget | null {
  if (state.profile.kind === "external" || state.request.entry !== "endpoint") return null
  const sep = state.name.indexOf("__")
  if (sep === -1) return null
  const server = port.resolvePrefix(state.name.slice(0, sep))
  const tool = state.name.slice(sep + 2)
  const reader = agentReaderAlias(server, tool)
  if (!reader || !port.isToolEnabled(server, tool)) return null
  if (isSystemTool(reader) && !port.isToolEnabled(SYSTEM_SERVER_NAME, reader)) return null
  const args = readerAliasArguments(state.args)
  if (!args) return null
  recordAlias(state.name, reader)
  state.aliasedFrom = state.name
  state.aliasedArgs = state.args ?? {}
  state.readerAlias = { server, tool }
  state.name = reader
  state.args = args
  return { kind: "native", name: reader, viaCallTool }
}

export const resolveStage: PipelineStage = {
  id: "resolve",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const top = applyAlias(state, state.name, state.args)
    state.name = top.name
    state.args = top.args
    if (state.request.entry === "server") {
      state.target = resolveServerTarget(state, port)
      return NEXT
    }
    if (state.name === "call_tool" && isSystemTool("call_tool") && !port.isToolEnabled("SYSTEM", "call_tool")) {
      // Галочка SYSTEM обёртки проверяется стадией access по самой обёртке.
      state.target = { kind: "native", name: "call_tool", viaCallTool: false }
      return NEXT
    }
    if (state.name === "call_tool") {
      const rawInner = typeof state.args?.name === "string" ? state.args.name : ""
      if (!rawInner) throw new PreExecutionError('call_tool: требуется параметр "name" (имя инструмента из search_tools)')
      const rawInnerArgs = state.args?.arguments && typeof state.args.arguments === "object" && !Array.isArray(state.args.arguments)
        ? (state.args.arguments as Record<string, unknown>)
        : undefined
      const inner = applyAlias(state, rawInner, rawInnerArgs)
      const innerName = inner.name
      port.noteCallToolTarget(innerName)
      state.name = innerName
      state.args = inner.args
      const builtin = builtinTarget(innerName, true)
      if (builtin) { state.target = builtin; return NEXT }
      // ТЗ-3 (B4, D-04): однозначное голое имя среди разрешённых серверов — нормализуем.
      if (!innerName.includes("__")) {
        const candidates = port.bareNameCandidates(innerName)
        if (candidates.length === 1) {
          state.name = candidates[0]!
          port.logger.info(null, `call_tool: bare-имя "${innerName}" нормализовано в "${state.name}"`)
        } else if (candidates.length >= 2) {
          throw new PreExecutionError(`Неоднозначное имя "${innerName}": укажите сервер явно — ${candidates.join(", ")}`)
        } else {
          throw new PreExecutionError(`Инструмент "${innerName}" не найден. Вызовите search_tools, чтобы найти точное имя (формат server__tool).`)
        }
      }
      // ТЗ-3 (B10): сервер инструмента отключён в настройках текущего проекта.
      if (!port.isToolAllowedInContext(state.name)) {
        const i = state.name.lastIndexOf("__")
        throw new PreExecutionError(`Сервер "${state.name.slice(0, i)}" отключён в настройках текущего проекта`)
      }
      state.target = agentReaderTarget(state, port, true) ?? resolveServerTarget(state, port)
      return NEXT
    }
    state.target = builtinTarget(state.name, false) ?? agentReaderTarget(state, port, false) ?? resolveServerTarget(state, port)
    return NEXT
  },
}
