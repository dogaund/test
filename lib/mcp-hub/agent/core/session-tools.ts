import { PHASE_CHECKPOINT_DENIALS } from "./policy/table"
import type { ToolCall } from "../../protocol"
import type { AgentChat, AgentMessage } from "../types"
import { isReadOnlyCall, isMetaCall } from "../classify"
import { safeParseRecordArgs, isMetaRecord } from "./records"
import { recallSource, findRecallSource } from "../context-recall"
import { isRecallToolName } from "../../defaults/core-tools"
import { readArchivedContextAsync } from "../context-archive"
import { readSavedArtifact } from "../context-artifacts"
import { bumpContextCounter } from "../context-journal"
import { sourceId } from "../summary-selection"
import { recallContextCap } from "./context-engine"
import { estimateTextTokens } from "../token-estimate"
import { recoveryRefusalNote, parseTasksArg } from "./session-tool-defs"
import { PERSIST_AUTO_ANSWER } from "./goal/texts"
import { resolveToolAction } from "../tool-action-journal"
import { applyNotesTool } from "../notes"
import { toolOutcome } from "./batch-contract"
import type { ToolBatchContext, DispatchOutcome } from "./tool-executor"

/**
 * ТЗ-АРХ-3 (§3.2.1): локальные сессионные инструменты хода — Stage 3–4
 * диспетчера (phase_checkpoint, recall, recovery__resolve, блокировка
 * записи при незакрытых действиях, ask_user, notes__*, tasks__*).
 *
 * ЖЁСТКОЕ ПРАВИЛО (наследие ТЗ-АРХ-2 §3.2): внутри — НИ ОДНОГО
 * messages.push / records.push / emit("tool-end") / finishRun / прямой записи
 * чата на диск; только возврат декларативного исхода DispatchOutcome.
 * Коммит — исключительная прерогатива commitToolOutcome в tool-executor.ts.
 *
 * ТЗ-АРХ-3 (P1-3): автоответ ask_user больше НЕ пишет чат на диск из
 * диспетчера — карточки question-request/question-answer возвращаются в
 * askUserCards и попадают на диск ЕДИНЫМ чекпоинтом commitToolOutcome
 * (раньше commitTurnRuntimeSync опережал пуш карточек и терял их при сбое).
 */

/** Диспетчер сессионных инструментов. null — вызов не сессионный (идти в охрану/хаб). */
export async function dispatchSessionTool(call: ToolCall, ctx: ToolBatchContext): Promise<DispatchOutcome | null> {
  /* ---------- Ступень 4a: phase_checkpoint -------------------------------- */
  if (call.name === "phase_checkpoint" || call.name === "hub__phase_checkpoint") {
    // ARCH6 §4.2: доступность — поле контекстной оси политики хода, не режим.
    if (!ctx.config.policy.context.phaseCheckpoint) {
      const msg = ctx.config.runtime.experiments.phaseCheckpoint ? PHASE_CHECKPOINT_DENIALS.needsEconomy : PHASE_CHECKPOINT_DENIALS.experimentOff
      return { ...toolOutcome({ ok: false, isError: true, content: msg }), excludeFromFailStreak: true }
    }
    ctx.state.pendingPhaseCheckpoint = {
      summary: typeof call.arguments?.summary === "string" ? call.arguments.summary : undefined,
      nextPhaseGoal: typeof call.arguments?.nextPhaseGoal === "string" ? call.arguments.nextPhaseGoal : undefined,
    }
    // Маркер живёт в чате: пересборку применит авто-триггер СЛЕДУЮЩЕГО хода.
    ctx.chat.phaseCheckpoint = { ...ctx.state.pendingPhaseCheckpoint, at: Date.now() }
    return { ...toolOutcome({ ok: true, content: "Граница фазы зафиксирована. Пересборка контекста в State Card + Edit Ledger будет применена по завершении текущего хода (все результаты инструментов закрываются, вытесненная история — в архиве recall)." }), checkpointAfterCommit: true }
  }

  /* ---------- Ступень 4b: recall --------------------------------- */
  if (isRecallToolName(call.name)) {
    let result: string, ok = true
    try {
      const archived = typeof call.arguments.id === "string" ? await readArchivedContextAsync(ctx.chat.id, call.arguments.id) : undefined
      const recallBudget = ctx.contextBudgets.get(ctx.leaseModel())
      const recallId = String(call.arguments.id ?? "")
      ctx.state.recallCounts.set(recallId, (ctx.state.recallCounts.get(recallId) ?? 0) + 1)
      const savedArtifact = await readSavedArtifact(ctx.chat.id, recallId.startsWith("art_") ? recallId : findRecallSource(archived ? [...ctx.messages, archived] : ctx.messages, recallId)?.economyArtifactId ?? "")
      result = recallSource(archived ? [...ctx.messages, archived] : ctx.messages, call.arguments ?? {}, id => id.startsWith("art_") ? savedArtifact : ctx.host.readArtifact(id, ctx.chat.id), recallBudget?.snapshot(recallBudget.estimate(ctx.messages, ctx.tools)).free ?? Infinity, recallContextCap({ budget: recallBudget, messages: ctx.messages, tools: ctx.tools, curve: ctx.config.policy.context.curve }), text => recallBudget ? recallBudget.countMessage({ role: "tool", content: text, toolCallId: call.id }) : estimateTextTokens(text))
    } catch (error) { result = error instanceof Error ? error.message : String(error); ok = false }
    if (!ok && /недоступен|удалён/.test(result)) await bumpContextCounter(ctx.chat.id, "recallMiss").catch(() => {})
    const recallOf = String(call.arguments.id ?? ""), pinned = (ctx.state.recallCounts.get(recallOf) ?? 0) >= 2
    if (pinned) for (let index = 0; index < ctx.messages.length; index++) if (sourceId(ctx.messages[index]) === recallOf || ctx.messages[index].economyRecallOf === recallOf) ctx.transcript.patchAt(index, { economyPinned: true, economyRecallPinned: ctx.messages[index].economyRecallPinned || !ctx.messages[index].economyPinned })
    const archivedForImages = typeof call.arguments.id === "string" ? [await readArchivedContextAsync(ctx.chat.id, call.arguments.id)].filter((message): message is NonNullable<typeof message> => !!message) : []
    return {
      ...toolOutcome({ ok, isError: !ok, content: result }),
      message: { role: "tool", content: result, economyRecallOf: recallOf, economyPinned: pinned, economyRecallPinned: pinned, images: ok && call.arguments.images === true && ctx.turn.lease.vision === "full" ? findRecallSource([...ctx.messages, ...archivedForImages], call.arguments.id)?.images : undefined, toolCallId: call.id, toolName: call.name, economyError: !ok },
      checkpointAfterCommit: true, excludeFromFailStreak: true,
    }
  }

  /* ---------- Ступень 3a: recovery__resolve ------------------------------- */
  if (call.name === "recovery__resolve") {
    const a = (call.arguments ?? {}) as Record<string, unknown>
    // Д2 (P1): различимые причины отказа; evidenceCallId — успешное чтение хода.
    const evidenceCandidates = ctx.records.filter(record => !record.isError && isReadOnlyCall({ name: record.name, arguments: safeParseRecordArgs(record.args) }, ctx.toolDescByName.get(record.name)) && !isMetaRecord(record.name, record.args) && record.name !== "recovery__resolve")
    const evidenceList = evidenceCandidates.length
      ? evidenceCandidates.slice(-5).map(record => `"${record.callId}" (${record.name})`).join(", ")
      : ""
    const evidence = evidenceCandidates.find(record => record.callId === a.evidenceCallId)
    let result = "", ok = false
    try {
      if (typeof a.runId !== "string" || !a.runId || typeof a.callId !== "string" || !a.callId) throw new Error(`recovery__resolve: нужны runId и callId прерванного действия. Данные журнала: ${ctx.recoveryContext()}`)
      if (!["completed", "not_performed"].includes(String(a.outcome))) throw new Error(`recovery__resolve: outcome должен быть "completed" или "not_performed" (получено: ${JSON.stringify(a.outcome ?? null)})`)
      if (typeof a.explanation !== "string" || a.explanation.trim().length < 10) throw new Error("recovery__resolve: нужно explanation (не короче 10 символов), объясняющее результат проверки чтением")
      const pendingSelf = ctx.unresolvedActions().find(action => action.runId === a.runId && action.callId === a.callId)
      if (!evidence && a.evidenceCallId === a.callId && pendingSelf && isReadOnlyCall({ name: pendingSelf.name, arguments: (pendingSelf.args ?? {}) as Record<string, unknown> })) {
        resolveToolAction(ctx.chat.id, a.runId, a.callId, a.outcome as "completed" | "not_performed", JSON.stringify({ explanation: a.explanation, tool: pendingSelf.name, args: JSON.stringify(pendingSelf.args ?? {}), result: "прерванное действие — чтение, побочных эффектов нет" }))
        result = (a.outcome === "completed" ? "Действие подтверждено выполненным. Не повторяй его, продолжай оставшуюся работу." : "Отсутствие эффекта подтверждено проверкой. Можно выполнить необходимое действие.")
        result += "\nОставшиеся действия для проверки: " + ctx.recoveryContext()
        ok = true
        ctx.state.recoveryRefusals = 0
      } else {
        if (typeof a.evidenceCallId !== "string" || !a.evidenceCallId) throw new Error(`recovery__resolve: нужен evidenceCallId — callId успешного вызова чтения из текущего хода. ${evidenceList ? `Подходящие: ${evidenceList}` : "В этом ходе ещё нет успешных вызовов чтения — сначала прочитай целевой файл инструментом чтения, затем вызови recovery__resolve с его callId."}`)
        if (!evidence) {
          const named = ctx.records.find(record => record.callId === a.evidenceCallId)
          if (named && named.isError) throw new Error(`recovery__resolve: указанный evidenceCallId — проваленный вызов ${named.name}; нужен успешный вызов чтения. ${evidenceList ? `Подходящие: ${evidenceList}` : "Сначала прочитай целевой файл инструментом чтения."}`)
          if (named) throw new Error(`recovery__resolve: указанный evidenceCallId — вызов ${named.name}, не являющийся чтением; нужен успешный вызов инструмента чтения. ${evidenceList ? `Подходящие: ${evidenceList}` : ""}`)
          throw new Error(`recovery__resolve: evidenceCallId не найден среди вызовов текущего хода. ${evidenceList ? `Подходящие: ${evidenceList}` : "Сначала прочитай целевой файл инструментом чтения, затем укажи его callId."}`)
        }
        resolveToolAction(ctx.chat.id, a.runId, a.callId, a.outcome as "completed" | "not_performed", JSON.stringify({ explanation: a.explanation, tool: evidence.name, args: evidence.args, result: evidence.result }))
        result = a.outcome === "completed" ? "Действие подтверждено выполненным. Не повторяй его, продолжай оставшуюся работу." : "Отсутствие эффекта подтверждено проверкой. Можно выполнить необходимое действие."
        result += "\nОставшиеся действия для проверки: " + ctx.recoveryContext()
        ok = true
        ctx.state.recoveryRefusals = 0
      }
    } catch (error) { result = error instanceof Error ? error.message : String(error) }
    // ТЗ-АРХ-2 (P0-5 / A-11): recovery__resolve коммитится ЕДИНОЙ точкой
    // commitToolOutcome — loopGuard видит повторные ошибочные вызовы.
    return { ...toolOutcome({ ok, isError: !ok, content: result }), checkpointAfterCommit: true, excludeFromFailStreak: true }
  }

  /* ---------- Ступень 3b: блокировка записи ------------------------------- */
  if (!isReadOnlyCall(call, ctx.toolDescByName.get(call.name)) && !isMetaCall(call) && ctx.unresolvedActions().length) {
    ctx.state.recoveryRefusals++
    const lastReadEvidence = ctx.records.filter(record => !record.isError && isReadOnlyCall({ name: record.name, arguments: safeParseRecordArgs(record.args) }, ctx.toolDescByName.get(record.name)) && !isMetaRecord(record.name, record.args) && record.name !== "recovery__resolve").at(-1)?.callId
    const refusal = recoveryRefusalNote(ctx.state.recoveryRefusals, ctx.unresolvedActions(), lastReadEvidence)
    const result = "Сначала установи результат прерванного действия инструментами чтения и recovery__resolve. Запись пока не выполняется. Данные журнала: " + ctx.recoveryContext() + refusal.note
    const base = { ...toolOutcome({ ok: false, isError: true, content: result }), excludeFromFailStreak: true }
    if (refusal.stop) {
      // ТЗ-АРХ-2 (P0-4 / A-08): батч закрывается заглушками в finally
      // КАРКАСА до finishRun — не вручную.
      ctx.emit({ type: "note", text: "recovery-stuck: запись отклонена слишком много раз подряд, ход остановлен" })
      return { ...base, stopReason: "recovery-stuck" as const, stopText: "Ход остановлен (recovery-stuck): есть неподтверждённое прерванное действие, а модель не вызвала recovery__resolve. Состояние задач сохранено." }
    }
    return base
  }

  /* ---------- Ступень 4c: ask_user ---------------------------------------- */
  if (call.name === "ask_user") {
    const t0 = Date.now()
    const rawArgs = call.arguments ?? {}
    const question = String((rawArgs as Record<string, unknown>).question ?? "").trim()
    const rawOptions = (rawArgs as Record<string, unknown>).options
    const options = Array.isArray(rawOptions)
      ? rawOptions.map(o => String(o).trim()).filter(Boolean).slice(0, 6)
      : []
    if (!question) return { ...toolOutcome({ ok: false, isError: true, content: "ask_user: нужен непустой question" }), excludeFromFailStreak: true }
    let answerText: string
    const cards: AgentMessage[] = []
    if (ctx.liveContinuation() && !ctx.state.destructiveEscalation) {
      answerText = PERSIST_AUTO_ANSWER
      cards.push({ role: "question-request", callId: call.id, question, options, at: Date.now() }, { role: "question-answer", callId: call.id, answer: answerText, auto: true, at: Date.now() })
      ctx.emit({ type: "note", text: "режим «Добиваться окончания»: на вопрос агента автоматически отвечено «Реши сама, как лучше»" })
    } else {
      if (ctx.state.destructiveEscalation) {
        // c20 (аудит c19, P1): после блокировки разрушительной команды вопрос
        // модели — РЕАЛЬНАЯ эскалация: автоответ зацикливал модель.
        ctx.emit({ type: "note", text: `режим «Добиваться окончания»: вопрос о разрушительной операции («${ctx.state.destructiveEscalation}») передан пользователю — автоответ отключён` })
      }
      answerText = await ctx.askQuestion(call.id, question, options)
      if (ctx.run.abort.signal.aborted) return { ...toolOutcome({ ok: true, content: `Ответ пользователя: ${answerText}`, durationMs: Date.now() - t0 }), abortExit: true, excludeFromFailStreak: true }
      // tz13-c20 (P2): эскалация исчерпана ответом пользователя.
      ctx.state.destructiveEscalation = null
    }
    // ТЗ-АРХ-3 (P1-3): карточки возвращаются декларативно; ЕДИНЫЙ чекпоинт
    // commitToolOutcome пишет их на диск ПОСЛЕ пуша в chat.messages —
    // преждевременный commitTurnRuntimeSync удалён.
    // ТЗ-АРХ-4-АУДИТ (P0-02/§6.6): автоответ режима «Добиваться окончания»
    // маркируется как РЕШЕНИЕ СИСТЕМЫ — не «Ответ пользователя». Подлинного
    // решения человека не было, и модель обязана это видеть; вопрос
    // (question-request/question-answer карточки) остаётся в истории.
    const persistAutoAnswered = cards.length > 0 && cards.some(card => card.role === "question-answer" && card.auto === true)
    const answerPrefix = persistAutoAnswered
      ? "Решение системы (автоответ режима «Добиваться окончания» — ответа пользователя не было): "
      : "Ответ пользователя: "
    return { ...toolOutcome({ ok: true, content: `${answerPrefix}${answerText}`, durationMs: Date.now() - t0 }), askUserCards: cards.length ? cards : undefined, checkpointAfterCommit: cards.length > 0 || undefined }
  }

  /* ---------- Ступень 4d: notes__* ---------------------------------------- */
  if (call.name.startsWith("notes__")) {
    const t0 = Date.now()
    const res = applyNotesTool(ctx.chat.id, call.name, call.arguments ?? {})
    return toolOutcome({ ok: res.ok, isError: !res.ok, content: res.text, durationMs: Date.now() - t0 })
  }

  /* ---------- Ступень 4e: tasks__* ---------------------------------------- */
  if (call.name === "tasks__set" || call.name === "tasks__advance") {
    const t0 = Date.now()
    const res = ctx.applyTaskTool(call.name, call.arguments ?? {})
    const closed = res.ok && call.name === "tasks__advance"
      ? (ctx.chat.tasks ?? []).filter(t => t.status === "done").at(-1)?.text ?? "задача"
      : undefined
    // ТЗ-АРХ-2 (P0-4/P0-5): verdict stop/switch и контрольная точка Надзирателя
    // — в ЕДИНОМ каркасе executeToolBatch; ветка только возвращает исход.
    return { ...toolOutcome({ ok: res.ok, isError: !res.ok, content: res.text, durationMs: Date.now() - t0 }), closedTaskText: closed }
  }

  return null
}

/**
 * ТЗ-АРХ-3 (§3.2.2): локальное выполнение tasks__set / tasks__advance —
 * вынесено из session.ts (бюджет строк KPI §3.0). Обновляет chat.tasks,
 * сохраняет чат (коллбэк commit) и шлёт SSE «tasks» (коллбэк emitTasks),
 * чтобы панель обновилась мгновенно.
 */
export function applyTaskToolLocal(
  params: {
    name: "tasks__set" | "tasks__advance"
    args: Record<string, unknown>
    commit: () => void
    emitTasks: (tasks: NonNullable<AgentChat["tasks"]>) => void
  },
  chat: AgentChat,
): { ok: boolean; text: string } {
  const now = Date.now()
  if (params.name === "tasks__set") {
    // Д3 (P1): толерантный разбор (массив, JSON-строка, строки по переносам);
    // при неудаче — отказ с ожидаемым форматом и полученным типом, чтобы
    // модель исправила аргумент за один шаг, а не падала одинаково трижды.
    const { texts, received } = parseTasksArg(params.args.tasks)
    if (!texts.length) {
      const preview = typeof params.args.tasks === "string" ? params.args.tasks.slice(0, 120) : JSON.stringify(params.args.tasks)?.slice(0, 120)
      return { ok: false, text: `tasks__set: нужен непустой массив строк tasks — передайте tasks: ["шаг 1", "шаг 2", …]. Получено: ${received}${preview ? ` (${preview})` : ""}` }
    }
    chat.tasks = texts.map((text, i) => ({
      text,
      status: i === 0 ? "in-progress" : "todo",
      // startedAt только у активного шага: у todo его нет, пока не возьмут в работу.
      ...(i === 0 ? { startedAt: now } : {}),
    }))
  } else {
    const tasks = chat.tasks ?? []
    // Активный шаг; если его нет — берём первый брошенный прошлым ходом:
    // новый ход обязан иметь возможность добить список, а не упираться в
    // «нет задачи в работе» из-за того, что предыдущий ход оборвался.
    let cur = tasks.findIndex((t) => t.status === "in-progress")
    if (cur < 0) cur = tasks.findIndex((t) => t.status === "stalled")
    const active = tasks[cur]
    if (!active) return { ok: false, text: "tasks__advance: нет задачи в работе — сначала вызови tasks__set" }
    // Шаг мог быть переоткрыт после обрыва: тогда startedAt указывает на
    // брошенную попытку, и без сброса в панель попали бы часы простоя.
    if (active.status === "stalled") {
      active.startedAt = now
      delete active.stalledReason
    }
    active.status = "done"
    // Время шага считаем от взятия в работу; для старых чатов без startedAt — 0.
    active.durationMs = active.startedAt != null ? now - active.startedAt : 0
    // Следующим в работу идёт первый ещё не выполненный шаг после текущего:
    // после обрыва хвост списка помечен «stalled», а не «todo».
    const next = tasks.find((t, i) => i > cur && t.status !== "done")
    if (next) {
      next.status = "in-progress"
      next.startedAt = now
      delete next.durationMs
      delete next.stalledReason
    }
    chat.tasks = tasks
  }
  params.commit()
  params.emitTasks(chat.tasks)
  const done = chat.tasks.filter((t) => t.status === "done").length
  return { ok: true, text: `список задач обновлён: ${done}/${chat.tasks.length} выполнено\n${JSON.stringify(chat.tasks)}` }
}
