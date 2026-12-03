import os from "node:os"

import { getHubManager } from "@/lib/mcp-hub/hub"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { buildLogReport } from "@/lib/mcp-hub/log-export"
import { resolveServerConfig } from "@/lib/mcp-hub/config"
import type { ServerConfig } from "@/lib/mcp-hub/types"

/** Команда и аргументы сервера — всё, что раскрывает resolveServerConfig для отчёта. */
function commandOnly(s: Pick<ServerConfig, "command" | "args">): Pick<ServerConfig, "command" | "args"> {
  return { command: s.command, args: s.args }
}

export const dynamic = "force-dynamic"

/**
 * Полная выгрузка журнала одним файлом (Д66).
 *
 * Берём ВСЮ вместимость журнала (500), а не дашбордные 200: выгрузка нужна как раз для
 * разбора падений при запуске, а они лежат в самых старых записях, которые страница уже
 * не держит.
 */
export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  manager.ensureStarted()

  const snapshot = manager.getSnapshot()

  const report = buildLogReport({
    entries: manager.logger.list({ limit: 500 }),
    snapshot,
    // Раскрываем подстановки боевой функцией: в отчёт попадает та же команда, которой
    // сервер запускается на самом деле, вместе с настоящими путями.
    resolveArgs: (s) =>
      resolveServerConfig(
        // Для отчёта нужны только команда и аргументы: остальные поля конфига не читаются.
        commandOnly(s) as ServerConfig,
        snapshot.allowedDirectories,
        // Без списка сайтов в отчёте отсутствовали бы сетевые флаги браузеров —
        // именно то, что нужно видеть при разборе «почему адрес заблокирован».
        snapshot.allowedOrigins,
      ).args ?? s.args,
    env: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      nodeVersion: process.version,
      hubVersion: process.env.npm_package_version ?? "0.1.0",
    },
  })

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")
  return new Response(report, {
    headers: {
      // text/plain с charset: без него кириллица в отчёте открывается кракозябрами.
      "content-type": "text/plain; charset=utf-8",
      "content-disposition": `attachment; filename="mcp-hub-log-${stamp}.txt"`,
      "cache-control": "no-store",
    },
  })
}
