/**
 * Доступная и общая ОЗУ для защиты от OOM и для показа в UI (Д62).
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ МОДУЛЬ, А НЕ os.freemem() НА МЕСТЕ ВЫЗОВА.
 *
 * 1) В контейнере (а хаб живёт именно в контейнере) `os.totalmem()` показывает ОЗУ
 *    ХОСТА, а не лимит cgroup. На машине с 64 ГБ и лимитом 4 ГБ пользователю
 *    показывалось бы «64 ГБ», хотя OOM-killer сработает на 4 ГБ. Поэтому на Linux
 *    сначала читаем cgroup v2 (`memory.max` + `memory.current`), а если её нет —
 *    cgroup v1, и лишь затем откатываемся к `os`.
 * 2) `os.freemem()` на Linux — это MemAvailable, то есть с учётом переиспользуемого
 *    кэша (проверено: freemem 1052 МБ против MemAvailable 1051 МБ). Это то, что нужно.
 *    Но `os.availableMemory()` появился только в Node 22 и отсутствует в 24.14 этой
 *    сборки — полагаться на него нельзя, проверено вызовом.
 *
 * Все ветки возвращают МБ и НИКОГДА не бросают: это диагностика, из-за которой
 * запуск сервера или отрисовка дашборда падать не должны.
 */
import { freemem, totalmem } from "node:os"
import { readFileSync } from "node:fs"

/**
 * Множитель к замеренному расходу памяти (Д61).
 *
 * Замер — это ПИК ПРИ ПРОСТОЕ сразу после старта, то есть нижняя граница: под
 * нагрузкой (открытая страница в браузере, индексация проекта) расход выше.
 * Требовать ровно замеренное значение — значит разрешать запуск ровно в размер,
 * которого при первой же работе не хватит.
 *
 * Живёт здесь, а не в manager.ts, потому что этой же политикой пользуется гейт
 * задач делегирования: замер задачи имеет ту же природу нижней границы. Импорт
 * менеджера в подсистему делегирования замкнул бы цикл manager ↔ delegate,
 * который специально разорван интерфейсом DelegateHost.
 */
export const MEASURED_MEM_HEADROOM = 1.5

/** Прочитать целое из файла cgroup. `null`, если файла нет или значение не число. */
function readCgroupNumber(file: string): number | null {
  try {
    const raw = readFileSync(file, "utf8").trim()
    // cgroup v2 пишет "max", когда лимит не задан — это НЕ число и не ошибка.
    if (raw === "max") return null
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

const BYTES_IN_MB = 1024 * 1024

/**
 * Лимит памяти контейнера в байтах, если он задан. Проверяем v2, затем v1.
 * Значения-«заглушки» в v1 (около 2^63, признак «без лимита») отбрасываем: иначе
 * UI показал бы бессмысленные 8 эксабайт.
 */
function cgroupLimitBytes(): number | null {
  const v2 = readCgroupNumber("/sys/fs/cgroup/memory.max")
  if (v2 !== null) return v2
  const v1 = readCgroupNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes")
  if (v1 !== null && v1 < Number.MAX_SAFE_INTEGER / 2) return v1
  return null
}

/** Сколько памяти контейнер уже использует, в байтах. */
function cgroupUsageBytes(): number | null {
  return (
    readCgroupNumber("/sys/fs/cgroup/memory.current") ??
    readCgroupNumber("/sys/fs/cgroup/memory/memory.usage_in_bytes")
  )
}

/**
 * Общий объём ОЗУ (МБ), доступный процессу: лимит cgroup, если он есть, иначе ОЗУ
 * машины.
 */
export function totalMemoryMb(): number {
  const limit = cgroupLimitBytes()
  const osTotal = totalmem()
  // Лимит больше физической памяти смысла не имеет — берём меньшее из двух.
  if (limit !== null) return Math.round(Math.min(limit, osTotal) / BYTES_IN_MB)
  return Math.round(osTotal / BYTES_IN_MB)
}

/**
 * Доступная ОЗУ (МБ) — именно та величина, при исчерпании которой процесс убьёт
 * OOM-killer.
 *
 * При наличии лимита cgroup считаем `лимит - использовано`, а не берём freemem():
 * внутри контейнера freemem() отражает свободную память ХОСТА и может показывать
 * гигабайты запаса ровно в тот момент, когда контейнер уже упёрся в свой лимит.
 * Дополнительно ограничиваем сверху freemem(): хост может быть занят сильнее, чем
 * позволяет лимит контейнера.
 */
export function availableMemoryMb(): number {
  const osFree = Math.round(freemem() / BYTES_IN_MB)
  const limit = cgroupLimitBytes()
  const usage = cgroupUsageBytes()
  if (limit !== null && usage !== null) {
    const withinLimit = Math.round((limit - usage) / BYTES_IN_MB)
    return Math.max(0, Math.min(withinLimit, osFree))
  }
  return osFree
}

/**
 * RSS самого процесса хаба (МБ) — сколько ОЗУ занял именно Node, а не система.
 *
 * Задачи делегирования живут ВНУТРИ этого процесса (HTTP к LLM плюс буферы
 * контекста), отдельного процесса на задачу нет. Поэтому «расход задачи» можно
 * наблюдать только как прирост общего RSS, и приписать его конкретной задаче
 * честно лишь тогда, когда она была единственной активной (см. TaskMemoryTracker).
 *
 * `process.memoryUsage()` кроссплатформенный (в отличие от чтения cgroup выше) и
 * работает на Windows так же, как на Linux.
 */
export function processRssMb(): number {
  try {
    return Math.round(process.memoryUsage().rss / BYTES_IN_MB)
  } catch {
    // Диагностика не имеет права ронять вызывающий код.
    return 0
  }
}
