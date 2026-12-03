/**
 * ARCH7 §3.3 («усилие рассуждений меняется по фазам: разведка — low, план и
 * сложная правка — medium»), §8.3 X7 (этап 7.6b): методика `phase-effort`,
 * по умолчанию выключена (решение — живой A/B X7, 7.7: −15 % выходных и
 * reasoning-токенов при не-ухудшении).
 *
 * Фаза определяется по исходящему контексту текущей задачи (после последнего
 * настоящего сообщения пользователя):
 *  - plan    — режим плана (ось access = plan): medium;
 *  - edit    — в задаче уже была запись (правка, создание, перемещение файла): medium;
 *  - explore — только чтения и поиск: low.
 * Явно выбранное пользователем усилие (чат с выбранной моделью) не меняется.
 * Смена усилия не пересобирает префикс: ChatGPT/Responses получают
 * configuration_update в хвост, Anthropic без message-effort — закреплённую
 * конфигурацию сессии (delegate/capabilities/runtime.ts), прочие — параметр запроса.
 * Чистая функция.
 */
import type { ChatMessage } from "../../protocol"
import { effectiveCalls } from "../../effective-calls"
import { isWriteLikeCall } from "../loop-guard"
import { isRealUserMessage } from "./transcript"

export type EffortPhase = "explore" | "plan" | "edit"

/** Усилие фазы (§3.3). */
const PHASE_EFFORT: Readonly<Record<EffortPhase, "low" | "medium">> = Object.freeze({ explore: "low", plan: "medium", edit: "medium" })

/** Фаза текущей задачи по исходящему контексту. */
function effortPhase(messages: readonly ChatMessage[], readOnlyAccess: boolean): EffortPhase {
  if (readOnlyAccess) return "plan"
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (isRealUserMessage(message)) break
    for (const call of message.toolCalls ?? []) {
      if (effectiveCalls(call).some(inner => isWriteLikeCall(inner.name))) return "edit"
    }
  }
  return "explore"
}

/**
 * Усилие запроса хода: явный выбор пользователя — как есть; иначе при
 * включённой методике — по фазе; иначе — без параметра (умолчание провайдера, как до 7.6b).
 */
export function turnReasoningEffort(explicit: string | number | undefined, phaseEffort: boolean, messages: readonly ChatMessage[], readOnlyAccess: boolean): string | number | undefined {
  if (explicit !== undefined && explicit !== "") return explicit
  return phaseEffort ? PHASE_EFFORT[effortPhase(messages, readOnlyAccess)] : undefined
}
