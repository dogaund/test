/**
 * ARCH7 §2.5 (этап 7.0): значения по умолчанию классов инструментов (ТЗ п.8) —
 * слой `defaults/`, без импортов.
 *
 * Раньше tool-classes.ts собирал дефолты из result-cache / result-cleanup /
 * image-diff, и config.ts через него тянул jpeg-js, pngjs и agent/image-dims.
 * Теперь списки живут здесь; модули-потребители берут их отсюда.
 */

/**
 * Дефолтные инструменты, для которых включён дедуп + diff (ключ "<server>__<tool>").
 * Это ЗНАЧЕНИЯ ПО УМОЛЧАНИЮ: их можно переопределить паттернами в
 * mcp-servers.json (ТЗ п.8) — см. ToolClassifier в tool-classes.ts.
 */
const DEFAULT_OBSERVATION_TOOLS = [
  "chrome-devtools__take_snapshot",
  "chrome-devtools__list_console_messages",
  "chrome-devtools__list_network_requests",
  "playwright__browser_snapshot",
  "playwright__browser_console_messages",
  "playwright__browser_network_requests",
]

/**
 * Дефолтные инструменты чтения консоли браузера (ключ "<server>__<tool>") — для
 * них включён фильтр шума. Переопределяются паттернами в mcp-servers.json
 * (ТЗ п.8) — см. ToolClassifier в tool-classes.ts.
 */
export const DEFAULT_CONSOLE_TOOLS = [
  "chrome-devtools__list_console_messages",
  "playwright__browser_console_messages",
]

/**
 * Дефолтные инструменты-скриншоты (ключ "<server>__<tool>"). Переопределяются
 * паттернами в mcp-servers.json (ТЗ п.8) — см. ToolClassifier в tool-classes.ts.
 */
export const DEFAULT_SCREENSHOT_TOOLS = ["chrome-devtools__take_screenshot", "playwright__browser_take_screenshot"]

/** Инструменты-списки по умолчанию — для них включено агрессивное схлопывание (схема + N строк). */
export const DEFAULT_LIST_TOOLS = ["*__list_*", "*__*_list", "*__list", "*__ls"]
/** Инструменты чтения сетевых запросов по умолчанию — для них включён since-фильтр логов. */
export const DEFAULT_NETWORK_TOOLS = ["*__*network*"]

/** Паттерны классов инструментов (частичный override дефолтов). */
export interface ObservationToolPatterns {
  /** Дедуп + diff повторных текстовых наблюдений (a11y-снапшоты, списки сети). */
  dedup?: string[]
  /** Инструменты чтения консоли — для них включён фильтр info/log/debug-шума + since-фильтр. */
  console?: string[]
  /** Инструменты-скриншоты — для них включён diff/даунскейл изображений. */
  screenshot?: string[]
  /** Инструменты-списки — для них включено агрессивное схлопывание (схема + первые N + read_more). */
  list?: string[]
  /** Инструменты сетевых логов — для них включён since-фильтр (только новые записи). */
  network?: string[]
}

export const DEFAULT_OBSERVATION_PATTERNS: Required<ObservationToolPatterns> = {
  dedup: [...DEFAULT_OBSERVATION_TOOLS],
  console: [...DEFAULT_CONSOLE_TOOLS],
  screenshot: [...DEFAULT_SCREENSHOT_TOOLS],
  list: [...DEFAULT_LIST_TOOLS],
  network: [...DEFAULT_NETWORK_TOOLS],
}
