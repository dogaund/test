import type { WorkerLLMClient } from "../../delegate/llm-client"
import type { ChatMessage, ToolDef, WorkerCompletion } from "../../protocol"
import type { ContextBudget } from "../context-budget"
import { serverCompaction } from "../server-compaction"
import { getChat } from "../store"
import type { resolveTokenEconomy } from "../token-economy-settings"
import { automaticEconomyPins } from "../manual-compaction"
import type { EconomyOptions } from "../token-economy"
import { compactionPaysOff, type ContextPolicyResult } from "../context-policy"
import { decideCompaction, computeStaleAllow } from "./context-fsm"
import { compactPhysically } from "../physical-compaction"
import { staleFileReads, FILE_READ_RE, readPaths } from "../file-observations"
import { effectiveCalls, toolParts } from "../../effective-calls"
import { sourceId } from "../summary-selection"
import { protectedContext } from "../protected-context"
import type { ToolCallRecord, AgentTask } from "../types"
import type { LLMProvider } from "../../delegate/types"
import { resolvedPricing } from "../../delegate/pricing"
import { capabilityProfile } from "../../delegate/capabilities/profile"
import path from "node:path"

/**
 * ТЗ-АРХ-3 (§3.2.2): вспомогательные контуры ContextEngine, не вызывающие
 * ContextPolicy напрямую (единый канал computeContextPolicy остался в
 * core/context-engine.ts — гард R3-policy). Здесь:
 *  - economyOptionsFor — экономные опции;
 *  - runPhysicalStage — общая ступень 1 лестницы сжатия делегата;
 *  - emergencyPhysicalTrim — реактивное бережное сжатие аварийной лестницы;
 *  - readFilesRegistry — реестр прочитанных файлов для <state> (§4.2).
 */

/**
 * EconomyOptions по АКТУАЛЬНОМУ состоянию чата: профиль настроек (передаёт
 * вызывающий — ядро настроек не читает, R8+), пины
 * автоматической экономики (viewState живёт на чате, переживает ходы —
 * «замена один раз при поступлении» не ломается рестартом хода).
 */
export function economyOptionsFor(chatId: string, messages: ChatMessage[], tools: ToolDef[], contextTokens: number, maxOutputTokens: number, policy: ContextPolicyResult, profile: ReturnType<typeof resolveTokenEconomy>): EconomyOptions {
  const chat = getChat(chatId)
  return {
    chatId, messages, tools, contextTokens, maxOutputTokens, summaryWindow: contextTokens,
    profile, pins: automaticEconomyPins(chat), policy,
  }
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.1): общая ступень 1 делегата — stale-masking + compactPhysically
 * + Suffix-Cost окупаемость + терминальный выход (без LLM-фолбэка).
 * ------------------------------------------------------------------------- */

export interface PhysicalStageOutcome {
  /** Сжатие применено (история заменена). */
  applied: boolean
  /** Итоговые сообщения (входные, если сжатие отклонено). */
  messages: ChatMessage[]
  /** Терминальная причина (stale-masking / cold-cache): LLM-фолбэк запрещён. */
  terminal: boolean
  /** Разрешён ли LLM-фолбэк (порог/физика или фактическое переполнение). */
  llmFallbackAllowed: boolean
  /** Токены истории после стадии. */
  afterTokens: number
  /** Число сработавших lossless-стадий. */
  pruned: number
}

/**
 * Ступень 1 лестницы сжатия воркера: computeStaleAllow (Suffix-Cost фильтр)
 * → decideCompaction → compactPhysically → suffixTokens → compactionPaysOff.
 * Терминальные причины (STALE_MASK_ONLY / cold-cache) применяют ТОЛЬКО
 * окупаемое маскирование и не проваливаются в LLM-суммаризацию (фикс A-03).
 */
export function runPhysicalStage(params: {
  messages: ChatMessage[]
  policy: ContextPolicyResult
  count: (messages: ChatMessage[]) => number
  messageCount: (message: ChatMessage) => number
  /** История влезает в жёсткий лимит L. */
  fitsHard: boolean
  /** Фактическое переполнение (context-400 / preflight-hard). */
  hardOverflow: boolean
  archive: (message: ChatMessage) => void
  codeOutline?: (filePath: string) => string | null
  /** ARCH7 7.6 (X1): маскирование пачками (ContextSpec.clearAtLeast). */
  clearAtLeast?: number
}): PhysicalStageOutcome {
  const staleIndexed = staleFileReads(params.messages)
  const staleProtectedNow = protectedContext(params.messages)
  const staleCandidateIds = [...staleIndexed.keys()].filter(id => {
    const index = params.messages.findIndex(candidate => sourceId(candidate) === id)
    return index >= 0 && !staleProtectedNow.has(index) && !params.messages[index].economyOpaque
  })
  const decision = decideCompaction(params.policy, { fits: params.fitsHard, hardOverflow: params.hardOverflow })
  const maskingOnly = decision.losslessOnly
  const staleAllow = maskingOnly
    ? computeStaleAllow({
      messages: params.messages,
      candidateIds: staleCandidateIds,
      countMessage: params.messageCount,
      freeRewrite: params.policy.coldCache,
      staleEcon: params.policy.staleEcon ?? { kRem: 3, readMult: 0.1, writeMult: 1, pHit: params.policy.coldCache ? 0 : 1 },
      ...(params.clearAtLeast ? { clearAtLeast: params.clearAtLeast } : {}),
    }).staleAllow
    : undefined
  const originals: ChatMessage[] = []
  const before = params.count(params.messages)
  const physical = compactPhysically(params.messages, {
    replaceStale: true,
    losslessOnly: maskingOnly,
    ...(staleAllow ? { staleAllow } : {}),
    limit: params.policy.L,
    target: params.policy.R,
    messageCount: params.messageCount,
    count: params.count,
    archive: message => { originals.push(message) },
    ...(params.codeOutline ? { codeOutline: params.codeOutline } : {}),
  })
  // Суффикс после первого изменённого индекса — плата перезаписи кэша.
  const suffixTokens = physical.firstChangedIndex === undefined ? 0 : params.messages.slice(physical.firstChangedIndex + 1).reduce((sum, message) => sum + params.messageCount(message), 0)
  const afterTokens = params.count(physical.messages)
  const paysOff = params.hardOverflow || compactionPaysOff(params.policy, before, afterTokens, maskingOnly ? suffixTokens : undefined)
  const applied = physical.stages.length > 0 && paysOff
  if (applied) originals.forEach(message => params.archive(message))
  return {
    applied,
    messages: applied ? physical.messages : params.messages,
    terminal: !decision.llmFallbackAllowed,
    llmFallbackAllowed: decision.llmFallbackAllowed,
    afterTokens,
    pruned: physical.stages.length,
  }
}


/** Реактивное бережное сжатие аварийной лестницы (413/400): единственный
 * канал compactPhysically для session.ts вне пайплайна итерации — тоже
 * живёт в ContextEngine (инвариант «1 проход compactPhysically на ветку»). */
export function emergencyPhysicalTrim(params: {
  messages: ChatMessage[]
  limit: number
  target: number
  count: (messages: ChatMessage[]) => number
  archive: (message: ChatMessage) => void
}): { messages: ChatMessage[]; before: number; after: number } {
  const physical = compactPhysically(params.messages, {
    limit: params.limit,
    target: params.target,
    count: params.count,
    replaceStale: true,
    archive: params.archive,
  })
  return { messages: physical.messages, before: physical.before, after: physical.after }
}

/** Реестр прочитанных файлов хода для <state> (§4.2): успешные чтения,
 * не попавшие в stale (файл не менялся после чтения), максимум 15 путей. */
export function readFilesRegistry(records: readonly ToolCallRecord[], staleFiles: ReadonlySet<string>, directory: string): string[] {
  const files: string[] = []
  for (const record of records) {
    if (record.isError) continue
    let args: Record<string, unknown>
    try { args = JSON.parse(record.args) } catch { continue }
    for (const inner of effectiveCalls({ name: record.name, arguments: args })) {
      if (!FILE_READ_RE.test(toolParts(inner.name).tool)) continue
      for (const file of readPaths(inner)) {
        const resolved = path.resolve(directory, file)
        if (staleFiles.has(resolved)) continue
        const rel = path.relative(directory, resolved).split(path.sep).join("/")
        if (!files.includes(rel)) files.push(rel)
        if (files.length >= 15) return files
      }
    }
  }
  return files
}

/**
 * c15 (аудит c14, C14-1): живая экономика кэша ЭТОГО провайдера — одна
 * функция на итерацию, одна для обоих расчётов ContextPolicy. Тестовые
 * двойники без паспорта провайдера получают дефолт c13 (0.1/1.0, pHit=1).
 * V1: горизонт окупаемости — из живого трекера задач (K=1 на финальном шаге,
 * +3 после сбоя).
 */
export function liveStaleEconomics(provider: LLMProvider, tasks: readonly AgentTask[], records: readonly ToolCallRecord[], cold: boolean) {
  let rates: ReturnType<typeof resolvedPricing> | undefined
  try { rates = resolvedPricing(provider) } catch { /* двойник без паспорта */ }
  let cacheNone = false
  try { cacheNone = provider.promptCaching === false || capabilityProfile(provider).promptCache.mode === "none" } catch { cacheNone = false }
  const freeRewrite = cacheNone || cold
  const openTasks = tasks.filter(task => task.status !== "done").length
  const lastFailed = records.at(-1)?.isError === true
  return {
    freeRewrite,
    staleEcon: {
      kRem: Math.max(1, Math.min(8, openTasks * 2 + (lastFailed ? 3 : 1))),
      readMult: rates?.cacheReadMultiplier ?? .1,
      writeMult: rates?.cacheWriteMultiplier ?? 1,
      pHit: freeRewrite ? 0 : 1,
    },
  }
}

/**
 * ARCH5 R9-single-runtime: провайдерская ступень сжатия — ОБЩИЙ вход
 * ContextEngine (воркер не вызывает serverCompaction/compactPhysically
 * напрямую). Сбой провайдера деградирует серверное сжатие на 10 минут
 * (капабилити бюджета) и возвращается как ошибка, а не исключение.
 */
export async function runProviderCompactionStage(params: {
  client: WorkerLLMClient
  budget: ContextBudget
  messages: ChatMessage[]
  tools: ToolDef[]
  signal: AbortSignal
  target: number
  onUsage?: (completion: WorkerCompletion) => void
}): Promise<{ messages: ChatMessage[] | null; error?: unknown }> {
  try {
    const messages = await serverCompaction({ client: params.client, budget: params.budget, messages: params.messages, tools: params.tools, signal: params.signal, target: params.target, onUsage: params.onUsage })
    return { messages }
  } catch (error) {
    params.signal.throwIfAborted()
    params.budget.capabilities.serverCompactionDegradedUntil = Date.now() + 600000
    return { messages: null, error }
  }
}
