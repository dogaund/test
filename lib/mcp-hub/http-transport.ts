/**
 * HTTP/SSE-транспорт для удалённых MCP (ТЗ этап 6).
 *
 * transport "http" — StreamableHTTP (современный протокол), "sse" — legacy SSE.
 * Заголовки поддерживают ${env:X}; процесса нет — память не меряется (remote).
 */

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"

import { substituteEnvRecord } from "./sources/user-servers"
import type { ServerConfig } from "./types"

/** Создаёт клиентский транспорт удалённого MCP по конфигу сервера. */
export function buildRemoteTransport(config: ServerConfig): Transport {
  if (!config.url) throw new Error("Не указан URL удалённого MCP")
  const url = new URL(config.url)
  // ${env:X} в заголовках резолвится в момент подключения: отсутствие
  // переменной — понятная ошибка старта, а не молчаливый пустой токен.
  const headers = substituteEnvRecord(config.headers)

  if (config.transport === "sse") {
    return new SSEClientTransport(url, {
      requestInit: headers ? { headers } : undefined,
      eventSourceInit: headers
        ? {
            fetch: (input: Request | URL | string, init?: RequestInit) =>
              fetch(input, { ...(init ?? {}), headers: { ...Object.fromEntries(new Headers(init?.headers ?? {})), ...headers } }),
          }
        : undefined,
    })
  }
  return new StreamableHTTPClientTransport(url, {
    requestInit: headers ? { headers } : undefined,
  })
}
