import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/delegate/stats/switches?from=&to=&limit=&offset=
 *
 * Журнал свитчей эндпоинтов из БД (ТЗ §4.2) — источник правды глубже, чем
 * in-memory кольцевой буфер SWITCH_JOURNAL_CAP. Новые сверху, с пагинацией.
 * Только для чтения; в ответе только идентификаторы/причины, без секретов.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const persistence = manager.getDelegateService().getPersistence()

  const url = new URL(request.url)
  const now = Date.now()
  const from = parseIntOr(url.searchParams.get("from"), 0)
  const to = parseIntOr(url.searchParams.get("to"), now)
  const limit = parseIntOr(url.searchParams.get("limit"), 50)
  const offset = parseIntOr(url.searchParams.get("offset"), 0)

  const rows = persistence.querySwitches({ from, to, limit, offset })
  const total = persistence.countSwitches({ from, to })

  return NextResponse.json({ from, to, limit, offset, total, rows })
}

function parseIntOr(raw: string | null, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : fallback
}
