/**
 * ARCH7 §2.6 (этап 7.6): стадии хуков проекта в конвейере вызова — одинаковы
 * для чата, воркера и внешнего клиента (хуки приходят профилем потребителя из
 * настроек проекта; воркер наследует хуки заказчика).
 *
 *  - pre-tool-use — до access: отказ (PreExecutionError, журнал снимает запись)
 *    или новые аргументы; «разрешить» запрет не снимает — access следом;
 *  - post-tool-use — после post (и после встроенных исполнителей execute):
 *    вывод хука дописывается текстовым блоком в результат до ingest, поэтому
 *    учитывается в бюджете результата (капы хаба и капы поступления сессии).
 *
 * Этап 7.6b: у читателя fs, перенесённого на read_file_range (алиас агента),
 * хук видит логический вызов — прежнее имя и аргументы, как у внешнего клиента;
 * matcher сверяется с прежним именем, а если он к нему не подходит — с исполнителем.
 */
import { PreExecutionError } from "../../pre-execution-error"
import { matchingHooks, runHooks, type HookEventName, type ProjectHooks } from "../hooks"
import { readerAliasArguments } from "../aliases"
import { NEXT, type PipelineStage, type PipelineState, type StageResult } from "../types"

/** Логический вызов для хука: имя для payload, аргументы и имя для matcher. */
function hookCall(state: PipelineState, hooks: ProjectHooks, event: HookEventName): { name: string; args: Record<string, unknown>; subject: string } {
  if (state.readerAlias && state.aliasedFrom) {
    const subject = matchingHooks(hooks, event, state.aliasedFrom).length ? state.aliasedFrom : state.name
    return { name: state.aliasedFrom, args: state.aliasedArgs ?? {}, subject }
  }
  return { name: state.name, args: state.args ?? {}, subject: state.name }
}

export const preToolUseStage: PipelineStage = {
  id: "pre-tool-use",
  soft: true,
  async run(state): Promise<StageResult> {
    const hooks = state.profile.hooks
    if (!hooks?.PreToolUse?.length) return NEXT
    const call = hookCall(state, hooks, "PreToolUse")
    const outcome = await runHooks(hooks, "PreToolUse", call.subject, { tool_name: call.name, tool_input: call.args }, state.profile.projectDir, state.request.signal)
    if (!outcome) return NEXT
    if (outcome.deny) throw new PreExecutionError(`Вызов ${call.name} запрещён хуком проекта PreToolUse: ${outcome.deny}`)
    if (outcome.updatedInput) {
      if (state.readerAlias) {
        // Аргументы прежнего читателя → read_file_range; не переносятся — уходят как есть (отказ читателя с понятным текстом).
        state.aliasedArgs = outcome.updatedInput
        state.args = readerAliasArguments(outcome.updatedInput) ?? outcome.updatedInput
      } else state.args = outcome.updatedInput
      state.normalized.push("hook:PreToolUse")
    }
    return NEXT
  },
}

/**
 * Дописать текстовый блок в результат: MCP ({content: [...]}) — новым блоком, строка (встроенные
 * исполнители хаба) — через перевод строки; прочие формы — как есть. До 2026-12-05 строковый
 * результат молча терял вывод хука (X11: verifyOutputTokens=0 у обеих рук при доставленных хуках).
 */
export function appendText(result: unknown, text: string): unknown {
  if (typeof result === "string") return result ? `${result}\n${text}` : text
  if (!result || typeof result !== "object" || !Array.isArray((result as { content?: unknown }).content)) return result
  const value = result as { content: unknown[] }
  return { ...value, content: [...value.content, { type: "text", text }] }
}

export const postToolUseStage: PipelineStage = {
  id: "post-tool-use",
  soft: true,
  afterExecuteResult: true,
  async run(state): Promise<StageResult> {
    const hooks = state.profile.hooks
    if (!hooks?.PostToolUse?.length || state.result === undefined) return NEXT
    const call = hookCall(state, hooks, "PostToolUse")
    const outcome = await runHooks(hooks, "PostToolUse", call.subject, { tool_name: call.name, tool_input: call.args, tool_response: state.result }, state.profile.projectDir, state.request.signal)
    if (outcome?.context.length) state.result = appendText(state.result, outcome.context.join("\n"))
    return NEXT
  },
}
