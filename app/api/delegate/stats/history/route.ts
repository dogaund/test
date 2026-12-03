import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * GET /api/delegate/stats/history?from=&to=&granularity=hour|day&poolId=&stateKey=
 *
 * Исторический ряд агрегатов ротации из вечных роллапов (ТЗ §4.2): суммы задач,
 * токенов, средневзвешенный TPS и средний TTFT по бакетам за период. Только для
 * чтения, все параметры — числа/идентификаторы, SQL параметризован. Секретов нет.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const persistence = manager.getDelegateService().getPersistence()

  const url = new URL(request.url)
  const granularity = url.searchParams.get("granularity") === "day" ? "day" : "hour"
  const now = Date.now()
  const from = parseIntOr(url.searchParams.get("from"), 0)
  const to = parseIntOr(url.searchParams.get("to"), now)
  const poolId = url.searchParams.get("poolId")
  const stateKey = url.searchParams.get("stateKey")

  const rows = persistence.queryHistory({
    from,
    to,
    granularity,
    poolId: poolId || null,
    stateKey: stateKey || null,
  })

  return NextResponse.json({ granularity, from, to, rows, firstDataAt: persistence.firstDataAt() })
}

function parseIntOr(raw: string | null, fallback: number): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : fallback
}
