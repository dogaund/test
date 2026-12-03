/**
 * Живой замер памяти stdio-сервера (ТЗ п.2.4): pidusage + pidtree.
 *
 * Считаем сумму по ДЕРЕВУ процессов: npx/cmd /c спавнят обёртку, и память ест
 * внук, а не ребёнок. Замер на 10-й секунде после успешного tools/list и
 * повторно на 60-й; в memoryBytes пишется максимум. Сбой (процесс умер,
 * доступ запрещён) → failCount++, лейбл unknown, повтор при следующем старте.
 */

import pidusage from "pidusage"
import pidtree from "pidtree"

import { recordMemoryFailure, recordMemorySample } from "./server-metrics"

const FIRST_SAMPLE_DELAY_MS = 10_000
const SECOND_SAMPLE_DELAY_MS = 60_000

/** Суммарный RSS/WorkingSet дерева процессов, байты. */
async function sampleTreeMemory(rootPid: number): Promise<number> {
  const pids = await pidtree(rootPid, { root: true })
  const stats = await pidusage(pids)
  let total = 0
  for (const stat of Object.values(stats)) {
    if (stat && typeof stat.memory === "number") total += stat.memory
  }
  if (total <= 0) throw new Error("процесс не вернул данных о памяти")
  return total
}

export interface MemoryProbeHandle {
  cancel(): void
}

/**
 * Планирует замеры для только что подключённого сервера. Возвращает handle для
 * отмены (сервер отключили/перезапустили — старые таймеры не должны мерить
 * чужой pid). isAlive — проверка, что соединение всё ещё то же самое.
 */
export function scheduleMemoryProbe(opts: {
  server: string
  pid: number
  startupMs: number | null
  toolCount: number
  isAlive: () => boolean
  log?: (message: string) => void
}): MemoryProbeHandle {
  const { server, pid, startupMs, toolCount, isAlive, log } = opts
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const samples: number[] = []
  let failed = false

  const takeSample = async (last: boolean) => {
    if (!isAlive() || failed) return
    try {
      const bytes = await sampleTreeMemory(pid)
      samples.push(bytes)
      // Персистим после КАЖДОГО удачного сэмпла: если сервер умрёт до 60-й
      // секунды, замер 10-й секунды уже сохранён, а не потерян.
      recordMemorySample(server, [...samples], startupMs, toolCount)
      if (last) {
        log?.(`Замер памяти завершён: ${(Math.max(...samples) / 1024 / 1024).toFixed(0)} МБ (пик по дереву процессов)`)
      }
    } catch (err) {
      failed = true
      const message = err instanceof Error ? err.message : String(err)
      recordMemoryFailure(server, message)
      log?.(`Замер памяти не удался: ${message} (повтор при следующем старте)`)
    }
  }

  const t1 = setTimeout(() => void takeSample(false), FIRST_SAMPLE_DELAY_MS)
  t1.unref?.()
  timers.push(t1)
  const t2 = setTimeout(() => void takeSample(true), SECOND_SAMPLE_DELAY_MS)
  t2.unref?.()
  timers.push(t2)

  return {
    cancel() {
      for (const t of timers) clearTimeout(t)
    },
  }
}
