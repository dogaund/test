import type { ChildProcess } from "node:child_process"
import spawn from "cross-spawn"
import { delimiter, join } from "node:path"
import { homedir } from "node:os"
import type { Readable } from "node:stream"

type TunnelProcess = ChildProcess & { stdout: Readable; stderr: Readable }
import { getHubManager } from "./hub"
import { getTunnelGateway } from "./tunnel-gateway"

export type TunnelStatus = "stopped" | "starting" | "running" | "error"

export interface TunnelState {
  status: TunnelStatus
  /** Публичный адрес, выданный Cloudflare (https://*.trycloudflare.com). */
  url: string | null
  /** Локальный порт, который проброшен наружу. */
  port: number | null
  /** Текст ошибки, если status === "error". */
  error: string | null
  /** Время запуска процесса (мс, Unix epoch). */
  startedAt: number | null
}

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

/** Управляет одним процессом `cloudflared tunnel`. Singleton — переживает HMR. */
class TunnelManager {
  private proc: TunnelProcess | null = null
  private state: TunnelState = {
    status: "stopped",
    url: null,
    port: null,
    error: null,
    startedAt: null,
  }

  getState(): TunnelState {
    return { ...this.state }
  }

  async start(port: number): Promise<TunnelState> {
    if (this.proc && (this.state.status === "running" || this.state.status === "starting")) {
      return this.getState()
    }

    const logger = getHubManager().logger
    this.state = { status: "starting", url: null, port, error: null, startedAt: Date.now() }

    // Наружу выставляется НЕ порт приложения, а шлюз, который пропускает
    // только /api/mcp. Дашборд-API через туннель недостижимы физически.
    let gatewayPort: number
    try {
      const gateway = await getTunnelGateway().start(port)
      gatewayPort = gateway.port
      logger.info(null, `tunnel-gateway: шлюз запущен на 127.0.0.1:${gatewayPort} (наружу только /api/mcp)`)
    } catch (err) {
      this.state = {
        status: "error",
        url: null,
        port,
        error: `Не удалось запустить шлюз туннеля: ${err instanceof Error ? err.message : String(err)}`,
        startedAt: null,
      }
      return this.getState()
    }

    let proc: TunnelProcess
    try {
      // Д64: cross-spawn, а не spawn из node:child_process. cloudflared можно поставить
      // и через npm — тогда на Windows это .cmd-обёртка, которую Node без shell
      // запускать отказывается (EINVAL). cross-spawn находит её по PATHEXT и
      // заворачивает в cmd.exe; для обычной установки .exe поведение не меняется.
      proc = spawn("cloudflared", ["tunnel", "--protocol", "http2", "--url", `http://localhost:${gatewayPort}`], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter),
        },
      }) as TunnelProcess
    } catch (err) {
      void getTunnelGateway().stop()
      this.state = {
        status: "error",
        url: null,
        port,
        error: err instanceof Error ? err.message : String(err),
        startedAt: null,
      }
      return this.getState()
    }

    this.proc = proc
    logger.info(null, `cloudflared: запуск туннеля через шлюз http://localhost:${gatewayPort} → /api/mcp на :${port}`)

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8")
      // cloudflared пишет выданный адрес в stderr в рамке из плюсов
      const match = text.match(URL_RE)
      if (match && this.state.status === "starting") {
        this.state = { ...this.state, status: "running", url: match[0] }
        logger.info(null, `cloudflared: туннель запущен — ${match[0]}`)
      }
      // Явные ошибки соединения
      if (/failed to (connect|dial|request quick tunnel)/i.test(text) && this.state.status === "starting") {
        const line = text.split("\n").find((l) => /failed/i.test(l))?.trim() ?? "ошибка соединения"
        this.state = { ...this.state, status: "error", error: line.slice(0, 300) }
        logger.error(null, `cloudflared: ${line.slice(0, 300)}`)
      }
    }

    proc.stdout.on("data", onChunk)
    proc.stderr.on("data", onChunk)

    proc.on("error", (err) => {
      const message =
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "cloudflared не найден. Установите его: https://developers.cloudflare.com/cloudflared/"
          : err.message
      this.state = { status: "error", url: null, port, error: message, startedAt: null }
      this.proc = null
      void getTunnelGateway().stop()
      logger.error(null, `cloudflared: ${message}`)
    })

    proc.on("exit", (code, signal) => {
      this.proc = null
      void getTunnelGateway().stop()
      if (this.state.status === "error") return
      if (signal === "SIGTERM" || signal === "SIGINT") {
        this.state = { status: "stopped", url: null, port: null, error: null, startedAt: null }
        logger.info(null, "cloudflared: туннель остановлен")
      } else {
        this.state = {
          status: "error",
          url: null,
          port,
          error: `Процесс завершился с кодом ${code ?? "неизвестно"}`,
          startedAt: null,
        }
        logger.error(null, `cloudflared: процесс неожиданно завершился (код ${code ?? "?"})`)
      }
    })

    return this.getState()
  }

  stop(): TunnelState {
    if (this.proc) {
      this.proc.kill("SIGTERM")
      this.proc = null
    }
    void getTunnelGateway().stop()
    this.state = { status: "stopped", url: null, port: null, error: null, startedAt: null }
    return this.getState()
  }

  /** Сбрасывает состояние ошибки без запуска. */
  reset(): TunnelState {
    if (this.state.status === "error") {
      this.state = { status: "stopped", url: null, port: null, error: null, startedAt: null }
    }
    return this.getState()
  }
}

/** globalThis singleton — переживает HMR и разделяется между route handlers. */
const globalStore = globalThis as typeof globalThis & { __mcpHubTunnel?: TunnelManager }

export function getTunnelManager(): TunnelManager {
  if (!globalStore.__mcpHubTunnel) {
    globalStore.__mcpHubTunnel = new TunnelManager()
  }
  return globalStore.__mcpHubTunnel
}
