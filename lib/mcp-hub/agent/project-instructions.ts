/**
 * Правка 5 ревью tz13-c3: инструкции проекта в стиле AGENTS.md (Codex/Cursor).
 * Ревью tz13-c4 (P0-2): сбор от КОРНЯ GIT-РЕПОЗИТОРИЯ, а не от корня файловой
 * системы — как у Codex (git root → cwd; глобальные файлы только из
 * $CODEX_HOME, у нас — отдельная настройка agentsGlobalFile).
 *
 * Файлы AGENTS.md (или agents.md) собираются по пути от корня репозитория
 * (ближайший предок папки проекта с .git; если .git нет — только сама папка
 * проекта) ДО папки проекта (cwd агента), склеиваются в порядке «снаружи →
 * внутрь» (более глубокий файл дополняет более внешний) и попадают в
 * СИСТЕМНОЕ сообщение — стабильный префикс, который кэшируется провайдером.
 *
 * Глобальный файл (например, персональные правила владельца хаба) — отдельная
 * настройка agentsGlobalFile в settings.json: путь к файлу, null/пусто = нет.
 *
 * Общий лимит — 32 КБ (как у Codex): более старшие (внешние) файлы обрезаются
 * первыми, ближайший к проекту сохраняется целиком. Обрезание не режет
 * многобайтовые символы UTF-8 посередине.
 *
 * Чтение кэшируется по mtime+размеру: системный промпт хода собирается один
 * раз на старте хода (и фиксируется до его конца — правка 5 ревью c4),
 * а обращения к ФС должны быть дешёвыми и в подсобных потоках.
 */

import fs from "node:fs"
import path from "node:path"

const AGENTS_FILE_NAMES = ["AGENTS.md", "agents.md"] as const
const AGENTS_MAX_TOTAL_BYTES = 32 * 1024

interface CachedFile {
  key: string
  text: string | null
}

const cache = new Map<string, CachedFile>()

/** Читает файл с кэшем по (mtimeMs, size); отсутствующий файл — null. */
function readCached(file: string): string | null {
  let stat: fs.Stats | null = null
  try {
    stat = fs.statSync(file)
    if (!stat.isFile()) return null
  } catch {
    cache.set(file, { key: "", text: null })
    return null
  }
  const key = `${stat.mtimeMs}:${stat.size}`
  const cached = cache.get(file)
  if (cached && cached.key === key) return cached.text
  let text: string | null = null
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    text = null
  }
  cache.set(file, { key, text })
  return text
}

/**
 * Ближайший предок (включая саму папку), где есть .git — корень репозитория.
 * Нет .git нигде — считаем корнем саму папку проекта: чужие AGENTS.md выше
 * папки проекта в промпт не попадают (ревью c4: файл двумя уровнями выше
 * репозитория попадал в системный промпт — лишние токены и чужие правила).
 */
function repoRoot(projectDir: string): string {
  const resolved = path.resolve(projectDir)
  let current: string = resolved
  for (;;) {
    try {
      if (fs.statSync(path.join(current, ".git")).isFile() || fs.statSync(path.join(current, ".git")).isDirectory()) return current
    } catch {
      // нет .git — поднимаемся выше
    }
    const parent = path.dirname(current)
    if (parent === current) return resolved
    current = parent
  }
}

/** Каталоги от корня репозитория до projectDir включительно, снаружи внутрь. */
function ancestorsFromRepoRoot(projectDir: string): string[] {
  const resolved = path.resolve(projectDir)
  const root = repoRoot(resolved)
  const parts: string[] = []
  let current: string | null = resolved
  while (current) {
    parts.push(current)
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return parts.reverse()
}

function findAgentsFile(directory: string): string | null {
  for (const name of AGENTS_FILE_NAMES) {
    const candidate = path.join(directory, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // нет так нет — проверяем следующее имя
    }
  }
  return null
}

/**
 * Обрезание строки до room БАЙТ без разрезания многобайтового символа UTF-8
 * (ревью c4: Buffer.subarray(0, room) мог оставить половину символа).
 */
function cutUtf8(text: string, room: number): string {
  const bytes = Buffer.from(text, "utf8")
  if (bytes.length <= room) return text
  let cut = room
  // Продолжающие байты UTF-8 (10xxxxxx) в позиции разреза означают разрезанный
  // символ — отступаем к началу последовательности.
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut--
  return bytes.subarray(0, cut).toString("utf8")
}

export interface ProjectInstructionsOptions {
  /** Путь к глобальному файлу инструкций (настройка agentsGlobalFile); null = нет. */
  globalFile?: string | null
}

/**
 * Собранные инструкции проекта или null, если AGENTS.md нигде по пути нет.
 * Возвращает текст БЕЗ заголовка-обёртки (его добавляет вызывающий).
 */
export function collectProjectInstructions(projectDir: string, options: ProjectInstructionsOptions = {}): string | null {
  if (!projectDir || typeof projectDir !== "string") return null
  const found: Array<{ file: string; dir: string; text: string }> = []
  const globalFile = typeof options.globalFile === "string" && options.globalFile.trim() !== "" ? options.globalFile.trim() : null
  if (globalFile) {
    const text = readCached(path.resolve(globalFile))
    if (text && text.trim() !== "") found.push({ file: path.resolve(globalFile), dir: path.dirname(path.resolve(globalFile)), text: text.trim() })
  }
  for (const dir of ancestorsFromRepoRoot(projectDir)) {
    const file = findAgentsFile(dir)
    if (!file) continue
    const text = readCached(file)
    if (text && text.trim() !== "") found.push({ file, dir, text: text.trim() })
  }
  if (!found.length) return null

  // Лимит: ближайшие к проекту файлы важнее — режем снаружи.
  const ordered = [...found].reverse() // от проекта к корню
  const kept: typeof found = []
  let total = 0
  for (const item of ordered) {
    const size = Buffer.byteLength(item.text)
    if (total + size <= AGENTS_MAX_TOTAL_BYTES) {
      kept.unshift(item)
      total += size
      continue
    }
    const room = AGENTS_MAX_TOTAL_BYTES - total
    if (room > 64) {
      kept.unshift({ ...item, text: cutUtf8(item.text, room) + "\n[AGENTS.md обрезан лимитом 32 КБ]" })
      total = AGENTS_MAX_TOTAL_BYTES
    }
    break
  }
  if (!kept.length) return null
  return kept.map(item => `# ${path.join(path.basename(item.dir) === "" ? item.dir : item.dir, path.basename(item.file))}\n${item.text}`).join("\n\n")
}

/** Сброс кэша чтения (для тестов). */
export function resetProjectInstructionsCache(): void {
  cache.clear()
}
