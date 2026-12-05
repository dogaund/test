/**
 * ТЗ(13): экспериментальные методики экономии токенов.
 *
 * Методика включается двумя способами (объединяются по ИЛИ):
 *  1. флагом окружения `MCP_HUB_EXPERIMENT=<имя>` (через запятую можно
 *     несколько) — для тестов и бенчей;
 *  2. галочкой в интерфейсе («Экономия токенов» → «Методики ТЗ(13)»),
 *     которая сохраняется в пользовательские настройки settings.json
 *     (поле experiments) — для эксплуатации. Добавлено по результатам
 *     приёмки ТЗ(13): H2 (bash-filter, −41% входа на cmd1) и H4
 *     (loop-guard, защита от петель) измерены и включаются владельцем.
 *
 * Читается при каждом вызове (а не один раз при старте), чтобы тесты,
 * бенч и галочки UI переключали методики без пересоздания синглтонов хаба.
 *
 * Константы живут в defaults/experiments.ts (клиент-безопасный модуль для UI).
 *
 * X13–X16 (relevance-retrieval, cheap-summary, merge-repeat-reads,
 * truncate-expand) — методики КОНТЕКСТА ХОДА: читаются один раз в снимке
 * (experimentFlagsFromProject → ContextSpec), поэтому переопределение проекта
 * (рука B) доставляется и без runWithTurnExperiments; experimentEnabled ниже
 * знает их по общему реестру EXPERIMENT_NAMES (effective-config.experimentsAll).
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { readSettings } from "../config"
import { DEFAULT_EXPERIMENTS, EXPERIMENT_NAMES, normalizeSavedExperiments } from "../defaults/experiments"

const RAW = () => process.env.MCP_HUB_EXPERIMENT ?? ""

/**
 * S21, Д16-бис: методики ПРОЕКТА в асинхронном контексте хода. Глобальные
 * методики (lazy-threshold, patch-syntax-check, read-window-200, bash-filter,
 * agent-compact-tools) читаются каталогом и инструментами хаба вне снимка
 * хода — без этого контекста рука B живого A/B для X2/X5/X6 не доставлялась
 * (обе руки шли на настройках процесса хаба = A/A). Ход оборачивает схемы и
 * исполнение инструментов в runWithTurnExperiments (settings-snapshot.ts).
 */
export interface TurnExperimentsOverride { readonly list: readonly string[]; readonly exclusive: boolean }
const turnStore = () => {
  const g = globalThis as typeof globalThis & { __hubTurnExperiments?: AsyncLocalStorage<TurnExperimentsOverride> }
  return g.__hubTurnExperiments ??= new AsyncLocalStorage<TurnExperimentsOverride>()
}
export function runWithTurnExperiments<T>(override: TurnExperimentsOverride | undefined, fn: () => T): T {
  return override ? turnStore().run(override, fn) : fn()
}
/** ТЗ V39-08: изолированный режим среза — ТОЛЬКО список из env, без
 *  объединения по ИЛИ с settings.json и без DEFAULT_EXPERIMENTS (иначе
 *  «выключенный» срез A получал Delta-Read/Phase Checkpoint из дефолтов). */
const EXCLUSIVE = () => process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE === "1"

/** Эффективный список методик из настроек с учётом дефолта (правка 3 ревью
 *  tz13-c3): нет поля experiments — включены измеренные методики по умолчанию;
 *  явный список (даже пустой) — выбор владельца. Сбой чтения настроек не
 *  должен ломать вызов. Имя сверяется со списком известных методик: опечатка
 *  в вручную правленом settings.json не должна «включать» несуществующую. */
function effectiveSettingsExperiments(): readonly string[] {
  try {
    const settings = readSettings()
    // ARCH7 7.1: список до заморозки (без experimentsRevision) теряет
    // explore-scout/phase-checkpoint — тогда они стояли по умолчанию.
    return Array.isArray(settings.experiments) ? normalizeSavedExperiments(settings.experiments, settings.experimentsRevision) : DEFAULT_EXPERIMENTS
  } catch {
    return []
  }
}

function enabledInSettings(name: string): boolean {
  const list = effectiveSettingsExperiments()
  return (EXPERIMENT_NAMES as readonly string[]).includes(name) && list.includes(name)
}

/** Включена ли методика с этим именем (env ИЛИ настройки). */
export function experimentEnabled(name: string): boolean {
  const wanted = name.trim()
  if (!wanted) return false
  const turn = turnStore().getStore()
  if (turn) {
    if (turn.list.includes(wanted)) return true
    if (turn.exclusive) return false
  }
  for (const part of RAW().split(",")) if (part.trim() === wanted) return true
  if (EXCLUSIVE()) return false
  return enabledInSettings(wanted)
}

/** Список включённых методик — для логов и отчётов. */
export function enabledExperiments(): string[] {
  const turn = turnStore().getStore()
  if (turn?.exclusive) return turn.list.filter(n => (EXPERIMENT_NAMES as readonly string[]).includes(n))
  const names = new Set(RAW().split(",").map(s => s.trim()).filter(Boolean))
  if (EXCLUSIVE()) return [...names]
  for (const n of effectiveSettingsExperiments()) if (typeof n === "string" && (EXPERIMENT_NAMES as readonly string[]).includes(n)) names.add(n)
  return [...names]
}

export { EXPERIMENT_NAMES, DEFAULT_EXPERIMENTS } from "../defaults/experiments"
export type { ExperimentName } from "../defaults/experiments"
