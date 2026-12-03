import type { LogEntry, LogLevel } from "./types"
import fs from "node:fs"
import path from "node:path"
import { getHubHome } from "./cache-dir"
import { redactSecrets } from "./log-export"

const MAX_ENTRIES = 500
const MAX_MESSAGE_CHARS = 32000
const MAX_LOG_CHARS = 2 * 1024 * 1024

export class RingLogger {
  private entries: LogEntry[] = []
  private nextId = 1
  private settings: { enabled: boolean; level: LogLevel } = { enabled: true, level: "info" }

  constructor() {
    try {
      const file = this.file()
      if (fs.statSync(file).size > 5 * 1024 * 1024) return
      const lines = fs.readFileSync(file, "utf8").trim().split("\n").slice(-MAX_ENTRIES)
      for (const line of lines) {
        const entry = JSON.parse(line) as LogEntry
        if (entry && typeof entry.message === "string" && ["debug", "info", "warn", "error"].includes(entry.level)) this.entries.push(entry)
      }
      this.nextId = Math.max(1, ...this.entries.map((e) => e.id + 1))
      this.trim()
    } catch { /* Fresh installation or truncated log. */ }
  }

  configure(settings?: Partial<{ enabled: boolean; level: LogLevel }>): void {
    this.settings = { enabled: settings?.enabled !== false, level: settings?.level ?? "info" }
  }

  private file(): string { return path.join(getHubHome(), "diagnostics", "events.jsonl") }
  private rootFile(): string { return path.join(process.cwd(), "logging.log") }

  private sanitize(message: string): string {
    return redactSecrets(message)
      .replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
      .replace(/([?&](?:token|key|password|secret|authorization)=)[^\s&#]+/gi, "$1[REDACTED]")
      .replace(/((?:api[_-]?key|password|secret|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
  }

  log(level: LogLevel, server: string | null, message: string) {
    if (!this.settings.enabled || ({ debug: 0, info: 1, warn: 2, error: 3 })[level] < ({ debug: 0, info: 1, warn: 2, error: 3 })[this.settings.level]) return null
    message = this.sanitize(message)
    const entry: LogEntry = {
      id: this.nextId++,
      timestamp: Date.now(),
      level,
      server,
      message: message.length > MAX_MESSAGE_CHARS ? message.slice(0, MAX_MESSAGE_CHARS) + "…[сокращено]" : message,
    }
    this.entries.push(entry)
    this.trim()
    try {
      const file = this.file()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + ".previous")
      fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 })
    } catch { /* Logging must never break the request. */ }
    try {
      const file = this.rootFile()
      if (fs.existsSync(file) && fs.statSync(file).size > 20 * 1024 * 1024) fs.renameSync(file, file + ".previous")
      fs.appendFileSync(file, `${new Date(entry.timestamp).toISOString()} ${level.toUpperCase()} [${server ?? "hub"}] ${entry.message}\n`, { mode: 0o600 })
    } catch { /* Disk failure must not fail an API request. */ }
    const prefix = server ? `[mcp-hub:${server}]` : "[mcp-hub]"
    if (level === "error") console.error(`${prefix} ${message}`)
    else if (level === "warn") console.warn(`${prefix} ${message}`)
    else console.log(`${prefix} ${message}`)
    return entry
  }

  info(server: string | null, message: string) {
    return this.log("info", server, message)
  }
  debug(server: string | null, message: string) {
    return this.log("debug", server, message)
  }
  warn(server: string | null, message: string) {
    return this.log("warn", server, message)
  }
  error(server: string | null, message: string) {
    return this.log("error", server, message)
  }

  list(opts?: { server?: string; level?: LogLevel; limit?: number }): LogEntry[] {
    let result = this.entries
    if (opts?.server) result = result.filter((e) => e.server === opts.server)
    if (opts?.level) result = result.filter((e) => e.level === opts.level)
    const limit = opts?.limit ?? 200
    return result.slice(-limit).reverse()
  }

  clear() {
    this.entries = []
  }

  private trim() {
    let chars = this.entries.reduce((sum, entry) => sum + entry.message.length, 0)
    while (this.entries.length > MAX_ENTRIES || chars > MAX_LOG_CHARS) chars -= this.entries.shift()!.message.length
  }

  exportState() { return { entries: this.entries, nextId: this.nextId } }
  restoreState(value: ReturnType<RingLogger["exportState"]>): void {
    if (!value || !Array.isArray(value.entries)) return
    this.entries = value.entries.filter((entry) => entry && typeof entry.message === "string" &&
      ["debug", "info", "warn", "error"].includes(entry.level) && Number.isFinite(entry.id)).slice(-MAX_ENTRIES)
    this.nextId = Math.max(1, ...this.entries.map((entry) => entry.id + 1), Number(value.nextId) || 1)
    this.entries = this.entries.map((entry) => ({ ...entry, message: entry.message.slice(0, MAX_MESSAGE_CHARS) }))
    this.trim()
  }
}
