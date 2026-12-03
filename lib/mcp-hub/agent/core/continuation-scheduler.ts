import { completionSpecOf } from "./policy/build"
import { modeOf } from "./policy/mode"
import fs from "node:fs"
import type { ChatRepository, ChatSectionIO } from "./chat-repository"
import { chatsDir, getChat, getChatMetadata } from "../store"
import type { AgentChat } from "../types"
import { PERSIST_KICK, STAGNANT_KICK_HINT } from "./goal/texts"
import { reduceGoal, systemClock, updateGoal, type Clock } from "./goal/machine"
import { goalOf, setGoal } from "./goal/record"
import { awaitsContinuation, isContinuationStopped, isGoalDone } from "./goal/derive"

/**
 * ARCH5 §3.3.1 (инвариант 2): планировщик продолжений вынесен из
 * AgentSessionService в отдельный контроллер с инъекцией часов и опцией
 * autoStart. В unit-харнесе — autoStart: false и ручной tick(): утечка
 * 5-секундных интервалов между тестами физически невозможна.
 *
 * Решения о переходах принимает reduceGoal (core/goal/machine), здесь —
 * только исполнение эффектов внутри ЕДИНОЙ синхронной секции ChatRepository.
 */

export interface ContinuationSchedulerPort {
  isRunning(chatId: string): boolean
  reconcileRunStatus(chatId: string): boolean
  startTurn(chatId: string, opts: { persistKick?: boolean; resumeAfterError?: boolean }): boolean
  logger: { warn: (message: string) => void }
}

export interface ContinuationSchedulerOptions {
  /** Запустить интервальный таймер сразу (прод — true; unit-тесты — false). */
  autoStart?: boolean
  intervalMs?: number
  /** Полный обход каталога чатов раз в N тиков (между ними — in-memory индекс). */
  fullScanEvery?: number
  clock?: Clock
  listChatIds?: () => string[]
}

function listChatIdsFromDisk(): string[] {
  try {
    return fs.readdirSync(chatsDir()).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5))
  } catch {
    return []
  }
}

export class ContinuationScheduler {
  private timer?: ReturnType<typeof setInterval>
  private tickCount = 0
  /** Чаты с активным continuation (waiting/blocked) — без полного скана каталога. */
  private index = new Set<string>()
  private readonly clock: Clock
  private readonly intervalMs: number
  private readonly fullScanEvery: number
  private readonly listChatIds: () => string[]
  private readonly unsubscribe: () => void

  constructor(private readonly port: ContinuationSchedulerPort, private readonly repo: ChatRepository, opts: ContinuationSchedulerOptions = {}) {
    this.clock = opts.clock ?? systemClock
    this.intervalMs = opts.intervalMs ?? 5000
    this.fullScanEvery = Math.max(1, opts.fullScanEvery ?? 12)
    this.listChatIds = opts.listChatIds ?? listChatIdsFromDisk
    // ТЗ-АРХ-1 (B-06): чат попадает в индекс только после успешной записи.
    this.unsubscribe = this.repo.onAfterCommit((chatId, chat) => {
      if (awaitsContinuation(chat, completionSpecOf(modeOf(chat)).continueAcrossTurns)) this.index.add(chatId)
    })
    if (opts.autoStart !== false) this.start()
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Остановка таймера и отписка от репозитория (dispose сервиса). */
  dispose(): void {
    this.stop()
    this.unsubscribe()
  }

  /** Чаты в in-memory индексе (диагностика). */
  get scheduled(): ReadonlySet<string> {
    return this.index
  }

  /** Есть ли живой таймер (для диагностики утечек в тестах). */
  get running(): boolean {
    return this.timer !== undefined
  }

  /** Немедленная регистрация чата, получившего continuation вне хода. */
  notify(chatId: string): boolean {
    const meta = getChatMetadata(chatId)
    if (!meta || !awaitsContinuation(meta, completionSpecOf(modeOf(meta)).continueAcrossTurns)) return false
    this.index.add(chatId)
    return true
  }

  /** Явная постановка в индекс (эффект SCHEDULE коммита хода). */
  schedule(chatId: string): void {
    this.index.add(chatId)
  }

  /** Один тик планировщика: полный скан раз в fullScanEvery тиков, иначе индекс. */
  tick(): void {
    this.tickCount++
    let ids: string[]
    if (this.tickCount % this.fullScanEvery === 1 || this.fullScanEvery === 1) {
      ids = this.listChatIds()
      this.index = new Set(ids)
    } else {
      ids = [...this.index]
    }
    for (const id of ids) {
      if (this.port.isRunning(id)) continue
      try {
        const meta = getChatMetadata(id)
        if (!meta || !completionSpecOf(modeOf(meta)).continueAcrossTurns || isGoalDone(meta) || isContinuationStopped(meta)) { this.index.delete(id); continue }
        if (meta.runStatus === "idle" && !awaitsContinuation(meta, true)) { this.index.delete(id); continue }
        this.port.reconcileRunStatus(id)
        const chat = getChat(id)
        // c16 (P0-1/P1-5): blocked НЕ снимается таймером — только решением пользователя.
        if (!chat) { this.index.delete(id); continue }
        const phase = goalOf(chat).phase
        const waiting = phase.status === "waiting_retry" || phase.status === "waiting_continue"
        if (completionSpecOf(modeOf(chat)).continueAcrossTurns && waiting && (phase.nextAt ?? 0) <= this.clock.now()) this.kick(id, { afterError: true })
      } catch (error) {
        this.port.logger.warn(`Продолжение ${id}: ${String(error)}`)
      }
    }
  }

  /**
   * Пинок простаивающего чата (после хода, по таймеру и при включении
   * галочки). ТЗ-АРХ-2 (§3.3) / ТЗ-АРХ-3 (§3.1.3): ЕДИНАЯ синхронная секция
   * репозитория; переход — reduceGoal, записи — через tx секции.
   */
  kick(chatId: string, opts?: { afterError?: boolean }): boolean {
    return this.repo.withSection(chatId, io => this.kickInSection(chatId, opts, io)) ?? false
  }

  private kickInSection(chatId: string, opts: { afterError?: boolean } | undefined, io: ChatSectionIO): boolean {
    if (this.port.isRunning(chatId)) return false
    const chat = getChat(chatId)
    if (!chat) return false
    const prev = goalOf(chat)
    const result = reduceGoal({ record: prev }, {
      type: "KICK_REQUESTED",
      afterError: opts?.afterError === true,
      // ARCH6 §4.2: режим — только через политику (ось окончания и ход-план).
      ...completionSpecOf(modeOf(chat)),
      // c16 (P0-2): авто-пинки заданием не считаются.
      hasRealUserTask: chat.messages.some(m => m.role === "user" && !m.autoKick),
      lastRole: chat.messages.at(-1)?.role,
    }, { now: this.clock.now() })
    if (!result.changed) return false
    setGoal(chat, result.record)
    // Счётчик/статус сохраняются ДО appendMessage (он перечитает чат заново).
    io.commitTurn(chat, { continuationSource: "live" })
    let started = false
    for (const effect of result.effects) {
      if (effect.type === "SCHEDULE") this.index.add(chatId)
      else if (effect.type === "APPEND_KICK") {
        // Прямая io-запись секции: startTurn ниже обязан увидеть PERSIST_KICK.
        io.appendMessage({ role: "user", autoKick: true, text: PERSIST_KICK + (effect.stagnantHint ? STAGNANT_KICK_HINT : ""), at: this.clock.now() })
      } else if (effect.type === "START_TURN") {
        started = this.port.startTurn(chatId, effect.kind === "transient-retry" ? { resumeAfterError: true } : { persistKick: true })
        if (!started && effect.kind === "auto-continue") this.compensateKick(chatId, prev.phase.kicks, io)
      }
    }
    return started
  }

  /** P1-05: неудачный старт пинка не оставляет сирот (счётчик и сообщение). */
  private compensateKick(chatId: string, previousKicks: number, io: ChatSectionIO): void {
    const fresh: AgentChat | null = getChat(chatId)
    if (!fresh) return
    const result = updateGoal(fresh, { type: "KICK_START_FAILED", previousKicks }, this.clock.now())
    if (result.effects.some(effect => effect.type === "DROP_ORPHAN_KICK")) {
      const orphan = fresh.messages.at(-1)
      if (orphan?.role === "user" && orphan.autoKick) fresh.messages.pop()
    }
    io.commitTurn(fresh, { continuationSource: "live" })
  }
}
