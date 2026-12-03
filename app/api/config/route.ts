import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import {
  writeAgentMaxIterations,
  writeCleanResults,
  writeCodeIndexSettings,
  writeDedupResults,
  writeDelegateExternalEnabled,
  writeDescriptionMode,
  writeExperiments,
  writeIdleShutdownMinutes,
  writeLazyStart,
  writeListMaxRows,
  writeLoggingSettings,
  writeLogSinceAuto,
  writeMaxResultChars,
  writeMemoryGuardSettings,
  writeNoiseFilter,
  writeSchemaMode,
  writeScreenshotDiff,
  writeScreenshotJpegQuality,
  writeScreenshotMaxWidth,
  writeSearchSettings,
  writeServerAliases,
  writeToolExposureMode,
  writeToolListShortenUnchanged,
  writeAllowedDirectories,
  writeBashEnabled,
  writeRouterReadFirewall,
  writeRouterDirectBudget,
  writeMarathonHintIterations,
  writePostPatchToggles,
  writeDirsEnforced,
  writeAllowedOrigins,
  writeAuth,
  writeBenchSettings,
  writeLlmProxy,
  writePlaywrightPanel,
  writeOriginsEnforced,
} from "@/lib/mcp-hub/config"
import { readHubConfig } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { getHubManager } from "@/lib/mcp-hub/hub"
import type { HubSettingKey } from "@/lib/mcp-hub/hub-settings-reactions"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { EXPERIMENT_NAMES } from "@/lib/mcp-hub/agent/experiments"
import { ROUTER_DIRECT_BUDGET_TOKENS, ROUTER_DIRECT_BUDGET_CALLS } from "@/lib/mcp-hub/defaults/agent-limits"
import { parseLlmProxySettings } from "@/lib/mcp-hub/delegate/llm-api-proxy"
import { parsePlaywrightPanel } from "@/lib/mcp-hub/defaults/playwright-panel"

// HubConfig не экспортирован из lib, поэтому берём тип из возвращаемого значения —
// это не требует правок библиотеки и не разойдётся с ней при изменениях.
type HubConfigShape = ReturnType<typeof readHubConfig>

export const dynamic = "force-dynamic"

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  // Non-blocking: the dashboard fetches this on first render, so it must not
  // wait for the ~30s connection health-check to finish.
  manager.ensureStarted()
  return conditionalJson(request, readHubConfig())
}

/** Re-reads mcp-servers.json and connects newly added servers. */
export async function POST(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  try {
    const manager = getHubManager()
    await manager.ensureInitialized()
    await manager.reloadConfig()
    return NextResponse.json(manager.getSnapshot())
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: `Не удалось перечитать конфигурацию: ${message}` }, { status: 500 })
  }
}

/** 400 с текстом ошибки — единый формат для всех проверок ниже. */
function invalid(error: string) {
  return NextResponse.json({ error }, { status: 400 })
}

/**
 * Проверка «число >= 0 или null», общая для лимитов (maxResultChars, listMaxRows,
 * idleShutdownMinutes, screenshotMaxWidth). Возвращает нормализованное значение,
 * где 0 означает «без ограничения» (null).
 */
function readOptionalCount(value: unknown): { ok: true; value: number | null } | { ok: false } {
  if (value === null) return { ok: true, value: null }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { ok: false }
  return { ok: true, value: value === 0 ? null : value }
}

export async function PATCH(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const manager = getHubManager()
  // Only requires the hub to have started (config loaded); no need to wait
  // for all downstream connections to settle.
  manager.ensureStarted()

  let body: {
    allowedDirectories?: unknown
    dirsEnforced?: unknown
    allowedOrigins?: unknown
    originsEnforced?: unknown
    bashEnabled?: unknown
    /** ТЗ-5 (S5-hard): жёсткий файрвол прямых чтений оркестратора ROUTER. */
    routerReadFirewall?: unknown
    /** ТЗ-5 (c12): пороги бюджета прямого взаимодействия (чтения + консоль). */
    routerDirectBudgetTokens?: unknown
    routerDirectBudgetCalls?: unknown
    /** ТЗ-5 (c12): итерация марафонского напоминания (0 = выкл). */
    marathonHintIterations?: unknown
    postPatchCheck?: unknown
    patchReadCredit?: unknown
    llmProxy?: unknown
    playwrightPanel?: unknown
    auth?: { enabled?: unknown; regenerateToken?: unknown }
    descriptionMode?: unknown
    schemaMode?: unknown
    toolExposureMode?: unknown
    maxResultChars?: unknown
    cleanResults?: unknown
    serverAliases?: unknown
    lazyStart?: unknown
    idleShutdownMinutes?: unknown
    listMaxRows?: unknown
    logSinceAuto?: unknown
    toolListShortenUnchanged?: unknown
    delegateExternalEnabled?: unknown
    noiseFilter?: unknown
    dedupResults?: unknown
    screenshotDiff?: unknown
    screenshotMaxWidth?: unknown
    screenshotJpegQuality?: unknown
    agentMaxIterations?: unknown
    search?: unknown
    memoryGuard?: unknown
    codeIndex?: unknown
    logging?: unknown
    /** ТЗ бенча §10 шаг 5: галочка автодоиспытания (§3а). */
    bench?: { benchAutoResume?: unknown }
    /** ТЗ(13): включённые методики экономии (массив имён из EXPERIMENT_NAMES). */
    experiments?: unknown
  }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return invalid("Некорректное тело запроса")
  }

  // Validate the entire patch before invoking any disk writer or hub reaction.
  // A later invalid field must not leave an earlier security toggle applied.
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("Тело запроса должно быть объектом")
  let proxyPatch: ReturnType<typeof parseLlmProxySettings> | undefined
  let panelPatch: ReturnType<typeof parsePlaywrightPanel> | undefined
  if (body.playwrightPanel !== undefined) {
    try { panelPatch = parsePlaywrightPanel(body.playwrightPanel) }
    catch (error) { return invalid(error instanceof Error ? error.message : "Некорректные настройки панели Playwright") }
  }
  if (body.llmProxy !== undefined) {
    try { proxyPatch = parseLlmProxySettings(body.llmProxy) }
    catch (error) { return invalid(error instanceof Error ? error.message : "Некорректный LLM-прокси") }
  }
  for (const [key, options] of Object.entries({
    descriptionMode: ["compact", "full"],
    schemaMode: ["compact", "full", "minimal"],
    toolExposureMode: ["all", "hybrid"],
  })) {
    const value = body[key as keyof typeof body]
    if (value !== undefined && !options.includes(value as string)) return invalid(`Недопустимое значение ${key}`)
  }
  for (const key of [
    "cleanResults", "lazyStart", "logSinceAuto", "toolListShortenUnchanged",
    "delegateExternalEnabled", "noiseFilter", "dedupResults", "screenshotDiff",
    "serverAliases", "originsEnforced", "dirsEnforced", "bashEnabled", "routerReadFirewall",
  ] as const) {
    if (body[key] !== undefined && typeof body[key] !== "boolean") return invalid(`${key} должен быть boolean`)
  }
  for (const key of ["maxResultChars", "idleShutdownMinutes", "listMaxRows", "screenshotMaxWidth"] as const) {
    if (body[key] !== undefined && !readOptionalCount(body[key]).ok) return invalid(`${key} должен быть числом >= 0 или null`)
  }
  // ТЗ-5 (c12): числовые пороги прямого взаимодействия оркестратора и
  // марафонского чекпойнта (валидация до записи — как у остальных полей).
  for (const key of ["routerDirectBudgetTokens", "routerDirectBudgetCalls"] as const) {
    const value = body[key]
    if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value > 0)) return invalid(`${key} должен быть числом > 0`)
  }
  if (body.marathonHintIterations !== undefined && !(typeof body.marathonHintIterations === "number" && Number.isFinite(body.marathonHintIterations) && body.marathonHintIterations >= 0)) return invalid("marathonHintIterations должен быть числом >= 0")
  if (body.screenshotJpegQuality !== undefined &&
      (typeof body.screenshotJpegQuality !== "number" || !Number.isFinite(body.screenshotJpegQuality) ||
       body.screenshotJpegQuality < 30 || body.screenshotJpegQuality > 95)) {
    return invalid("screenshotJpegQuality должен быть числом 30–95")
  }
  if (body.agentMaxIterations !== undefined && body.agentMaxIterations !== null &&
      (typeof body.agentMaxIterations !== "number" || !Number.isInteger(body.agentMaxIterations) ||
       body.agentMaxIterations < 1 || body.agentMaxIterations > 1000)) {
    return invalid("agentMaxIterations должен быть целым числом 1–1000 или null")
  }
  for (const key of ["search", "memoryGuard", "bench", "codeIndex"] as const) {
    const value = body[key]
    if (value !== undefined && (value === null || typeof value !== "object" || Array.isArray(value))) {
      return invalid(`${key} должен быть объектом настроек`)
    }
  }
  if (body.bench?.benchAutoResume !== undefined && typeof body.bench.benchAutoResume !== "boolean") {
    return invalid("bench.benchAutoResume должен быть boolean")
  }
  if (body.experiments !== undefined) {
    if (!Array.isArray(body.experiments) ||
        !body.experiments.every((name) => typeof name === "string" && (EXPERIMENT_NAMES as readonly string[]).includes(name))) {
      return invalid(`experiments должен быть массивом с именами из: ${EXPERIMENT_NAMES.join(", ")}`)
    }
  }
  if (body.auth !== undefined &&
      (!body.auth || typeof body.auth !== "object" || Array.isArray(body.auth) || typeof body.auth.enabled !== "boolean")) {
    return invalid("auth.enabled должен быть boolean")
  }
  if (body.allowedOrigins !== undefined &&
      (!Array.isArray(body.allowedOrigins) || !body.allowedOrigins.every((o) => typeof o === "string" && o.trim()))) {
    return invalid("allowedOrigins должен быть массивом непустых строк (origin'ов)")
  }
  if (body.allowedDirectories !== undefined &&
      (!Array.isArray(body.allowedDirectories) ||
       !body.allowedDirectories.every((d) => typeof d === "string" && /^([a-zA-Z]:[\\/]|\/)/.test(d)))) {
    return invalid("allowedDirectories должен быть массивом абсолютных путей")
  }

  // Раньше каждое поле завершалось `return`, поэтому из тела `{lazyStart, idleShutdownMinutes}`
  // применялось ТОЛЬКО первое поле, а остальные молча терялись — без ошибки и без записи в лог.
  // Теперь применяем все переданные поля и отвечаем один раз в конце.
  let applied = 0
  // ARCH7 §2.5 (7.5): сеттеров-зеркал у хаба нет — маршрут пишет настройку
  // функцией config.ts, а хаб читает её из снимка на каждый вызов. Побочные
  // действия прежних сеттеров (журнал, кэши, roots, ленивый старт) — одним
  // applySettingsChange после всех записей; `before` — снимок до записи.
  const before = manager.settings()
  const changed: HubSettingKey[] = []
  // Записи в mcp-config.json (auth/origins/dirs) отвечают конфигом, а не снапшотом:
  // так было раньше, и на это опираются карточки токена и каталогов.
  let config: HubConfigShape | null = null
  let restartedServers: string[] | null = null

  if (panelPatch) {
    config = writePlaywrightPanel(panelPatch)
    await manager.reloadConfig()
    applied++
  }

  if (proxyPatch) {
    config = writeLlmProxy(proxyPatch)
    applied++
  }

  // Toggle compact/full tool descriptions on the hub endpoint
  if (body.descriptionMode !== undefined) {
    if (body.descriptionMode !== "compact" && body.descriptionMode !== "full") {
      return invalid('descriptionMode должен быть "compact" или "full"')
    }
    writeDescriptionMode(body.descriptionMode)
    changed.push("descriptionMode")
    applied++
  }

  // Toggle compact/full input schemas on the hub endpoint
  if (body.schemaMode !== undefined) {
    if (body.schemaMode !== "compact" && body.schemaMode !== "full" && body.schemaMode !== "minimal") {
      return invalid('schemaMode должен быть "compact", "full" или "minimal"')
    }
    writeSchemaMode(body.schemaMode)
    changed.push("schemaMode")
    applied++
  }

  // Toggle direct/hybrid (meta-tools) exposure on the hub endpoint
  if (body.toolExposureMode !== undefined) {
    if (body.toolExposureMode !== "all" && body.toolExposureMode !== "hybrid") {
      return invalid('toolExposureMode должен быть "all" или "hybrid"')
    }
    writeToolExposureMode(body.toolExposureMode)
    changed.push("toolExposureMode")
    applied++
  }

  // Cap on tool result size in characters (0 or null = unlimited)
  if (body.maxResultChars !== undefined) {
    const parsed = readOptionalCount(body.maxResultChars)
    if (!parsed.ok) return invalid("maxResultChars должен быть числом >= 0 или null")
    writeMaxResultChars(parsed.value)
    changed.push("maxResultChars")
    applied++
  }

  // Toggle per-call result cleanup (ANSI strip, repeat collapse, JSON minify)
  if (body.cleanResults !== undefined) {
    if (typeof body.cleanResults !== "boolean") return invalid("cleanResults должен быть boolean")
    writeCleanResults(body.cleanResults)
    changed.push("cleanResults")
    applied++
  }

  // Toggle lazy server startup: spawn each MCP server on first tool call (ТЗ п.7)
  if (body.lazyStart !== undefined) {
    if (typeof body.lazyStart !== "boolean") return invalid("lazyStart должен быть boolean")
    writeLazyStart(body.lazyStart)
    changed.push("lazyStart")
    applied++
  }

  // Idle-shutdown for lazy servers: kill process after N idle minutes (0/null = off)
  if (body.idleShutdownMinutes !== undefined) {
    const parsed = readOptionalCount(body.idleShutdownMinutes)
    if (!parsed.ok) return invalid("idleShutdownMinutes должен быть числом >= 0 или null")
    writeIdleShutdownMinutes(parsed.value)
    changed.push("idleShutdownMinutes")
    applied++
  }

  // Collapse long repeating list results: schema + first N rows + read_more (ТЗ доп. п.1)
  if (body.listMaxRows !== undefined) {
    const parsed = readOptionalCount(body.listMaxRows)
    if (!parsed.ok) return invalid("listMaxRows должен быть числом >= 0 или null")
    writeListMaxRows(parsed.value)
    changed.push("listMaxRows")
    applied++
  }

  // Auto since-filter for console/network logs: only new entries on repeat calls (ТЗ доп. п.2)
  if (body.logSinceAuto !== undefined) {
    if (typeof body.logSinceAuto !== "boolean") return invalid("logSinceAuto должен быть boolean")
    writeLogSinceAuto(body.logSinceAuto)
    changed.push("logSinceAuto")
    applied++
  }

  // Save on tool descriptions when tools/list revision is unchanged (ТЗ доп. п.3)
  if (body.toolListShortenUnchanged !== undefined) {
    if (typeof body.toolListShortenUnchanged !== "boolean") {
      return invalid("toolListShortenUnchanged должен быть boolean")
    }
    writeToolListShortenUnchanged(body.toolListShortenUnchanged)
    changed.push("toolListShortenUnchanged")
    applied++
  }

  // Allow/deny LLM workers (hub__delegate/hub__task_status) for external /api/mcp connections
  if (body.delegateExternalEnabled !== undefined) {
    if (typeof body.delegateExternalEnabled !== "boolean") {
      return invalid("delegateExternalEnabled должен быть boolean")
    }
    writeDelegateExternalEnabled(body.delegateExternalEnabled)
    changed.push("delegateExternalEnabled")
    applied++
  }

  // Toggle console/network noise filter (webpack HMR, favicon 404, …)
  if (body.noiseFilter !== undefined) {
    if (typeof body.noiseFilter !== "boolean") return invalid("noiseFilter должен быть boolean")
    writeNoiseFilter(body.noiseFilter)
    changed.push("noiseFilter")
    applied++
  }

  // Toggle dedup/diff of repeated text observations (snapshot/console/network)
  if (body.dedupResults !== undefined) {
    if (typeof body.dedupResults !== "boolean") return invalid("dedupResults должен быть boolean")
    writeDedupResults(body.dedupResults)
    changed.push("dedupResults")
    applied++
  }

  // ТЗ(13): включённые методики экономии токенов (bash-filter, loop-guard, …)
  if (body.experiments !== undefined) {
    writeExperiments(body.experiments as string[])
    changed.push("experiments")
    applied++
  }

  // Toggle screenshot diff (unchanged marker / crop of changed region)
  if (body.screenshotDiff !== undefined) {
    if (typeof body.screenshotDiff !== "boolean") return invalid("screenshotDiff должен быть boolean")
    writeScreenshotDiff(body.screenshotDiff)
    changed.push("screenshotDiff")
    applied++
  }

  // Full-screenshot downscale width (px). 0 or null = no downscale
  if (body.screenshotMaxWidth !== undefined) {
    const parsed = readOptionalCount(body.screenshotMaxWidth)
    if (!parsed.ok) return invalid("screenshotMaxWidth должен быть числом >= 0 или null")
    writeScreenshotMaxWidth(parsed.value)
    changed.push("screenshotMaxWidth")
    applied++
  }

  // Full-screenshot jpeg quality (30–95)
  if (body.screenshotJpegQuality !== undefined) {
    const value = body.screenshotJpegQuality
    if (typeof value !== "number" || !Number.isFinite(value) || value < 30 || value > 95) {
      return invalid("screenshotJpegQuality должен быть числом 30–95")
    }
    writeScreenshotJpegQuality(value)
    changed.push("screenshotJpegQuality")
    applied++
  }

  // Предел итераций цикла Coding Agent за один ход (null = заводской дефолт).
  if (body.agentMaxIterations !== undefined) {
    const value = body.agentMaxIterations
    if (value !== null) {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000) {
        return invalid("agentMaxIterations должен быть целым числом 1–1000 или null")
      }
    }
    writeAgentMaxIterations(value)
    changed.push("agentMaxIterations")
    applied++
  }

  if (body.logging !== undefined) {
    const logging = body.logging as { enabled?: unknown; level?: unknown } | null
    if (!logging || typeof logging !== "object" || typeof logging.enabled !== "boolean" || !["debug", "info", "warn", "error"].includes(String(logging.level))) return invalid("logging: требуются enabled (boolean) и level (debug, info, warn, error)")
    writeLoggingSettings(logging as { enabled: boolean; level: "debug" | "info" | "warn" | "error" })
    changed.push("logging")
    applied++
  }

  // Toggle short server aliases in tool names (fs__, cdt__, …)
  if (body.serverAliases !== undefined) {
    if (typeof body.serverAliases !== "boolean") return invalid("serverAliases должен быть boolean")
    writeServerAliases(body.serverAliases)
    changed.push("serverAliases")
    applied++
  }

  // Cascade-search settings: semantic toggle, L1 threshold, hybrid weights, synonyms
  if (body.search !== undefined) {
    if (body.search === null || typeof body.search !== "object" || Array.isArray(body.search)) {
      return invalid("search должен быть объектом настроек поиска")
    }
    writeSearchSettings(body.search as Parameters<typeof writeSearchSettings>[0])
    changed.push("search")
    applied++
  }

  // Гейт по ОЗУ для пула задач делегирования: вкл/выкл, резерв, оценка задачи.
  // Диапазоны и округление — в resolveMemoryGuardSettings; здесь проверяем только
  // ФОРМУ, чтобы `{"memoryGuard": 42}` не ушло в мерж и не затёрло настройки.
  if (body.memoryGuard !== undefined) {
    if (body.memoryGuard === null || typeof body.memoryGuard !== "object" || Array.isArray(body.memoryGuard)) {
      return invalid("memoryGuard должен быть объектом настроек гейта по ОЗУ")
    }
    writeMemoryGuardSettings(body.memoryGuard as Parameters<typeof writeMemoryGuardSettings>[0])
    changed.push("memoryGuard")
    applied++
  }

  // ТЗ «Гибридный кодовый индекс»: секция codeIndex (главная галочка, порог
  // авто-оглавления, ленивые внешние MCP, макс. размер файла). Диапазоны и
  // клампинг — в resolveCodeIndexSettings; здесь проверяем только ФОРМУ.
  if (body.codeIndex !== undefined) {
    if (body.codeIndex === null || typeof body.codeIndex !== "object" || Array.isArray(body.codeIndex)) {
      return invalid("codeIndex должен быть объектом настроек кодового индекса")
    }
    const codeIndex = body.codeIndex as Record<string, unknown>
    for (const flag of ["enabled", "hybridLazyExternalMcp"] as const) {
      if (codeIndex[flag] !== undefined && typeof codeIndex[flag] !== "boolean") {
        return invalid(`codeIndex.${flag} должен быть boolean`)
      }
    }
    for (const numeric of ["skeletonReadThresholdLines", "maxFileBytes"] as const) {
      if (codeIndex[numeric] !== undefined && (typeof codeIndex[numeric] !== "number" || !Number.isFinite(codeIndex[numeric] as number))) {
        return invalid(`codeIndex.${numeric} должен быть числом`)
      }
    }
    writeCodeIndexSettings(body.codeIndex as Parameters<typeof writeCodeIndexSettings>[0])
    changed.push("codeIndex")
    applied++
  }

  // ТЗ бенча §10 шаг 5: галочки бенча. Только boolean — мусор не мержим.
  if (body.bench !== undefined) {
    if (body.bench === null || typeof body.bench !== "object" || Array.isArray(body.bench)) {
      return invalid("bench должен быть объектом настроек бенча")
    }
    const bench = body.bench as { benchAutoResume?: unknown }
    const patch: { benchAutoResume?: boolean } = {}
    if (bench.benchAutoResume !== undefined) {
      if (typeof bench.benchAutoResume !== "boolean") return invalid("bench.benchAutoResume должен быть boolean")
      patch.benchAutoResume = bench.benchAutoResume
    }
    config = writeBenchSettings(patch)
    applied++
  }

  // Toggle Bearer-token auth on the hub endpoint
  if (body.auth !== undefined) {
    if (typeof body.auth?.enabled !== "boolean") return invalid("auth.enabled должен быть boolean")
    config = writeAuth(body.auth.enabled, body.auth.regenerateToken === true)
    changed.push("auth")
    applied++
  }

  // Плейсхолдеры, чьи значения изменились: серверы с ними перезапускаем ОДИН раз в
  // конце. Браузерные серверы зависят и от директорий, и от сайтов сразу, поэтому
  // перезапуск внутри каждой ветки поднимал бы браузер дважды за один запрос.
  const stalePlaceholders = new Set<string>()

  // Галочка «применять список»: снятая разрешает любые http(s)-адреса.
  // Обрабатывается ДО списка сайтов, чтобы перезапуск браузеров ниже подхватил
  // уже сохранённое значение галочки, а не прежнее.
  if (body.originsEnforced !== undefined) {
    if (typeof body.originsEnforced !== "boolean") {
      return invalid("originsEnforced должен быть true или false")
    }
    config = writeOriginsEnforced(body.originsEnforced)
    changed.push("originsEnforced")
    // Сетевой фильтр браузеров задаётся флагами командной строки и читается только
    // при запуске, поэтому одной записи галочки им недостаточно.
    stalePlaceholders.add("{{ALLOWED_URL_PATTERNS_ARGS}}")
    stalePlaceholders.add("{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}")
    applied++
  }

  // Разрешённые сайты (origin'ы) для браузерных/сетевых тулов.
  if (body.allowedOrigins !== undefined) {
    if (
      !Array.isArray(body.allowedOrigins) ||
      !body.allowedOrigins.every((o) => typeof o === "string" && o.trim().length > 0)
    ) {
      return invalid("allowedOrigins должен быть массивом непустых строк (origin'ов)")
    }
    const origins = (body.allowedOrigins as string[]).map((o) => o.trim())
    config = writeAllowedOrigins(origins)
    changed.push("allowedOrigins")
    // Браузеры получают список сайтов сетевым флагом в командной строке и читают его
    // только при запуске, поэтому одной записи списка им недостаточно.
    stalePlaceholders.add("{{ALLOWED_URL_PATTERNS_ARGS}}")
    stalePlaceholders.add("{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}")
    applied++
  }

  // Галочка «применять список директорий»: снятая открывает все диски файловым
  // инструментам и любой file:// браузерам. Как и у сайтов, обрабатывается ДО самого
  // списка, чтобы перезапуск браузеров ниже подхватил уже сохранённое значение.
  if (body.dirsEnforced !== undefined) {
    if (typeof body.dirsEnforced !== "boolean") {
      return invalid("dirsEnforced должен быть true или false")
    }
    config = writeDirsEnforced(body.dirsEnforced)
    changed.push("dirsEnforced")
    // file://-паттерны сетевого фильтра браузер читает только при запуске процесса,
    // поэтому одной записи галочки ему недостаточно.
    stalePlaceholders.add("{{ALLOWED_URL_PATTERNS_ARGS}}")
    // У playwright доступ к диску задаётся флагом --allow-unrestricted-file-access
    // в этом же плейсхолдере, поэтому его тоже нужно пересобрать с перезапуском.
    stalePlaceholders.add("{{PLAYWRIGHT_ALLOWED_ORIGINS_ARGS}}")
    applied++
  }

  // Галочка «Доступ к консоли». Ничего перезапускать не нужно: run_command живёт в
  // процессе хаба, а не в дочернем MCP-сервере, поэтому флаг действует сразу.
  if (body.bashEnabled !== undefined) {
    if (typeof body.bashEnabled !== "boolean") {
      return invalid("bashEnabled должен быть true или false")
    }
    config = writeBashEnabled(body.bashEnabled)
    changed.push("bashEnabled")
    applied++
  }

  // ТЗ-5 (S5-hard): галочка «Файрвол прямых чтений оркестратора». Без
  // перезапусков: проверка живёт в цикле хода агента и читает настройки на
  // старте каждого хода; состав tools/list не меняется.
  if (body.routerReadFirewall !== undefined) {
    if (typeof body.routerReadFirewall !== "boolean") {
      return invalid("routerReadFirewall должен быть true или false")
    }
    config = writeRouterReadFirewall(body.routerReadFirewall)
    applied++
  }

  // ТЗ-5 (c12): пороги бюджета ПРЯМОГО взаимодействия оркестратора (чтения +
  // консоль). Также без перезапусков: цикл хода читает настройки на старте;
  // незаполненное поле берётся из текущего конфига (PATCH одного поля не
  // сбрасывает второе).
  if (body.routerDirectBudgetTokens !== undefined || body.routerDirectBudgetCalls !== undefined) {
    const current = config ?? readHubConfig()
    const tokens = typeof body.routerDirectBudgetTokens === "number"
      ? Math.floor(body.routerDirectBudgetTokens)
      : current.routerDirectBudgetTokens ?? ROUTER_DIRECT_BUDGET_TOKENS
    const calls = typeof body.routerDirectBudgetCalls === "number"
      ? Math.floor(body.routerDirectBudgetCalls)
      : current.routerDirectBudgetCalls ?? ROUTER_DIRECT_BUDGET_CALLS
    config = writeRouterDirectBudget(tokens, calls)
    applied++
  }

  // ТЗ-5 (c12): итерация марафонского напоминания о достаточности (0 = выкл).
  // Читается циклом хода живьём каждую итерацию — действует и на идущий ход.
  if (body.marathonHintIterations !== undefined) {
    config = writeMarathonHintIterations(Math.floor(body.marathonHintIterations))
    applied++
  }

  // ТЗ-5 (c13, новации 2/3): тумблеры микро-проверки синтаксиса после правки
  // и целевого кредита чтения изменённого файла. Оба читаются циклом хода
  // в момент применения — без перезапусков.
  if (body.postPatchCheck !== undefined || body.patchReadCredit !== undefined) {
    const current = config ?? readHubConfig()
    const postPatchCheck = typeof body.postPatchCheck === "boolean" ? body.postPatchCheck : (current.postPatchCheck ?? true) !== false
    const patchReadCredit = typeof body.patchReadCredit === "boolean" ? body.patchReadCredit : (current.patchReadCredit ?? true) !== false
    config = writePostPatchToggles(postPatchCheck, patchReadCredit)
    applied++
  }

  // Каталоги применяем последними: перезапуск серверов, читающих {{ALLOWED_DIR...}},
  // должен подхватить уже сохранённые настройки выше.
  if (body.allowedDirectories !== undefined) {
    if (
      !Array.isArray(body.allowedDirectories) ||
      !body.allowedDirectories.every((d) => typeof d === "string" && /^([a-zA-Z]:[\\/]|\/)/.test(d))
    ) {
      return invalid("allowedDirectories должен быть массивом абсолютных путей")
    }
    config = writeAllowedDirectories(body.allowedDirectories)
    changed.push("allowedDirectories")
    stalePlaceholders.add("{{ALLOWED_DIR")
    // file://-паттерны сетевого фильтра строятся из директорий — тоже устарели.
    stalePlaceholders.add("{{ALLOWED_URL_PATTERNS_ARGS}}")
    applied++
  }

  // Реакции хаба — до перезапуска серверов: тот подхватит уже применённые настройки.
  if (changed.length > 0) await manager.applySettingsChange(changed, before)

  if (stalePlaceholders.size > 0) {
    restartedServers = await manager.restartServersUsingPlaceholders(
      [...stalePlaceholders],
      "изменены разрешённые директории или сайты",
    )
  }

  // Пустое тело или незнакомые поля: раньше сюда попадала проверка allowedDirectories
  // и запрос падал с сообщением про пути, что вводило в заблуждение.
  if (applied === 0) {
    return invalid("Тело запроса не содержит ни одного известного поля настроек")
  }

  if (config) {
    return NextResponse.json(restartedServers ? { ...config, restartedServers } : config)
  }
  return NextResponse.json(manager.getSnapshot())
}
