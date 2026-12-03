import type { WorkerCompletion } from "../../protocol"
import type { TurnEnginePort, TurnScope } from "./turn-init"
import type { GoalDecision } from "./goal-decision"
import { formatGoalReport, goalStatusLabel, PERSIST_NOT_DONE_DIRECTIVE, persistProbeText, persistRebukeText, persistRejectNote } from "./goal/texts"
import { hasRealWork, isBareNegativeReply, isDoneReply } from "./goal/predicates"
import { goalOf } from "./goal/record"
import { isProbeAnswer, reduceGoal } from "./goal/machine"
import { MAX_ENDPOINT_SWITCHES, pushAutoKickUser } from "../session-utils"

/**
 * ARCH5 §3.3.2: фаза EVALUATE_REPLY для ответа БЕЗ tool-вызовов.
 *
 *   только текст → reduceGoal(FINAL_REPLY: GoalDecision, reply, счётчики хода)
 *     ├─ ACCEPT (verified | partial) → (опц. SupervisorVeto) → COMMIT_TURN
 *     ├─ PROBE / REBUKE / CONTINUE   → append autoKick → PREPARE_CONTEXT
 *     └─ STOP (blocked | cap | stuck | escalate) → COMMIT_TURN
 *
 * Тексты отповедей/пробы/заметок — только из полей GoalDecision
 * (core/goal/texts.ts). Возвращает "continue" (следующая итерация) или
 * "stop" (ход финализирован).
 */

export type StepVerdict = "continue" | "stop"

const modelOf = (s: TurnScope) => `${s.turn.lease.providerId}/${s.turn.lease.model}`

/** Пустой финал: один раз просим ответить явно, затем — смена модели или ошибка. */
function onEmptyReply(port: TurnEnginePort, s: TurnScope, diagnostics: WorkerCompletion["responseDiagnostics"]): StepVerdict {
  const run = s.run
  s.counters.emptyStreak++
  if (s.counters.emptyStreak === 1) {
    // c17 (D-01) / c22 (B-13): служебное указание с маркером economyAutoKick.
    pushAutoKickUser(s.messages, "Твой ответ пришёл пустым. Ответь на последнее сообщение пользователя текстом.")
    return "continue"
  }
  // Дважды пусто в auto — дефект модели: штраф в ротации и другая модель пула.
  if (!s.forcedModel && s.counters.switches < MAX_ENDPOINT_SWITCHES) {
    const failedModel = modelOf(s)
    s.turn.lease.failure(new Error("empty-completion: модель вернула пустой ответ дважды подряд"))
    s.counters.switches++
    const opts = { requireVision: s.requireVision, requireTools: s.tools.length > 0 }
    let next = port.deps.acquire(s.turn.poolRole, s.estimateTokens(), null, opts)
    for (let a = 0; a < 3 && next && `${next.providerId}/${next.model}` === failedModel; a++) next = port.deps.acquire(s.turn.poolRole, s.estimateTokens(), null, opts)
    if (next) {
      s.turn.switchLease(next)
      s.counters.emptyStreak = 0
      port.emit(run, { type: "note", text: `эндпоинт сменён: ${failedModel} → ${next.providerId}/${next.model} — модель дважды вернула пустой ответ` })
      port.emit(run, { type: "endpoint", providerId: next.providerId, model: next.model })
      return "continue"
    }
  }
  const detail = diagnostics
    ? ` HTTP ${diagnostics.httpStatus ?? "?"}; формат ${diagnostics.mode ?? "?"}; finish_reason=${diagnostics.finishReason}; кадров SSE ${diagnostics.frames}; ошибок JSON ${diagnostics.invalidJson}; символов thinking ${diagnostics.thinkingChars}. Диагностика: ${diagnostics.id}.`
    : ""
  port.emit(run, {
    type: "error",
    message: (s.forcedModel
      ? `модель ${s.forcedModel} дважды вернула пустой ответ — попробуйте ещё раз или выберите другую`
      : "модели пула возвращают пустые ответы — попробуйте ещё раз или смените пул") + detail,
  })
  port.finish(run, { text: "", error: new Error("empty-completion" + detail), planTurn: s.config.policy.completion.planTurn, endReason: "error" })
  return "stop"
}

/** Вето Надзирателя над финалом-приёмкой (вето → работа продолжается). */
async function supervisorVeto(s: TurnScope, subject: string, completionText: string): Promise<boolean> {
  if (!s.supervised) return false
  if (!(await s.supervisor.onFinalReply(subject, s.records, completionText, false, "завершение работы принято"))) return false
  s.run.abort.signal.throwIfAborted()
  s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
  pushAutoKickUser(s.messages, `Надзиратель проверил работу и отклонил завершение: ${s.supervisor.lastClaim ?? "работа не принята"}\nИсправь замечания по-настоящему (вызывай инструменты). Отвечай yes только после исправления.`)
  return true
}

function acceptedText(s: TurnScope, completionText: string, bare: boolean, decision: GoalDecision, status: "verified" | "partial"): string {
  if (s.finalText) return s.finalText
  if (!bare) return completionText
  return status === "verified" ? "Работа завершена — критерии цели подтверждены." : `Работа завершена частично: ${decision.reasons.join("; ")}.`
}

/** Режим «Добиваться окончания»: финальный текст — ещё не финал (c21/c22/V39-01). */
async function persistReply(port: TurnEnginePort, s: TurnScope, completionText: string): Promise<StepVerdict> {
  const run = s.run
  const limits = s.config.policy.completion.limits
  const openTasks = (s.chat.tasks ?? []).filter(t => t.status !== "done")
  // ARCH5 §3.4 п.1: «yes»/«готово» стирает содержательный ответ ТОЛЬКО как
  // ответ на уже заданную пробу (persistProbes > 0).
  const substantiveNow = !isProbeAnswer(s.goalTurn, completionText) && !isBareNegativeReply(completionText) && completionText.trim()
    ? completionText
    : (s.goalTurn.lastSubstantiveReply || s.finalText)
  // ОДНО решение на ответ: приём, отповедь, заметка и диск.
  const decision = s.evaluateGoal(substantiveNow, s.records)
  const step = reduceGoal({ record: goalOf(s.chat), turn: s.goalTurn }, {
    type: "FINAL_REPLY",
    text: completionText,
    gates: { realWork: hasRealWork(s.records), turnKicked: !!run.persistKicked, turnHasRecords: s.records.length > 0, goalDecision: decision },
    records: s.records,
  }, { now: Date.now(), limits })
  s.goalTurn = step.turn ?? s.goalTurn
  const action = step.action!
  const probes = s.goalTurn.persistProbes
  const base = { thinking: s.thinking, records: s.records, planTurn: s.config.policy.completion.planTurn, model: modelOf(s) }
  switch (action.kind) {
    case "zero-probe-accept": {
      if (await supervisorVeto(s, "финальный ответ хода (быстрая приёмка)", completionText)) return "continue"
      port.emit(run, { type: "note", text: formatGoalReport(decision) })
      port.emit(run, { type: "note", text: action.goalStatus === "verified"
        ? "режим «Добиваться окончания»: критерии цели подтверждены фактами — работа принята без дополнительной проверки"
        : "режим «Добиваться окончания»: работа принята без дополнительной проверки со статусом «частично / не проверено» — цель запроса неоднозначна, подтвердить её выполнение нечем" })
      port.finish(run, { ...base, text: acceptedText(s, completionText, isDoneReply(completionText), decision, action.goalStatus), accepted: true, goalDecision: decision, endReason: "persist-satisfied" })
      return "stop"
    }
    case "done-accept": {
      if (await supervisorVeto(s, "финальное подтверждение «работа завершена»", completionText)) return "continue"
      port.emit(run, { type: "note", text: formatGoalReport(decision) })
      // ТЗ V39-03: partial — ЧЕСТНАЯ пометка, НЕ «проверено».
      if (action.goalStatus === "partial") {
        port.emit(run, { type: "note", text: action.webUnverified
          ? "работа принята с пометкой «без браузерной проверки»: браузер недоступен, выполнены только статические проверки — статус «частично / не проверено»"
          : `работа принята со статусом «частично / не проверено»: ${decision.reasons.join("; ")}` })
      }
      port.emit(run, { type: "note", text: "модель подтвердила: работа завершена" })
      port.finish(run, { ...base, text: acceptedText(s, completionText, action.bareConfirm, decision, action.goalStatus), accepted: true, goalDecision: decision, endReason: "persist-satisfied" })
      return "stop"
    }
    case "goal-blocked":
      port.emit(run, { type: "note", text: formatGoalReport(decision) })
      port.emit(run, { type: "note", text: `работа не принята — ${goalStatusLabel(action.goalStatus)}: ${action.reasons.join("; ")}` })
      port.finish(run, { ...base, text: s.finalText || completionText, goalDecision: decision, endReason: "goal-blocked" })
      return "stop"
    case "cap-stop":
      port.emit(run, { type: "note", text: `исчерпан бюджет проверок окончания (${limits.maxProbesPerTurn} за ход) — ход остановлен` })
      port.finish(run, { ...base, text: s.finalText || completionText, endReason: "persist-cap" })
      return "stop"
    case "escalate": {
      const prevPair = modelOf(s)
      const why = action.looped ? `${limits.maxSameReplies} одинаковых ответа подряд` : `${limits.maxProbesWithoutTools} ответа без вызова инструментов подряд`
      s.turn.lease.failure(new Error(action.escalateReason))
      const nextLease = port.deps.acquire(s.turn.poolRole, s.estimateTokens(), s.forcedModel, { requireVision: s.requireVision, requireTools: s.tools.length > 0, exclude: prevPair })
      if (nextLease && `${nextLease.providerId}/${nextLease.model}` !== prevPair) {
        s.turn.switchLease(nextLease)
        s.goalTurn = reduceGoal({ record: goalOf(s.chat), turn: s.goalTurn }, { type: "ESCALATED" }, { now: Date.now(), limits }).turn ?? s.goalTurn
        port.emit(run, { type: "note", text: `модель ${prevPair} зациклилась (${why}) — заменена на ${nextLease.providerId}/${nextLease.model}` })
        port.emit(run, { type: "endpoint", providerId: nextLease.providerId, model: nextLease.model })
        s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
        pushAutoKickUser(s.messages, PERSIST_NOT_DONE_DIRECTIVE)
        return "continue"
      }
      port.emit(run, { type: "note", text: `модель зациклилась (${why}), замены в пуле нет — ход остановлен` })
      port.finish(run, { ...base, text: s.finalText || completionText, model: prevPair, endReason: "persist-stuck" })
      return "stop"
    }
    case "rebuke":
      s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
      // ARCH5 §3.4 п.2: текст отповеди — из ТОГО ЖЕ решения (decision.criteria/web).
      pushAutoKickUser(s.messages, persistRebukeText(decision, { openTasks }))
      port.emit(run, { type: "note", text: persistRejectNote(decision, probes, openTasks.length) })
      return "continue"
    case "bare-negative":
      s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
      pushAutoKickUser(s.messages, PERSIST_NOT_DONE_DIRECTIVE)
      port.emit(run, { type: "note", text: `режим «Добиваться окончания»: ответ «не готово» — велю продолжать работу (проверка ${probes})` })
      return "continue"
    case "probe":
      s.finalText = s.finalText ? `${s.finalText}\n\n${completionText}` : completionText
      port.emit(run, { type: "assistant-text", text: completionText })
      s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
      // c17 (D-01): проба — служебное сообщение с маркером; суффикс — по решению.
      pushAutoKickUser(s.messages, persistProbeText(decision))
      port.emit(run, { type: "note", text: `режим «Добиваться окончания»: проверка ${probes} — спрашиваю, всё ли сделано` })
      return "continue"
  }
}

/** EVALUATE_REPLY (только текст). */
export async function evaluateTextReply(port: TurnEnginePort, s: TurnScope, completionText: string, diagnostics: WorkerCompletion["responseDiagnostics"]): Promise<StepVerdict> {
  if (!completionText.trim()) return onEmptyReply(port, s, diagnostics)
  // Аудит c22 (P0-4): в ходе-плане «Добиваться окончания» отключён.
  // Тумблер читается из TurnInputEvent (run.liveContinuation), не с диска.
  const planTurn = s.config.policy.completion.planTurn
  if (s.run.liveContinuation === true && !planTurn) return persistReply(port, s, completionText)
  // Надзиратель: точка финала — только после реальной работы.
  if (s.supervised && await s.supervisor.onFinalReply("финальный ответ хода", s.records, completionText, true, "работа хода принята")) {
    s.run.abort.signal.throwIfAborted()
    s.messages.push({ ...s.lastModelReply, role: "assistant", content: completionText })
    pushAutoKickUser(s.messages, `Надзиратель проверил работу и отклонил: ${s.supervisor.lastClaim ?? "работа не принята"}\nИсправь замечания по-настоящему (вызывай инструменты), затем заверши ответ.`)
    return "continue"
  }
  s.finalText = completionText
  port.finish(s.run, {
    text: s.finalText,
    thinking: s.thinking,
    records: s.records,
    planTurn,
    model: modelOf(s),
    endReason: planTurn ? "plan-ready" : "final",
  })
  return "stop"
}
