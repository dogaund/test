/**
 * ARCH7 §2.5 (этап 7.5): реакции хаба на изменение настроек — вместо
 * удалённых сеттеров-зеркал (setBashEnabled, setSchemaMode, setLazyStart, …).
 *
 * Запись настроек делает вызывающий (маршрут PATCH /api/config, синхронизация
 * каталогов проекта) функциями config.ts; хаб значения не копирует — читает их
 * из снимка порта на каждый вызов. Здесь остаются только побочные действия,
 * которые раньше сопровождали сеттер: строка журнала, сброс производных кэшей
 * (индекс поиска, компактные схемы, ревизия tools/list), roots/list_changed,
 * подъём серверов при выключении ленивого старта, выгрузка семантической
 * модели. `before` — снимок ДО записи (нужен для переходов «было → стало»).
 */
import { BASH_TOOL_NAME } from "./bash-tool"
import { closeCodeIndexes } from "./code-index/service"
import type { HubCore } from "./hub-core"
import type { HubSettingsSnapshot } from "./settings-port"

/** Настройки, у которых есть реакция хаба (поле тела PATCH /api/config). */
// S13: массив используется только через typeof ниже, чтобы получить HubSettingKey —
// значение-литерал необходимо TS для этого, предупреждение no-unused-vars ложное.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const HUB_SETTING_KEYS = [
  "descriptionMode", "schemaMode", "toolExposureMode", "maxResultChars", "cleanResults", "lazyStart",
  "idleShutdownMinutes", "listMaxRows", "logSinceAuto", "toolListShortenUnchanged", "delegateExternalEnabled",
  "noiseFilter", "dedupResults", "experiments", "screenshotDiff", "screenshotMaxWidth", "screenshotJpegQuality",
  "agentMaxIterations", "logging", "serverAliases", "search", "memoryGuard", "codeIndex", "auth",
  "originsEnforced", "allowedOrigins", "dirsEnforced", "bashEnabled", "allowedDirectories",
] as const
export type HubSettingKey = (typeof HUB_SETTING_KEYS)[number]

type Reaction = (core: HubCore, after: HubSettingsSnapshot, before: HubSettingsSnapshot) => void | Promise<void>

const info = (core: HubCore, message: string) => core.logger.info(null, message)

const REACTIONS: Record<HubSettingKey, Reaction> = {
  descriptionMode: (core, s) => {
    // Эффективные описания — источник индекса поиска (лексики и семантики)
    core.directory.refreshSearchIndex()
    info(core, `Режим описаний: ${s.descriptionMode === "compact" ? "компактный (экономия токенов)" : "полный"}`)
  },
  schemaMode: (core, s) => {
    // Кэш хранит результат для конкретного режима — при любой смене режима сбрасываем.
    core.directory.resetSchemaCaches()
    core.directory.invalidateToolsRevision()
    const label = s.schemaMode === "compact" ? "компактный (экономия токенов)" : s.schemaMode === "minimal" ? "минимальный (только required)" : "полный"
    info(core, `Режим схем инструментов: ${label}`)
  },
  toolExposureMode: (core, s) => {
    core.directory.invalidateToolsRevision()
    info(core, s.toolExposureMode === "hybrid"
      ? "Режим выдачи инструментов: гибридный (ядро + search_tools/call_tool — максимальная экономия токенов)"
      : "Режим выдачи инструментов: все инструменты напрямую")
  },
  maxResultChars: (core, s) => {
    const limit = s.maxResultChars
    info(core, limit && limit > 0
      ? `Лимит размера ответа инструмента: ${limit.toLocaleString("ru-RU")} символов`
      : "Лимит размера ответа инструмента снят")
  },
  cleanResults: (core, s) => {
    info(core, s.cleanResults
      ? "Чистка ответов включена: ANSI-коды, повторы строк, минификация JSON"
      : "Чистка ответов выключена: результаты передаются как есть")
  },
  lazyStart: async (core, s) => {
    // Включение ленивого старта не должно тут же погасить уже поднятые серверы:
    // отсчёт простоя для idle-shutdown стартует с этого момента.
    if (s.lazyStart) core.health.touchConnected()
    info(core, s.lazyStart
      ? "Ленивый старт включён: серверы подключаются при первом вызове их инструмента"
      : "Ленивый старт выключен: все включённые серверы подключаются сразу")
    if (!s.lazyStart) {
      const idle = [...core.servers.entries()].filter(([, m]) => m.state.status === "disconnected")
      for (const [name, m] of idle) {
        core.lifecycle.cachedToolServers.delete(name)
        core.health.resetBreaker(m)
      }
      await core.lifecycle.runBounded(idle.map(([name]) => name), (name) => core.lifecycle.connectServer(name))
    }
  },
  idleShutdownMinutes: (core, s) => {
    // Сброс времени активности: у уже подключённых серверов отсчёт простоя
    // начинается с момента изменения настройки, а не «задним числом».
    core.health.touchConnected()
    info(core, s.idleShutdownMs === null
      ? "Idle-shutdown выключен: ленивые серверы не гасятся по простою"
      : `Idle-shutdown включён: ленивые серверы гасятся после ${Math.round(s.idleShutdownMs / 60_000)} мин простоя`)
  },
  listMaxRows: (core, s) => {
    info(core, s.listMaxRows && s.listMaxRows > 0
      ? `Схлопывание списков: показывать схему + первые ${s.listMaxRows} элементов`
      : "Схлопывание списков выключено")
  },
  logSinceAuto: (core, s) => {
    if (!s.logSinceAuto) core.lastToolCallAt.clear()
    info(core, s.logSinceAuto
      ? "Авто-since-фильтр логов включён: при повторном вызове отдаются только новые записи"
      : "Авто-since-фильтр логов выключен: логи отдаются целиком")
  },
  toolListShortenUnchanged: (core, s) => {
    info(core, s.toolListShortenUnchanged
      ? "Экономия tools/list включена: при неизменной ревизии описания не переотправляются"
      : "Экономия tools/list выключена: описания отправляются всегда")
  },
  delegateExternalEnabled: (core, s) => {
    // Состав внешнего tools/list меняется → сбрасываем кэш ревизии.
    core.directory.invalidateToolsRevision()
    info(core, s.delegateExternalEnabled
      ? "LLM-воркеры разрешены для внешних подключений: hub__delegate/hub__task_status публикуются в /api/mcp"
      : "LLM-воркеры отключены для внешних подключений: hub__delegate/hub__task_status скрыты из /api/mcp (внутренний путь сохранён)")
  },
  noiseFilter: (core, s) => {
    info(core, s.noiseFilter
      ? "Фильтр шума логов включён: HMR, favicon 404 и прочий известный шум скрывается"
      : "Фильтр шума логов выключен: логи отдаются без фильтрации")
  },
  dedupResults: (core, s) => {
    info(core, s.dedupResults
      ? "Dedup/diff наблюдений включён: повтор → маркер, изменение → diff"
      : "Dedup/diff наблюдений выключен: результаты отдаются целиком")
  },
  experiments: (core, s) => {
    const names = s.config.experiments ?? []
    info(core, names.length > 0
      ? `Методики ТЗ(13) включены: ${names.join(", ")} — применяются к следующим вызовам инструментов`
      : "Методики ТЗ(13) выключены")
  },
  screenshotDiff: (core, s) => {
    core.shaping.syncScreenshotOptions(s)
    info(core, s.screenshotDiff
      ? "Diff скриншотов включён: повторный кадр → маркер или crop-фрагмент"
      : "Diff скриншотов выключен: каждый скриншот отдаётся полностью")
  },
  screenshotMaxWidth: (core, s) => {
    core.shaping.syncScreenshotOptions(s)
    info(core, s.screenshotMaxWidth
      ? `Даунскейл скриншотов: полный кадр уменьшается до ${s.screenshotMaxWidth}px по ширине`
      : "Даунскейл скриншотов выключен: кадры отдаются в исходном разрешении")
  },
  screenshotJpegQuality: (core, s) => {
    core.shaping.syncScreenshotOptions(s)
    info(core, `Качество jpeg скриншотов: q${s.screenshotJpegQuality}`)
  },
  agentMaxIterations: (core, s) => {
    // Действует со следующего хода: идущий ход прочитал лимит при старте.
    info(core, `Предел итераций Coding Agent: ${s.agentMaxIterations} за ход${s.config.agentMaxIterations == null ? " (заводской дефолт)" : ""}`)
  },
  logging: (core, s) => {
    core.logger.configure(s.logging)
  },
  serverAliases: (core, s) => {
    // Меняются prefixedName тулов — индекс поиска должен совпадать с выдачей
    core.directory.refreshSearchIndex()
    info(core, s.serverAliases
      ? "Короткие алиасы серверов включены (fs__, cdt__, …) — короче каждое упоминание инструмента"
      : "Короткие алиасы серверов выключены: используются полные имена")
  },
  search: (core, s, before) => {
    core.directory.searchSettingsChanged(before.search.semanticEnabled, s)
  },
  memoryGuard: (core, s) => {
    // Хост читает гейт из снимка на каждую задачу — новое значение действует со следующей.
    const g = s.memoryGuard
    info(core, `Гейт по ОЗУ: ${g.enabled ? "включён" : "выключен"}, резерв ${g.reserveMb} МБ, оценка незамеренной задачи ${g.taskEstimateMb} МБ`)
  },
  codeIndex: (core, s, before) => {
    // Выключение главной галочки убирает инструменты code_* из tools/list немедленно
    // (сброс ревизии — клиенты получают listChanged), включение возвращает их.
    const next = s.codeIndex
    if (next.enabled !== before.codeIndex.enabled) {
      core.directory.invalidateToolsRevision()
      info(core, `Гибридный кодовый индекс ${next.enabled ? "включён: инструменты code_* вернулись в tools/list" : "выключен: инструменты code_* убраны из tools/list"}`)
    } else {
      info(core, `Настройки кодового индекса обновлены: порог авто-оглавления ${next.skeletonReadThresholdLines} строк, ленивые внешние MCP ${next.hybridLazyExternalMcp ? "вкл" : "выкл"}, макс. файл ${(next.maxFileBytes / 1024).toFixed(0)} КБ`)
    }
    if (!next.enabled) void closeCodeIndexes().catch(() => {})
  },
  auth: (core, s) => {
    info(core, s.auth.enabled ? "Авторизация на эндпоинте хаба включена" : "Авторизация на эндпоинте хаба выключена")
  },
  originsEnforced: (core, s) => {
    // Браузерные серверы получают фильтр флагом при запуске: вызывающий перезапускает
    // их через restartServersUsingPlaceholders.
    info(core, s.originsEnforced
      ? "Список разрешённых сайтов применяется"
      : "Список разрешённых сайтов ОТКЛЮЧЁН: разрешены любые http(s)-адреса")
  },
  allowedOrigins: (core, s) => {
    info(core, `Обновлён список разрешённых сайтов: ${s.allowedOrigins.join(", ") || "(пусто)"}`)
  },
  dirsEnforced: (core, s) => {
    info(core, s.dirsEnforced
      ? "Список разрешённых директорий применяется"
      : "Список разрешённых директорий ОТКЛЮЧЁН: доступны все диски и любые file://-адреса")
  },
  bashEnabled: (core, s) => {
    // Консоль исполняется в процессе хаба: перезапуск серверов не нужен, состав
    // tools/list входит в ревизию (ключ ревизии — настройки выдачи из снимка).
    info(core, s.bashEnabled
      ? `Доступ к консоли ВКЛЮЧЁН: инструмент ${BASH_TOOL_NAME} доступен модели`
      : `Доступ к консоли выключен: ${BASH_TOOL_NAME} скрыт и вызов отклоняется`)
  },
  allowedDirectories: (core, s) => {
    info(core, `Обновлён список разрешённых директорий: ${s.allowedDirectories.join(", ") || "(пусто)"}`)
    // Серверы с поддержкой roots (server-filesystem) запросят roots/list заново.
    core.lifecycle.notifyRootsChanged()
  },
}

/**
 * Применяет реакции на изменённые настройки в порядке `keys` (каждая — как
 * прежний сеттер, но без записи и без копии значения).
 */
export async function applySettingsChange(core: HubCore, keys: readonly HubSettingKey[], before: HubSettingsSnapshot): Promise<void> {
  const after = core.settings()
  for (const key of keys) await REACTIONS[key](core, after, before)
}
