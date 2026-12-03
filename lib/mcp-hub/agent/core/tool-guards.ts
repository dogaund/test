import type { ToolCall, ToolDef } from "../../protocol"
import { evaluatePermissionAll } from "../../pipeline/permissions"
import type { AgentChat, AgentProject } from "../types"
import type { ActiveRun, EndpointLease, AgentEvent } from "../session-types"
import type { DelegateHost } from "../../delegate/host"
import { effectiveCalls, toolParts } from "../../effective-calls"
import { isReadOnlyCall, isConsoleCall, isReadOnlyTool, routerDirectBudget, destructiveShellCommand } from "../classify"
import { classifyWriteCall } from "../../delegate/file-edits"
import { isDelegationTool, lastDelegateRecordFailed } from "../delegation-context"
import { TASK_TOOL_PREFIX, NOTES_TOOL_PREFIX } from "../context-policy"
import { isRecallToolName, READ_FULL_MAX_LINES, READ_WINDOW_DEFAULT } from "../../defaults/core-tools"
import type { CodeIndexService } from "../../code-index/service"
import { skeletonProvider } from "./skeleton-provider"
import { readRangeInfo } from "../file-observations"
import type { resolveCodeIndexSettings } from "../../config"
import { estimateTextTokens } from "../token-estimate"
import { raceAbort, PATCH_READ_CREDIT_MAX_LINES } from "../session-utils"
import path from "node:path"
import type { ToolCatalog, ToolVisibilityContext } from "./tool-catalog"

/* ------------------------------------------------------------------------- *
 * ТЗ V39-09: ЕДИНЫЙ план допуска вызова для прямого, развёрнутого
 * (call_tool/batch_call) и дочернего пути. Раньше диспетчер проверял матрицу
 * доступа только по имени обёртки, а префетч — своим набором условий (без
 * матрицы ToolCatalog, без проверки внутренних вызовов): скрытый/исключённый
 * инструмент внутри batch_call мог исполниться. Один чистый предикат теперь
 * используют ОБА пути; подтверждение и проверка доступа не зависят от режима
 * экономии или Persist (Persist лишь ДОБАВЛЯЕТ запрет разрушительных команд).
 * ------------------------------------------------------------------------- */
export interface ToolAccessPlan {
  turnCatalog: Pick<ToolCatalog, "checkAccess">
  turnVisibility: ToolVisibilityContext
  /** Набор схем хода (после review/исключений). */
  tools: readonly ToolDef[]
  /** Состав прошёл review либо есть исключения пользователя: имя ВНЕ набора не исполняется. */
  restrictToPublished: boolean
  poolMode: string
  workerScoutAvailable: boolean
}

/** Причина отказа доступа (null — допущен). Проверяет обёртку И каждый внутренний вызов. */
export function toolAccessDenial(call: ToolCall, plan: ToolAccessPlan): string | null {
  const inner = effectiveCalls(call)
  const pureExploreScout = plan.poolMode !== "router" && plan.workerScoutAvailable && inner.length > 0 && inner.every(candidate => toolParts(candidate.name).tool === "delegate_explore")
  const outer = plan.turnCatalog.checkAccess(call.name, plan.turnVisibility)
  if (!outer.allowed) return outer.denyReason ?? "инструмент недоступен в этом ходе"
  if (plan.poolMode !== "router" && inner.some(candidate => isDelegationTool(candidate.name)) && !pureExploreScout) return "Делегирование доступно только в режиме РОУТЕР; инструмент не выполнен"
  if (plan.restrictToPublished && !plan.tools.some(t => t.name === call.name)) return "Инструмент исключён из состава запроса и не будет выполнен"
  for (const candidate of inner) {
    if (candidate.name === call.name) continue
    const decision = plan.turnCatalog.checkAccess(candidate.name, plan.turnVisibility)
    if (!decision.allowed) return `внутренний вызов ${candidate.name}: ${decision.denyReason ?? "недоступен в этом ходе"}`
    if (plan.turnVisibility.requestExclusions.has(candidate.name)) return `внутренний вызов ${candidate.name} исключён из состава запроса`
  }
  return null
}

/**
 * ТЗ-АРХ-3 (§3.1.4 / P0-4 + §3.2.1): ЕДИНЫЕ чистые предикаты охраны
 * инструментов. Один и тот же `extractSkeletonReadTargets` используется и
 * диспетчером (`largeFileSkeletonGuard`), и `prefetchParallelReads` — их
 * решения больше не могут разойтись (дефект NEW P0-4: узкие read_file_range
 * перехватывались, а префетч исполнял лишний I/O по широким диапазонам).
 *
 * Семантика ширины диапазона: `normalizeReadRange` возвращает 0-based
 * ПОЛУОТКРЫТЫЙ интервал `{ start?, end? }` (end = start + limit), поэтому
 * ширина = `end - start` БЕЗ «+1» (off-by-one дефект tz14-arch2 закрыт).
 */

/** Мутабельное состояние охраны на весь ход (ТЗ-АРХ-2 §3.2, без изменений). */
export interface ToolGuardState {
  /** loop-guard: стоп после показанной подсказки. */
  loopGuardStop: boolean
  /** Skeleton Guard: файлы, чьё оглавление уже отдано (повтор — сырой текст). */
  skeletonIntercepted: Set<string>
  skeletonGuardCache: Map<string, { lineCount: number; outline: string } | null>
  routerOutlineCallsUsed: number
  /** Patch-Earned Micro-Credit: узкие чтения правленых файлов. */
  patchReadCredits: Map<string, number>
  /** Файлы, успешно изменённые в этом ходе (телеметрия перечитываний после правки). */
  editedFiles: Set<string>
  recallCounts: Map<string, number>
  destructiveEscalation: string | null
  pendingPhaseCheckpoint: { summary?: string; nextPhaseGoal?: string } | null
  recoveryRefusals: number
  visionDelegations: number
}

/**
 * ТЗ-АРХ-4 (§3.3 + remaining.md шаг 2): ширина чтения РЕАЛЬНОГО инструмента
 * read_file_range. Схема native-tools.ts — только offset/limit (limit по
 * умолчанию 100, потолок 500, минимум 1); посторонние аргументы
 * (start_line/end_line и т.п.) реальным инструментом ИГНОРИРУЮТСЯ и на
 * ширину не влияют — «интерпретация должна совпадать с реальным
 * инструментом». Единый примитив для Skeleton Guard и патч-кредита:
 * широкий вызов с приманкой start_line больше не проходит мимо перехвата.
 */
function readRangeToolWidth(args: Record<string, unknown>): number {
  // ARCH7 §4.2 (этап 7.6): единый читатель без диапазона читает файл целиком.
  if (typeof args.limit !== "number" && typeof args.offset !== "number" && typeof args.tail !== "number") return Number.POSITIVE_INFINITY
  const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : READ_WINDOW_DEFAULT
  return Math.max(1, Math.min(limit, 500))
}

/**
 * ТЗ-АРХ-3 (§3.1.4): единственный арбитр «применим ли Skeleton Guard к вызову».
 *
 * Возвращает `{ rawPaths, isMulti }`, если вызов — кандидат на перехват
 * (полное чтение ИЛИ диапазон ШИРЕ порога), либо `null`, когда чтение узкое
 * (width <= threshold) / не чтение вовсе — вызов проходит без перехвата.
 *
 * Правила ширины: read_file_range трактуется по схеме РЕАЛЬНОГО инструмента
 * (readRangeToolWidth: offset/limit, дефолт 100, потолок 500); остальные
 * инструменты чтения — по normalizeReadRange/readRangeInfo (внешние серверы
 * могут использовать start_line/end_line/tail/head/range).
 */
export function extractSkeletonReadTargets(
  call: ToolCall,
  threshold: number,
): { rawPaths: string[]; isMulti: boolean; fullRead: boolean } | null {
  const inner = effectiveCalls(call)
  if (inner.length !== 1) return null
  const bare = toolParts(inner[0].name).tool
  if (!/^(?:read_text_file|read_file|read_multiple_files|get_file_contents?|read_file_range)$/i.test(bare)) return null
  const args = (inner[0].arguments ?? {}) as Record<string, unknown>
  const isMulti = /^read_multiple_files$/i.test(bare)
  const rawPaths: string[] = isMulti
    ? (Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0) : [])
    : (typeof args.path === "string" && args.path.trim() ? [args.path] : typeof args.file_path === "string" && args.file_path.trim() ? [args.file_path] : [])
  if (!rawPaths.length) return null
  const width = /^read_file_range$/i.test(bare) ? readRangeToolWidth(args) : readRangeInfo(args).width
  return width > threshold ? { rawPaths, isMulti, fullRead: !Number.isFinite(width) } : null
}

/**
 * ARCH7 §4.2 (этап 7.6): порог перехвата. Полное чтение (без диапазона) любого
 * читателя — файл ≤ 400 строк отдаётся целиком, скелет только крупнее;
 * широкий диапазон — по настройке skeletonReadThresholdLines.
 */
export function skeletonThreshold(threshold: number, fullRead: boolean): number {
  return fullRead ? Math.max(threshold, READ_FULL_MAX_LINES) : threshold
}

/** ARCH5 §3.3.2: минимальный контракт — общий для агента и дочернего воркера. */
export interface SkeletonGuardDeps {
  project: Pick<AgentProject, "dir">
  state: Pick<ToolGuardState, "skeletonIntercepted" | "skeletonGuardCache">
  codeIndexSettings: ReturnType<typeof resolveCodeIndexSettings>
  observeEconomyCounter?: (counter: Parameters<ActiveRun["usageMeter"]["observeEconomyCounter"]>[0], value?: number) => void
}

/**
 * ТЗ-АРХ-2 (§4.1) + ТЗ-АРХ-3 (§3.1.4): Skeleton Guard для полных чтений и
 * ШИРОКИХ read_file_range. Возвращает текст перехвата (code_outline +
 * подсказка) либо null (пропустить вызов). Однократно на файл за ход:
 * повторный вызов и узкий диапазон (extractSkeletonReadTargets → null)
 * проходят; патч-кредит — мимо перехвата.
 */
export async function largeFileSkeletonGuard(call: ToolCall, deps: SkeletonGuardDeps): Promise<string | null> {
  const targets = extractSkeletonReadTargets(call, deps.codeIndexSettings.skeletonReadThresholdLines)
  if (!targets) return null
  const { rawPaths, isMulti } = targets
  const threshold = skeletonThreshold(deps.codeIndexSettings.skeletonReadThresholdLines, targets.fullRead)
  const guardOf = async (resolved: string): Promise<{ lineCount: number; outline: string } | null | undefined> => {
    if (deps.state.skeletonIntercepted.has(resolved)) return null
    try {
      let guard: { lineCount: number; outline: string } | null | undefined = deps.state.skeletonGuardCache.has(resolved) ? deps.state.skeletonGuardCache.get(resolved) : undefined
      if (guard === undefined) {
        guard = await skeletonProvider(deps.project.dir, () => deps.codeIndexSettings).forGuard(resolved, threshold)
        deps.state.skeletonGuardCache.set(resolved, guard)
      }
      return guard
    } catch {
      return null
    }
  }
  if (!isMulti) {
    const resolved = path.resolve(deps.project.dir, rawPaths[0]!)
    const guard = await guardOf(resolved)
    if (guard && guard.lineCount > threshold) {
      deps.state.skeletonIntercepted.add(resolved)
      deps.observeEconomyCounter?.("skeletonGuardHits")
      return (
        `[Авто-оглавление файла (${guard.lineCount} строк → ≈${estimateTextTokens(guard.outline)} токенов). ` +
        `Для чтения конкретного узла вызови code_refs {path, symbol} или read_file_range {path, offset, limit}. ` +
        `Если необходим именно полный сырой текст файла, повтори этот же вызов — второй раз хаб отдаст текст целиком.]\n\n${guard.outline}`
      )
    }
    return null
  }
  const largeGuards: Array<{ rawPath: string; resolved: string; guard: { lineCount: number; outline: string } }> = []
  const smallPaths: string[] = []
  for (const rp of rawPaths) {
    const resolved = path.resolve(deps.project.dir, rp)
    const guard = await guardOf(resolved)
    if (guard && guard.lineCount > threshold) largeGuards.push({ rawPath: rp, resolved, guard })
    else smallPaths.push(rp)
  }
  if (!largeGuards.length) return null
  for (const g of largeGuards) deps.state.skeletonIntercepted.add(g.resolved)
  deps.observeEconomyCounter?.("skeletonGuardHits", largeGuards.length)
  const blocks = largeGuards.map(g => `[Авто-оглавление ${g.rawPath} (${g.guard.lineCount} строк → ≈${estimateTextTokens(g.guard.outline)} токенов)]\n${g.guard.outline}`)
  return (
    `[Авто-оглавления ${largeGuards.length} крупных файлов вместо полных простыней. ` +
    `Для чтения конкретного узла вызови code_refs {path, symbol} или read_file_range {path, offset, limit}. ` +
    (smallPaths.length ? `Файлы ниже порога (пройдут целиком при повторном вызове): ${smallPaths.join(", ")}. ` : "") +
    `Если необходимы именно полные сырые тексты, повтори этот же вызов — второй раз хаб отдаст их целиком.]\n\n${blocks.join("\n\n")}`
  )
}

/** ТЗ-АРХ-3 (§3.2.1): Patch-Earned Micro-Credit — Stage 5a диспетчера.
 * Возвращает true, если узкое чтение правленого файла списало кредит.
 * Ширина — по схеме РЕАЛЬНОГО инструмента (readRangeToolWidth): только
 * offset/limit, поэтому широкие вызовы и приманки start_line/end_line
 * кредит НЕ получают и не обходят файрвол/скелет (P0-4). */
export function consumePatchCredit(call: ToolCall, state: ToolGuardState, projectDir: string, enabled = true): boolean {
  // ARCH5 §3.2.1: настройка приходит из TurnConfig (runtime.patchReadCredit), без readSettings().
  if (!enabled) return false
  if (isConsoleCall(call) || !state.patchReadCredits.size) return false
  const inner = effectiveCalls(call)
  if (inner.length !== 1 || !/(?:^|__)read_file_range$/i.test(inner[0].name)) return false
  const p = inner[0].arguments
  const raw = typeof p.path === "string" ? p.path : typeof p.file_path === "string" ? p.file_path : undefined
  if (!raw) return false
  const width = readRangeToolWidth(p)
  const resolved = path.resolve(projectDir, raw)
  const credits = state.patchReadCredits.get(resolved) ?? 0
  if (width <= PATCH_READ_CREDIT_MAX_LINES && credits > 0) {
    state.patchReadCredits.set(resolved, credits - 1)
    return true
  }
  return false
}

/** ТЗ-АРХ-3 (§3.2.1): файрвол прямых чтений ROUTER — Stage 5b диспетчера.
 * Возвращает текст отказа, если бюджет исчерпан, либо null (пропустить). */
export function checkRouterFirewall(params: {
  call: ToolCall
  desc: string | undefined
  state: ToolGuardState
  records: ReadonlyArray<{ name: string; args: string; isError?: boolean }>
  routerReadFirewall: boolean
  poolMode: string
  canDelegate: boolean
  routerDirectTokens: number
  routerDirectCalls: number
}): string | null {
  const { call, desc, state, records } = params
  const consoleCall = isConsoleCall(call)
  if (!params.routerReadFirewall || params.poolMode !== "router" || !params.canDelegate) return null
  if (!(consoleCall || isReadOnlyCall(call, desc))) return null
  const firewallInner = effectiveCalls(call)
  const outlineCall = firewallInner.length === 1 && /^(?:hub__)?code_outline$/i.test(firewallInner[0].name)
  const directNow = routerDirectBudget(records)
  const budgetExhausted = directNow.tokens >= params.routerDirectTokens || directNow.calls >= params.routerDirectCalls
  const outlineExempt = outlineCall && state.routerOutlineCallsUsed < 4
  if (budgetExhausted && !lastDelegateRecordFailed(records) && !outlineExempt) {
    return consoleCall
      ? `Файрвол консоли: бюджет прямых чтений/команд хода исчерпан (${directNow.calls} вызовов, ~${directNow.tokens} токенов). Команды, тесты и сборки отдай воркерам (hub__delegate: опиши команду и критерий успеха), разведку кода — read-only субагенту delegate_explore (goal + paths). Консоль не обходится через чтения — тот же бюджет. Правки файлов (apply_patch) не ограничены.`
      : `Файрвол разведки: бюджет прямых чтений/команд хода исчерпан (${directNow.calls} вызовов, ~${directNow.tokens} токенов). Дальнейшую разведку кода отдай read-only субагенту delegate_explore (goal + paths) — вернёт компактную выжимку со ссылками «путь:строка»; команды, тесты и объёмную правку — воркерам (hub__delegate). Правки файлов (apply_patch) не ограничены.`
  }
  if (budgetExhausted && outlineExempt) state.routerOutlineCallsUsed++
  return null
}

/** ТЗ-АРХ-3 (§3.2.1): разрушительная команда в режиме «Добиваться окончания».
 * Возвращает имя разрушительной операции либо null. */
export function destructiveShellInPersistMode(call: ToolCall, continuing: boolean): string | null {
  if (!continuing) return null
  const destructive = destructiveShellCommand(call)
  return destructive ?? null
}

/* ------------------------------------------------------------------------- *
 * Правка 9 ревью + ТЗ-АРХ-3 (§3.1.4): параллельный префетч read-only вызовов.
 * Кандидат на перехват Skeleton Guard определяется ТЕМ ЖЕ предикатом
 * extractSkeletonReadTargets, что и в основном цикле, — рассинхрон
 * «префетч исполнил то, что цикл выбросит» невозможен (NEW P0-4, п.3).
 * ------------------------------------------------------------------------- */
export async function prefetchParallelReads(
  params: {
    run: ActiveRun
    chat: AgentChat
    project: AgentProject
    /** Ось доступа политики: только чтение (план). */
    readOnly: boolean
    tools: ToolDef[]
    toolCalls: ToolCall[]
    toolDescByName: Map<string, string | undefined>
    skipRestOfBatch: boolean
    poolRole: "worker" | "router"
    lease: EndpointLease
    host: DelegateHost
    workerScoutAvailable: () => boolean
    needsConfirm: (call: ToolCall, desc: string | undefined) => boolean
    emit: (event: AgentEvent) => void
    trackToolIo: (promise: Promise<unknown>) => void
    argsForCall: (call: ToolCall) => Record<string, unknown>
    /** ТЗ-5 (c13, C12-3): остаток квоты файрвола; Infinity — fail-open. */
    firewallRemainingCalls?: number
    /** ТЗ-АРХ-4-АУДИТ (P1-04): оставшийся ТОКЕН-бюджет файрвола и резерв на
     * один вызов (медиана недавних read-результатов). Префетч не должен
     * тратить I/O на чтения, которые файрвол откажется проводить из-за
     * объёма: батч обрезается по СУММАРНОМУ резерву, а не только по числу
     * вызовов. */
    firewallRemainingTokens?: number
    firewallReserveTokensPerCall?: number
    /** ТЗ «Гибридный кодовый индекс», Точка 2: кэш Skeleton Guard. */
    skeletonGuard?: { cache: Map<string, { lineCount: number; outline: string } | null>; settings: ReturnType<typeof resolveCodeIndexSettings>; intercepted?: Set<string> }
    /** ТЗ V39-09: тот же план доступа, что у диспетчера (обязателен для префетча). */
    accessPlan?: ToolAccessPlan
    /** ТЗ V39-09: РЕАЛЬНЫЙ верхний предел объёма результата вызова (cap вставки),
     *  а не медиана — резерв конкретного большого чтения. */
    reserveTokensFor?: (call: ToolCall) => number
    /** Уже закоммиченные записи хода (повтор id не префетчится). */
    committedCallIds?: ReadonlySet<string>
  },
): Promise<Map<string, Awaited<ReturnType<DelegateHost["runTool"]>>>> {
  const { run, chat, project, readOnly, tools, toolCalls, toolDescByName, skipRestOfBatch } = params
  const firewallRemainingCalls = params.firewallRemainingCalls ?? Infinity
  const skeletonGuard = params.skeletonGuard
  const results = new Map<string, Awaited<ReturnType<DelegateHost["runTool"]>>>()
  if (skipRestOfBatch || run.abort.signal.aborted || toolCalls.length < 2) return results
  // ТЗ V39-09: без единого плана допуска префетч не запускается вовсе —
  // без уверенности остаётся последовательный путь диспетчера.
  if (!params.accessPlan) return results
  // Непрерывный префикс из parallel-пригодных вызовов (≤ 8).
  const eligible: ToolCall[] = []
  const seenIds = new Set<string>()
  for (const call of toolCalls) {
    if (eligible.length >= 8) break
    const harmonyIdx = call.name.indexOf("<|")
    if (harmonyIdx > 0) call.name = call.name.slice(0, harmonyIdx).trim()
    const desc = toolDescByName.get(call.name)
    const name = call.name
    if (seenIds.has(call.id) || params.committedCallIds?.has(call.id)) break
    if (isRecallToolName(name) || name === "recovery__resolve" || name === "ask_user") break
    // ТЗ V39-09: та же матрица доступа, что у диспетчера (обёртка + внутренние
    // вызовы). Скрытый/исключённый вызов обрывает префикс: всё дальше —
    // последовательно (порядок и зависимость сохраняются).
    if (toolAccessDenial(call, params.accessPlan)) break
    // ТЗ-5 (S4 аудита): локальные мета-инструменты (tasks__*, notes__*)
    // ПРОЗРАЧНЫ для префетча — раньше tasks__advance на 0-м индексе обрывал
    // префикс, и все чтения пачки шли строго по очереди.
    if (name.startsWith(NOTES_TOOL_PREFIX) || name === "tasks__set" || name === "tasks__advance" || name.startsWith(TASK_TOOL_PREFIX)) continue
    // ТЗ-c22 (E-01a): чистый delegate_explore в worker/supervisor больше не
    // обрывает префикс префетча (read-only изолятор, см. toolsForTurn).
    if (project.settings.poolMode !== "router" && isDelegationTool(name) && !(params.workerScoutAvailable() && toolParts(name).tool === "delegate_explore")) break
    // ТЗ V39-06: при жёстком бюджете цели делегирование резервируется в журнале
    // диспетчером — префетч его не запускает (иначе резерв обходится).
    if (isDelegationTool(name) && typeof project.settings.turnInputBudget === "number" && project.settings.turnInputBudget > 0) break
    if ((run.prepared || chat.requestExclusions?.length) && !tools.some(t => t.name === name)) break
    // Ревью c4 (порядок 4): чтение через обёртку call_tool/batch_call —
    // тоже чтение: классификация по РАЗВЁРНУТОМУ вызову (isReadOnlyCall).
    if (!isReadOnlyCall(call, desc)) break
    if (params.needsConfirm(call, desc)) break
    // ARCH7 §2.6: вызов под правилом проекта (deny/ask/allow) — только последовательно, через стадию доступа.
    if (evaluatePermissionAll(project.settings.permissions, effectiveCalls(call), { projectDir: project.dir })) break
    if (readOnly && !effectiveCalls(call).every(inner => !classifyWriteCall(inner.name, inner.arguments))) break
    // ТЗ-АРХ-3 (§3.1.4): кандидат на перехват — ТЕМ ЖЕ предикатом, что у
    // диспетчера (включая ШИРОКИЕ read_file_range): если оглавление будет
    // отдано циклом, префетч не делает лишний I/O.
    if (skeletonGuard && skeletonGuard.settings.enabled && skeletonGuard.settings.skeletonReadThresholdLines > 0) {
      const targets = extractSkeletonReadTargets(call, skeletonGuard.settings.skeletonReadThresholdLines)
      if (targets) {
        let guardWillIntercept = false
        for (const rp of targets.rawPaths) {
          const resolved = path.resolve(project.dir, rp)
          if (skeletonGuard.intercepted?.has(resolved)) continue // уже перехвачен: повтор пройдёт сырым текстом
          if (!skeletonGuard.cache.has(resolved)) {
            try {
              skeletonGuard.cache.set(resolved, await skeletonProvider(project.dir, () => skeletonGuard.settings).forGuard(resolved, skeletonGuard.settings.skeletonReadThresholdLines))
            } catch {
              skeletonGuard.cache.set(resolved, null)
            }
          }
          const cached = skeletonGuard.cache.get(resolved)
          if (cached && cached.lineCount > skeletonThreshold(skeletonGuard.settings.skeletonReadThresholdLines, targets.fullRead)) { guardWillIntercept = true; if (!targets.isMulti) break }
        }
        if (guardWillIntercept) continue // цикл отдаст оглавление
      }
    }
    seenIds.add(call.id)
    eligible.push(call)
  }
  if (eligible.length < 2) return results
  // ТЗ-5 (c13, C12-3 аудита): префетч ходит в ту же квоту файрвола, что и
  // основной цикл (раньше он запускал host.runTool для ВСЕЙ пачки чтений
  // ещё ДО проверки routerReadFirewall).
  if (eligible.length > firewallRemainingCalls) {
    eligible.length = Math.max(0, Math.floor(firewallRemainingCalls))
    if (eligible.length < 2) return results
  }
  // P1-04 / ТЗ V39-09: резерв ОБЪЁМА — по РЕАЛЬНОМУ верхнему пределу каждого
  // вызова (cap вставки результата), накопительно по порядку. Медиана не
  // ограничивала конкретное большое чтение: диспетчер отказывал ему ПОСЛЕ
  // того, как префетч уже потратил I/O.
  const remainingTokens = params.firewallRemainingTokens ?? Infinity
  if (Number.isFinite(remainingTokens)) {
    let reserved = 0
    let admitted = 0
    for (const call of eligible) {
      const perCall = params.reserveTokensFor?.(call) ?? params.firewallReserveTokensPerCall ?? Infinity
      if (!Number.isFinite(perCall) || reserved + perCall > remainingTokens) break
      reserved += perCall
      admitted++
    }
    if (admitted < eligible.length) {
      eligible.length = admitted
      if (eligible.length < 2) return results
    }
  }
  // ТЗ-5 (S4): пул из 6 одновременных чтений вместо залпа всеми.
  const POOL = 6
  for (let offset = 0; offset < eligible.length; offset += POOL) {
    await Promise.allSettled(eligible.slice(offset, offset + POOL).map(async call => {
      params.emit({ type: "tool-start", callId: call.id, name: call.name, args: JSON.stringify(call.arguments ?? {}) })
      try {
        const res = await raceAbort(
          (() => {
            // c16 (аудит c15, P1-6): префетч тоже регистрируется как живой I/O.
            const toolPromise = params.host.runTool(
              call.name,
              params.argsForCall(call),
              run.abort.signal,
              { chatId: chat.id, allowedServers: project.settings.toolServers, projectDir: project.dir, caller: "agent", ...(project.settings.permissions ? { permissions: project.settings.permissions } : {}), ...(project.settings.hooks ? { hooks: project.settings.hooks } : {}) },
            )
            params.trackToolIo(toolPromise)
            return toolPromise
          })(),
          run.abort.signal,
        )
        results.set(call.id, res)
      } catch {
        // Одиночный сбой префетча не ломает ход: последовательный путь
        // повторит вызов и обработает ошибку штатно (чтения идемпотентны).
      }
    }))
  }
  return results
}

/** Проверка второй линии защиты режима плана (Stage 4f диспетчера). */
export function planModeBlocksCall(call: ToolCall, desc: string | undefined, readOnly: boolean): boolean {
  if (!readOnly) return false
  return !effectiveCalls(call).every(inner => !classifyWriteCall(inner.name, inner.arguments) && isReadOnlyTool(inner.name, inner.name === call.name ? desc : undefined))
}

export type { CodeIndexService }
