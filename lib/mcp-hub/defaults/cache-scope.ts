/**
 * ARCH7 §3.3 (этап 7.6b): области кэша префикса (prompt_cache_key и привязка
 * конфигурации рассуждений к сессии). Чат — chatId; воркер — задача с этим
 * префиксом (ключи не пересекаются с чатами). Слой defaults: без импортов.
 */
const WORKER_CACHE_SCOPE_PREFIX = "worker:"

/** Ключ кэша задачи воркера (taskId, иначе id сессии) или undefined. */
export function workerCacheScope(taskId: string | undefined, sessionId: string | undefined): string | undefined {
  const id = taskId ?? sessionId
  return id ? `${WORKER_CACHE_SCOPE_PREFIX}${id}` : undefined
}

/** Ключ принадлежит воркеру (у него нет «конфигурации чата», которую нельзя менять). */
export function isWorkerCacheScope(key: string | undefined): boolean {
  return !!key && key.startsWith(WORKER_CACHE_SCOPE_PREFIX)
}
