import { conditionalJson } from "@/lib/mcp-hub/http-json"

import { getHubManager } from "@/lib/mcp-hub/hub"
import type { LogLevel } from "@/lib/mcp-hub/types"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/** Допустимые значения ?level= — всё прочее игнорируем (фильтр не применяется), а не молча возвращаем пусто. */
const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  // Non-blocking: don't hold the response hostage to the ~30s health-check —
  // just make sure the hub has started so there are log entries to return.
  manager.ensureStarted()

  const url = new URL(request.url)
  const server = url.searchParams.get("server") ?? undefined
  const rawLevel = url.searchParams.get("level")
  // Валидируем: неизвестный level (напр. ?level=debug) отбрасываем как фильтр,
  // иначе приведение as LogLevel дало бы гарантированно пустую выборку.
  const level = rawLevel && (LOG_LEVELS as readonly string[]).includes(rawLevel) ? (rawLevel as LogLevel) : undefined
  const limit = Number(url.searchParams.get("limit") ?? "200")

  return conditionalJson(request, {
    entries: manager.logger.list({ server, level, limit: Number.isFinite(limit) ? limit : 200 }),
  })
}
