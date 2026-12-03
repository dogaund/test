import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from "node:http"

/**
 * Шлюз туннеля: минимальный HTTP-прокси, который выставляется наружу
 * через cloudflared ВМЕСТО порта приложения.
 *
 * Принцип: наружу пропускается ТОЛЬКО /api/mcp (эндпоинт MCP-протокола,
 * защищённый собственным Bearer-токеном). Любой другой путь — 404.
 * Благодаря этому дашборд-API (/api/browse, /api/config, /api/tunnel,
 * /api/servers/*, /api/tools/call и т.д.) физически недостижимы извне,
 * независимо от подделки Host/X-Forwarded-* или иных заголовков.
 *
 * Это надёжнее любой эвристики «локальный vs удалённый» в route handlers:
 * внешний запрос просто не доходит до Next.js, если путь не в allowlist.
 */

/** Пути, разрешённые для доступа через туннель. Точное сравнение pathname. */
const ALLOWED_PATHS = new Set(["/api/mcp"])

/** Методы, используемые Streamable HTTP-транспортом MCP. */
const ALLOWED_METHODS = new Set(["GET", "POST", "DELETE", "OPTIONS"])

export interface GatewayState {
  /** Порт, на котором слушает шлюз (только 127.0.0.1). */
  port: number
}

class TunnelGateway {
  private server: Server | null = null
  private port: number | null = null
  private targetPort: number | null = null

  /**
   * Запускает шлюз, проксирующий /api/mcp на приложение (targetPort).
   * Слушает эксклюзивно на 127.0.0.1 со случайным свободным портом.
   */
  async start(targetPort: number): Promise<GatewayState> {
    if (this.server && this.port && this.targetPort === targetPort) {
      return { port: this.port }
    }
    await this.stop()

    this.targetPort = targetPort
    const server = createServer((req, res) => this.handle(req, res))
    // Запросы к MCP могут держать SSE-стримы — не рвём их по таймауту.
    server.requestTimeout = 0
    server.headersTimeout = 30_000

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      // Порт 0 — ОС выдаёт свободный порт; слушаем строго на loopback.
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject)
        resolve()
      })
    })

    const address = server.address()
    if (!address || typeof address === "string") {
      server.close()
      throw new Error("Не удалось определить порт шлюза туннеля")
    }

    this.server = server
    this.port = address.port
    return { port: address.port }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = null
    this.targetPort = null
    if (!server) return
    await new Promise<void>((resolve) => {
      // closeAllConnections рвёт висящие SSE-стримы, иначе close() ждёт вечно.
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }

  getPort(): number | null {
    return this.port
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const targetPort = this.targetPort
    const method = req.method ?? "GET"
    const pathname = (() => {
      try {
        return new URL(req.url ?? "/", "http://gateway.local").pathname
      } catch {
        return null
      }
    })()

    // Всё, что не /api/mcp, наружу не существует.
    if (!targetPort || !pathname || !ALLOWED_PATHS.has(pathname) || !ALLOWED_METHODS.has(method)) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "Not found" }))
      return
    }

    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      headers[name] = value
    }
    // Host переписываем на целевой, чтобы Next.js корректно обработал запрос.
    headers.host = `127.0.0.1:${targetPort}`

    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: targetPort,
        path: req.url ?? "/",
        method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )

    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "Хаб недоступен" }))
      } else {
        res.destroy()
      }
    })

    // Если клиент оборвал соединение — рвём и upstream (важно для SSE).
    res.on("close", () => upstream.destroy())

    req.pipe(upstream)
  }
}

/** globalThis singleton — переживает HMR и разделяется между route handlers. */
const globalStore = globalThis as typeof globalThis & { __mcpHubTunnelGateway?: TunnelGateway }

export function getTunnelGateway(): TunnelGateway {
  if (!globalStore.__mcpHubTunnelGateway) {
    globalStore.__mcpHubTunnelGateway = new TunnelGateway()
  }
  return globalStore.__mcpHubTunnelGateway
}
