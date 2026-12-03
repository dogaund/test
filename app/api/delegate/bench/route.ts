import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * Управление каскадным бенч-раннером (§3а ТЗ бенча):
 *
 *   GET  /api/delegate/bench                 → текущий статус прогона (или null)
 *   POST /api/delegate/bench {action}        → start | pause | stop
 *
 * Пуск идёт по всем включённым парам с живым ключом; пары без tools
 * помечаются skipped-no-tools. Пауза мягкая: текущая задача доделывается.
 * Стоп не отзывает уже присвоенные бейджи.
 */

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()
  const runner = manager.getDelegateService().getBenchRunner()
  return conditionalJson(request, { run: runner.status() })
}

export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  let action = ""
  let pairs: string[] | undefined
  try {
    const body = (await request.json()) as { action?: string; pairs?: string[] }
    action = body.action ?? ""
    // Точечный прогон: {"action":"start","pairs":["groq/openai/gpt-oss-120b"]}
    // — перебенч указанных пар без фильтра по бейджу.
    if (Array.isArray(body.pairs) && body.pairs.every((p) => typeof p === "string")) pairs = body.pairs
  } catch {
    // не JSON — ответим ниже
  }
  if (!["start", "pause", "stop", "restart"].includes(action)) {
    return NextResponse.json(
      { error: 'ожидается JSON {"action": "start" | "pause" | "stop" | "restart"}' },
      { status: 400 },
    )
  }

  const manager = getHubManager()
  manager.ensureStarted()
  const runner = manager.getDelegateService().getBenchRunner()

  try {
    if (action === "start" && pairs && pairs.length > 0) runner.startPairs(pairs)
    else if (action === "start") runner.start()
    // Полный перебенч: все пары с нуля, бейджи не спасают от перепроверки.
    else if (action === "restart") runner.restart()
    else if (action === "pause") runner.pause()
    else runner.stop()
    return NextResponse.json({ ok: true, run: runner.status() })
  } catch (err) {
    return NextResponse.json(
      { error: `бенч: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 },
    )
  }
}
