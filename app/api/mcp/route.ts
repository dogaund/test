import { createMcpHandler } from "mcp-handler"
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  CancelTaskRequestSchema,
  ErrorCode,
  GetTaskPayloadRequestSchema,
  GetTaskRequestSchema,
  LATEST_PROTOCOL_VERSION,
  ListResourcesRequestSchema,
  ListTasksRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type ServerResult,
} from "@modelcontextprotocol/sdk/types.js"
import { AsyncLocalStorage } from "node:async_hooks"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { listProjects } from "@/lib/mcp-hub/agent/store"
import { externalEndpoint, type ExternalEndpointPort } from "@/lib/mcp-hub/external-endpoint"

export const dynamic = "force-dynamic"
export const maxDuration = 300

/**
 * ARCH7 §2.1, §2.3, §7.1 (этап 7.4): /api/mcp — внешний клиент как третий
 * водитель конвейера (ExternalMcpDriver). Маршрут только связывает SDK с
 * адаптером lib/mcp-hub/external-endpoint.ts: токены с профилями, ключ сессии,
 * детерминированный tools/list, отмена, прогресс, tasks, resource_link.
 */
function hubPort(): ExternalEndpointPort {
  const manager = getHubManager()
  return {
    auth: () => manager.settings().auth,
    listTools: (knownRevision, servers) => manager.listToolsForClient(knownRevision, servers),
    readArchive: id => manager.readArchivedResult(id),
    projects: () => listProjects().map(project => ({
      id: project.id,
      dir: project.dir,
      toolServers: project.settings.toolServers ?? [],
      ...(project.settings.permissions ? { permissions: project.settings.permissions } : {}),
      // ARCH7 §2.6 (7.6): хуки проекта — те же стадии конвейера, что у чата и воркера.
      ...(project.settings.hooks ? { hooks: project.settings.hooks } : {}),
    })),
    callTool: (name, args, opts) => manager.callFromEndpoint(name, args, opts),
  }
}

const endpoint = () => externalEndpoint(hubPort)

/** tools/call с сохранением полей MRTR (inputResponses, requestState) при разборе SDK. */
const LooseCallToolRequestSchema = CallToolRequestSchema.extend({ params: CallToolRequestSchema.shape.params.loose() })

const SERVER_INFO = { name: "mcp-hub", version: "0.1.0" }
const CAPABILITIES = {
  tools: { listChanged: true },
  resources: {},
  // ARCH7 §7.1: задачи для долгих вызовов (ревизия 2025-11-25).
  tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
}

const handler = createMcpHandler(
  async (server) => {
    const manager = getHubManager()
    await manager.ensureInitialized()
    const low = server.server

    // Low-level handlers: downstream tools have arbitrary JSON schemas,
    // so we proxy tools/list and tools/call directly instead of registering
    // each tool with a zod schema. Экономия на tools/list (ТЗ доп. п.3):
    // _meta.knownToolsRevision → сокращённый список; ревизия — в _meta.toolsRevision.
    low.setRequestHandler(ListToolsRequestSchema, (request, extra): ServerResult => endpoint().listTools(request.params, extra) as ServerResult)

    low.setRequestHandler(LooseCallToolRequestSchema, async (request, extra): Promise<ServerResult> => {
      const result = await endpoint().callTool(request.params, extra, params => extra.sendNotification({ method: "notifications/progress", params }))
      return result as ServerResult
    })

    // Отмена: в stateless-транспорте уведомление приходит отдельным POST — ищем вызов по токену и requestId.
    low.setNotificationHandler(CancelledNotificationSchema, (notification) => {
      endpoint().cancelled(notification.params, { signal: new AbortController().signal, requestId: "", requestInfo: { headers: requestHeaders.getStore() ?? {} } })
    })

    low.setRequestHandler(GetTaskRequestSchema, (request, extra): ServerResult => endpoint().taskGet(request.params, extra) as ServerResult)
    low.setRequestHandler(GetTaskPayloadRequestSchema, async (request, extra): Promise<ServerResult> => (await endpoint().taskResult(request.params, extra)) as ServerResult)
    low.setRequestHandler(ListTasksRequestSchema, (request, extra): ServerResult => endpoint().taskList(request.params, extra) as ServerResult)
    low.setRequestHandler(CancelTaskRequestSchema, (request, extra): ServerResult => endpoint().taskCancel(request.params, extra) as ServerResult)
    low.setRequestHandler(ReadResourceRequestSchema, (request, extra): ServerResult => endpoint().readResource(request.params, extra) as ServerResult)
    low.setRequestHandler(ListResourcesRequestSchema, (request): ServerResult => endpoint().listResources(request.params) as ServerResult)

    // server/discover (2026-07-28) — метода нет в SDK 1.29: обработчик по умолчанию.
    low.fallbackRequestHandler = async (request) => {
      if (request.method === "server/discover") return endpoint().discover(CAPABILITIES, SERVER_INFO) as ServerResult
      throw new McpError(ErrorCode.MethodNotFound, `Method not found: ${request.method}`)
    }
  },
  { serverInfo: SERVER_INFO, capabilities: CAPABILITIES },
  {
    basePath: "/api",
    maxDuration: 300,
    verboseLogs: false,
    disableSse: true,
  },
)

/** Заголовки HTTP-запроса: обработчик уведомлений SDK не получает extra.requestInfo (нужен токен для notifications/cancelled). */
const requestHeaders = new AsyncLocalStorage<Record<string, string>>()

/**
 * Bearer-авторизация по списку токенов (ARCH7 §2.3): включена в дашборде —
 * запрос без известного токена получает 401. Ревизия 2026-07-28: транспорт
 * SDK 1.29 знает версии до 2025-11-25, поэтому заголовок версии новой ревизии
 * сводится к последней поддерживаемой, а признаки клиента берутся из `_meta`.
 */
async function withAuth(request: Request): Promise<Response> {
  const manager = getHubManager()
  await manager.ensureInitialized()
  const token = endpoint().authorize(request.headers.get("authorization"))
  if (!token) {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized: требуется заголовок Authorization: Bearer <token>" },
        id: null,
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    )
  }
  const version = request.headers.get("mcp-protocol-version")
  let forwarded = request
  if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    const headers = new Headers(request.headers)
    headers.set("mcp-protocol-version", LATEST_PROTOCOL_VERSION)
    forwarded = new Request(request, { headers })
  }
  return requestHeaders.run(Object.fromEntries(request.headers.entries()), () => handler(forwarded))
}

export { withAuth as GET, withAuth as POST, withAuth as DELETE }
