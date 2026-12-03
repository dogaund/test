import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { randomUUID } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import { channel } from "node:diagnostics_channel"
import { readHubUserSettings } from "../agent/core/policy/settings-snapshot"
import { redactSecrets } from "../log-export"
import { llmApiFetch, resolveLlmProxy } from "./llm-api-proxy"

type Failure = { path: string; name?: string; message?: string; code?: string; syscall?: string; address?: string; hostname?: string; errno?: string | number; statusCode?: number; port?: number; stack?: string }
type Endpoint = { host: string; port: number; protocol: string }
export type ProbeResult = { status: "connected" | "failed" | "timeout" | "skipped"; elapsedMs?: number; code?: string; address?: string; port?: number; localAddress?: string; localPort?: number; remoteAddress?: string; remotePort?: number; reason?: string }
export interface AuthNetworkReport {
  id: string; event: string; stage: string; target: string; connection: string; elapsedMs: number
  endpoint?: Endpoint; failures?: Failure[]; phase?: string; probe?: ProbeResult; httpStatus?: number
  transport?: Array<Record<string, string | number>>
  nextStep?: string
  runtime?: { platform: string; release: string; arch: string; node: string; pid: number; ppid: number; wsl: boolean; containerMarker: boolean; proxyEnvPresent: string[] }
}
export class ChatGptNetworkError extends Error {
  constructor(message: string, readonly diagnostic: AuthNetworkReport) { super(message); this.name = "ChatGptNetworkError" }
}

function sanitizer(values: string[]) {
  const secrets = values.filter(value => value.length > 0).sort((a, b) => b.length - a.length)
  return (input: unknown, max = 3000) => {
    let text = String(input ?? "")
    for (const secret of secrets) text = text.split(secret).join("[REDACTED]")
    return redactSecrets(text)
      .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
      .replace(/(Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
      .replace(/([?&](?:code|user_code|device_auth_id|code_verifier|access_token|refresh_token|token|password)=)[^\s&#]+/gi, "$1[REDACTED]")
      .replace(/((?:["']?(?:access_token|refresh_token|id_token|user_code|device_auth_id|code_verifier|authorization|cookie|password)["']?)\s*[:=]\s*)["']?[^\s,;"']+["']?/gi, "$1[REDACTED]")
      .slice(0, max)
  }
}

export function authFailureChain(error: unknown, sensitive: string[] = [], stacks = true): Failure[] {
  const clean = sanitizer(sensitive), seen = new Set<unknown>(), result: Failure[] = []
  function walk(value: unknown, location: string, depth: number) {
    if (result.length >= 20 || depth > 6 || value == null || seen.has(value)) return
    seen.add(value)
    if (typeof value !== "object") { result.push({ path: location, message: clean(value) }); return }
    const item = value as Record<string, unknown>
    const record: Failure = { path: location }
    for (const key of ["name", "message", "code", "syscall", "address", "hostname"] as const) {
      if (typeof item[key] === "string") record[key] = clean(item[key], key === "message" ? 1800 : 160)
    }
    if (typeof item.port === "number" && Number.isFinite(item.port)) record.port = item.port
    if (typeof item.errno === "number") record.errno = item.errno
    else if (typeof item.errno === "string") record.errno = clean(item.errno, 160)
    if (typeof item.statusCode === "number") record.statusCode = item.statusCode
    if (stacks && typeof item.stack === "string") record.stack = clean(item.stack, 3000)
    result.push(record)
    walk(item.cause, `${location}.cause`, depth + 1)
    if (Array.isArray(item.errors)) item.errors.slice(0, 10).forEach((child, index) => walk(child, `${location}.errors[${index}]`, depth + 1))
  }
  walk(error, "error", 0)
  return result
}

function loopback(host: string) { return host === "localhost" || host === "::1" || net.isIP(host) === 4 && host.startsWith("127.") }

/** TCP-only probe: never sends credentials or a second authentication request. */
export function probeLocalProxy(endpoint: Endpoint): Promise<ProbeResult> {
  if (!loopback(endpoint.host)) return Promise.resolve({ status: "skipped", reason: "Проверяются только локальные прокси" })
  return new Promise(resolve => {
    const started = performance.now()
    const socket = net.createConnection({ host: endpoint.host, port: endpoint.port })
    let finished = false
    const finish = (result: ProbeResult) => {
      if (finished) return
      finished = true; clearTimeout(timer); socket.destroy()
      resolve({ ...result, elapsedMs: Math.round(performance.now() - started) })
    }
    const timer = setTimeout(() => finish({ status: "timeout" }), 1200)
    socket.once("connect", () => finish({ status: "connected", localAddress: socket.localAddress, localPort: socket.localPort, remoteAddress: socket.remoteAddress, remotePort: socket.remotePort }))
    socket.once("error", (error: NodeJS.ErrnoException & { address?: string; port?: number }) => finish({ status: "failed", code: error.code, address: error.address, port: error.port }))
  })
}

function writeReport(report: AuthNetworkReport) {
  try {
    const file = path.join(process.cwd(), "logging.log")
    if (fs.existsSync(file) && fs.statSync(file).size > 20 * 1024 * 1024) fs.renameSync(file, file + ".previous")
    fs.appendFileSync(file, `${new Date().toISOString()} DEBUG [chatgpt-auth-network] ${JSON.stringify(report)}\n`, { mode: 0o600 })
  } catch { /* Diagnostics must not replace the original error. */ }
}

type Options = { detailed?: boolean; write?: (report: AuthNetworkReport) => void; probe?: (endpoint: Endpoint) => Promise<ProbeResult> }
const requestContext = new AsyncLocalStorage<string>()

function traceRequest(report: AuthNetworkReport, started: number, clean: (value: unknown, max?: number) => string) {
  const channels = ["undici:client:beforeConnect", "undici:client:connected", "undici:client:connectError", "undici:proxy:connected", "undici:request:headers"]
  report.transport = []
  const subscriptions = channels.map(name => {
    const source = channel(name)
    const listener = (data: unknown) => {
      if (requestContext.getStore() !== report.id || report.transport!.length >= 32) return
      try {
        const event = data as { connectParams?: Record<string, unknown>; socket?: { localAddress?: string; localPort?: number; remoteAddress?: string; remotePort?: number }; request?: { method?: string }; response?: { statusCode?: number }; error?: { code?: string } }
        const entry: Record<string, string | number> = { event: name, elapsedMs: Math.round(performance.now() - started) }
        for (const key of ["hostname", "port", "protocol", "servername"] as const) {
          const value = event.connectParams?.[key]
          if (typeof value === "string" || typeof value === "number") entry[key] = clean(value, 160)
        }
        for (const key of ["localAddress", "localPort", "remoteAddress", "remotePort"] as const) {
          const value = event.socket?.[key]
          if (typeof value === "string" || typeof value === "number") entry[key] = value
        }
        if (event.request?.method) entry.method = clean(event.request.method, 20)
        if (event.response?.statusCode) entry.httpStatus = event.response.statusCode
        if (event.error?.code) entry.code = clean(event.error.code, 100)
        report.transport!.push(entry)
      } catch { /* Never interrupt a network operation from a diagnostic listener. */ }
    }
    source.subscribe(listener)
    return () => source.unsubscribe(listener)
  })
  return () => { for (const unsubscribe of subscriptions) unsubscribe() }
}

export async function fetchChatGptAuth(url: string, init: RequestInit, useProxy: boolean, options: Options = {}): Promise<Response> {
  const enabledNow = () => {
    if (options.detailed !== undefined) return options.detailed
    const settings = readHubUserSettings().logging
    return settings?.enabled !== false && settings?.level === "debug"
  }
  const detailed = enabledNow()
  const write = options.write ?? writeReport
  const safeWrite = (report: AuthNetworkReport) => { try { if (detailed && enabledNow()) write(report) } catch { /* optional sink */ } }
  const connection = await resolveLlmProxy(url, useProxy)
  const target = new URL(url)
  const body = init.body instanceof URLSearchParams ? init.body : typeof init.body === "string" ? (() => { try { return new URLSearchParams(Object.entries(JSON.parse(init.body))) } catch { return new URLSearchParams() } })() : new URLSearchParams()
  const stage = target.pathname.endsWith("/usercode") ? "начало входа" : target.pathname.endsWith("/deviceauth/token") ? "ожидание подтверждения" : body.get("grant_type") === "refresh_token" ? "обновление сессии" : "обмен кода на токен"
  const sensitive = [...body.entries()].filter(([key]) => !["grant_type", "client_id", "redirect_uri"].includes(key)).map(([, value]) => value)
  for (const key of ["authorization", "cookie"]) { const value = new Headers(init.headers).get(key); if (value) sensitive.push(value, value.replace(/^Bearer\s+/i, "")) }
  let endpoint: Endpoint | undefined
  if (connection.mode === "proxy") {
    const proxy = new URL(connection.proxyUrl!)
    endpoint = { host: proxy.hostname.replace(/^\[|\]$/g, ""), port: Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)), protocol: proxy.protocol }
    for (const value of [proxy.password]) if (value) { sensitive.push(value); try { sensitive.push(decodeURIComponent(value)) } catch { /* invalid escape */ } }
  }
  const clean = sanitizer(sensitive)
  const report: AuthNetworkReport = { id: randomUUID(), event: "request-start", stage, target: target.origin + target.pathname, connection: connection.label, endpoint, elapsedMs: 0 }
  if (detailed) report.runtime = {
    platform: process.platform, release: os.release(), arch: process.arch, node: process.version, pid: process.pid, ppid: process.ppid,
    wsl: !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(os.release())),
    containerMarker: fs.existsSync("/.dockerenv") || !!process.env.CONTAINER,
    proxyEnvPresent: ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"].filter(key => !!process.env[key]),
  }
  const started = performance.now()
  const stopTrace = detailed ? traceRequest(report, started, clean) : () => {}
  safeWrite({ ...report })
  try {
    const response = await requestContext.run(report.id, () => llmApiFetch(url, { ...init, signal: AbortSignal.timeout(20_000) }, useProxy))
    safeWrite({ ...report, event: "response-headers", elapsedMs: Math.round(performance.now() - started), httpStatus: response.status })
    return response
  } catch (error) {
    report.event = "network-error"; report.elapsedMs = Math.round(performance.now() - started)
    report.failures = authFailureChain(error, sensitive, detailed)
    const actual = report.failures.filter(failure => failure.code)
    const tcp = actual.find(failure => failure.syscall === "connect")
    report.phase = tcp ? endpoint && tcp.port === endpoint.port && (tcp.address === endpoint.host || endpoint.host === "localhost" && loopback(tcp.address ?? "")) ? "proxy_tcp_connect" : "tcp_connect_unknown_endpoint" : actual.some(failure => /CERT|TLS|SSL/.test(failure.code ?? "")) ? "tls_location_unknown" : "unknown"
    if (report.transport?.some(event => event.method === "CONNECT" && Number(event.httpStatus) >= 400)) report.phase = "proxy_connect_http"
    if (report.failures.some(failure => failure.name === "TimeoutError")) report.phase = "request_timeout"
    if (detailed && enabledNow() && endpoint) {
      try { report.probe = await (options.probe ?? probeLocalProxy)(endpoint) }
      catch { report.probe = { status: "skipped", reason: "Диагностическая проверка недоступна" } }
    }
    report.nextStep = report.phase === "proxy_tcp_connect" ? report.probe?.status === "connected"
      ? "После ошибки порт прокси принял TCP-соединение. Сопоставьте время событий: отдельная проверка не доказывает успешность исходного запроса."
      : "Проверьте адрес, HTTP/SOCKS-порт и состояние программы прокси. Отказ TCP не позволяет отличить отсутствие слушателя от отклонения защитным ПО."
      : report.phase === "tls_location_unknown" ? "Проверьте схему соединения с прокси и доверие сертификатам. Точное место отказа ищите в transport и failures."
      : report.phase === "proxy_connect_http" ? "Прокси вернул отказ на CONNECT. Проверьте статус, авторизацию и ограничения прокси."
      : "Сопоставьте endpoint (настройка) с failures.address/port (фактический отказ) и событиями transport; причина пока не определена."
    safeWrite(report)
    const observations = actual.slice(0, 5).map(failure => [failure.code, failure.syscall, failure.address ? `${failure.address}${failure.port ? `:${failure.port}` : ""}` : failure.hostname].filter(Boolean).join(" ")).join("; ")
    throw new ChatGptNetworkError(clean(`ChatGPT: ${stage} — ${observations || "сетевая ошибка"}. ${connection.label}. Время запроса: ${report.elapsedMs} мс. ID диагностики: ${report.id}`, 1800), report)
  } finally { stopTrace() }
}
