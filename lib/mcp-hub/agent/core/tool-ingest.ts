import path from "node:path"
import type { ChatMessage, ToolCall } from "../../protocol"
import { codeIndexFor } from "../../code-index/service"
import type { ProcessOutcome } from "../../process-outcome"
import { classifyWriteCall } from "../../delegate/file-edits"
import { effectiveCalls, toolParts } from "../../effective-calls"
import { readRangeInfo, captureFileReadsAsync } from "../file-observations"
import { detectExitFailure, isWriteLikeCall } from "../loop-guard"
import { archiveContextAsync } from "../context-archive"
import { saveArtifact } from "../context-artifacts"
import { bumpContextCounter } from "../context-journal"
import { isRecallToolName } from "../../defaults/core-tools"
import { resultKind, resultWindow } from "../context-result"
import { toArrivalKind } from "../context-policy"
import { estimateTextTokens } from "../token-estimate"
import { postPatchSyntaxNotes, POST_PATCH_CHECK_MAX_FILES } from "../post-patch-check"
import { browserPanelContext } from "../browser-panel-context"
import { budgetForProvider } from "../context-budget"
import { renderLineDiff, withDelegationField } from "../session-utils"
import { arrivalCapForInsertion } from "./context-engine"
import { truncateExpandCap } from "../context-methods"
import { ingestToolResult } from "./tool-result-ingestor"
import { toolOutcome } from "./batch-contract"
import { receiptsAfter, delegateReceipts, type snapshotBefore, type EffectReceipt } from "./effect-receipts"
import { delegateRecordHasAppliedEdits } from "./records"
import type { DispatchOutcome, ToolBatchContext } from "./tool-executor"

/* ARCH5 §3.5: вторая половина Stage 6 диспетчера (INGEST_RESULTS) и дочерний
 * канал журнала цели вынесены из tool-executor.ts (бюджет ≤ 550 строк). */

/** Факты исполнения Stage 6 (до нормализации результата). */
export interface HubExecutionFacts {
  argsJson: string
  taskId: string
  resultText: string
  isError: boolean
  durationMs: number
  effectTargets: string[]
  effectBefore?: ReturnType<typeof snapshotBefore>
  visionUsed?: string
  visionPath?: "self" | "delegated" | "dropped"
  recordImages?: Array<{ mimeType: string; data: string; url?: string }>
  callOutcomes?: ChatMessage["economyCallOutcomes"]
  processes?: ProcessOutcome[]
  actionStarted: boolean
}

/**
 * ARCH5 §3.3.2: INGEST_RESULTS — пост-обработка результата хабового вызова
 * (квитанции эффектов, дифф, кредиты чтения, реиндекс, микро-статус символов,
 * синтакс-заметки, arrival-кап policy.context, ToolResultIngestor, артефакт,
 * метаданные loop-guard). Ни одного коммита: только декларативный исход.
 */
export async function ingestHubResult(call: ToolCall, ctx: ToolBatchContext, facts: HubExecutionFacts): Promise<DispatchOutcome> {
  const { argsJson, taskId, isError, durationMs, effectTargets, effectBefore, visionUsed, visionPath, recordImages, callOutcomes, processes, actionStarted } = facts
  let resultText = facts.resultText
  if (ctx.run.workingSetPaths && ctx.currentIter() - (ctx.run.workingSetIteration ?? -Infinity) <= 10) {
    const reread = effectiveCalls(call).find(inner => /(^|__)read_file(_range)?$/.test(inner.name) && typeof (inner.arguments as Record<string, unknown> | undefined)?.path === "string")
    if (reread) {
      const readPath = path.resolve(ctx.project.dir, String((reread.arguments as { path: string }).path))
      if (ctx.run.workingSetPaths.has(readPath)) await bumpContextCounter(ctx.chat.id, "rereadAfterCompaction").catch(() => {})
    }
  }
  const unwrappedCalls = effectiveCalls(call)
  const primary = unwrappedCalls.length === 1 ? unwrappedCalls[0] : call
  // ТЗ V39-01: наблюдаемый эффект — квитанции по диску (агент) и
  // подтверждённые хабом правки делегата.
  const effects: EffectReceipt[] = [
    ...(effectBefore ? receiptsAfter(effectBefore, "tool") : []),
    ...(!isError && delegateRecordHasAppliedEdits({ name: call.name, args: argsJson, result: resultText, isError }) ? delegateReceipts(ctx.project.dir, resultText) : []),
  ]
  const primaryArgs = (primary.arguments ?? {}) as Record<string, unknown>
  let fileDiff: string | undefined
  const diffTargets: string[] = []
  if (typeof primaryArgs.path === "string") diffTargets.push(primaryArgs.path)
  else diffTargets.push(...(classifyWriteCall(primary.name, primaryArgs)?.paths ?? []))
  if (diffTargets.length && ctx.host.currentDiff) {
    const parts: string[] = []
    browserPanelContext.run({ chatId: ctx.chat.id, allowedServers: ctx.project.settings.toolServers, projectDir: ctx.project.dir, caller: "agent" }, () => {
      for (const target of diffTargets) {
        const diff = ctx.host.currentDiff!(taskId, target)
        if (diff?.hunks.length) parts.push(diffTargets.length > 1 ? `${target}:\n${renderLineDiff(diff)}` : renderLineDiff(diff))
      }
    })
    if (parts.length) fileDiff = parts.join("\n")
  }
  if (ctx.config.runtime.patchReadCredit && !isError) {
    for (const file of new Set(unwrappedCalls.flatMap(inner => classifyWriteCall(inner.name, inner.arguments)?.paths ?? []))) {
      const resolved = path.resolve(ctx.project.dir, file)
      ctx.state.patchReadCredits.set(resolved, (ctx.state.patchReadCredits.get(resolved) ?? 0) + 1)
    }
  }
  if (!isError) {
    // Телеметрия «перечитывание после правки» (economyCounters.reReadsAfterEdit).
    for (const inner of unwrappedCalls) for (const file of classifyWriteCall(inner.name, inner.arguments)?.paths ?? []) ctx.state.editedFiles.add(path.resolve(ctx.project.dir, file))
  }
  if (ctx.codeIndexSettings.enabled && !isError) {
    const writtenAll = [...new Set(unwrappedCalls.flatMap(inner => classifyWriteCall(inner.name, inner.arguments)?.paths ?? []))]
    if (writtenAll.length) {
      try {
        const reindex = codeIndexFor(ctx.project.dir, () => ctx.codeIndexSettings).reindexFilesNow(writtenAll)
        await Promise.race([reindex, new Promise(resolve => setTimeout(resolve, 25))])
      } catch { /* индекс не должен ронять правку */ }
    }
  }
  if (ctx.config.runtime.postPatchCheck && !isError) {
    const writtenFiles = [...new Set(unwrappedCalls.flatMap(inner => classifyWriteCall(inner.name, inner.arguments)?.paths ?? []))].slice(0, POST_PATCH_CHECK_MAX_FILES)
    if (writtenFiles.length) {
      const note = await postPatchSyntaxNotes(ctx.project.dir, writtenFiles)
      if (note) resultText += `\n${note}`
    }
  }
  const insertionBudget = ctx.contextBudgets.get(ctx.leaseModel()) ?? budgetForProvider(ctx.turn.lease.client.provider, ctx.turn.lease.contextTokens, ctx.turn.lease.maxOutputTokens)
  const maxBytes = Math.min((insertionBudget.capabilities.maxRequestBytes ?? 16 * 1024 ** 2) / 8, 2 * 1024 ** 2)
  // X16 (truncate-expand): порог обрезки длинного вывода 4000 токенов (полный текст — recall art_).
  const arrivalTokens = truncateExpandCap(arrivalCapForInsertion({ budget: insertionBudget, messages: ctx.messages, tools: ctx.tools, context: ctx.config.policy.context, settings: ctx.config.runtime.economyProfile, kind: toArrivalKind(resultKindOf(primary.name, resultText), primary.name), toolName: primary.name, resultText }), ctx.config.policy.context.truncateExpand)
  const recallOf = isRecallToolName(call.name) && typeof call.arguments.id === "string" ? call.arguments.id : undefined
  const bornImages = visionPath === "self" ? recordImages : undefined
  let bornIngest: ReturnType<typeof ingestToolResult> | undefined
  // ARCH7 7.2: чистка при поступлении — всегда одна (флаг ingest-normalization удалён).
  if (!recallOf) {
    let codeSymbolHint: { symbolId: string; qualifiedName: string; bodySha256: string; startLine: number; endLine: number } | undefined
    if (ctx.codeIndexSettings.enabled) {
      const hintInner = effectiveCalls(call)
      const hintPrimary = hintInner.length === 1 ? hintInner[0] : undefined
      const hintArgs = (hintPrimary?.arguments ?? {}) as Record<string, unknown>
      if (hintPrimary && /^(?:hub__)?(?:code_symbol|code_refs)$/i.test(hintPrimary.name) && typeof hintArgs.path === "string" && typeof hintArgs.symbol === "string") {
        try {
          codeSymbolHint = codeIndexFor(ctx.project.dir, () => ctx.codeIndexSettings).symbolDigestSync(path.resolve(ctx.project.dir, hintArgs.path as string), hintArgs.symbol as string) ?? undefined
        } catch { /* нет символа в индексе — дедуп по ключу вызова */ }
      }
    }
    bornIngest = ingestToolResult({ history: ctx.messages, call, content: resultText, isError, images: bornImages, codeSymbolHint, deltaRead: ctx.config.policy.context.deltaRead, hub: ctx.config.runtime.hub.ingest })
    if (bornIngest?.deltaRead) {
      ctx.run.usageMeter.observeEconomyCounter("deltaReadsApplied")
      ctx.run.usageMeter.observeEconomyCounter("deltaReadTokensSaved", bornIngest.deltaSavedTokens ?? 0)
    }
  }
  // ТЗ-АРХ-1 (§3.5.10): Hermes Anti-Reread Guard — жёсткий отказ на 3-й
  // полный повтор чтения неизменного файла проводится как ошибка вызова.
  const refusedRepeat = bornIngest?.hardRefusal === true
  const normalizedText = bornIngest?.content ?? resultText
  let artifactId: string | undefined, truncated = normalizedText
  if (!isRecallToolName(call.name) && (estimateTextTokens(normalizedText) > arrivalTokens || Buffer.byteLength(normalizedText) > maxBytes)) {
    artifactId = await saveArtifact(ctx.chat.id, normalizedText, (ctx.config.runtime.economyProfile.artifactQuotaMb ?? 500) * 1024 ** 2)
    truncated = resultWindow(normalizedText, arrivalTokens, artifactId, resultKindOf(primary.name, normalizedText), estimateTextTokens, { path: typeof primaryArgs.path === "string" ? primaryArgs.path : typeof primaryArgs.file_path === "string" ? primaryArgs.file_path : undefined, startLine: readRangeInfo(primaryArgs).startLine1, command: typeof primaryArgs.command === "string" ? primaryArgs.command : undefined }).text
    while (Buffer.byteLength(truncated) > maxBytes) truncated = resultWindow(normalizedText, Math.max(1, Math.floor(estimateTextTokens(truncated) * .75)), artifactId, resultKindOf(primary.name, normalizedText)).text
  }
  // ТЗ(13) H4 loop-guard v2 + ТЗ-АРХ-3 (P0-2): Stage 6 БОЛЬШЕ не вызывает
  // observeCall — он возвращает только декларативные метаданные, а ЕДИНСТВЕННЫЙ
  // вызов делает commitToolOutcome (write/exitFailed больше не теряются,
  // пороги не режутся вдвое).
  let loopGuardMeta: DispatchOutcome["loopGuardMeta"]
  if (ctx.config.runtime.experiments.loopGuard) {
    const exitFailed = !isError && unwrappedCalls.some(inner => detectExitFailure(inner.name, resultText))
    const anyWrite = unwrappedCalls.some(inner => isWriteLikeCall(inner.name) || Boolean(classifyWriteCall(inner.name, inner.arguments)))
    const guardTool = unwrappedCalls.length === 1 ? unwrappedCalls[0].name : call.name
    const guardArgs = unwrappedCalls.length === 1 ? JSON.stringify(unwrappedCalls[0].arguments ?? {}) : argsJson
    loopGuardMeta = { tool: guardTool, args: guardArgs, isError: isError || refusedRepeat, exitFailed, write: anyWrite, rawResultText: resultText }
  }
  let scoutSnapshots: NonNullable<ChatMessage["economyFileSnapshots"]> | undefined
  if (ctx.config.runtime.experiments.exploreScout && ctx.codeIndexSettings.enabled && !isError && /^(?:hub__)?delegate_explore$/.test(toolParts(call.name).tool)) {
    scoutSnapshots = await ctx.hydrateScoutTargets(resultText)
  }
  const bornMessage: ChatMessage = { role: "tool", content: truncated || "(пустой результат)", economyArtifactId: artifactId, economyDiff: fileDiff, economyRecallOf: recallOf, economyPinned: recallOf ? (ctx.state.recallCounts.get(recallOf) ?? 0) >= 2 : undefined, economyCallOutcomes: callOutcomes, images: bornImages, ...(scoutSnapshots?.length ? { economyFileSnapshots: scoutSnapshots } : {}), toolCallId: call.id, toolName: call.name, economyError: isError || refusedRepeat, economyAt: Date.now() }
  let bornResult = bornMessage
  if (bornIngest) {
    const needsOriginals = Boolean(artifactId || bornIngest.economySource)
    const rawOriginal: ChatMessage = { role: "tool", content: resultText, toolCallId: call.id, toolName: call.name, economyError: isError }
    bornResult = bornIngest.economySource
      ? { ...bornMessage, economySource: bornIngest.economySource, ...(needsOriginals ? { economyOriginals: [rawOriginal] } : {}), economyIngested: true }
      : { ...bornMessage, ...(needsOriginals ? { economyOriginals: [rawOriginal] } : {}), economyIngested: bornIngest.economyIngested }
    if (bornIngest.economySource || artifactId) await archiveContextAsync(ctx.chat.id, rawOriginal)
  }
  const finalMessage = await captureFileReadsAsync(bornResult, call)
  if (visionUsed) ctx.emit({ type: "note", text: `скриншот распознан vision-моделью ${visionUsed}` })
  if (ctx.run.abort.signal.aborted) return { ...toolOutcome({ ok: !(isError || refusedRepeat), isError: isError || refusedRepeat, content: finalMessage.content, durationMs }), abortExit: true }
  return {
    ...toolOutcome({ ok: !(isError || refusedRepeat), isError: isError || refusedRepeat, content: finalMessage.content, durationMs }),
    message: finalMessage,
    record: {
      ...(artifactId ? { artifactId } : {}),
      ...(fileDiff ? { fileDiff } : {}),
      ...(visionUsed ? { visionModel: visionUsed } : {}),
      ...(visionPath ? { visionPath } : {}),
      ...(recordImages?.length ? { images: recordImages } : {}),
      // ТЗ V39-01: у пишущих вызовов новой версии поле есть ВСЕГДА (даже
      // пустое — пути неизвестны/эффекта нет); отсутствие поля = запись
      // старой версии без квитанций (legacy, исход неизвестен).
      ...(effects.length || effectTargets.length ? { effects } : {}),
      ...(processes ? { processes } : {}),
    },
    toolEndExtras: { fileDiff, images: recordImages?.length ? recordImages : undefined, visionPath, visionModel: visionUsed },
    checkpointAfterCommit: true,
    finishActionAfterCommit: actionStarted || undefined,
    loopGuardMeta,
  }
}

function resultKindOf(name: string, text: string): ReturnType<typeof resultKind> {
  return resultKind(name, text)
}

/** ТЗ V39-06: резерв дочерней задачи по умолчанию и минимум, ниже которого она не запускается. */
const CHILD_RESERVE_TOKENS = 200_000
const CHILD_MIN_TOKENS = 8_000

/** Расход делегата из его отчёта (usage.workerTokens — вход+выход, консервативно как вход). */
function delegateUsageOf(resultText: string): { tokens: number; cost: number | null } | null {
  if (!resultText.includes('"usage"')) return null
  try {
    const parsed = JSON.parse(resultText) as { usage?: { workerTokens?: unknown; cost?: unknown; free?: unknown } }
    const tokens = parsed.usage?.workerTokens
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return null
    const cost = typeof parsed.usage?.cost === "number" ? parsed.usage.cost : parsed.usage?.free === true ? 0 : null
    return { tokens, cost }
  } catch {
    const m = resultText.match(/"workerTokens"\s*:\s*(\d+)/)
    return m ? { tokens: Number(m[1]), cost: null } : null
  }
}

/** ТЗ V39-06: делегирование — дочерний канал журнала цели. Резерв ДО вызова;
 *  воркер получает потолок входа (agent_input_budget). */
export function reserveChildLedger(ctx: ToolBatchContext, callArgs: Record<string, unknown>): { ticket: { id: number } | null; callArgs: Record<string, unknown>; refusal?: string } {
  if (!ctx.run.ledger) return { ticket: null, callArgs }
  const hard = ctx.config.limits.inputTokens
  const remaining = hard === null ? null : Math.max(0, hard - ctx.run.ledger.usedInput())
  const reserve = remaining === null ? 0 : Math.min(remaining, CHILD_RESERVE_TOKENS)
  if (remaining !== null && reserve < CHILD_MIN_TOKENS) {
    return { ticket: null, callArgs, refusal: `делегирование не запущено: остаток входного бюджета цели ${remaining} токенов меньше минимума дочерней задачи (${CHILD_MIN_TOKENS}). ${ctx.run.ledger.summary()}` }
  }
  const reserved = ctx.run.ledger.reserve("child", "delegate", reserve, null)
  if ("refused" in reserved) return { ticket: null, callArgs, refusal: `делегирование не запущено: ${reserved.refused}` }
  return { ticket: reserved, callArgs: remaining !== null ? withDelegationField(callArgs, "agent_input_budget", reserve) : callArgs }
}

/** Сверка дочернего резерва по отчёту делегата; без отчёта — по резерву (не бесплатно). */
export function settleChildLedger(ctx: ToolBatchContext, ticket: { id: number } | null, resultText: string, isError: boolean): void {
  if (!ticket || !ctx.run.ledger) return
  const usage = delegateUsageOf(resultText)
  if (usage) ctx.run.ledger.settle(ticket.id, { inputTokens: usage.tokens, reported: usage.tokens > 0, cost: usage.cost })
  else if (isError && /не (?:запущен|выполнен)|отклонено|недоступ/i.test(resultText)) ctx.run.ledger.release(ticket.id)
  else ctx.run.ledger.markUnknown(ticket.id)
}
