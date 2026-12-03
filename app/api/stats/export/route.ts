import { NextResponse } from "next/server"
import { getHubManager } from "@/lib/mcp-hub/hub"
import type { CleanupRule, DailyUsage } from "@/lib/mcp-hub/usage-stats"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

/**
 * Экспорт метрик экономии (ТЗ п.1). В отличие от сессионного снимка, отдаёт
 * посуточную историю, которая переживает рестарт хаба, плюс суммарные
 * показатели «за всё время».
 *
 *   GET /api/stats/export            → JSON (по умолчанию)
 *   GET /api/stats/export?format=csv → CSV (посуточная таблица, скачивается файлом)
 */

/** Порядок колонок посуточного CSV. */
const CSV_COLUMNS: Array<{ key: keyof DailyUsage; label: string }> = [
  { key: "date", label: "date" },
  { key: "calls", label: "calls" },
  { key: "rawChars", label: "raw_chars" },
  { key: "sentChars", label: "sent_chars" },
  { key: "savedChars", label: "saved_chars" },
  { key: "cacheHits", label: "cache_hits" },
  { key: "dedupHits", label: "dedup_hits" },
  { key: "diffHits", label: "diff_hits" },
]

/**
 * Защита от CSV formula injection: Excel/Sheets трактуют ячейку, начинающуюся
 * с = + - @ (а также с таба/CR), как формулу. Предваряем такие значения
 * апострофом, чтобы они всегда читались как текст. Данные генерирует сам хаб,
 * поэтому риск минимален — это defence-in-depth на случай, если в историю
 * попадёт значение с опасным первым символом.
 */
function neutralizeFormula(s: string): string {
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
}

/** Экранирует значение по правилам CSV (RFC 4180): кавычки удваиваются, спорные значения в кавычках. */
function csvCell(value: string | number): string {
  const s = neutralizeFormula(String(value))
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** Строит CSV: заголовок фиксированных колонок + по одной колонке saved_* на каждое встреченное правило. */
function toCsv(history: DailyUsage[]): string {
  // Собираем множество правил, встречавшихся хоть в один день, для стабильных колонок.
  const rules = new Set<CleanupRule>()
  for (const day of history) {
    for (const rule of Object.keys(day.ruleSaved) as CleanupRule[]) rules.add(rule)
  }
  const ruleCols = [...rules].sort()
  const header = [...CSV_COLUMNS.map((c) => c.label), ...ruleCols.map((r) => `saved_${r}`)]
  const rows = history.map((day) => [
    ...CSV_COLUMNS.map((c) => csvCell(day[c.key] as string | number)),
    ...ruleCols.map((r) => csvCell(day.ruleSaved[r] ?? 0)),
  ])
  return [header.join(","), ...rows.map((r) => r.join(","))].join("\n") + "\n"
}

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  // Non-blocking: истории хватит и без завершения ~30с health-check серверов.
  manager.ensureStarted()

  const url = new URL(request.url)
  const format = (url.searchParams.get("format") ?? "json").toLowerCase()
  const usage = manager.getUsage()
  const stamp = new Date().toISOString().slice(0, 10)

  if (format === "csv") {
    return new NextResponse(toCsv(usage.history), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="mcp-hub-savings-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    })
  }

  if (format !== "json") {
    return NextResponse.json({ error: 'format должен быть "json" или "csv"' }, { status: 400 })
  }

  return new NextResponse(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        // Показатели за всё время (по всей сохранённой истории).
        allTime: usage.allTime,
        // Посуточные агрегаты — переживают рестарт хаба (ТЗ п.1).
        history: usage.history,
        // Плюс срез текущей сессии хаба для полноты картины.
        session: {
          totalCalls: usage.totalCalls,
          totalRawChars: usage.totalRawChars,
          totalSentChars: usage.totalSentChars,
          totalSavedChars: usage.totalSavedChars,
          cacheHits: usage.cacheHits,
          dedupHits: usage.dedupHits,
          diffHits: usage.diffHits,
          rules: usage.rules,
          top: usage.top,
        },
      },
      null,
      2,
    ),
    {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="mcp-hub-savings-${stamp}.json"`,
        "Cache-Control": "no-store",
      },
    },
  )
}
