import type { WorkerLLMClient } from '../../delegate/llm-client'
import type { ChatMessage, ToolDef, WorkerCompletion } from '../../protocol'
import type { resolveTokenEconomy } from '../token-economy-settings'
import type { ContextPolicyResult, StaleEconomics } from '../context-policy'
import type { ContextBudget, BudgetSnapshot } from '../context-budget'
import type { TurnTranscript } from './transcript'
import type { TurnState } from './turn-state'
import { staleFileReads } from '../file-observations'
import { protectedContext } from '../protected-context'
import { sourceId } from '../summary-selection'
import { computeStaleAllow } from './context-fsm'
import type { ContextRow } from './policy/table'
import type { ContextMethodFlags } from './policy/build'
import type { CheapSummaryGenerate } from '../context-methods'

export interface PrepareIterationParams {
  chatId: string
  /** ТЗ-АРХ-3 (§3.1.5): единый владелец состояния хода (lease/poolRole/
   * hasCompactedInTurn) — передаётся по ссылке из session.ts. */
  turn: TurnState
  transcript: TurnTranscript
  messages: ChatMessage[]
  getTools: () => ToolDef[]
  /** ARCH6 §4.2: контекстная ось политики хода (кривая порогов и стадии). */
  context: Pick<ContextRow, "curve" | "automaticViews" | "economyStage" | "clearAtLeast"> & ContextMethodFlags
  /** X14 (cheap-summary): генератор сводки дешёвой моделью (пул summary, иначе воркеров). */
  cheapSummary?: CheapSummaryGenerate
  budget: ContextBudget
  settings: ReturnType<typeof resolveTokenEconomy>
  /** Свежесть кэша: lastRequestAt / TTL / смена модели (факты — из сессии). */
  lastRequestAt: number | undefined
  cacheTtlSeconds: number
  /** ARCH7 §3.3 (7.6): контекст сразу после прошлой компакции (порог по росту) и его запись после новой. */
  retainedAfterCompaction?: number
  noteRetained?: (tokens: number) => void
  isCacheCold: boolean
  computeLiveStaleEcon: (isCold: boolean) => { freeRewrite: boolean; staleEcon: StaleEconomics }
  /** Системный промпт хода (пиннинг префикса — Правка 5 ревью c4). */
  turnSystemMessage?: ChatMessage
  hasPreparedRequest: boolean
  projectDir: string
  iter: number
  signal: AbortSignal
  logger: { info: (message: string) => void; warn: (message: string) => void }
  emitNote: (text: string) => void
  /** Сборка эфемерного <state> (замыкание сессии: задачи/заметки/бюджет) над
   * ТЕКУЩИМ видом исходящих сообщений и stale-картой шага 1. compactionOccurred
   * = липкий turn.hasCompactedInTurn (P1-1): реестр readFilesAfterCompaction
   * живёт в <state> на всех итерациях после первой компакции. */
  buildState: (compactionOccurred: boolean, view: { outgoing: ChatMessage[]; stale: ReadonlyMap<string, string>; compactionContext?: string }) => string
  /** ARCH7 §2.6 (7.6): хук проекта SessionStart:compact — текст для <state> после компакции. */
  afterCompaction?: () => Promise<string | null>
  setCompactionState: (text: string) => void
  /** Экономная подготовка (кэш сводок + LLM-суммаризация из token-economy):
   * ТЗ-АРХ-3 (§3.1.6) вызывается ТОЛЬКО в ветке LOCAL_COMPACT при
   * context.economyStage && countInput > policy.R — при NOOP и STALE_MASK_ONLY
   * экономный контур не запускается вовсе (KPI §3.0). */
  prepareEconomy: (messages: ChatMessage[], policy: ContextPolicyResult) => Promise<{ messages: ChatMessage[]; changed: boolean; rawCount: number }>
  /** Обёрнутый с учётом метрик клиент для serverCompaction. */
  compactionClient: () => WorkerLLMClient
  /** Ревью состава запроса (редактор запроса); null — ход остановлен. */
  reviewStep?: (economyChanged: boolean, outgoing: ChatMessage[], tools: ToolDef[]) => Promise<{ outgoing: ChatMessage[]; maxOutputTokens?: number } | null>
  /** Exact count (Anthropic/OpenAI): вызывается один раз при необходимости. */
  countTokensExact?: (messages: ChatMessage[], tools: ToolDef[], signal: AbortSignal) => Promise<number>
  needsExactCount?: (estimate: number, policy: ContextPolicyResult) => boolean
  onCountError?: (error: unknown) => void
  /** Скелеты компакции из единого провайдера (кодовый индекс; ARCH7 7.1). */
  codeOutline?: (filePath: string) => string | null
  /** Архивация оригиналов (кэллбэк сессии, уже с chatId). */
  archive: (message: ChatMessage) => Promise<void>
  /** Учёт стоимости серверной компакции (метрики хода): возвращает сумму. */
  onProviderCompactionUsage: (completion: WorkerCompletion) => number | null
  /** Сообщение-задание пользователя — oversized-user и emergency-ветки. */
  currentUserMessage?: ChatMessage
  /** Рабочий набор фоновой сводки (метрики хода). */
  onWorkingSet: (files: string[], iteration: number) => void
}

export interface PrepareIterationResult {
  outgoing: ChatMessage[]
  tools: ToolDef[]
  maxOutputTokens?: number
  policy: ContextPolicyResult
  snapshot: BudgetSnapshot
  stateContent: string
  stateTokens: number
  countInput: (value: ChatMessage[]) => number
  stages: string[]
  compactionOccurred: boolean
  providerCompactionCost: number | null
  providerCompactionCalled: boolean
  /** Токены ДО экономной подготовки (метрика estimatedSavedInputTokens). */
  beforeCompaction: number
}

export function iterationFacts(params: PrepareIterationParams, messages: ChatMessage[]) {
  const stale = staleFileReads(messages)
  const staleProtectedNow = protectedContext(messages)
  const staleCandidateIds = [...stale.keys()].filter(id => {
    const index = messages.findIndex(candidate => sourceId(candidate) === id)
    return index >= 0 && !staleProtectedNow.has(index) && !messages[index].economyOpaque
  })
  const liveStale = params.computeLiveStaleEcon(params.isCacheCold)
  const { staleAllow, staleTokens } = computeStaleAllow({
    messages,
    candidateIds: staleCandidateIds,
    countMessage: message => params.budget.countMessage(message),
    freeRewrite: liveStale.freeRewrite,
    staleEcon: liveStale.staleEcon,
    clearAtLeast: params.context.clearAtLeast,
  })
  return { stale, staleAllow, staleTokens, liveStale }
}
