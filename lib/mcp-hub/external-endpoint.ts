/**
 * ARCH7 §2.5 (этап 7.4): адаптер /api/mcp к ExternalMcpDriver (бюджет ≤ 300
 * строк; этап 7.5 перенёс сюда остаток эндпоинта из менеджера — чтение архива
 * результатов для resources/read).
 *
 * Маршрут app/api/mcp/route.ts только связывает SDK с этим адаптером. Здесь:
 * токен по Authorization (список с профилями, §2.3), выбор проекта, ключ
 * сессии, детерминированный tools/list (сортировка по имени, ttlMs/cacheScope,
 * страницы по непрозрачному курсору для клиентов, которые его прислали),
 * tools/call через водителя (в т.ч. как задача с опросом), отмена
 * notifications/cancelled, resources/read ссылок mcp-hub://archive/<id>,
 * server/discover. Клиент 2025-06-18 без MRTR и без задач работает как до этапа.
 */
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js"
import type { AuthConfig, ExternalTokenConfig } from "./types"
import type { ExposedTool } from "./meta-tools"
import { ANONYMOUS_LOCAL_TOKEN, findTokenByBearer } from "./external/tokens"
import { externalSessionKey, externalSessions, ExternalSessionRevokedError, type ExternalSessionRegistry } from "./external/sessions"
import { ExternalMcpDriver, allowedServersOf, archiveResourceUri, type ExternalHubPort, type ExternalProjectView } from "./external/driver"
import { clientProtocolVersion, META_CLIENT_CAPABILITIES, MRTR_PROTOCOL_VERSION } from "./external/approvals"
import { externalTasks, isLongRunningCall, type ExternalTaskRegistry } from "./external/tasks"
import { readOnlyToolVisible } from "./pipeline/read-only"

const TOOLS_LIST_TTL_MS = 5 * 60_000
const PROJECT_META_KEY = "mcp-hub/project"
const PAGE_SIZE_META_KEY = "mcp-hub/pageSize"
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks"

export interface ExternalEndpointPort extends ExternalHubPort {
  auth(): AuthConfig
  listTools(knownRevision: string | null, servers?: string[]): { tools: ExposedTool[]; revision: string; shortened: boolean }
  readArchive(id: string): { tool: string; text: string; total: number } | null
  projects(): ExternalProjectView[]
}

type Headers = Record<string, string | string[] | undefined>
type Params = Record<string, unknown> & { _meta?: Record<string, unknown> }

/** Сведения о запросе, которые адаптер берёт у SDK (RequestHandlerExtra совместим). */
export interface EndpointExtra {
  signal: AbortSignal
  requestId: string | number
  sessionId?: string
  requestInfo?: { headers: Headers }
}

export type ProgressSender = (params: { progressToken: string | number; progress: number; total?: number; message?: string }) => Promise<void>

const header = (headers: Headers | undefined, name: string): string | null => {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()]
  return Array.isArray(value) ? value[0] ?? null : value ?? null
}

const invalid = (message: string) => new McpError(ErrorCode.InvalidParams, message)

interface RequestScope { token: ExternalTokenConfig; project: ExternalProjectView | null; sessionKey: string }

export class ExternalEndpoint {
  private readonly driver: ExternalMcpDriver

  constructor(
    private readonly port: ExternalEndpointPort,
    private readonly sessions: ExternalSessionRegistry = externalSessions(),
    private readonly tasks: ExternalTaskRegistry = externalTasks(),
  ) {
    this.driver = new ExternalMcpDriver(port, sessions)
  }

  /** Токен запроса: null — 401. Без включённой авторизации — локальный trusted (как до этапа). */
  authorize(authorization: string | null | undefined): ExternalTokenConfig | null {
    const auth = this.port.auth()
    if (!auth.enabled || !auth.tokens?.length) return ANONYMOUS_LOCAL_TOKEN
    return findTokenByBearer(auth, authorization)
  }

  /** Токен, проект (заголовок x-mcp-hub-project → _meta) и ключ сессии запроса. */
  scope(params: Params | undefined, extra: EndpointExtra): RequestScope {
    const headers = extra.requestInfo?.headers
    const token = this.authorize(header(headers, "authorization"))
    if (!token) throw new McpError(-32001, "Unauthorized: требуется заголовок Authorization: Bearer <token>")
    const meta = params?._meta
    const wanted = header(headers, "x-mcp-hub-project") ?? (typeof meta?.[PROJECT_META_KEY] === "string" ? String(meta[PROJECT_META_KEY]) : null)
    const allowed = token.projects ?? []
    const projectId = wanted ?? (allowed.length === 1 ? allowed[0]! : null)
    if (projectId && allowed.length && !allowed.includes(projectId)) throw invalid(`Проект «${projectId}» не разрешён этому токену`)
    if (!projectId && allowed.length > 1) throw invalid(`Укажите проект: заголовок x-mcp-hub-project или _meta["${PROJECT_META_KEY}"] (разрешены: ${allowed.join(", ")})`)
    const project = projectId ? this.port.projects().find(p => p.id === projectId) ?? null : null
    if (projectId && !project) throw invalid(`Проект «${projectId}» не найден`)
    const { key, source } = externalSessionKey({ header: extra.sessionId ?? header(headers, "mcp-session-id"), meta: meta ?? null, tokenId: token.id, projectId })
    try {
      this.sessions.open({ key, source, tokenId: token.id, tokenLabel: token.label, access: token.profile, ...(projectId ? { projectId } : {}) })
    } catch (error) {
      if (error instanceof ExternalSessionRevokedError) throw new McpError(-32001, error.message)
      throw error
    }
    return { token, project, sessionKey: key }
  }

  /** tools/list: стабильный порядок по имени (§7.1), фильтр профиля и серверов, страницы по курсору. */
  listTools(params: Params | undefined, extra: EndpointExtra): Record<string, unknown> {
    const { token, project } = this.scope(params, extra)
    const meta = params?._meta
    const known = typeof meta?.knownToolsRevision === "string" ? meta.knownToolsRevision : null
    const servers = allowedServersOf(token, project)
    const listed = this.port.listTools(known, servers)
    const visible = listed.tools
      .filter(tool => token.profile !== "read-only" || readOnlyToolVisible(tool.name, tool.description))
      .map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    const cursor = typeof params?.cursor === "string" ? params.cursor : null
    const requestedSize = typeof meta?.[PAGE_SIZE_META_KEY] === "number" ? Math.floor(Number(meta[PAGE_SIZE_META_KEY])) : null
    let page = visible
    let nextCursor: string | undefined
    if (cursor !== null || (requestedSize !== null && requestedSize > 0)) {
      const state = cursor !== null ? decodeCursor(cursor) : { r: listed.revision, o: 0, s: requestedSize! }
      // Курсор живёт в пределах ревизии выдачи: его нельзя хранить между сессиями (§7.1).
      if (!state || state.r !== listed.revision) throw invalid("Курсор tools/list устарел или некорректен: список изменился — запросите его заново без cursor")
      page = visible.slice(state.o, state.o + state.s)
      if (state.o + state.s < visible.length) nextCursor = encodeCursor({ r: listed.revision, o: state.o + state.s, s: state.s })
    }
    return stamp(meta, {
      tools: page,
      ...(nextCursor ? { nextCursor } : {}),
      ttlMs: TOOLS_LIST_TTL_MS,
      cacheScope: "private",
      _meta: { toolsRevision: listed.revision },
    })
  }

  /** tools/call: через водителя; по запросу клиента (params.task) или для долгого вызова у клиента с расширением tasks — задачей. */
  async callTool(params: Params, extra: EndpointExtra, sendProgress?: ProgressSender): Promise<Record<string, unknown>> {
    const scope = this.scope(params, extra)
    const name = typeof params.name === "string" ? params.name : ""
    const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : undefined
    const meta = params._meta
    const progressToken = meta?.progressToken
    const onProgress = sendProgress && (typeof progressToken === "string" || typeof progressToken === "number")
      ? (p: { progress: number; total?: number; message?: string }) => { void sendProgress({ progressToken, ...p }).catch(() => {}) }
      : undefined
    const run = (signal: AbortSignal) => this.driver.call({
      token: scope.token, project: scope.project, sessionKey: scope.sessionKey, name, args,
      requestId: String(extra.requestId), signal, ...(meta ? { meta } : {}), params, ...(onProgress ? { onProgress } : {}),
    })
    const taskRequest = params.task && typeof params.task === "object" ? (params.task as { ttl?: unknown }) : null
    if (taskRequest || (clientHasTasksExtension(meta) && isLongRunningCall(name, args))) {
      const ttl = typeof taskRequest?.ttl === "number" ? taskRequest.ttl : undefined
      const task = this.tasks.create(scope.sessionKey, run, ttl !== undefined ? { ttl } : {})
      return stamp(meta, { task })
    }
    return stamp(meta, asRecord(await run(extra.signal)))
  }

  /** notifications/cancelled: отмена незавершённого вызова того же токена по requestId. */
  cancelled(params: Params | undefined, extra: EndpointExtra): boolean {
    const token = this.authorize(header(extra.requestInfo?.headers, "authorization"))
    const requestId = params?.requestId
    if (!token || (typeof requestId !== "string" && typeof requestId !== "number")) return false
    return this.sessions.cancelRequest(token.id, String(requestId), typeof params?.reason === "string" ? params.reason : undefined)
  }

  taskGet(params: Params, extra: EndpointExtra): Record<string, unknown> {
    const task = this.tasks.get(this.scope(params, extra).sessionKey, String(params.taskId ?? ""))
    if (!task) throw invalid("Задача не найдена (неверный taskId, другая сессия или истёк ttl)")
    return { ...task }
  }

  async taskResult(params: Params, extra: EndpointExtra): Promise<Record<string, unknown>> {
    const pending = this.tasks.result(this.scope(params, extra).sessionKey, String(params.taskId ?? ""))
    if (!pending) throw invalid("Задача не найдена (неверный taskId, другая сессия или истёк ttl)")
    return asRecord(await pending)
  }

  taskList(params: Params | undefined, extra: EndpointExtra): Record<string, unknown> {
    return { tasks: this.tasks.list(this.scope(params, extra).sessionKey) }
  }

  taskCancel(params: Params, extra: EndpointExtra): Record<string, unknown> {
    const task = this.tasks.cancel(this.scope(params, extra).sessionKey, String(params.taskId ?? ""))
    if (!task) throw invalid("Задача не найдена (неверный taskId, другая сессия или истёк ttl)")
    return { ...task }
  }

  /** resources/read: полный результат по resource_link mcp-hub://archive/<id> — только своей сессии. */
  readResource(params: Params, extra: EndpointExtra): Record<string, unknown> {
    const { sessionKey } = this.scope(params, extra)
    const uri = typeof params.uri === "string" ? params.uri : ""
    const match = /^mcp-hub:\/\/archive\/(.+)$/.exec(uri)
    const id = match ? decodeURIComponent(match[1]!) : ""
    const stored = id && this.sessions.ownsArchive(sessionKey, id) ? this.port.readArchive(id) : null
    if (!stored) throw invalid(`Ресурс не найден: ${uri} (ссылка другой сессии или истёк срок хранения результата)`)
    return stamp(params._meta, { contents: [{ uri: archiveResourceUri(id), mimeType: "text/plain", text: stored.text }], ttlMs: 0, cacheScope: "private" })
  }

  /** resources/list: ссылки из инструментов в общий список не попадают (§7.1 (в)). */
  listResources(params: Params | undefined): Record<string, unknown> {
    return stamp(params?._meta, { resources: [], ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "private" })
  }

  /** server/discover (2026-07-28): версии, возможности, сведения о сервере. */
  discover(capabilities: Record<string, unknown>, serverInfo: { name: string; version: string }): Record<string, unknown> {
    return { resultType: "complete", supportedVersions: [MRTR_PROTOCOL_VERSION, "2025-11-25", "2025-06-18"], capabilities, serverInfo, ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "public" }
  }
}

function clientHasTasksExtension(meta: Record<string, unknown> | undefined): boolean {
  const caps = meta?.[META_CLIENT_CAPABILITIES] as { extensions?: Record<string, unknown> } | undefined
  return !!caps?.extensions && typeof caps.extensions === "object" && TASKS_EXTENSION in caps.extensions
}

/** Ревизия 2026-07-28: каждый результат несёт resultType (у прежних — без изменений). */
function stamp(meta: Record<string, unknown> | undefined, result: Record<string, unknown>): Record<string, unknown> {
  const version = clientProtocolVersion(meta)
  if (!version || version < MRTR_PROTOCOL_VERSION || "resultType" in result) return result
  return { ...result, resultType: result.task ? "task" : "complete" }
}

const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : { content: [] })

interface CursorState { r: string; o: number; s: number }

function encodeCursor(state: CursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url")
}

function decodeCursor(cursor: string): CursorState | null {
  try {
    const state = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorState>
    if (typeof state.r !== "string" || !Number.isInteger(state.o) || !Number.isInteger(state.s) || state.o! < 0 || state.s! <= 0) return null
    return { r: state.r, o: state.o!, s: Math.min(state.s!, 500) }
  } catch {
    return null
  }
}

/** Хранилище полных результатов (ResultStore совместим). */
export interface ArchiveReader {
  read(id: string, offset: number, limit: number): { tool: string; text: string; total: number; nextOffset: number | null } | null
}

/**
 * ARCH7 §7.1 (этап 7.4; в адаптер перенесено на этапе 7.5): полный текст
 * сохранённого результата для resources/read по ссылке mcp-hub://archive/<id>.
 */
export function readArchivedResult(store: ArchiveReader, id: string): { tool: string; text: string; total: number } | null {
  const parts: string[] = []
  let offset: number | null = 0
  let meta: { tool: string; total: number } | null = null
  while (offset !== null) {
    const chunk = store.read(id, offset, Number.MAX_SAFE_INTEGER)
    if (!chunk) return null
    meta = { tool: chunk.tool, total: chunk.total }
    parts.push(chunk.text)
    offset = chunk.nextOffset
  }
  return meta ? { ...meta, text: parts.join("") } : null
}

const endpointHolder = globalThis as typeof globalThis & { __hubExternalEndpoint?: ExternalEndpoint }

/** Адаптер процесса над переданным портом хаба (порт строит маршрут /api/mcp). */
export function externalEndpoint(port: () => ExternalEndpointPort): ExternalEndpoint {
  return (endpointHolder.__hubExternalEndpoint ??= new ExternalEndpoint(port()))
}
