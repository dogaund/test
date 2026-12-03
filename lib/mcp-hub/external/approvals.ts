/**
 * ARCH7 §2.3, §7.1 (этап 7.4): подтверждение опасного вызова у токена guarded.
 *
 * Два пути (правило ask стадии confirm):
 *  1. MRTR (ревизия 2026-07-28, SEP-2322) — клиент объявил версию и
 *     возможность elicitation в `_meta` запроса: хаб отвечает результатом
 *     `resultType: "input_required"` с `inputRequests` (форма «разрешить?») и
 *     запечатанным `requestState`; клиент повторяет исходный вызов с
 *     `inputResponses` и эхом `requestState`. Хаб ничего не помнит между
 *     раундами, кроме одноразовости состояния.
 *  2. Клиент старой ревизии (2025-06-18, 2025-11-25) — очередь одобрения в UI
 *     хаба: вызов ждёт до 120 с, затем отказ с подсказкой (правило без ответа —
 *     режим dontAsk).
 *
 * Токен trusted сюда не попадает: он полагается на подтверждение самого клиента.
 */
import crypto from "node:crypto"

const APPROVAL_TIMEOUT_MS = 120_000
export const MRTR_PROTOCOL_VERSION = "2026-07-28"
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion"
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
const CONFIRM_INPUT_KEY = "mcp-hub/confirm"
const STATE_TTL_MS = 10 * 60_000

/* --- версия клиента ------------------------------------------------------- */

/** Версия протокола из `_meta` запроса (stateless-ревизии) или null. */
export function clientProtocolVersion(meta: Record<string, unknown> | null | undefined): string | null {
  const value = meta?.[META_PROTOCOL_VERSION]
  return typeof value === "string" ? value : null
}

/** Клиент умеет MRTR: ревизия ≥ 2026-07-28 и объявлена возможность elicitation. */
export function clientSupportsMrtr(meta: Record<string, unknown> | null | undefined): boolean {
  const version = clientProtocolVersion(meta)
  if (!version || version < MRTR_PROTOCOL_VERSION) return false
  const caps = meta?.[META_CLIENT_CAPABILITIES]
  return !!caps && typeof caps === "object" && "elicitation" in caps
}

/* --- MRTR: запечатанное состояние ---------------------------------------- */

const holder = globalThis as typeof globalThis & { __hubMrtrKey?: Buffer; __hubMrtrUsed?: Map<string, number> }
const stateKey = () => (holder.__hubMrtrKey ??= crypto.randomBytes(32))
const usedStates = () => (holder.__hubMrtrUsed ??= new Map<string, number>())

export interface ConfirmSubject {
  sessionKey: string
  name: string
  argsDigest: string
  rule: string
}

function seal(subject: ConfirmSubject, expires: number): string {
  const mac = crypto.createHmac("sha256", stateKey()).update(`${subject.sessionKey}\0${subject.name}\0${subject.argsDigest}\0${subject.rule}\0${expires}`).digest("base64url")
  return `${expires}.${mac}`
}

/** Промежуточный ответ MRTR: «нужен ввод» — форма подтверждения. */
export function inputRequiredResult(subject: ConfirmSubject, now = Date.now()) {
  const message = `Хаб просит подтвердить вызов ${subject.name}: он подпадает под правило проекта «${subject.rule}».`
  return {
    resultType: "input_required" as const,
    inputRequests: {
      [CONFIRM_INPUT_KEY]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message,
          requestedSchema: { type: "object", properties: { approve: { type: "boolean", title: "Разрешить вызов" } }, required: ["approve"] },
        },
      },
    },
    requestState: seal(subject, now + STATE_TTL_MS),
    // Клиент без драйвера MRTR увидит понятный текст вместо пустого ответа.
    content: [{ type: "text" as const, text: `${message} Нужен ответ на inputRequests["${CONFIRM_INPUT_KEY}"] (MRTR).` }],
  }
}

/**
 * Ответ клиента на повторе исходного вызова. approve/deny — состояние
 * подлинно, привязано к тому же вызову и ещё не использовано; null — ответа нет
 * или состояние недействительно (тогда хаб спрашивает заново).
 */
export function readConfirmResponse(params: Record<string, unknown> | null | undefined, subject: ConfirmSubject, now = Date.now()): "approve" | "deny" | null {
  const state = params?.requestState
  const responses = params?.inputResponses
  if (typeof state !== "string" || !responses || typeof responses !== "object") return null
  const [expiresRaw] = state.split(".")
  const expires = Number(expiresRaw)
  if (!Number.isFinite(expires) || expires < now) return null
  const expected = Buffer.from(seal(subject, expires))
  const actual = Buffer.from(state)
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null
  const used = usedStates()
  for (const [key, at] of used) if (at < now) used.delete(key)
  if (used.has(state)) return null
  used.set(state, expires)
  const answer = (responses as Record<string, unknown>)[CONFIRM_INPUT_KEY] as { action?: unknown; content?: { approve?: unknown } } | undefined
  return answer?.action === "accept" && answer.content?.approve === true ? "approve" : "deny"
}

/* --- очередь одобрения в UI хаба ------------------------------------------- */

export type ApprovalDecision = "approve" | "deny" | "timeout" | "cancelled"

export interface PendingApproval {
  id: string
  sessionKey: string
  tokenLabel: string
  name: string
  argsPreview: string
  rule: string
  createdAt: number
  deadline: number
}

interface Waiter extends PendingApproval { settle(decision: ApprovalDecision): void }

export class ExternalApprovalQueue {
  private readonly pending = new Map<string, Waiter>()

  request(input: { sessionKey: string; tokenLabel: string; name: string; args: Record<string, unknown> | undefined; rule: string }, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ApprovalDecision> {
    const timeoutMs = opts.timeoutMs ?? APPROVAL_TIMEOUT_MS
    const id = `apr_${crypto.randomBytes(6).toString("hex")}`
    let preview = ""
    try { preview = JSON.stringify(input.args ?? {}).slice(0, 400) } catch { preview = "(аргументы не сериализуются)" }
    return new Promise<ApprovalDecision>(resolve => {
      if (opts.signal?.aborted) { resolve("cancelled"); return }
      const settle = (decision: ApprovalDecision) => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        opts.signal?.removeEventListener("abort", onAbort)
        resolve(decision)
      }
      const onAbort = () => settle("cancelled")
      const timer = setTimeout(() => settle("timeout"), timeoutMs)
      opts.signal?.addEventListener("abort", onAbort, { once: true })
      const now = Date.now()
      this.pending.set(id, { id, sessionKey: input.sessionKey, tokenLabel: input.tokenLabel, name: input.name, argsPreview: preview, rule: input.rule, createdAt: now, deadline: now + timeoutMs, settle })
    })
  }

  /** Решение человека из UI; false — запроса уже нет (истёк или отменён). */
  resolve(id: string, decision: "approve" | "deny"): boolean {
    const waiter = this.pending.get(id)
    if (!waiter) return false
    waiter.settle(decision)
    return true
  }

  list(): PendingApproval[] {
    return [...this.pending.values()]
      .map(w => ({ id: w.id, sessionKey: w.sessionKey, tokenLabel: w.tokenLabel, name: w.name, argsPreview: w.argsPreview, rule: w.rule, createdAt: w.createdAt, deadline: w.deadline }))
      .sort((a, b) => a.createdAt - b.createdAt)
  }
}

const queueHolder = globalThis as typeof globalThis & { __hubExternalApprovals?: ExternalApprovalQueue }

export function externalApprovals(): ExternalApprovalQueue {
  return (queueHolder.__hubExternalApprovals ??= new ExternalApprovalQueue())
}

/** Текст отказа при отсутствии ответа (dontAsk): что сделать дальше. */
export function approvalDenyMessage(decision: ApprovalDecision, rule: string, timeoutMs = APPROVAL_TIMEOUT_MS): string {
  if (decision === "deny") return `Вызов отклонён человеком (правило «${rule}»). Не повторяй его без изменения задачи.`
  if (decision === "cancelled") return `Ожидание подтверждения отменено (правило «${rule}»).`
  return `Нет подтверждения за ${Math.round(timeoutMs / 1000)} с (правило «${rule}», режим dontAsk). Попроси владельца хаба одобрить вызов в разделе «Внешние сессии», выдать токен trusted или добавить правило allow; клиент с MRTR (2026-07-28) получит запрос подтверждения прямо в ответе.`
}
