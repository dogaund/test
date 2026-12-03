import type { AccountQuotaWindow } from "./chatgpt-rate-limits"
export function quotaWindowLabel(window: AccountQuotaWindow) {
  const minutes = window.windowDurationMins
  if (minutes === 300) return "5 ч"
  if (minutes === 10080) return "Неделя"
  if (minutes === null) return "Лимит"
  if (minutes % 1440 === 0) return `${minutes / 1440} дн.`
  if (minutes % 60 === 0) return `${minutes / 60} ч`
  return `${Math.round(minutes)} мин`
}
export function quotaResetLabel(resetsAt: number | null, now: number) {
  if (resetsAt === null) return "сброс неизвестен"
  const seconds = Math.ceil(resetsAt - now / 1000)
  if (seconds <= 0) return "ждём обновления"
  const minutes = Math.ceil(seconds / 60)
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} д ${Math.floor(minutes % 1440 / 60)} ч`
  if (minutes >= 60) return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`
  return `${minutes} мин`
}
