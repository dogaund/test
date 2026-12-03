import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { getHubHome } from '../cache-dir'
import type { CalibrationSample } from './context-budget'
function file(key: string) { return path.join(getHubHome(), 'agent', 'calibration', createHash('sha256').update(key).digest('hex') + '.json') }
export function loadCalibration(key: string): CalibrationSample[] {
  try {
    const value = JSON.parse(fs.readFileSync(file(key), 'utf8'))
    return Array.isArray(value) ? value.filter(sample => sample && typeof sample.kind === 'string' && typeof sample.estimated === 'number' && typeof sample.actual === 'number') : []
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
const pending = new Map<string, { samples: CalibrationSample[]; timer?: ReturnType<typeof setTimeout>; writing?: Promise<void>; lastAt: number }>()
export function saveCalibration(key: string, samples: CalibrationSample[], flush = false): void {
  let entry = pending.get(key)
  if (!entry) { entry = { samples, lastAt: 0 }; pending.set(key, entry) }
  entry.samples = samples.slice(-500)
  const write = () => {
    entry!.timer = undefined
    const saved = entry!.samples, target = file(key), temporary = `${target}.${randomUUID()}.tmp`
    entry!.lastAt = Date.now()
    entry!.writing = (entry!.writing ?? Promise.resolve()).then(async () => {
      await fsp.mkdir(path.dirname(target), { recursive: true })
      try { await fsp.writeFile(temporary, JSON.stringify(saved), { mode: 0o600 }); await fsp.rename(temporary, target) }
      finally { await fsp.rm(temporary, { force: true }) }
    }).catch(error => console.warn(`[context] event=calibration-save-failed error=${String(error)}`))
  }
  if (flush) { if (entry.timer) clearTimeout(entry.timer); write() }
  else if (!entry.timer) { entry.timer = setTimeout(write, Math.max(0, 10000 - (Date.now() - entry.lastAt))); entry.timer.unref() }
}

/**
 * ТЗ V39 §4 (уборка): барьер — все отложенные и идущие записи калибровки
 * завершены. Тестовый teardown ждёт его ПЕРЕД удалением временного HOME
 * (иначе фоновая запись ловила ENOENT на удалённом каталоге). Ошибки не
 * глушатся: они по-прежнему логируются самой записью.
 */
export async function flushCalibrationWrites(): Promise<void> {
  for (const [key, entry] of pending) {
    if (entry.timer) saveCalibration(key, entry.samples, true)
  }
  await Promise.all([...pending.values()].map(entry => entry.writing ?? Promise.resolve()))
}
