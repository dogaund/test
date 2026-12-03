import { ProxyAgent, Pool, type Dispatcher } from "undici"
import { readHubConfig } from "../agent/core/policy/settings-snapshot"
import type { LlmProxySettings } from "../types"
import { readSystemProxy, systemProxyBypasses } from "./system-proxy"

const SUPPORTED_SCHEMES = new Set(["http:", "https:", "socks5:"])

function standaloneProxyUrl(value: string): string {
  return /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `http://${value}`
}

function validateProxyUrl(url: string): void {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error("Некорректный адрес LLM-прокси") }
  if (!SUPPORTED_SCHEMES.has(parsed.protocol) || !parsed.hostname ||
      (parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
    throw new Error("LLM-прокси: укажите http://, https:// или socks5:// с хостом и портом")
  }
  if (!parsed.port) throw new Error("LLM-прокси: укажите порт")
}

function proxyEntries(value: string): Partial<Record<"http" | "https" | "socks", string>> | null {
  if (!/^(?:http|https|socks)\s*=/i.test(value)) return null
  const entries: Partial<Record<"http" | "https" | "socks", string>> = {}
  for (const part of value.split(";")) {
    const match = /^\s*(http|https|socks)\s*=\s*(\S+)\s*$/i.exec(part)
    if (!match) throw new Error("Неверный формат системного прокси Windows")
    const key = match[1].toLowerCase() as "http" | "https" | "socks"
    if (entries[key]) throw new Error(`Повторяется прокси ${key}`)
    const address = match[2]
    // In WinINET notation 'https=' identifies HTTPS destinations; its proxy
    // transport is still plain HTTP unless the address specifies a scheme.
    const url = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address :
      `${key === "socks" ? "socks5" : "http"}://${address}`
    validateProxyUrl(url)
    entries[key] = url
  }
  return entries
}

export function proxyUrlForRequest(settings: string, target: string): string {
  const entries = proxyEntries(settings)
  if (!entries) return standaloneProxyUrl(settings)
  const scheme = new URL(target).protocol
  const url = scheme === "https:" ? entries.https ?? entries.socks :
    scheme === "http:" ? entries.http ?? entries.socks : undefined
  if (!url) throw new Error(`Для ${scheme} не указан прокси`)
  return url
}

/** Validate before writing anything to the settings file. */
export function parseLlmProxySettings(value: unknown): LlmProxySettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("llmProxy должен быть объектом")
  }
  const input = value as Record<string, unknown>
  if (typeof input.enabled !== "boolean" || typeof input.url !== "string" ||
      typeof input.bypassLocalhost !== "boolean") {
    throw new Error("llmProxy: нужны enabled, url и bypassLocalhost")
  }
  const url = input.url.trim()
  if (input.useSystemProxy !== undefined && typeof input.useSystemProxy !== "boolean") throw Error("useSystemProxy должен быть boolean")
  if (url) {
    if (!proxyEntries(url)) validateProxyUrl(standaloneProxyUrl(url))
  } else if (input.enabled && !input.useSystemProxy) {
    throw new Error("Укажите адрес прокси перед включением")
  }
  return { enabled: input.enabled, url, bypassLocalhost: input.bypassLocalhost,
    ...(input.useSystemProxy !== undefined ? { useSystemProxy: input.useSystemProxy } : {}) }
}

interface CachedDispatcher { agent: Dispatcher; at: number }
const shared = globalThis as typeof globalThis & { __hubLlmConnections?: Map<string, CachedDispatcher>; __hubLlmConnectionTimer?: ReturnType<typeof setInterval> }
const dispatchers = shared.__hubLlmConnections ??= new Map<string, CachedDispatcher>()
function closeEntry(key: string) {
  const entry = dispatchers.get(key)
  dispatchers.delete(key)
  if (entry) void entry.agent.close().catch(() => {})
}
if (!shared.__hubLlmConnectionTimer) {
  shared.__hubLlmConnectionTimer = setInterval(() => {
    for (const [key, entry] of dispatchers) if (Date.now() - entry.at > 60_000) closeEntry(key)
  }, 30_000)
  shared.__hubLlmConnectionTimer.unref?.()
}
function dispatcherFor(target: string, proxyUrl?: string): Dispatcher {
  const key = proxyUrl ? `proxy:${proxyUrl}` : `direct:${new URL(target).origin}`
  const cached = dispatchers.get(key)
  if (cached) { cached.at = Date.now(); dispatchers.delete(key); dispatchers.set(key, cached); return cached.agent }
  let agent: Dispatcher
  const options = { connections: 8, keepAliveTimeout: 10_000, keepAliveMaxTimeout: 60_000, pipelining: 1 }
  if (!proxyUrl) agent = new Pool(new URL(target).origin, options)
  else {
    const parsed = new URL(proxyUrl)
    if (parsed.protocol !== "socks5:" && (parsed.username || parsed.password)) {
      const auth = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
      parsed.username = ""; parsed.password = ""
      agent = new ProxyAgent({ uri: parsed.href, token: `Basic ${Buffer.from(auth).toString("base64")}`, ...options })
    } else agent = new ProxyAgent({ uri: proxyUrl, ...options })
  }
  dispatchers.set(key, { agent, at: Date.now() })
  while (dispatchers.size > 16) closeEntry(dispatchers.keys().next().value!)
  return agent
}
export function closeLlmConnections() { for (const key of [...dispatchers.keys()]) closeEntry(key) }

function isLocalhost(input: RequestInfo | URL): boolean {
  const url = input instanceof Request ? input.url : String(input)
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase()
    return host === "localhost" || host === "::1" || /^127\./.test(host)
  } catch {
    return false
  }
}

/** Provider inference and account authorization only; never install a process-wide dispatcher. */
export async function resolveLlmProxy(target: string, useProxy = true): Promise<{ mode: "proxy" | "direct"; label: string; proxyUrl?: string }> {
  const settings = readHubConfig().llmProxy
  if (!useProxy) return { mode: "direct", label: "Напрямую · отключено для провайдера" }
  if (!settings.enabled) return { mode: "direct", label: "Напрямую · общий прокси выключен" }
  if (settings.bypassLocalhost && isLocalhost(target)) return { mode: "direct", label: "Напрямую · локальный адрес" }
  const validated = parseLlmProxySettings(settings)
  let value = validated.url
  if (validated.useSystemProxy) {
    const system = await readSystemProxy()
    if (!system.enabled) {
      if (system.automatic) throw Error("Системный прокси использует PAC/WPAD. Автоматические сценарии пока не поддерживаются: укажите HTTP/SOCKS-адрес вручную.")
      return { mode: "direct", label: "Напрямую · системный прокси выключен" }
    }
    if (!system.server) throw Error("Системный прокси включён, но его адрес не задан. Проверьте настройки Windows или укажите адрес вручную.")
    if (systemProxyBypasses(target, system)) return { mode: "direct", label: "Напрямую · исключение системного прокси" }
    value = system.server
  }
  const proxyUrl = proxyUrlForRequest(value, target)
  validateProxyUrl(proxyUrl)
  const proxy = new URL(proxyUrl)
  return { mode: "proxy", proxyUrl, label: `Через ${validated.useSystemProxy ? "системный " : ""}прокси ${proxy.protocol}//${proxy.host}` }
}

export async function llmApiConnectionInfo(target: string, useProxy = true): Promise<{ mode: "proxy" | "direct"; label: string }> {
  const { mode, label } = await resolveLlmProxy(target, useProxy)
  return { mode, label }
}

export async function llmApiFetch(input: RequestInfo | URL, init?: RequestInit, useProxy = true): Promise<Response> {
  const target = input instanceof Request ? input.url : String(input)
  init?.signal?.throwIfAborted()
  const connection = await resolveLlmProxy(target, useProxy)
  init?.signal?.throwIfAborted()
  // undici-расширение RequestInit (dispatcher): переменная, а не литерал под приведением.
  const withDispatcher: RequestInit & { dispatcher: ReturnType<typeof dispatcherFor> } = { ...init, dispatcher: dispatcherFor(target, connection.proxyUrl) }
  return fetch(input, withDispatcher)
}
