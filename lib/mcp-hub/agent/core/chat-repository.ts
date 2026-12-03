import { getChat, persistChatToDisk } from "../store"
import type { AgentChat, AgentMessage } from "../types"
import { completionSpecOf } from "./policy/build"
import { modeOf } from "./policy/mode"
import { mergeGoalForCommit, withContinuationPart } from "./goal/record"
import { updateGoal } from "./goal/machine"

const USER_CONTROL_FIELDS = [
  "persistMode",
  "tokenEconomy",
  "economyPins",
  "requestExclusions",
  "browserUrl",
  "title",
  "model",
  "reasoningEffort",
  "planMode",
] as const satisfies readonly (keyof AgentChat)[]

type UserControlField = (typeof USER_CONTROL_FIELDS)[number]

/** Копия одного поля управления из свежей записи; тип поля сохраняется (без приведения чата к словарю). */
function copyUserControl<K extends UserControlField>(chat: AgentChat, fresh: AgentChat, field: K): void {
  chat[field] = structuredClone(fresh[field])
}

/* ARCH6 §3.1: цель — ОДНА запись chat.goal с двумя частями владения:
 * продолженческая (phase, resolution — пользователь и планировщик) и ходовая
 * (spec, decision, lastClaim — ход). Слияние частей — core/goal/record.ts. */

export type ChatWriteOwner = "user" | "turn" | "continuation" | "system"

export interface MutateOptions {
    touchUpdatedAt?: boolean
    continuationSource?: "disk" | "live"
    emitAfterCommit?: boolean
}

export type AfterCommitHook = (chatId: string, chat: AgentChat) => void

export interface ChatTransaction {
  get(): AgentChat | null
    mutate<T>(owner: ChatWriteOwner, mutator: (chat: AgentChat) => T, opts?: MutateOptions): { chat: AgentChat; result: T } | null
    commitTurn(chat: AgentChat, opts?: MutateOptions): void
    appendMessage(message: AgentMessage): AgentChat | null
}

export type ChatSectionIO = ChatTransaction

function normalizeUserToggles(chat: AgentChat): void {
  // ARCH6 §3.3: выключенный режим «Добиваться окончания» сбрасывает межходовое
  // состояние цели (фазу, решение пользователя, отметку принятия) — переход машины цели.
  if (!completionSpecOf(modeOf(chat)).continueAcrossTurns) {
    delete chat.persistMode
    updateGoal(chat, { type: "CONTINUATION_DISABLED" })
  }
  if (chat.planMode !== true) delete chat.planMode
}

// Отложенное уведомление отправляется после освобождения секции, в том числе при исключении.
export class ChatRepository {
    private readonly activeChats = new Map<string, AgentChat | undefined>()
  private readonly afterCommitHooks: AfterCommitHook[] = []

    /** Подписка на успешные коммиты; возвращает отписку (ARCH5 §4.3: без утечек хуков). */
    onAfterCommit(hook: AfterCommitHook): () => void {
    this.afterCommitHooks.push(hook)
    return () => {
      const index = this.afterCommitHooks.indexOf(hook)
      if (index >= 0) this.afterCommitHooks.splice(index, 1)
    }
  }

  private emitAfterCommit(chat: AgentChat): void {
    for (const hook of this.afterCommitHooks) {
      try {
        hook(chat.id, chat)
      } catch {

      }
    }
  }

    private writeChatInternal(chat: AgentChat, opts?: MutateOptions): void {
    persistChatToDisk(chat, opts?.touchUpdatedAt !== false)
    this.activeChats.set(chat.id, opts?.emitAfterCommit === false ? undefined : chat)
  }

    private mergeUserControls(chat: AgentChat, opts: Required<Pick<MutateOptions, "continuationSource">>): void {
    const fresh = getChat(chat.id)
    if (!fresh) return
    for (const field of USER_CONTROL_FIELDS) {
      if (fresh[field] === undefined) delete chat[field]
      else copyUserControl(chat, fresh, field)
    }
    const goal = mergeGoalForCommit(chat.goal, fresh.goal, opts.continuationSource)
    if (goal) chat.goal = goal
    else delete chat.goal
  }

    private txFor(chatId: string): ChatTransaction {
    return {
      get: () => getChat(chatId),
      mutate: (owner, mutator, opts) => this.writeWithOwnership(chatId, owner, mutator, opts),
  commitTurn: (chat, opts) => {
        this.mergeUserControls(chat, { continuationSource: opts?.continuationSource ?? "disk" })
        this.writeChatInternal(chat, opts)
      },
  appendMessage: message => this.writeWithOwnership(chatId, "user", chat => { chat.messages.push(message) })?.chat ?? null,
    }
  }

    private writeWithOwnership<T>(chatId: string, owner: ChatWriteOwner, fn: (chat: AgentChat) => T, opts?: MutateOptions): { chat: AgentChat; result: T } | null {
    if (owner === "turn") {

      throw new Error("owner 'turn' доступен только через commitTurnRuntime*")
    }
    const fresh = getChat(chatId)
    if (!fresh) return null
    if (owner === "continuation") {

      const draft = structuredClone(fresh)
      const result = fn(draft)
      // Владелец "continuation" пишет только продолженческую часть цели.
      const goal = withContinuationPart(fresh.goal, draft.goal)
      if (goal) fresh.goal = goal
      else delete fresh.goal
      this.writeChatInternal(fresh, opts)
      return { chat: fresh, result }
    }

    const result = fn(fresh)
    if (owner === "user") normalizeUserToggles(fresh)
    this.writeChatInternal(fresh, opts)
    return { chat: fresh, result }
  }

    withSection<T>(chatId: string, fn: (tx: ChatTransaction) => T): T | null {
    if (this.activeChats.has(chatId)) {
      throw new Error(`ChatRepository: повторный вход в секцию чата ${chatId} — вложенные записи выполняются через tx (ТЗ-АРХ-3 §3.1.3)`)
    }
    if (!getChat(chatId)) return null
    this.activeChats.set(chatId, undefined)
    try {
      return fn(this.txFor(chatId))
    } finally {
      const last = this.activeChats.get(chatId)
      this.activeChats.delete(chatId)
      if (last) this.emitAfterCommit(last)
    }
  }

  transaction<T>(
    chatId: string,
    owner: ChatWriteOwner,
    fn: (chat: AgentChat, tx: ChatTransaction) => T,
    opts?: MutateOptions,
  ): { chat: AgentChat; result: T } | null {
    return this.withSection(chatId, tx => tx.mutate(owner, chat => fn(chat, tx), opts))
  }

    async mutate<T>(chatId: string, owner: ChatWriteOwner, fn: (chat: AgentChat, tx: ChatTransaction) => T, opts?: MutateOptions): Promise<{ chat: AgentChat; result: T } | null> {
    return this.transaction(chatId, owner, fn, opts)
  }

    commitTurnRuntimeSync(chat: AgentChat, opts?: MutateOptions): void {
    if (this.activeChats.has(chat.id)) this.txFor(chat.id).commitTurn(chat, opts)
    else this.withSection(chat.id, tx => tx.commitTurn(chat, opts))
  }
    async commitTurnRuntime(chat: AgentChat, opts?: MutateOptions): Promise<void> {
    this.commitTurnRuntimeSync(chat, opts)
  }

    patchUserControls(chatId: string, patch: Partial<Pick<AgentChat, UserControlField>>): AgentChat | null {
    return this.transaction(chatId, "user", chat => {
      this.applyUserPatchOn(chat, patch)
      return undefined
    })?.chat ?? null
  }

    patchUserControlsSync(chatId: string, patch: Partial<Pick<AgentChat, UserControlField>>): void {
    this.patchUserControls(chatId, patch)
  }

  private applyUserPatchOn(chat: AgentChat, patch: Partial<Pick<AgentChat, UserControlField>>): void {
    Object.assign(chat, patch)
    for (const key of Object.keys(patch)) if (patch[key as UserControlField] === undefined) delete chat[key as UserControlField]

  }

    patchContinuation<T>(chatId: string, mutator: (chat: AgentChat) => T): { chat: AgentChat; result: T } | null {
    return this.transaction(chatId, "continuation", draft => mutator(draft))
  }

    appendMessage(chatId: string, append: (chat: AgentChat) => void): AgentChat | null {
    return this.transaction(chatId, "user", append)?.chat ?? null
  }

    appendMessageSync(chatId: string, append: (chat: AgentChat) => void): AgentChat | null {
    return this.appendMessage(chatId, append)
  }
}

let repositorySingleton: ChatRepository | undefined

export function chatRepository(): ChatRepository {
  if (!repositorySingleton) repositorySingleton = new ChatRepository()
  return repositorySingleton
}

export type { AgentMessage }
