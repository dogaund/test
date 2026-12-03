/** Общие форматтеры UI агента (панель задач, индикаторы сайдбара). */

/** Короткий формат длительности: до минуты — «12 с», дальше — «3 мин 21 с». */
export function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} с`
  return `${Math.floor(sec / 60)} мин ${sec % 60} с`
}
