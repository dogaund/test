/**
 * ARCH7 §2.3, §7.1 (этап 7.4): контракт ExternalMcpDriver и адаптера
 * /api/mcp (lib/mcp-hub/external-endpoint.ts) на фейковом порте хаба.
 *
 * Ключ сессии по приоритету; журнал внешней сессии; loop-guard «повтор без
 * изменений»; остановка сессии (отзыв ключа, отмена незавершённых вызовов) и
 * notifications/cancelled; прогресс (монотонно, не в контекст модели);
 * подтверждение guarded: MRTR (2026-07-28) и очередь одобрения в UI с
 * таймаутом; tasks; детерминированный tools/list (порядок, ttlMs, курсор);
 * resource_link и resources/read; дочитка downstream tools/list по nextCursor.
 */
import { beforeEach, describe, expect, it } from "vitest"
import { ToolCallPipeline } from "@/lib/mcp-hub/pipeline/pipeline"
import { recentCalls } from "@/lib/mcp-hub/pipeline/call-journal"
import { createExternalToken } from "@/lib/mcp-hub/external/tokens"
import { ExternalSessionRegistry, ExternalSessionRevokedError, externalSessionKey } from "@/lib/mcp-hub/external/sessions"
import {
  ExternalApprovalQueue, META_CLIENT_CAPABILITIES, MRTR_PROTOCOL_VERSION,
  approvalDenyMessage, clientSupportsMrtr,
} from "@/lib/mcp-hub/external/approvals"
import { ExternalTaskRegistry, isLongRunningCall } from "@/lib/mcp-hub/external/tasks"
import { ExternalMcpDriver, allowedServersOf, archiveResourceUri, withResourceLinks, type ExternalHubPort, type ExternalProjectView } from "@/lib/mcp-hub/external/driver"
import { ExternalEndpoint, type EndpointExtra, type ExternalEndpointPort } from "@/lib/mcp-hub/external-endpoint"
import { listAllTools } from "@/lib/mcp-hub/list-all-tools"
import type { AuthConfig, ExternalTokenConfig } from "@/lib/mcp-hub/types"
import { fakeHubPort, textOf, type FakeHub } from "../helpers/fake-hub-port"

const PROJECT: ExternalProjectView = { id: "p1", dir: "/work/proj", toolServers: ["fs"], permissions: { ask: ["fs__write_file"] } }

/** Порт водителя над настоящим конвейером и фейковым хабом (как manager.callFromEndpoint). */
function hubPortOf(hub: FakeHub): ExternalHubPort {
  const pipeline = new ToolCallPipeline(hub.port)
  return { callTool: (name, args, opts) => pipeline.run({ name, args, external: true, entry: "endpoint", signal: opts.signal, confirm: opts.confirm, onProgress: opts.onProgress }) }
}

interface Harness {
  hub: FakeHub
  sessions: ExternalSessionRegistry
  approvals: ExternalApprovalQueue
  driver: ExternalMcpDriver
  open(token: ExternalTokenConfig, key?: string): string
}

function harness(): Harness {
  const hub = fakeHubPort()
  const sessions = new ExternalSessionRegistry()
  const approvals = new ExternalApprovalQueue()
  return {
    hub, sessions, approvals,
    driver: new ExternalMcpDriver(hubPortOf(hub), sessions, approvals),
    open(token, key = `${token.id}|t:p1`) {
      sessions.open({ key, source: "token", tokenId: token.id, tokenLabel: token.label, access: token.profile, projectId: "p1" })
      return key
    },
  }
}

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe("ключ внешней сессии (ARCH7 §2.3)", () => {
  it("Mcp-Session-Id → _meta[mcp-hub/session] → токен + проект; ключ в пространстве токена", () => {
    expect(externalSessionKey({ header: "abc", meta: { ["mcp-hub/session"]: "m1" }, tokenId: "t", projectId: "p" })).toEqual({ key: "t|h:abc", source: "header" })
    expect(externalSessionKey({ header: null, meta: { ["mcp-hub/session"]: "m1" }, tokenId: "t", projectId: "p" })).toEqual({ key: "t|m:m1", source: "meta" })
    expect(externalSessionKey({ meta: { ["mcp-hub/session"]: "bad key with spaces" }, tokenId: "t", projectId: "p" })).toEqual({ key: "t|t:p", source: "token" })
    expect(externalSessionKey({ tokenId: "t" }).key).toBe("t|t:-")
    expect(externalSessionKey({ header: "abc", tokenId: "other" }).key).not.toBe(externalSessionKey({ header: "abc", tokenId: "t" }).key)
  })
})

describe("ExternalMcpDriver", () => {
  let h: Harness
  beforeEach(() => { h = harness() })

  it("журнал внешней сессии: имя, отпечаток аргументов, исход; запись конвейера помечена ключом сессии", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    const result = await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__read_text_file", args: { path: "/work/proj/a.ts" }, requestId: "1" })
    expect(textOf(result)).toContain("read_text_file")
    const [session] = h.sessions.list()
    expect(session!.calls).toMatchObject([{ name: "fs__read_text_file", requestId: "1", outcome: "ok" }])
    expect(recentCalls(1)[0]).toMatchObject({ consumer: "external", name: "fs__read_text_file", session: key, outcome: "ok" })
  })

  it("loop-guard: повтор с теми же аргументами и тем же результатом — ошибка «повтор без изменений»", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    const call = () => h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__list_directory", args: { path: "/work/proj" } })
    expect(textOf(await call())).not.toContain("повтор без изменений")
    const repeated = await call()
    expect(textOf(repeated)).toContain("повтор без изменений")
    expect(repeated).toMatchObject({ isError: true })
    expect(h.sessions.list()[0]!.calls.map(c => c.outcome)).toEqual(["ok", "repeat"])
    // Другие аргументы — не повтор.
    expect(textOf(await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__list_directory", args: { path: "/work/proj/src" } }))).not.toContain("повтор без изменений")
  })

  it("остановка сессии: незавершённый вызов отменяется (исход cancelled), ключ отозван", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    const pending = h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__slow_tool", args: { wait: true } })
    await tick()
    expect(h.sessions.list()[0]!.inFlight).toBe(1)
    expect(h.sessions.stop(key)).toBe(true)
    expect(textOf(await pending)).toContain("остановлена")
    expect(h.sessions.list()[0]!.calls.at(-1)!.outcome).toBe("cancelled")
    expect(recentCalls(1)[0]!.outcome).toBe("cancelled")
    expect(() => h.open(token)).toThrow(ExternalSessionRevokedError)
    expect(h.sessions.forget(key)).toBe(true)
    expect(h.open(token)).toBe(key)
  })

  it("notifications/cancelled: отмена по requestId только в пространстве своего токена", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    const pending = h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__slow_tool", args: { wait: true }, requestId: "42" })
    await tick()
    expect(h.sessions.cancelRequest("someone-else", "42")).toBe(false)
    expect(h.sessions.cancelRequest(token.id, "42", "пользователь передумал")).toBe(true)
    expect(textOf(await pending)).toContain("пользователь передумал")
    expect(h.sessions.list()[0]!.calls.at(-1)!.outcome).toBe("cancelled")
  })

  it("прогресс downstream: запрашивается только у водителя с получателем, монотонно, в журнал сессии", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    const sent: number[] = []
    await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__slow_tool", args: {}, onProgress: p => sent.push(p.progress) })
    expect(h.hub.calls.at(-1)!.progress).toBe(true)
    expect(sent).toEqual([1, 4])
    expect(h.sessions.list()[0]!.calls.at(-1)!.progress).toEqual({ progress: 4, total: 4 })
  })

  it("resource_link: крупный результат — резюме в тексте и ссылка mcp-hub://archive/<id> (§7.1 (а))", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    h.hub.replies.set("read_text_file", "y".repeat(1000))
    const result = await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__read_text_file", args: { path: "/work/proj/big.ts" } })
    const blocks = (result as { content: Array<Record<string, unknown>> }).content
    expect(blocks.find(b => b.type === "resource_link")).toMatchObject({ uri: archiveResourceUri("r-1"), mimeType: "text/plain", annotations: { audience: ["assistant"] } })
    expect(h.sessions.ownsArchive(key, "r-1")).toBe(true)
    // Входящие resource_link downstream не разворачиваются и не дублируются.
    const incoming = { content: [{ type: "resource_link", uri: "file:///x", name: "x" }] }
    expect(withResourceLinks(incoming)).toEqual({ result: incoming, ids: [] })
  })

  it("серверы вызова: пересечение токена и проекта", () => {
    expect(allowedServersOf({}, null)).toBeUndefined()
    expect(allowedServersOf({ servers: ["fs", "git"] }, { toolServers: [] })).toEqual(["fs", "git"])
    expect(allowedServersOf({}, { toolServers: ["fs"] })).toEqual(["fs"])
    expect(allowedServersOf({ servers: ["fs", "git"] }, { toolServers: ["git", "web"] })).toEqual(["git"])
    expect(allowedServersOf({ servers: ["fs"] }, { toolServers: ["web"] })).toEqual(["\u0000none"])
  })
})

describe("подтверждение guarded: MRTR и очередь одобрения", () => {
  let h: Harness
  beforeEach(() => { h = harness() })
  const modernMeta = { ["io.modelcontextprotocol/protocolVersion"]: MRTR_PROTOCOL_VERSION, [META_CLIENT_CAPABILITIES]: { elicitation: { form: {} } } }
  const args = { path: "/work/proj/a.ts", content: "x" }

  it("признак MRTR — ревизия 2026-07-28 и возможность elicitation в _meta", () => {
    expect(clientSupportsMrtr(modernMeta)).toBe(true)
    expect(clientSupportsMrtr({ ["io.modelcontextprotocol/protocolVersion"]: MRTR_PROTOCOL_VERSION })).toBe(false)
    expect(clientSupportsMrtr({ ["io.modelcontextprotocol/protocolVersion"]: "2025-06-18", [META_CLIENT_CAPABILITIES]: { elicitation: {} } })).toBe(false)
    expect(clientSupportsMrtr(undefined)).toBe(false)
  })

  it("MRTR: «нужен ввод» → повтор с inputResponses и requestState → исполнение; состояние одноразовое", async () => {
    const token = createExternalToken({ profile: "guarded" })
    const key = h.open(token)
    const first = await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta })
    expect(first).toMatchObject({ resultType: "input_required" })
    const interim = first as { inputRequests: Record<string, { method: string }>; requestState: string }
    expect(interim.inputRequests["mcp-hub/confirm"]!.method).toBe("elicitation/create")
    expect(h.hub.calls).toEqual([])
    expect(h.sessions.list()[0]!.calls.at(-1)!.outcome).toBe("input-required")

    const params = { inputResponses: { ["mcp-hub/confirm"]: { action: "accept", content: { approve: true } } }, requestState: interim.requestState }
    const second = await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta, params })
    expect(textOf(second)).toContain("write_file")
    expect(h.hub.calls.map(c => c.name)).toEqual(["write_file"])

    // Тот же requestState второй раз не действует — хаб спрашивает заново.
    expect(await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta, params })).toMatchObject({ resultType: "input_required" })
  })

  it("MRTR: отказ клиента — отказ с подсказкой; чужие аргументы с тем же состоянием — снова запрос", async () => {
    const token = createExternalToken({ profile: "guarded" })
    const key = h.open(token)
    const interim = (await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta })) as { requestState: string }
    const decline = { inputResponses: { ["mcp-hub/confirm"]: { action: "decline" } }, requestState: interim.requestState }
    expect(await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args: { ...args, content: "other" }, meta: modernMeta, params: decline })).toMatchObject({ resultType: "input_required" })
    expect(textOf(await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta, params: decline }))).toContain("отклонён")
    expect(h.hub.calls).toEqual([])
  })

  it("клиент без MRTR (2025-06-18): очередь одобрения в UI — разрешить", async () => {
    const token = createExternalToken({ profile: "guarded" })
    const key = h.open(token)
    const pending = h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args })
    await tick()
    const [approval] = h.approvals.list()
    expect(approval).toMatchObject({ sessionKey: key, name: "fs__write_file", rule: "fs__write_file" })
    expect(approval!.deadline - approval!.createdAt).toBe(120_000)
    expect(h.approvals.resolve(approval!.id, "approve")).toBe(true)
    expect(textOf(await pending)).toContain("write_file")
    expect(h.approvals.list()).toEqual([])
  })

  it("очередь одобрения: без ответа за таймаут — отказ с подсказкой (dontAsk)", async () => {
    expect(await h.approvals.request({ sessionKey: "k", tokenLabel: "t", name: "fs__write_file", args, rule: "fs__write_file" }, { timeoutMs: 5 })).toBe("timeout")
    expect(approvalDenyMessage("timeout", "fs__write_file")).toContain("dontAsk")
    expect(approvalDenyMessage("deny", "fs__write_file")).toContain("отклонён")
    const aborted = new AbortController()
    const waiting = h.approvals.request({ sessionKey: "k", tokenLabel: "t", name: "x", args: {}, rule: "x" }, { signal: aborted.signal })
    aborted.abort()
    expect(await waiting).toBe("cancelled")
  })

  it("trusted c тем же правилом ask хаб не спрашивает", async () => {
    const token = createExternalToken({ profile: "trusted" })
    const key = h.open(token)
    await h.driver.call({ token, project: PROJECT, sessionKey: key, name: "fs__write_file", args, meta: modernMeta })
    expect(h.approvals.list()).toEqual([])
    expect(h.hub.calls.map(c => c.name)).toEqual(["write_file"])
  })
})

describe("tasks (ARCH7 §7.1)", () => {
  it("задача: working → completed, результат по tasks/result, владелец — сессия", async () => {
    const tasks = new ExternalTaskRegistry()
    let finish: (value: unknown) => void = () => {}
    const view = tasks.create("s1", () => new Promise(resolve => { finish = resolve }))
    expect(view).toMatchObject({ status: "working", ttl: (10 * 60_000) })
    expect(tasks.get("s2", view.taskId)).toBeNull()
    finish({ content: [{ type: "text", text: "done" }] })
    expect(await tasks.result("s1", view.taskId)).toEqual({ content: [{ type: "text", text: "done" }] })
    expect(tasks.get("s1", view.taskId)!.status).toBe("completed")
    expect(tasks.list("s1")).toHaveLength(1)
  })

  it("отмена задачи прерывает сигнал исполнения", async () => {
    const tasks = new ExternalTaskRegistry()
    const view = tasks.create("s1", signal => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })))
    expect(tasks.cancel("s1", view.taskId)!.status).toBe("cancelled")
    expect(await tasks.result("s1", view.taskId)).toMatchObject({ isError: true })
    expect(tasks.get("s1", view.taskId)!.status).toBe("cancelled")
  })

  it("долгие вызовы — тесты, сборка, делегирование", () => {
    expect(isLongRunningCall("run_command", { command: "pnpm test" })).toBe(true)
    expect(isLongRunningCall("hub__delegate", {})).toBe(true)
    expect(isLongRunningCall("run_command", { command: "ls -la" })).toBe(false)
    expect(isLongRunningCall("fs__read_text_file", {})).toBe(false)
  })
})

describe("адаптер /api/mcp (external-endpoint)", () => {
  const trusted = createExternalToken({ profile: "trusted", label: "IDE" })
  const reader = createExternalToken({ profile: "read-only", label: "CI", projects: ["p1"] })
  const tools = [
    { name: "fs__write_file", description: "write", inputSchema: { type: "object" } },
    { name: "fs__read_text_file", description: "read", inputSchema: { type: "object" } },
    { name: "batch_call", description: "batch", inputSchema: { type: "object" } },
    { name: "fs__list_directory", description: "list", inputSchema: { type: "object" } },
  ]
  let hub: FakeHub
  let auth: AuthConfig
  let endpoint: ExternalEndpoint
  let sessions: ExternalSessionRegistry
  const extra = (token: ExternalTokenConfig | null, headers: Record<string, string> = {}): EndpointExtra => ({
    signal: new AbortController().signal, requestId: 7,
    requestInfo: { headers: { ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers } },
  })
  beforeEach(() => {
    hub = fakeHubPort()
    auth = { enabled: true, token: null, tokens: [trusted, reader] }
    sessions = new ExternalSessionRegistry()
    const port: ExternalEndpointPort = {
      ...hubPortOf(hub),
      auth: () => auth,
      listTools: () => ({ tools, revision: "rev1", shortened: false }),
      readArchive: id => (hub.archive.has(id) ? { tool: "fs__read_text_file", text: hub.archive.get(id)!, total: hub.archive.get(id)!.length } : null),
      projects: () => [PROJECT],
    }
    endpoint = new ExternalEndpoint(port, sessions, new ExternalTaskRegistry())
  })

  it("авторизация: включена — только известный Bearer; выключена — локальный trusted (как до этапа)", () => {
    expect(endpoint.authorize(`Bearer ${reader.token}`)?.id).toBe(reader.id)
    expect(endpoint.authorize("Bearer nope")).toBeNull()
    auth = { enabled: false, token: null }
    expect(endpoint.authorize(null)?.profile).toBe("trusted")
  })

  it("tools/list: стабильный порядок по имени, ttlMs/cacheScope, ревизия в _meta", () => {
    const listed = endpoint.listTools(undefined, extra(trusted))
    expect((listed.tools as Array<{ name: string }>).map(t => t.name)).toEqual(["batch_call", "fs__list_directory", "fs__read_text_file", "fs__write_file"])
    expect(listed).toMatchObject({ ttlMs: (5 * 60_000), cacheScope: "private", _meta: { toolsRevision: "rev1" } })
    expect(listed.nextCursor).toBeUndefined()
    expect(listed.resultType).toBeUndefined()
    expect(endpoint.listTools({ _meta: { ["io.modelcontextprotocol/protocolVersion"]: MRTR_PROTOCOL_VERSION } }, extra(trusted)).resultType).toBe("complete")
  })

  it("tools/list read-only: только инструменты чтения и обёртки", () => {
    const listed = endpoint.listTools(undefined, extra(reader))
    expect((listed.tools as Array<{ name: string }>).map(t => t.name)).toEqual(["batch_call", "fs__list_directory", "fs__read_text_file"])
  })

  it("tools/list страницами по непрозрачному курсору; курсор чужой ревизии — ошибка", () => {
    const first = endpoint.listTools({ _meta: { "mcp-hub/pageSize": 3 } }, extra(trusted))
    expect(first.tools).toHaveLength(3)
    expect(typeof first.nextCursor).toBe("string")
    const second = endpoint.listTools({ cursor: String(first.nextCursor) }, extra(trusted))
    expect((second.tools as Array<{ name: string }>).map(t => t.name)).toEqual(["fs__write_file"])
    expect(second.nextCursor).toBeUndefined()
    const stale = Buffer.from(JSON.stringify({ r: "old", o: 0, s: 2 })).toString("base64url")
    expect(() => endpoint.listTools({ cursor: stale }, extra(trusted))).toThrow(/Курсор/)
  })

  it("проект: заголовок x-mcp-hub-project или _meta; токен ограничивает проекты", () => {
    expect(endpoint.scope(undefined, extra(reader)).project?.id).toBe("p1")
    expect(() => endpoint.scope({ _meta: { ["mcp-hub/project"]: "p2" } }, extra(reader))).toThrow(/не разрешён/)
    expect(endpoint.scope(undefined, extra(trusted, { "x-mcp-hub-project": "p1" })).project?.dir).toBe("/work/proj")
    expect(() => endpoint.scope(undefined, extra(null))).toThrow(/Unauthorized/)
  })

  it("tools/call → водитель; resources/read отдаёт полный результат только своей сессии", async () => {
    hub.replies.set("read_text_file", "z".repeat(800))
    const result = await endpoint.callTool({ name: "fs__read_text_file", arguments: { path: "/work/proj/a.ts" } }, extra(trusted))
    const link = (result.content as Array<{ type: string; uri?: string }>).find(b => b.type === "resource_link")!
    const read = endpoint.readResource({ uri: link.uri! }, extra(trusted))
    expect((read.contents as Array<{ text: string }>)[0]!.text).toBe("z".repeat(800))
    expect(() => endpoint.readResource({ uri: link.uri! }, extra(trusted, { "mcp-session-id": "other" }))).toThrow(/не найден/)
    expect(endpoint.listResources(undefined)).toMatchObject({ resources: [] })
  })

  it("tools/call c params.task — задача с опросом; tasks/get и tasks/result", async () => {
    const created = await endpoint.callTool({ name: "fs__list_directory", arguments: { path: "/work/proj" }, task: { ttl: 60_000 } }, extra(trusted))
    const task = created.task as { taskId: string; status: string }
    expect(task.status).toBe("working")
    const payload = await endpoint.taskResult({ taskId: task.taskId }, extra(trusted))
    expect(textOf(payload)).toContain("list_directory")
    expect(endpoint.taskGet({ taskId: task.taskId }, extra(trusted)).status).toBe("completed")
    expect((endpoint.taskList(undefined, extra(trusted)).tasks as unknown[]).length).toBe(1)
    expect(() => endpoint.taskGet({ taskId: task.taskId }, extra(reader))).toThrow(/не найдена/)
  })

  it("клиент 2025-06-18 без MRTR и без задач: обычный ответ tools/call без resultType", async () => {
    const result = await endpoint.callTool({ name: "fs__list_directory", arguments: { path: "/work/proj" } }, extra(trusted))
    expect(result.resultType).toBeUndefined()
    expect(result.task).toBeUndefined()
    expect(textOf(result)).toContain("list_directory")
  })

  it("остановленная сессия: следующий запрос — отказ с понятным текстом", () => {
    const { sessionKey } = endpoint.scope(undefined, extra(trusted))
    sessions.stop(sessionKey)
    expect(() => endpoint.scope(undefined, extra(trusted))).toThrow(/остановлена/)
  })

  it("server/discover: версии и возможности", () => {
    expect(endpoint.discover({ tools: {} }, { name: "mcp-hub", version: "0" })).toMatchObject({ supportedVersions: expect.arrayContaining([MRTR_PROTOCOL_VERSION, "2025-06-18"]), cacheScope: "public" })
  })
})

describe("downstream tools/list: дочитка по nextCursor (ARCH7 §7.1)", () => {
  it("читает все страницы", async () => {
    const pages: Record<string, { tools: string[]; nextCursor?: string }> = { "": { tools: ["a", "b"], nextCursor: "c1" }, c1: { tools: ["c"], nextCursor: "c2" }, c2: { tools: ["d"] } }
    const seen: Array<string | undefined> = []
    const result = await listAllTools({ listTools: async params => { seen.push(params?.cursor); return pages[params?.cursor ?? ""]! } })
    expect(result).toEqual({ tools: ["a", "b", "c", "d"], pages: 3 })
    expect(seen).toEqual([undefined, "c1", "c2"])
  })

  it("повтор курсора и предел страниц останавливают чтение с предупреждением", async () => {
    const warnings: string[] = []
    const looped = await listAllTools({ listTools: async () => ({ tools: ["x"], nextCursor: "same" }) }, w => warnings.push(w))
    expect(looped.tools).toEqual(["x", "x"])
    expect(warnings[0]).toContain("повторился")
    let n = 0
    const endless = await listAllTools({ listTools: async () => ({ tools: [n], nextCursor: `c${n++}` }) }, w => warnings.push(w))
    expect(endless.pages).toBe(100)
  })
})
