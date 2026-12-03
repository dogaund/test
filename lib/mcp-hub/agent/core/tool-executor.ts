import type { ChatMessage, ToolCall, ToolDef } from "../../protocol"
import type { ToolCallRecord, AgentChat, AgentProject, AgentMessage } from "../types"
import type { TurnEndReason } from "../turn-budget"
import type { TurnTranscript } from "./transcript"
import type { ToolCatalog, ToolVisibilityContext } from "./tool-catalog"
import type { ActiveRun, EndpointLease, AgentEvent } from "../session-types"
import type { TurnConfig } from "./turn-config"
import type { ContextBudget } from "../context-budget"
import type { LoopGuardState } from "../loop-guard"
import { observeCall, loopGuardHintText } from "../loop-guard"
import { effectiveCalls, toolParts } from "../../effective-calls"
import { isDelegationCall } from "../delegation-context"
import { isReadOnlyCall, isConsoleCall } from "../classify"
import { classifyWriteCall } from "../../delegate/file-edits"
import { browserPanelContext } from "../browser-panel-context"
import { raceAbort } from "../session-utils"
import { beginToolAction, discardToolAction, finishToolAction, unresolvedToolActions } from "../tool-action-journal"
import { isPreExecutionError } from "../../pre-execution-error"
import type { resolveCodeIndexSettings } from "../../config"
import { toolOutcome, batchStubsFor, type ToolExecutionOutcome } from "./batch-contract"
import { largeFileSkeletonGuard, consumePatchCredit, checkRouterFirewall, destructiveShellInPersistMode, planModeBlocksCall, prefetchParallelReads, toolAccessDenial, type ToolGuardState } from "./tool-guards"
import { dispatchSessionTool } from "./session-tools"
import type { TurnState } from "./turn-state"
import path from "node:path"
import type { DelegateHost } from "../../delegate/host"
import { snapshotBefore } from "./effect-receipts"
import { ingestHubResult, reserveChildLedger, settleChildLedger } from "./tool-ingest"
import { evaluatePermissionAll, hardDenyMessage, hardDenyReason, ruleDenyMessage } from "../../pipeline/permissions"
import { runPostToolBatchHooks } from "../../pipeline/hooks"
import { resourceLinkLine } from "../../pipeline/result-text"
import type { ProcessOutcome } from "../../process-outcome"

export { prefetchParallelReads }
export type { ToolGuardState }

/**
 * ТЗ-АРХ-1, Столп 3 (§3.7) + ТЗ-АРХ-2 (§3.2) + ТЗ-АРХ-3 (§3.1.1–3.1.2, §3.2.1):
 * ЕДИНЫЙ каркас исполнения батча инструментов.
 *
 * ТЗ-АРХ-3 закрывает критические дефекты tz14-arch2:
 *  - **NEW P0-1:** `taskId` вычисляется ДО `browserPanelContext.run(...)` —
 *    TDZ-краш `ReferenceError: Cannot access 'taskId' before initialization`
 *    на каждом вызове с `host.captureBaseline` устранён.
 *  - **NEW P0-2:** `observeCall(loopGuard)` вызывается РОВНО ОДИН раз на
 *    исход — строго в `commitToolOutcome` (Stage 6 возвращает только
 *    декларативный `loopGuardMeta`); подсказка дописывается в message/record
 *    ДО пуша и SSE tool-end.
 *  - **NEW P1-2:** `loopGuardStop` НЕМЕДЛЕННО прерывает остаток батча —
 *    оставшиеся вызовы закрываются заглушками в `finally`, а не исполняются.
 *  - **NEW P1-3:** ask_user-карточки пишутся на диск единым чекпоинтом ПОСЛЕ
 *    пуша (см. core/session-tools.ts).
 *
 * Декомпозиция §3.2.1: чистые предикаты охраны — в `core/tool-guards.ts`,
 * сессионные инструменты — в `core/session-tools.ts`; здесь — только каркас,
 * Stage 6 (hub-исполнение) и ЕДИНСТВЕННАЯ точка коммита.
 */

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.2): контекст батча — все зависимости диспетчера, которые
 * прежде были неявными замыканиями цикла session.ts.
 * ------------------------------------------------------------------------- */

export interface ToolBatchContext {
  run: ActiveRun
  chat: AgentChat
  project: AgentProject
  transcript: TurnTranscript
  messages: ChatMessage[]
  tools: ToolDef[]
  toolDescByName: Map<string, string | undefined>
  records: ToolCallRecord[]
  turnCatalog: ToolCatalog
  turnVisibility: ToolVisibilityContext
  loopGuard: LoopGuardState
  prefetched: Map<string, Awaited<ReturnType<DelegateHost["runTool"]>>>
  contextBudgets: Map<string, ContextBudget>
  state: ToolGuardState
  /** ARCH5 §3.2.1: замороженный конфиг хода — единственный источник настроек и экспериментов (R8). */
  config: TurnConfig
  supervised: boolean
  canDelegate: boolean
  routerReadFirewall: boolean
  routerDirectTokens: number
  routerDirectCalls: number
  codeIndexSettings: ReturnType<typeof resolveCodeIndexSettings>
  forcedModel: string | null
  requireVision: boolean
  currentUserMessage?: ChatMessage
  finalText: string
  turnThinking: string
  /** ТЗ-АРХ-3 (P0-5): ЕДИНЫЙ владелец аренды/роли хода (core/turn-state.ts). */
  turn: TurnState
  /** Текст остановки хода по loop-guard (finishRun из каркаса батча). */
  loopGuardStopText: string
  // ---- коллбэки сессии (замыкания над состоянием хода) ----
  emit: (event: AgentEvent) => void
  host: DelegateHost
  acquire: (pool: "worker" | "router", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean; exclude?: string | string[]; excludePairs?: string[]; excludeProviders?: string[]; maxOutputTokens?: number }) => EndpointLease | null
  /** Учёт серии провалов подряд: «switch» — модель сменена, «stop» — потолок. */
  noteToolOutcome: (ok: boolean) => "go" | "switch" | "stop"
  checkpoint: () => void
  commitTurnRuntimeSync: (chat: AgentChat) => void
  estimateTokens: () => number
  unresolvedActions: () => ReturnType<typeof unresolvedToolActions>
  recoveryContext: () => string
  leaseModel: () => string
  argsForCall: (call: ToolCall) => Record<string, unknown>
  applyTaskTool: (name: string, args: Record<string, unknown>) => { ok: boolean; text: string }
  askQuestion: (callId: string, question: string, options: string[]) => Promise<string>
  askConfirm: (call: ToolCall, argsJson: string) => Promise<{ approved: boolean; alwaysAllow?: boolean }>
  needsConfirm: (call: ToolCall, desc: string | undefined) => boolean
  describeImagesViaVisionPool: (images: Array<{ mimeType: string; data: string }>) => Promise<{ model?: string; text: string; delegationsUsed: number }>
  hydrateScoutTargets: (resultText: string) => Promise<NonNullable<ChatMessage["economyFileSnapshots"]> | undefined>
  trackToolIo: (promise: Promise<unknown>) => void
  workerScoutAvailable: () => boolean
  /** Тумблер «Добиваться окончания» — ЖИВЬЁМ (событие хода), не снимок старта хода. */
  liveContinuation: () => boolean
  /** Идентификатор задач FileBaseline (agent_<chatId>). */
  taskId: () => string
  /** Номер текущей итерации хода. */
  currentIter: () => number
  /** Закрытие журнала пишущего действия после коммита (completed). */
  finishToolAction: (callId: string) => void
  /** Контрольная точка Надзирателя после tasks__advance (вето/приёмка). */
  afterTaskAdvanceCommit?: (call: ToolCall, closed: string) => Promise<{ skipRestOfBatch?: boolean; stopReason?: TurnEndReason; stopText?: string }>
  /** Текст остановки по потолку провалов (tool-fail-cap). */
  toolFailCapText: string
}

export interface ToolBatchResult {
  stopReason?: TurnEndReason
  stopText?: string
  switchModelRequested: boolean
  loopGuardStop: boolean
}

/** Исход одного вызова, возвращаемый диспетчером (до коммита). */
export interface DispatchOutcome extends ToolExecutionOutcome {
  /** Кастомное tool-сообщение (recall/veto и т.п.). */
  message?: ChatMessage
  record?: Partial<ToolCallRecord>
  /** Дополнения SSE tool-end (дифф/картинки/vision-метки основного пути). */
  toolEndExtras?: { fileDiff?: string; images?: Array<{ mimeType: string; data: string; url?: string }>; visionPath?: "self" | "delegated" | "dropped"; visionModel?: string }
  /** Чекпоинт хода сразу после коммита (recall/recovery/исполнение). */
  checkpointAfterCommit?: boolean
  /** Прервать выполнение ДО коммита (abort посреди подтверждения). */
  abortExit?: boolean
  /** Закрытая задача для контрольной точки Надзирателя. */
  closedTaskText?: string
  /** Служебный вопрос/ответ ask_user пишется карточками в чат. */
  askUserCards?: AgentMessage[]
  /** Закрыть журнал пишущего действия после коммита (completed). */
  finishActionAfterCommit?: boolean
  /** Служебный отказ (доступ/повтор id/пин режима/файрвол/recovery/ask/
   * skeleton): НЕ считается в серию провалов noteToolOutcome (модель не
   * виновата — как в исходном диспетчере); loopGuard видит его как раньше. */
  excludeFromFailStreak?: boolean
  /** ТЗ-АРХ-3 (P0-2): метаданные Stage 6 для ЕДИНСТВЕННОГО observeCall в
   * commitToolOutcome (write/exitFailed/развёрнутое имя и аргументы). */
  loopGuardMeta?: {
    tool: string
    args: string
    isError: boolean
    exitFailed: boolean
    write: boolean
    rawResultText: string
  }
}

/**
 * ЕДИНАЯ точка коммита исхода инструмента: транскрипт + запись хода +
 * loopGuard + SSE tool-end (+ опциональный чекпоинт). Единственное место
 * во всём батче, где существуют messages.push / records.push / tool-end.
 *
 * ТЗ-АРХ-3 (P0-2): observeCall(loopGuard) живёт ТОЛЬКО здесь — ровно один
 * вызов на исход. Подсказка hint дописывается в content/message ДО пуша
 * в историю и SSE (модель видит её в том же tool-результате).
 */
function commitToolOutcome(call: ToolCall, outcome: DispatchOutcome, ctx: ToolBatchContext, committedIds: Set<string>): void {
  const isError = outcome.isError
  if (ctx.config.runtime.experiments.loopGuard) {
    const meta = outcome.loopGuardMeta
    const decision = observeCall(ctx.loopGuard, meta
      ? { tool: meta.tool, args: meta.args, isError: meta.isError, exitFailed: meta.exitFailed, write: meta.write, resultText: meta.rawResultText }
      : { tool: call.name, args: JSON.stringify(call.arguments ?? {}), isError, resultText: outcome.content })
    if (decision.hint) {
      const hint = "\n" + loopGuardHintText(decision.reason)
      outcome.content += hint
      if (outcome.message) outcome.message = { ...outcome.message, content: (outcome.message.content ?? "") + hint }
    }
    if (decision.stop) ctx.state.loopGuardStop = true
  }
  if (outcome.message) ctx.transcript.append(outcome.message)
  else ctx.transcript.append({ role: "tool", content: outcome.content, toolCallId: call.id, toolName: call.name, ...(isError ? { economyError: true } : {}) })
  ctx.records.push({ callId: call.id, name: call.name, args: JSON.stringify(call.arguments ?? {}), result: outcome.content, isError, durationMs: outcome.durationMs, at: Date.now(), ...outcome.record })
  committedIds.add(call.id)
  ctx.emit({
    type: "tool-end", callId: call.id, name: call.name, ok: outcome.ok, result: outcome.content, durationMs: outcome.durationMs,
    ...(outcome.toolEndExtras ?? {}),
  })
  if (outcome.askUserCards) for (const card of outcome.askUserCards) ctx.chat.messages.push(card)
  if (outcome.finishActionAfterCommit) ctx.finishToolAction(call.id)
  if (outcome.checkpointAfterCommit) ctx.checkpoint()
}

/**
 * ТЗ-АРХ-2 (§3.2): единый каркас исполнения батча. Строгий порядок:
 * диспетчер (без побочных коммитов) → ЕДИНЫЙ коммит → немедленное
 * прерывание по loopGuardStop → учёт серии провалов → явные остановки →
 * гарантированные заглушки в finally (A-08 навсегда).
 */
export async function executeToolBatch(toolCalls: ToolCall[], ctx: ToolBatchContext): Promise<ToolBatchResult> {
  const committedIds = new Set<string>()
  let skipRestOfBatch = false
  let stopReason: TurnEndReason | undefined
  let stopText: string | undefined
  let switchModelRequested = false
  try {
    for (const call of toolCalls) {
      if (skipRestOfBatch || ctx.run.abort.signal.aborted) break
      // gpt-oss-модели приклеивают к имени служебные маркеры Harmony-формата
      // («fs__read_file<|channel|>commentary») — отрезаем всё с первого «<|».
      const harmonyIdx = call.name.indexOf("<|")
      if (harmonyIdx > 0) call.name = call.name.slice(0, harmonyIdx).trim()
      // 1. Единый 6-ступенчатый диспетчер одного вызова (никогда не делает
      //    messages.push / records.push / finishRun — только возвращает исход).
      const outcome = await dispatchSingleTool(call, ctx)
      if (outcome.abortExit) break
      // ARCH7 §2.6 (7.6): хук PostToolBatch — один прогон проверок после пачки;
      // вывод — к последнему результату пачки ДО коммита (модель видит его тем же ответом).
      if (call === toolCalls[toolCalls.length - 1]) await appendPostToolBatchHooks(toolCalls, outcome, ctx)
      // 2. Единая точка коммита (транскрипт + записи + loopGuard + SSE).
      commitToolOutcome(call, outcome, ctx, committedIds)
      // ТЗ-АРХ-3 (P1-2): loopGuardStop прерывает остаток батча НЕМЕДЛЕННО —
      // call2..callN не исполняются, а закрываются заглушками в finally.
      if (ctx.state.loopGuardStop) {
        stopReason = "loop-guard"
        stopText = ctx.loopGuardStopText
        break
      }
      // 3. Единый учёт серии провалов. loopGuard (A-11) видит ВСЕ исходы —
      //    включая служебные отказы (commitToolOutcome); серия провалов
      //    noteToolOccurrences — только для настоящих исходов исполнения
      //    (notes/tasks/основной путь), служебные отказы исключены.
      const verdict = outcome.excludeFromFailStreak ? "go" as const : ctx.noteToolOutcome(outcome.ok)
      if (verdict === "switch") {
        skipRestOfBatch = true
        switchModelRequested = true
      }
      if (verdict === "stop") {
        stopReason = "tool-fail-cap"
        stopText = ctx.toolFailCapText
        break
      }
      // 4. Явная остановка от самого обработчика (recovery-stuck).
      if (outcome.stopReason) {
        stopReason = outcome.stopReason
        stopText = outcome.stopText
        break
      }
      if (outcome.skipRestOfBatch) skipRestOfBatch = true
      // 5. Контрольная точка Надзирателя после успешного tasks__advance:
      //    вето атомарно правит уже закоммиченный tool-результат.
      if (ctx.supervised && outcome.ok && outcome.closedTaskText && ctx.afterTaskAdvanceCommit) {
        const review = await ctx.afterTaskAdvanceCommit(call, outcome.closedTaskText)
        if (review.skipRestOfBatch) skipRestOfBatch = true
        if (review.stopReason) { stopReason = review.stopReason; stopText = review.stopText; break }
      }
    }
  } finally {
    // 6. ГАРАНТИРОВАННОЕ закрытие батча (фикс A-08 — конструктивно): любой
    //    невыполненный call.id получает tool-заглушку ДО возврата.
    const reason = stopReason
      ? `не выполнено: ход остановлен (${stopReason})`
      : skipRestOfBatch
        ? "не выполнено: смена модели / прерывание пачки"
        : "не выполнено: ход прерван до исполнения вызова"
    for (const stub of batchStubsFor(toolCalls, committedIds, reason)) {
      ctx.transcript.append(stub.message)
      ctx.records.push(stub.record)
      ctx.emit({ type: "tool-end", callId: stub.record.callId, name: stub.record.name, ok: false, result: reason, durationMs: 0 })
    }
  }
  return {
    stopReason,
    stopText,
    switchModelRequested,
    loopGuardStop: ctx.state.loopGuardStop,
  }
}

/** ARCH7 §2.6 (7.6): PostToolBatch проекта — мягко (сбой хука не роняет пачку). */
async function appendPostToolBatchHooks(toolCalls: ToolCall[], outcome: DispatchOutcome, ctx: ToolBatchContext): Promise<void> {
  const hooks = ctx.project.settings.hooks
  if (!hooks?.PostToolBatch?.length) return
  const note = await runPostToolBatchHooks(hooks, toolCalls.map(call => ({ name: call.name, arguments: call.arguments ?? {} })), ctx.project.dir, ctx.run.abort.signal).catch(() => null)
  if (!note) return
  outcome.content += `\n${note}`
  if (outcome.message) outcome.message = { ...outcome.message, content: `${outcome.message.content ?? ""}\n${note}` }
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.2) / ТЗ-АРХ-3 (§3.2.1): 6-ступенчатый диспетчер ОДНОГО вызова.
 * Ступени: 1 AccessMiddleware → 2 IdempotencyMiddleware → 3–4 SessionTools
 * (core/session-tools.ts) → 4f+5 Guards (core/tool-guards.ts) → 6 HubExecution
 * + ToolResultIngestor. ЖЁСТКОЕ ПРАВИЛО: внутри — НИ ОДНОГО messages.push /
 * records.push / emit("tool-end") / finishRun; только возврат исхода.
 * ------------------------------------------------------------------------- */
async function dispatchSingleTool(call: ToolCall, ctx: ToolBatchContext): Promise<DispatchOutcome> {
  /* ---------- Ступень 1: AccessMiddleware (единая матрица ToolCatalog) --- */
  // hasUnresolvedRecovery живой: прерванное действие может появиться ПОСРЕДИ
  // хода (обрыв write) — recovery__resolve обязан стать доступным без
  // пересборки схем (B-05 без ложных отказов).
  ctx.turnVisibility.hasUnresolvedRecovery = ctx.unresolvedActions().length > 0
  // ТЗ V39-09: ЕДИНЫЙ план допуска (тот же, что у префетча) — обёртка И
  // каждый внутренний вызов call_tool/batch_call проходят одну матрицу.
  const denial = toolAccessDenial(call, {
    turnCatalog: ctx.turnCatalog,
    turnVisibility: ctx.turnVisibility,
    tools: ctx.tools,
    restrictToPublished: !!ctx.run.prepared || ctx.turnVisibility.requestExclusions.size > 0,
    poolMode: ctx.project.settings.poolMode,
    workerScoutAvailable: ctx.workerScoutAvailable(),
  })
  if (denial) return { ...toolOutcome({ ok: false, isError: true, content: denial }), excludeFromFailStreak: true }
  // ARCH7 §2.6 (стадия access конвейера на стороне водителя чата): правила
  // проекта deny/ask/allow по КАЖДОМУ внутреннему вызову обёрток. Запрет
  // монотонен; ask/allow решает ступень подтверждения ниже. Хаб применяет те же
  // правила ещё раз (permissions в контексте вызова) — к шагам batch_call и цели call_tool.
  const permissionCtx = { projectDir: ctx.project.dir }
  const permission = evaluatePermissionAll(ctx.project.settings.permissions, effectiveCalls(call), permissionCtx)
  if (permission?.kind === "deny") return { ...toolOutcome({ ok: false, isError: true, content: ruleDenyMessage(permission.rule) }), excludeFromFailStreak: true }

  /* ---------- Ступень 2: IdempotencyMiddleware --------------------------- */
  const argsJson = JSON.stringify(call.arguments ?? {})
  const desc = ctx.toolDescByName.get(call.name)
  const repeated = ctx.records.find(record => record.callId === call.id)
  if (repeated) {
    const same = repeated.name === call.name && repeated.args === argsJson
    const result = same ? repeated.result : "Повторный идентификатор вызова с другими аргументами: действие не выполнено"
    return { ...toolOutcome({ ok: same && !repeated.isError, isError: !same || repeated.isError, content: result }), excludeFromFailStreak: true }
  }

  /* ---------- Ступени 3–4: сессионные инструменты (session-tools) -------- */
  const sessionOutcome = await dispatchSessionTool(call, ctx)
  if (sessionOutcome) return sessionOutcome

  /* ---------- Ступень 4f: вторая линия защиты режима плана --------------- */
  if (planModeBlocksCall(call, desc, ctx.config.policy.access.readOnly)) {
    return { ...toolOutcome({ ok: false, isError: true, content: "заблокировано режимом плана: доступны только инструменты чтения" }), excludeFromFailStreak: true }
  }

  /* ---------- Ступень 5a: GuardMiddleware — patch-кредит ----------------- */
  const consoleCall = isConsoleCall(call)
  const creditedRead = consumePatchCredit(call, ctx.state, ctx.project.dir, ctx.config.runtime.patchReadCredit)

  /* ---------- Ступень 5b: GuardMiddleware — файрвол ROUTER --------------- */
  if (!creditedRead) {
    const firewallRefusal = checkRouterFirewall({
      call, desc, state: ctx.state, records: ctx.records,
      routerReadFirewall: ctx.routerReadFirewall, poolMode: ctx.project.settings.poolMode, canDelegate: ctx.canDelegate,
      routerDirectTokens: ctx.routerDirectTokens, routerDirectCalls: ctx.routerDirectCalls,
    })
    // Файрвол — ПРАВИЛО хода, а не сбой модели: серия провалов не растёт.
    if (firewallRefusal) return { ...toolOutcome({ ok: false, isError: true, content: firewallRefusal }), excludeFromFailStreak: true }
  }

  /* ---------- Ступень 5c: GuardMiddleware — Large-File Skeleton Guard ---- */
  // ТЗ-АРХ-2 (§4.1): перехват полного чтения и ШИРОКОГО read_file_range.
  // ТЗ-АРХ-3 (P0-4): узкие диапазоны (width <= threshold) проходят —
  // единый предикат extractSkeletonReadTargets в core/tool-guards.ts.
  if (ctx.config.policy.context.skeletonGuard && !consoleCall && !creditedRead) {
    const skeleton = await largeFileSkeletonGuard(call, {
      project: ctx.project, state: ctx.state, codeIndexSettings: ctx.codeIndexSettings,
      observeEconomyCounter: (counter, value) => ctx.run.usageMeter.observeEconomyCounter(counter, value),
    })
    if (skeleton) return { ...toolOutcome({ ok: true, content: skeleton }), excludeFromFailStreak: true }
  }

  /* ---------- Ступень 5d: GuardMiddleware — разрушительные команды ------- */
  const destructive = destructiveShellInPersistMode(call, ctx.liveContinuation())
  if (destructive) {
    ctx.state.destructiveEscalation = destructive
    const msg =
      `команда заблокирована в режиме «Добиваться окончания» (подтверждения выключены): разрушительная операция «${destructive}». ` +
      "Выполни задачу без неё; если операция действительно необходима — попроси пользователя через ask_user (вопрос дойдёт до него карточкой) или предложи выключить режим «Добиваться окончания»."
    return { ...toolOutcome({ ok: false, isError: true, content: msg }), excludeFromFailStreak: true }
  }

  /* ---------- Ступень 5d': жёсткий запрет хаба (ARCH7 §2.6) --------------- */
  // Неотключаемый список (корень диска, домашний каталог, .git, rm -rf за
  // пределами проекта). Стоит ПОСЛЕ блокировки «Добиваться окончания»: там
  // модель получает подсказку эскалации через ask_user.
  const hardDeny = effectiveCalls(call).map(inner => hardDenyReason(inner, permissionCtx)).find((reason): reason is string => !!reason)
  if (hardDeny) return { ...toolOutcome({ ok: false, isError: true, content: hardDenyMessage(hardDeny) }), excludeFromFailStreak: true }

  /* ---------- Ступень 5e: подтверждение опасного инструмента ------------ */
  // ARCH7 §2.6: правило ask спрашивает всегда; allow снимает обычный вопрос
  // об опасном инструменте (но не жёсткий запрет и не deny — они выше).
  if (permission?.kind === "ask" || (permission?.kind !== "allow" && ctx.needsConfirm(call, desc))) {
    const answer = await ctx.askConfirm(call, argsJson)
    if (ctx.run.abort.signal.aborted) return { ...toolOutcome({ ok: false, isError: true, content: "не выполнено: ход прерван" }), abortExit: true, excludeFromFailStreak: true }
    if (!answer.approved) return { ...toolOutcome({ ok: false, isError: true, content: "отклонено пользователем" }), excludeFromFailStreak: true }
    if (answer.alwaysAllow) {
      ctx.chat.alwaysAllowedTools = [...(ctx.chat.alwaysAllowedTools ?? []), call.name]
      ctx.commitTurnRuntimeSync(ctx.chat)
    }
  }

  /* ---------- Ступень 6: HubExecution + ToolResultIngestor -------------- */
  // ТЗ-АРХ-3 (P0-1): taskId вычисляется ДО browserPanelContext.run(...) —
  // AsyncLocalStorage.run выполняет коллбэк синхронно, и прежний порядок
  // гарантированно ронял каждый вызов с host.captureBaseline в TDZ.
  const taskId = ctx.taskId()
  if (!ctx.prefetched.has(call.id)) ctx.emit({ type: "tool-start", callId: call.id, name: call.name, args: argsJson })
  browserPanelContext.run({ chatId: ctx.chat.id, allowedServers: ctx.project.settings.toolServers, projectDir: ctx.project.dir, caller: "agent" }, () => ctx.host.captureBaseline?.(taskId, call.name, call.arguments ?? {}))
  const t0 = Date.now()
  let resultText: string
  let isError = false
  let visionUsed: string | undefined
  let visionPath: "self" | "delegated" | "dropped" | undefined
  let recordImages: Array<{ mimeType: string; data: string; url?: string }> | undefined
  let callOutcomes: ChatMessage["economyCallOutcomes"]
  let actionStarted = false
  // ТЗ V39-01: снимок «до» для квитанции эффекта — хэши целевых файлов ДО
  // исполнения; «после» снимается с диска после вызова (не по словам инструмента).
  const effectTargets = [...new Set(effectiveCalls(call).flatMap(inner => classifyWriteCall(inner.name, inner.arguments)?.paths ?? []))]
  const effectBefore = effectTargets.length && !ctx.prefetched.has(call.id) ? snapshotBefore(ctx.project.dir, effectTargets) : undefined
  let processes: ProcessOutcome[] | undefined
  // ТЗ V39-06: делегирование — дочерний канал журнала цели (core/tool-ingest.ts).
  let childTicket: { id: number } | null = null
  let callArgs = ctx.argsForCall(call)
  if (isDelegationCall(call) && ctx.run.ledger && !ctx.prefetched.has(call.id)) {
    const child = reserveChildLedger(ctx, callArgs)
    if (child.refusal) return { ...toolOutcome({ ok: false, isError: true, content: child.refusal }), excludeFromFailStreak: true }
    childTicket = child.ticket
    callArgs = child.callArgs
  }
  try {
    // Журнал действий открывается только для настоящих записей (чтение через
    // обёртку call_tool/batch_call — тоже чтение).
    if (!isReadOnlyCall(call, desc)) {
      // ТЗ V39-07: операция несёт проект и область (абс. пути записи; пусто —
      // весь проект): конфликтующая запись другого чата ждёт сверки.
      if (!beginToolAction(ctx.chat.id, ctx.run.runId, call.id, call.name, call.arguments ?? {}, { projectId: ctx.project.id, scope: effectTargets.map(t => path.resolve(ctx.project.dir, t)) })) throw new Error("Повторный идентификатор вызова: действие не выполнено")
      actionStarted = true
    }
    const res = ctx.prefetched.get(call.id) ?? await raceAbort(
      (() => {
        const toolPromise = ctx.host.runTool(
          call.name,
          callArgs,
          ctx.run.abort.signal,
          { chatId: ctx.chat.id, allowedServers: ctx.project.settings.toolServers, projectDir: ctx.project.dir, caller: "agent", ...(ctx.project.settings.permissions ? { permissions: ctx.project.settings.permissions } : {}), ...(ctx.project.settings.hooks ? { hooks: ctx.project.settings.hooks } : {}) },
        )
        ctx.trackToolIo(toolPromise)
        return toolPromise
      })(),
      ctx.run.abort.signal,
    )
    isError = res.isError
    callOutcomes = res.callOutcomes
    // ТЗ V39-02: исход процесса — отдельно от isError MCP.
    processes = res.processes?.length ? res.processes : undefined
    resultText = res.content
      .map(b => (typeof b.text === "string" ? b.text : b.data ? `[двоичный блок ${b.mimeType ?? ""}]` : resourceLinkLine(b) ?? ""))
      .filter(Boolean)
      .join("\n")
    {
      const primaryBare = toolParts(call.name).tool
      if (primaryBare === "delegate_explore") ctx.run.usageMeter.observeEconomyCounter("scoutCalls")
      if (/^(?:read_(?:text_file|file|file_range|multiple_files)|get_file_contents?)$/i.test(primaryBare)) {
        const readTargets = effectiveCalls(call).flatMap(inner => [inner.arguments?.path, inner.arguments?.file_path, ...(Array.isArray(inner.arguments?.paths) ? inner.arguments.paths : [])]).filter((value): value is string => typeof value === "string")
        for (const target of readTargets.slice(0, 5)) {
          if (ctx.state.editedFiles.has(path.resolve(ctx.project.dir, target))) { ctx.run.usageMeter.observeEconomyCounter("reReadsAfterEdit"); break }
        }
      }
    }
    const images = res.content.filter(
      (b): b is typeof b & { data: string } =>
        typeof b.data === "string" && b.data.length > 0 && (b.mimeType ?? "").startsWith("image/"),
    )
    if (!isError && images.length > 0) {
      recordImages = images.map(b => ({ mimeType: b.mimeType ?? "image/png", data: b.data }))
      if (ctx.turn.lease.vision === "full") {
        visionPath = "self"
        ctx.emit({ type: "note", text: "скриншот передан рабочей модели напрямую (vision)" })
      } else {
        const seen = await ctx.describeImagesViaVisionPool(images.map(b => ({ mimeType: b.mimeType ?? "image/png", data: b.data })))
        ctx.state.visionDelegations = seen.delegationsUsed
        visionUsed = seen.model
        visionPath = seen.model ? "delegated" : "dropped"
        resultText = [resultText, seen.text].filter(Boolean).join("\n")
      }
    }
  } catch (err) {
    if (actionStarted && isPreExecutionError(err)) {
      try { discardToolAction(ctx.chat.id, ctx.run.runId, call.id) } catch (journalError) { ctx.host.logger.warn(`Не удалось снять запись о невыполненном вызове: ${String(journalError)}`) }
    } else if (actionStarted) {
      // ARCH7 7.6 (долг 7.4): «Стоп» пользователя — «отменено», а не «неизвестно» (сверка всё равно нужна).
      try { finishToolAction(ctx.chat.id, ctx.run.runId, call.id, ctx.run.abort.signal.aborted ? "cancelled" : "uncertain") } catch (journalError) { ctx.host.logger.warn(`Не удалось отметить неопределённый вызов: ${String(journalError)}`) }
    }
    isError = true
    resultText = err instanceof Error ? err.message : String(err)
  }
  const durationMs = Date.now() - t0
  // ТЗ V39-07: чтение во время сверки неизвестного исхода допустимо, но
  // явно помечается — модель не принимает прочитанное за подтверждённый итог.
  if (!isError && isReadOnlyCall(call, desc) && ctx.unresolvedActions().length > 0) {
    resultText = `[сверка: есть действие с неизвестным исходом — это чтение текущего состояния, не подтверждение той операции; записи заблокированы до recovery__resolve]\n${resultText}`
  }
  settleChildLedger(ctx, childTicket, resultText, isError)

  return ingestHubResult(call, ctx, {
    argsJson, taskId, resultText, isError, durationMs, effectTargets, effectBefore,
    visionUsed, visionPath, recordImages, callOutcomes, processes, actionStarted,
  })
}
