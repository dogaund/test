import { execFile } from "node:child_process"
import { win32 } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)
const INTERNET_SETTINGS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
export interface SystemProxySnapshot {
  source: "windows" | "environment"
  enabled: boolean
  server: string
  bypass: string
  automatic?: boolean
}

/** reg.exe's field names/types are invariant even on localized Windows. */
export function parseWindowsSystemProxy(output: string, connections = ""): SystemProxySnapshot {
  const fields = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(ProxyEnable|ProxyServer|ProxyOverride|AutoConfigURL)\s+REG_\w+\s+(.*?)\s*$/i.exec(line)
    if (match) fields.set(match[1].toLowerCase(), match[2])
  }
  const binary = /DefaultConnectionSettings\s+REG_BINARY\s+([a-f\d]+)/i.exec(connections)?.[1]
  const flags = binary && binary.length >= 18 ? parseInt(binary.slice(16, 18), 16) : 0
  return {
    source: "windows", enabled: Number(fields.get("proxyenable") ?? 0) === 1,
    server: fields.get("proxyserver") ?? "", bypass: fields.get("proxyoverride") ?? "",
    automatic: !!fields.get("autoconfigurl") || !!(flags && (flags & 12)),
  }
}

/** Bounded asynchronous refresh; concurrent callers share one OS read. */
export function createSystemProxyReader(load: () => Promise<SystemProxySnapshot>, now = Date.now) {
  let cached: { value?: SystemProxySnapshot; error?: Error; until: number } | undefined
  let pending: Promise<SystemProxySnapshot> | undefined
  return () => {
    if (cached && cached.until > now()) return cached.error ? Promise.reject(cached.error) : Promise.resolve(cached.value!)
    if (pending) return pending
    pending = load().then(value => {
      cached = { value, until: now() + 5000 }; return value
    }, error => {
      const safe = error instanceof Error ? error : Error("Не удалось прочитать системный прокси")
      cached = { error: safe, until: now() + 5000 }; throw safe
    }).finally(() => { pending = undefined })
    return pending
  }
}

const readWindows = createSystemProxyReader(async () => {
  const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe")
  const options = { timeout: 2500, maxBuffer: 128 * 1024, windowsHide: true, encoding: "utf8" as const }
  try {
    const [main, connections] = await Promise.all([
      execute(executable, ["query", INTERNET_SETTINGS], options),
      execute(executable, ["query", `${INTERNET_SETTINGS}\\Connections`, "/v", "DefaultConnectionSettings"], options).catch(() => null),
    ])
    return parseWindowsSystemProxy(main.stdout, connections?.stdout)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw Error(`Не удалось прочитать системный прокси Windows${code ? ` (${code})` : ""}. Проверьте доступ к настройкам текущего пользователя или укажите прокси вручную.`)
  }
})

export async function readSystemProxy(): Promise<SystemProxySnapshot> {
  if (process.platform === "win32") return readWindows()
  // Desktop settings on other operating systems are not equivalent to WinINET.
  const env = process.env
  const http = env.http_proxy || env.HTTP_PROXY
  const https = env.https_proxy || env.HTTPS_PROXY
  const all = env.all_proxy || env.ALL_PROXY
  // c17 (аудит c16, D-09): «использовать системный прокси» вне Windows без
  // переменных окружения — это ВЫКЛЮЧЕННЫЙ прокси, а не ошибка. Раньше здесь
  // бросалось исключение, и публичная сборка с llmProxy.useSystemProxy=true
  // (заносилась из состояния разработчика) роняла КАЖДЫЙ LLM-запрос на
  // Linux/macOS. Деградация до прямого соединения — тот же сигнал, что
  // «системный прокси выключен» в resolveLlmProxy.
  if (!http && !https && !all) return { source: "environment", enabled: false, server: "", bypass: "" }
  return { source: "environment", enabled: true, server: [http && `http=${http}`, https && `https=${https}`, all && `socks=${all}`].filter(Boolean).join(";"), bypass: env.no_proxy || env.NO_PROXY || "" }
}

export function systemProxyBypasses(target: string, snapshot: SystemProxySnapshot): boolean {
  const url = new URL(target)
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const port = url.port || (url.protocol === "https:" ? "443" : "80")
  return snapshot.bypass.split(/[;,]/).some(raw => {
    let pattern = raw.trim().toLowerCase()
    if (!pattern) return false
    if (pattern === "<local>") return !host.includes(".") && !host.includes(":")
    pattern = pattern.replace(/^[a-z]+:\/\//, "")
    const hasPort = /:\d+$/.test(pattern)
    const candidate = hasPort ? `${host}:${port}` : host
    if (snapshot.source === "environment" && !pattern.includes("*")) {
      pattern = pattern.replace(/^\./, "")
      return candidate === pattern || candidate.endsWith(`.${pattern}`)
    }
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
    return new RegExp(`^${escaped}$`).test(candidate)
  })
}
