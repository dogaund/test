/**
 * Persistence кэшей хаба между рестартами.
 *
 * Дедуп-снимки наблюдательных инструментов, базовые кадры скриншотов и TTL-кэш
 * идемпотентных вызовов раньше жили только в памяти и обнулялись при каждом
 * рестарте хаба (в dev — при каждом HMR-пересоздании синглтона). Здесь они
 * сериализуются на диск в .mcp-hub/cache/ (или $MCP_HUB_HOME/cache) и
 * восстанавливаются при старте, так что дедуп/diff/TTL продолжают работать
 * поверх перезапуска.
 *
 * Запись — отложенная (debounce) и атомарная (write tmp + rename), чтобы частые
 * мутации кэша не били по диску и не оставляли повреждённых файлов.
 */

import fs from "node:fs"
import path from "node:path"

import { getHubHome } from "./cache-dir"

function baseDir(): string {
  return getHubHome()
}

export function cacheDir(): string {
  return path.join(baseDir(), "cache")
}

/**
 * Каталог для выгруженных на диск бинарных артефактов (вырезанные из текста
 * base64-блобы — ТЗ п.3). Живёт рядом с кэшем, чтобы чиститься вместе с ним.
 */
export function blobsDir(): string {
  return path.join(baseDir(), "blobs")
}

/** Синхронно читает и парсит файл кэша. null — если файла нет или он повреждён. */
export function loadCacheFile<T>(name: string, maxBytes = 16 * 1024 ** 2): T | null {
  try {
    const file = path.join(cacheDir(), name)
    if (fs.statSync(file).size > maxBytes) return null
    const raw = fs.readFileSync(file, "utf-8")
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const WRITE_DEBOUNCE_MS = 1500
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const producers = new Map<string, () => unknown>()

function writeNow(name: string): void {
  const produce = producers.get(name)
  producers.delete(name)
  const timer = timers.get(name)
  if (timer) {
    clearTimeout(timer)
    timers.delete(name)
  }
  if (!produce) return
  try {
    const dir = cacheDir()
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(produce()), "utf-8")
    fs.renameSync(tmp, file)
  } catch {
    // Read-only FS / нет прав — молча работаем только из памяти.
  }
}

/**
 * Планирует отложенную запись кэша. `produce` вызывается в момент фактической
 * записи (берёт свежий снимок), поэтому серия быстрых мутаций даёт одну запись.
 */
export function saveCacheDebounced(name: string, produce: () => unknown): void {
  producers.set(name, produce)
  if (timers.has(name)) return
  const timer = setTimeout(() => writeNow(name), WRITE_DEBOUNCE_MS)
  timer.unref?.()
  timers.set(name, timer)
}

/** Немедленно сбрасывает все отложенные записи (при остановке/замене синглтона). */
export function flushCacheWrites(): void {
  for (const name of [...producers.keys()]) writeNow(name)
}
