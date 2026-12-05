/**
 * ARCH7 (2026-12-05): манипуляционная проверка СРАБАТЫВАНИЯ методики, а не
 * только доставки её флага.
 *
 * Аудит живых прогонов (ветки ab-results-klio-*) показал класс дефектов,
 * который доставка флага не ловит: флаг в effective-config есть, а методика ни
 * разу не сработала (X2 — схемы внешних серверов ни разу не превысили порог;
 * X14 — ни одной компакции). Такой прогон — A/A по факту, вердикт по нему
 * выносить нельзя.
 *
 * Механизм: хаб испускает событие `method-activation` в момент, когда методика
 * реально сработала. Стенд (bench/hub-agent-metrics.mjs) копит их в
 * metrics.methodActivations, а scripts/arch7-live-ab.mjs объявляет эксперимент
 * недействительным (activation-missing), если у руки B активаций нет.
 * Активации script-tools / structural-grep / patch-syntax-check / hook-verify
 * стенд выводит из уже испускаемых событий (tool-end), новое событие им не нужно.
 */

/** Методики, которые хаб отмечает сам в момент срабатывания. */
export type MethodActivationName =
  | "lazy-threshold"
  | "lazy-code-index"
  | "cheap-summary"
  | "repo-map-state"

/** Событие активации для port.emit(run, ...) — один вид на все методики. */
export function methodActivationEvent(method: MethodActivationName, detail?: string): { type: "method-activation"; method: MethodActivationName; detail?: string } {
  return { type: "method-activation", method, ...(detail ? { detail } : {}) }
}
