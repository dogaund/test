/**
 * Конфигурируемая классификация инструментов (ТЗ п.8).
 *
 * Раньше списки OBSERVATION_TOOLS / CONSOLE_TOOLS / SCREENSHOT_TOOLS были
 * захардкожены в трёх модулях, поэтому dedup/diff/фильтр-шума/скриншот-дифф
 * работали ТОЛЬКО с chrome-devtools и playwright. Любой новый браузерный MCP
 * (или переименованный инструмент) требовал правки кода.
 *
 * Теперь классы задаются паттернами в mcp-servers.json:
 *
 *   "observationTools": {
 *     "dedup":      ["*__take_snapshot", "*__*_network_requests"],
 *     "console":    ["*__*console*"],
 *     "screenshot": ["*__*screenshot*"]
 *   }
 *
 * Каждый паттерн матчится против полного ключа "<server>__<tool>". Поддерживается
 * один метасимвол `*` (любая последовательность, включая пустую). Всё остальное
 * трактуется буквально, поэтому паттерны безопасны для имён с точками/дефисами.
 *
 * Пустой/отсутствующий раздел => берутся ЗНАЧЕНИЯ ПО УМОЛЧАНИЮ (текущее
 * поведение), поэтому фича полностью обратно совместима.
 */

import { DEFAULT_OBSERVATION_PATTERNS, type ObservationToolPatterns } from "./defaults/tool-classes"

/** Паттерны и дефолты — в слое defaults/ (ARCH7 §2.5); реэкспорт для прежних потребителей. */
export { DEFAULT_LIST_TOOLS, DEFAULT_NETWORK_TOOLS, DEFAULT_OBSERVATION_PATTERNS, type ObservationToolPatterns } from "./defaults/tool-classes"

/** Экранирует спецсимволы regex, КРОМЕ `*`, который становится `.*`. */
function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === "*" ? "\u0000" : `\\${ch}`))
  const body = escaped.replace(/\u0000/g, ".*")
  return new RegExp(`^${body}$`)
}

/**
 * Компилирует список паттернов в матчер. Невалидные/пустые записи отбрасываются.
 * Если список пуст, возвращается матчер, который НИКОГДА не совпадает — вызов
 * решает, подставлять ли дефолты вместо пустого раздела.
 */
function compileMatchers(patterns: string[] | undefined): RegExp[] {
  if (!Array.isArray(patterns)) return []
  const out: RegExp[] = []
  for (const p of patterns) {
    if (typeof p !== "string") continue
    const trimmed = p.trim()
    if (!trimmed) continue
    try {
      out.push(patternToRegExp(trimmed))
    } catch {
      // некорректный паттерн — молча пропускаем, не роняя классификатор
    }
  }
  return out
}

/**
 * Классификатор инструментов, построенный из паттернов конфига поверх дефолтов.
 * Раздел, ЯВНО заданный в конфиге (непустой массив), полностью заменяет дефолт
 * для этого класса; отсутствующий/пустой раздел оставляет дефолтные паттерны.
 */
export class ToolClassifier {
  private dedup: RegExp[]
  private console: RegExp[]
  private screenshot: RegExp[]
  private list: RegExp[]
  private network: RegExp[]

  constructor(patterns?: ObservationToolPatterns | null) {
    const pick = (custom: string[] | undefined, fallback: string[]): RegExp[] => {
      const compiled = compileMatchers(custom)
      return compiled.length > 0 ? compiled : compileMatchers(fallback)
    }
    this.dedup = pick(patterns?.dedup, DEFAULT_OBSERVATION_PATTERNS.dedup)
    this.console = pick(patterns?.console, DEFAULT_OBSERVATION_PATTERNS.console)
    this.screenshot = pick(patterns?.screenshot, DEFAULT_OBSERVATION_PATTERNS.screenshot)
    this.list = pick(patterns?.list, DEFAULT_OBSERVATION_PATTERNS.list)
    this.network = pick(patterns?.network, DEFAULT_OBSERVATION_PATTERNS.network)
  }

  private static matches(matchers: RegExp[], key: string): boolean {
    return matchers.some((re) => re.test(key))
  }

  /** Дедуп + diff повторных текстовых наблюдений. */
  isObservation(server: string, tool: string): boolean {
    return ToolClassifier.matches(this.dedup, `${server}__${tool}`)
  }

  /** Фильтр info/log/debug-шума консоли. */
  isConsole(server: string, tool: string): boolean {
    return ToolClassifier.matches(this.console, `${server}__${tool}`)
  }

  /** Diff/даунскейл скриншотов. */
  isScreenshot(server: string, tool: string): boolean {
    return ToolClassifier.matches(this.screenshot, `${server}__${tool}`)
  }

  /** Агрессивное схлопывание списков (схема + первые N + read_more). */
  isList(server: string, tool: string): boolean {
    return ToolClassifier.matches(this.list, `${server}__${tool}`)
  }

  /** Сетевые логи — применим since-фильтр (только новые записи). */
  isNetwork(server: string, tool: string): boolean {
    return ToolClassifier.matches(this.network, `${server}__${tool}`)
  }
}

/**
 * Валидирует и нормализует произвольный ввод конфига в ObservationToolPatterns.
 * Возвращает только строковые непустые паттерны; полностью отсутствующие
 * разделы опускаются (=> дефолты на этапе классификатора).
 */
export function resolveObservationPatterns(
  input: unknown,
): ObservationToolPatterns | undefined {
  if (!input || typeof input !== "object") return undefined
  const src = input as Record<string, unknown>
  const clean = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined
    const arr = v.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    return arr.length > 0 ? arr : undefined
  }
  const result: ObservationToolPatterns = {}
  const dedup = clean(src.dedup)
  const console = clean(src.console)
  const screenshot = clean(src.screenshot)
  const list = clean(src.list)
  const network = clean(src.network)
  if (dedup) result.dedup = dedup
  if (console) result.console = console
  if (screenshot) result.screenshot = screenshot
  if (list) result.list = list
  if (network) result.network = network
  return Object.keys(result).length > 0 ? result : undefined
}
