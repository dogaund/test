/**
 * ARCH7 §2.1, §2.3 (этап 7.4): `ExternalMcpDriver` — третий водитель готового
 * конвейера ToolCallPipeline. LLM-цикла на стороне хаба нет: каждый
 * `tools/call` из /api/mcp — шаг хода, которым управляет внешний клиент.
 *
 * Водитель делает только то, что принадлежит водителю:
 *  - контекст вызова: проект (папка, правила deny/ask/allow), разрешённые
 *    серверы (пересечение токена и проекта), профиль токена и ключ сессии —
 *    из них конвейер строит ConsumerProfile (pipeline/profile.ts);
 *  - подтверждение правила ask для guarded: MRTR или очередь одобрения в UI;
 *  - журнал внешней сессии, отмена (notifications/cancelled, остановка в UI),
 *    прогресс (клиенту и в журнал, не в контекст модели);
 *  - после конвейера: loop-guard «повтор без изменений» и resource_link на
 *    сохранённый в архиве полный результат (§7.1).
 * Доступ, жёсткий запрет, guards, чистка и капы — в конвейере, одинаково для
 * всех водителей.
 */
import { createHash } from "node:crypto"
import { browserPanelContext, type BrowserPanelCallContext } from "../agent/browser-panel-context"
import { argsDigestOf } from "../pipeline/call-journal"
import { isPreExecutionError } from "../pre-execution-error"
import type { PermissionRules } from "../pipeline/permissions"
import type { ProjectHooks } from "../pipeline/hooks"
import type { CallProgress, ConfirmAsk, ConfirmOutcome } from "../pipeline/types"
import type { ExternalTokenConfig } from "../types"
import { tokenContextEconomy } from "./tokens"
import { externalSessions, type ExternalCallOutcome, type ExternalSessionRegistry } from "./sessions"
import { approvalDenyMessage, clientSupportsMrtr, externalApprovals, inputRequiredResult, readConfirmResponse, type ExternalApprovalQueue } from "./approvals"

/** Проект Coding Agent глазами внешнего клиента. */
export interface ExternalProjectView {
  id: string
  dir: string
  toolServers: string[]
  permissions?: PermissionRules
  /** ARCH7 §2.6 (7.6): хуки проекта — те же стадии конвейера, что у чата. */
  hooks?: ProjectHooks
}

/** Возможности хаба для водителя (McpHubManager.callFromEndpoint совместим). */
export interface ExternalHubPort {
  callTool(name: string, args: Record<string, unknown> | undefined, opts: { external: true; signal: AbortSignal; confirm: (ask: ConfirmAsk) => Promise<ConfirmOutcome>; onProgress: (progress: CallProgress) => void }): Promise<unknown>
}

export interface ExternalCallInput {
  token: ExternalTokenConfig
  project: ExternalProjectView | null
  sessionKey: string
  name: string
  args: Record<string, unknown> | undefined
  requestId?: string
  /** Сигнал транспорта (отмена клиентом в том же соединении, обрыв HTTP). */
  signal?: AbortSignal
  /** `_meta` запроса: версия протокола и возможности клиента (MRTR). */
  meta?: Record<string, unknown>
  /** Сырые params запроса: inputResponses и requestState повтора MRTR. */
  params?: Record<string, unknown>
  /** Прогресс клиенту (notifications/progress по его progressToken). */
  onProgress?: (progress: CallProgress) => void
}

type TextBlock = { type: string; text?: string; [key: string]: unknown }
type ToolResult = { content?: TextBlock[]; isError?: boolean; [key: string]: unknown }

const asResult = (value: unknown): ToolResult => (value && typeof value === "object" ? (value as ToolResult) : { content: [] })
const errorResult = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true })

/** Указатели дочитки хаба в тексте результата: recall {id:"…"} (капы, списки, консоль). */
const RECALL_POINTER_RE = /recall \{id:"([^"]+)"/g

/** Ссылка на ресурс архива для крупного результата (§7.1 (а)). */
export function archiveResourceUri(id: string): string {
  return `mcp-hub://archive/${encodeURIComponent(id)}`
}

/**
 * Дописывает resource_link на каждый сохранённый в архиве полный результат,
 * на который ссылается текст (короткое резюме остаётся в тексте, сам ресурс —
 * resources/read или recall). Входящие resource_link downstream не трогаются.
 */
export function withResourceLinks(result: unknown): { result: unknown; ids: string[] } {
  const record = asResult(result)
  if (!Array.isArray(record.content)) return { result, ids: [] }
  const ids = [...new Set(record.content.flatMap(block => (block?.type === "text" && typeof block.text === "string" ? [...block.text.matchAll(RECALL_POINTER_RE)].map(m => m[1]!) : [])))]
  const linked = new Set(record.content.filter(b => b?.type === "resource_link" && typeof b.uri === "string").map(b => String(b.uri)))
  const links = ids.filter(id => !linked.has(archiveResourceUri(id))).map(id => ({
    type: "resource_link",
    uri: archiveResourceUri(id),
    name: `archive-${id}`,
    description: "Полный результат, сохранённый хабом (resources/read или recall {id, offset})",
    mimeType: "text/plain",
    annotations: { audience: ["assistant"], priority: 0.3 },
  }))
  return links.length ? { result: { ...record, content: [...record.content, ...links] }, ids } : { result, ids }
}

/** Серверы вызова: пересечение ограничений токена и проекта (пусто — без ограничения). */
export function allowedServersOf(token: Pick<ExternalTokenConfig, "servers">, project: Pick<ExternalProjectView, "toolServers"> | null): string[] | undefined {
  const fromToken = token.servers ?? []
  const fromProject = project?.toolServers ?? []
  if (!fromToken.length) return fromProject.length ? [...fromProject] : undefined
  if (!fromProject.length) return [...fromToken]
  const both = fromToken.filter(server => fromProject.includes(server))
  // Пустое пересечение — ни одного сервера (метка, которой нет ни у одного префикса).
  return both.length ? both : ["\u0000none"]
}

const resultDigest = (result: unknown): string => {
  try { return createHash("sha1").update(JSON.stringify(asResult(result).content ?? [])).digest("hex") } catch { return String(Math.random()) }
}

const REPEAT_WITHOUT_CHANGES = "повтор без изменений"

export class ExternalMcpDriver {
  constructor(
    private readonly port: ExternalHubPort,
    private readonly sessions: ExternalSessionRegistry = externalSessions(),
    private readonly approvals: ExternalApprovalQueue = externalApprovals(),
  ) {}

  /** Контекст вызова конвейера для токена и проекта. */
  callContext(token: ExternalTokenConfig, project: ExternalProjectView | null, sessionKey: string): BrowserPanelCallContext {
    const servers = allowedServersOf(token, project)
    return {
      caller: "mcp",
      ...(project ? { projectDir: project.dir } : {}),
      ...(servers ? { allowedServers: servers } : {}),
      ...(project?.permissions ? { permissions: project.permissions } : {}),
      ...(project?.hooks ? { hooks: project.hooks } : {}),
      external: { tokenId: token.id, access: token.profile, economy: tokenContextEconomy(token), sessionKey },
    }
  }

  async call(input: ExternalCallInput): Promise<unknown> {
    const { token, sessionKey } = input
    const argsDigest = argsDigestOf(input.args)
    const handle = this.sessions.begin(sessionKey, { name: input.name, argsDigest, ...(input.requestId !== undefined ? { requestId: input.requestId } : {}), ...(input.signal ? { parentSignal: input.signal } : {}) })
    // Объект, а не let: исход меняет и замыкание confirm (MRTR «нужен ввод»).
    const status: { outcome: ExternalCallOutcome; message?: string } = { outcome: "ok" }
    let lastProgress = -Infinity
    let lastSentAt = 0
    const onProgress = (progress: CallProgress) => {
      // §7.1: прогресс монотонен, частота ограничена; в контекст модели не идёт.
      if (!(progress.progress > lastProgress)) return
      lastProgress = progress.progress
      handle.progress(progress)
      const now = Date.now()
      const final = progress.total !== undefined && progress.progress >= progress.total
      if (!final && now - lastSentAt < 250) return
      lastSentAt = now
      input.onProgress?.(progress)
    }
    const confirm = (ask: ConfirmAsk): Promise<ConfirmOutcome> => this.confirm(input, ask, () => { status.outcome = "input-required" })
    try {
      const raw = await browserPanelContext.run(this.callContext(token, input.project, sessionKey), () =>
        this.port.callTool(input.name, input.args, { external: true, signal: handle.signal, confirm, onProgress }))
      if (status.outcome === "input-required") return raw
      const { result, ids } = withResourceLinks(raw)
      if (ids.length) this.sessions.noteArchive(sessionKey, ids)
      const failed = asResult(result).isError === true
      if (!failed && this.sessions.checkRepeat(sessionKey, input.name, argsDigest, resultDigest(result))) {
        status.outcome = "repeat"
        return errorResult(`Ошибка: ${REPEAT_WITHOUT_CHANGES} — вызов ${input.name} с теми же аргументами вернул тот же результат, что и предыдущий. Результат выше уже у тебя; измени аргументы или подход.`)
      }
      if (failed) status.outcome = "error"
      return result
    } catch (error) {
      const reason = handle.signal.aborted ? handle.signal.reason : undefined
      status.message = reason instanceof Error ? reason.message : error instanceof Error ? error.message : String(error)
      status.outcome = handle.signal.aborted ? "cancelled" : isPreExecutionError(error) ? "denied" : "thrown"
      return errorResult(`Ошибка: ${status.message}`)
    } finally {
      handle.finish(status.outcome, status.message)
    }
  }

  /** Правило ask у guarded: ответ MRTR → MRTR-запрос → очередь одобрения в UI. */
  private async confirm(input: ExternalCallInput, ask: ConfirmAsk, onInputRequired: () => void): Promise<ConfirmOutcome> {
    const subject = { sessionKey: input.sessionKey, name: ask.name, argsDigest: argsDigestOf(ask.args), rule: ask.rule }
    const answer = readConfirmResponse(input.params, subject)
    if (answer === "approve") return { kind: "approve" }
    if (answer === "deny") return { kind: "deny", message: approvalDenyMessage("deny", ask.rule) }
    if (clientSupportsMrtr(input.meta)) {
      onInputRequired()
      return { kind: "result", result: inputRequiredResult(subject) }
    }
    const decision = await this.approvals.request({ sessionKey: input.sessionKey, tokenLabel: input.token.label, name: ask.name, args: ask.args, rule: ask.rule }, input.signal ? { signal: input.signal } : {})
    return decision === "approve" ? { kind: "approve" } : { kind: "deny", message: approvalDenyMessage(decision, ask.rule) }
  }
}
