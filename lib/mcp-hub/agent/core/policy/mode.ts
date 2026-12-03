/**
 * ARCH6 §4.1: режим чата — три НЕЗАВИСИМЫЕ оси.
 *
 *   context    — как обращаемся с окном (quality | economy);
 *   completion — когда заканчиваем (single | persist);
 *   access     — что разрешено делать (normal | plan).
 *
 * До миграции v42 (этап 2) режим хранится тремя полями чата
 * (`tokenEconomy`, `persistMode`, `planMode`). Этот модуль — ЕДИНСТВЕННОЕ
 * место, где эти поля читаются и записываются ядром (гард R16); всё
 * остальное получает `ModeSelection` или построенную из него политику.
 */

export type ContextMode = "quality" | "economy"
export type CompletionMode = "single" | "persist"
export type AccessMode = "normal" | "plan"

export interface ModeSelection {
  readonly context: ContextMode
  readonly completion: CompletionMode
  readonly access: AccessMode
}

/** Хранимая форма режима (поля чата до v42). */
export interface StoredModeFlags {
  planMode?: boolean
  persistMode?: boolean
  tokenEconomy?: boolean
}

/** Режим чата с необязательным переопределением осей (запрос UI «предпросмотр в режиме плана»). */
export function modeOf(chat: StoredModeFlags | null | undefined, override: Partial<ModeSelection> = {}): ModeSelection {
  return Object.freeze({
    context: override.context ?? (chat?.tokenEconomy === true ? "economy" : "quality"),
    completion: override.completion ?? (chat?.persistMode === true ? "persist" : "single"),
    access: override.access ?? (chat?.planMode === true ? "plan" : "normal"),
  })
}

/** Переопределение оси доступа из запроса UI (`planMode` тела запроса). */
export function accessOverride(plan: boolean | undefined): Partial<ModeSelection> {
  return plan === undefined ? {} : { access: plan ? "plan" : "normal" }
}

/** Обратное отображение: изменение режима → хранимые флаги (запись делает репозиторий). */
export function storedModePatch(patch: Partial<ModeSelection>): StoredModeFlags {
  const out: StoredModeFlags = {}
  if (patch.context) out.tokenEconomy = patch.context === "economy"
  if (patch.completion) out.persistMode = patch.completion === "persist"
  if (patch.access) out.planMode = patch.access === "plan"
  return out
}

/** Перенос хранимого флага контекстной оси между объектами чата (живой чат хода ← свежий с диска). */
export function syncStoredContextMode(target: StoredModeFlags, source: StoredModeFlags): void {
  target.tokenEconomy = source.tokenEconomy
}

/** Хранимый флаг экономии как есть (undefined сохраняется) — вход хеша ревизии предпросмотра. */
export function storedEconomyFlag(chat: StoredModeFlags | null | undefined): boolean | undefined {
  return chat?.tokenEconomy
}

/** Значение хранимого флага контекстной оси для записи через store (setChatTokenEconomy). */
export function storedContextFlag(mode: ModeSelection): boolean {
  return mode.context === "economy"
}

/**
 * Режим дочернего воркера (роль subagent): контекстная ось задаётся опцией
 * делегирования autoCompressHistory (false — без сжатия порогами экономии),
 * окончание — один ход, доступ — обычный (вложенный план не поддерживается).
 */
export function workerModeOf(opts: { autoCompressHistory?: boolean }): ModeSelection {
  return Object.freeze({ context: opts.autoCompressHistory === false ? "quality" : "economy", completion: "single", access: "normal" } as const)
}

/**
 * Патч хранимых флагов для переключателей запроса: поле пишется, если
 * запрошенное значение отличается от ХРАНИМОГО (включая undefined → false),
 * — ровно как прежнее сравнение before.planMode !== input.planMode.
 */
export function storedModeDelta(before: StoredModeFlags, wanted: Partial<Pick<ModeSelection, "completion" | "access">>): StoredModeFlags {
  const patch: StoredModeFlags = {}
  const target = storedModePatch(wanted)
  if (target.planMode !== undefined && before.planMode !== target.planMode) patch.planMode = target.planMode
  if (target.persistMode !== undefined && before.persistMode !== target.persistMode) patch.persistMode = target.persistMode
  return patch
}
