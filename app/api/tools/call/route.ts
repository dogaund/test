import { NextResponse } from "next/server"
import { getHubManager, type CallDiagnostics } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"
export const maxDuration = 300

/** Dashboard-side test invocation of an aggregated tool (server__tool). */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  await manager.ensureInitialized()

  let name: string
  let args: Record<string, unknown> | undefined
  // Тест-прогон правил на живом результате (ТЗ п.3): при diagnostics=true хаб
  // возвращает и сырой результат «до», и очищенный «после» для сравнения в UI.
  let diagnostics = false
  try {
    const body = (await request.json()) as { name?: unknown; arguments?: unknown; diagnostics?: unknown }
    if (typeof body.name !== "string" || !body.name) {
      return NextResponse.json({ error: "name должен быть непустой строкой" }, { status: 400 })
    }
    if (body.arguments !== undefined && (typeof body.arguments !== "object" || body.arguments === null || Array.isArray(body.arguments))) {
      return NextResponse.json({ error: "arguments должен быть JSON-объектом" }, { status: 400 })
    }
    name = body.name
    args = body.arguments as Record<string, unknown> | undefined
    diagnostics = body.diagnostics === true
  } catch {
    return NextResponse.json({ error: "Некорректное тело запроса" }, { status: 400 })
  }

  const startedAt = Date.now()
  try {
    // ТЗ-3 (C1): встроенные инструменты хаба (run_command, apply_patch,
    // grep_files, read_file_range, search_tools, call_tool, batch_call) не
    // имеют префикса server__ — их диспетчеризует callFromEndpoint, тот же,
    // что у внешнего /api/mcp (с проверкой галочек SYSTEM и консоли).
    if (!name.includes("__")) {
      const result = await manager.callFromEndpoint(name, args)
      return NextResponse.json({ ok: true, durationMs: Date.now() - startedAt, result })
    }
    if (diagnostics) {
      const diag: CallDiagnostics = {}
      const result = await manager.callTool(name, args, diag)
      return NextResponse.json({
        ok: true,
        durationMs: Date.now() - startedAt,
        result,
        diagnostics: {
          raw: diag.raw,
          cleaned: diag.cleaned ?? result,
          rawChars: diag.rawChars ?? 0,
          cleanedChars: diag.cleanedChars ?? 0,
          dedupHit: diag.dedupHit ?? false,
          diffHit: diag.diffHit ?? false,
          truncated: diag.truncated ?? false,
          cleanEnabled: diag.cleanEnabled ?? false,
        },
      })
    }
    const result = await manager.callTool(name, args)
    return NextResponse.json({ ok: true, durationMs: Date.now() - startedAt, result })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    // Осознанно HTTP 200 + ok:false: ошибка апстрим-тула — «успешный» результат
    // тест-прогона с точки зрения дашборда (SWR не ретраит, UI показывает текст
    // ошибки в панели результата). Клиенты должны проверять поле ok, не статус.
    return NextResponse.json({ ok: false, durationMs: Date.now() - startedAt, error: message }, { status: 200 })
  }
}
