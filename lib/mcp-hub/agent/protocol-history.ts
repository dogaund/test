import type { ChatMessage } from '../protocol'
import { completeHistoryRange } from '../context-history'

/** Store only provider-visible fields, never nested economy originals or mutable runtime state.
 *  ТЗ-5 (c13, C12-2 аудита): сообщения t=0-ingest (economyIngested) НЕ
 *  разворачиваются в сырые оригиналы — провайдер уже закэшировал их
 *  нормализованный вид (чистка/дедуп/капы), и разворот на Ходе 2 сбрасывал
 *  100% Prompt Cache между ходами, возвращая ANSI-шум и дубликаты чтений.
 *  Прочие представления (ретро-экономия, view.json) разворачиваются как
 *  раньше: их восстановление на Ходе 2 берёт на себя restoreContextView. */
export function protocolHistory(messages: ChatMessage[], finalReply?: ChatMessage): ChatMessage[] | undefined {
  const restore = (message: ChatMessage): ChatMessage[] => message.economyOriginals?.length && message.economyIngested !== true ? message.economyOriginals.flatMap(restore) : [message]
  const source=messages.flatMap(restore)
  if(finalReply && !finalReply.toolCalls?.length && finalReply.content && !(source.at(-1)?.role==='assistant' && source.at(-1)?.content===finalReply.content)) source.push(finalReply)
  // c17 (аудит c16, D-01 — P0): служебные сообщения хаба с маркером
  // economyAutoKick (PERSIST_PROBE, ребуки, директивы, вето надзирателя,
  // recovery/resume-указания) РАЗРЕШЕНЫ внутри протокола хода: это
  // настоящие user-реплики, которые провайдер уже закэшировал. Старый
  // инвариант «role=user без toolName запрещён» возвращал undefined на
  // 100% ходов в persistMode — следующий ход пересобирал историю
  // легаси-веткой (history_${idx}_${callIndex}), дробил батчи и терял
  // reasoningState/thinkingBlocks/economyIngested — полный сброс Prompt
  // Cache между ходами. Маркер отличает служебную реплику от настоящего
  // сообщения пользователя (последние по-прежнему запрещены: они
  // рендерятся из истории чата и не должны дублироваться в протоколе).
  if(!source.length || source.some(m=>m.role==='system' || m.role==='user' && !m.toolName && !m.economyAutoKick) || !completeHistoryRange(source,0,source.length)) return undefined
  const result=source.map(({role,content,toolCalls,toolCallId,toolName,images,economyError,economyAt,economyArtifactId,economyCallOutcomes,thinkingBlocks,reasoningState,messageId,economySource,economyAliases,economyFileSnapshots,economyIngested,economyAutoKick})=>({role,content,messageId,economySource,economyAliases,economyFileSnapshots,
    ...(economyIngested?{economyIngested:true}:{}),
    ...(economyAutoKick?{economyAutoKick:true}:{}),
    ...(thinkingBlocks?.length?{thinkingBlocks:structuredClone(thinkingBlocks)}:{}),...(reasoningState?{reasoningState:structuredClone(reasoningState)}:{}),
    ...(toolCalls?.length?{toolCalls:structuredClone(toolCalls)}:{}),...(toolCallId?{toolCallId}:{}),...(toolName?{toolName}:{}),
    ...(economyArtifactId?{economyArtifactId}:{}),
    ...(economyCallOutcomes?{economyCallOutcomes:structuredClone(economyCallOutcomes)}:{}),
    ...(images?.length?{images:structuredClone(images)}:{}),...(economyError!==undefined?{economyError}:{}),...(economyAt!==undefined?{economyAt}:{}),
  }))
  return result
}
