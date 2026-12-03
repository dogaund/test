/**
 * Пользовательские пресеты (ТЗ п.1.2a): `.mcp-hub/user-presets.json`.
 *
 * Та же структура Preset, что и заводские, плюс расширение правила до точного
 * списка инструментов (tools: "all" | "recommended" | string[]). Заводские
 * read-only; свои — CRUD + «сохранить текущее состояние как пресет».
 */

import fs from "node:fs"
import path from "node:path"

import { getHubHome } from "../cache-dir"
import { PRESETS, type Preset } from "../presets"

const FILE_VERSION = 1

export interface UserPresetsFile {
  version: number
  presets: Preset[]
}

function presetsFilePath(): string {
  return path.join(getHubHome(), "user-presets.json")
}

export class UserPresetError extends Error {}

export function readUserPresets(): Preset[] {
  try {
    const raw = fs.readFileSync(presetsFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<UserPresetsFile>
    if (!parsed || !Array.isArray(parsed.presets)) return []
    return parsed.presets
  } catch {
    return []
  }
}

function persist(presets: Preset[]): void {
  fs.mkdirSync(getHubHome(), { recursive: true })
  const file: UserPresetsFile = { version: FILE_VERSION, presets }
  fs.writeFileSync(presetsFilePath(), JSON.stringify(file, null, 2) + "\n", "utf-8")
}

/** Генерирует уникальный id из имени: транслит/очистка + суффикс при коллизии. */
function generatePresetId(name: string): string {
  const translit: Record<string, string> = {
    а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i",
    к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
    х: "h", ц: "c", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  }
  const base =
    name
      .toLowerCase()
      .split("")
      .map((ch) => translit[ch] ?? ch)
      .join("")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "preset"
  const taken = new Set([...PRESETS.map((p) => p.id), ...readUserPresets().map((p) => p.id), "custom"])
  if (!taken.has(base)) return base
  let i = 2
  while (taken.has(`${base}-${i}`)) i++
  return `${base}-${i}`
}

function validatePreset(preset: Preset): void {
  if (typeof preset.name !== "string" || preset.name.trim() === "") {
    throw new UserPresetError("У пресета должно быть имя")
  }
  if (preset.descriptionMode !== "compact" && preset.descriptionMode !== "full") {
    throw new UserPresetError("descriptionMode должен быть compact или full")
  }
  const checkRule = (rule: unknown, where: string) => {
    const r = rule as { enabled?: unknown; tools?: unknown }
    if (typeof r?.enabled !== "boolean") throw new UserPresetError(`Правило ${where}: нет поля enabled`)
    const t = r.tools
    const ok = t === "all" || t === "recommended" || (Array.isArray(t) && t.every((x) => typeof x === "string"))
    if (!ok) throw new UserPresetError(`Правило ${where}: tools должен быть "all", "recommended" или массивом имён`)
  }
  checkRule(preset.defaultRule, "по умолчанию")
  for (const [name, rule] of Object.entries(preset.servers ?? {})) checkRule(rule, `для "${name}"`)
}

/** Создаёт пользовательский пресет; коллизия id с заводскими запрещена (ТЗ п.1.2a). */
export function createUserPreset(preset: Omit<Preset, "id"> & { id?: string }): Preset {
  const presets = readUserPresets()
  const id = preset.id && preset.id.trim() !== "" ? preset.id.trim() : generatePresetId(preset.name)
  if (PRESETS.some((p) => p.id === id) || id === "custom") {
    throw new UserPresetError(`Идентификатор "${id}" занят заводским пресетом`)
  }
  if (presets.some((p) => p.id === id)) {
    throw new UserPresetError(`Пресет с идентификатором "${id}" уже существует`)
  }
  const record: Preset = { ...preset, id }
  validatePreset(record)
  const stamped: Preset & { updatedAt: number } = { ...record, updatedAt: Date.now() }
  presets.push(stamped)
  persist(presets)
  return record
}

/** Обновляет свой пресет (заводские read-only). */
export function updateUserPreset(id: string, patch: Partial<Preset>): Preset {
  if (PRESETS.some((p) => p.id === id)) throw new UserPresetError("Заводской пресет нельзя изменить")
  const presets = readUserPresets()
  const idx = presets.findIndex((p) => p.id === id)
  if (idx === -1) throw new UserPresetError(`Пресет "${id}" не найден`)
  const next: Preset = { ...presets[idx], ...patch, id }
  validatePreset(next)
  const stamped: Preset & { updatedAt: number } = { ...next, updatedAt: Date.now() }
  presets[idx] = stamped
  persist(presets)
  return presets[idx]
}

/** Удаляет свой пресет. Возвращает true, если запись существовала. */
export function deleteUserPreset(id: string): boolean {
  if (PRESETS.some((p) => p.id === id)) throw new UserPresetError("Заводской пресет нельзя удалить")
  const presets = readUserPresets()
  const next = presets.filter((p) => p.id !== id)
  if (next.length === presets.length) return false
  persist(next)
  return true
}

/** Ищет пресет по id: сначала заводские, затем пользовательские (ТЗ п.1.2a). */
export function findPresetById(id: string): { preset: Preset; source: "factory" | "user" } | null {
  const factory = PRESETS.find((p) => p.id === id)
  if (factory) return { preset: factory, source: "factory" }
  const user = readUserPresets().find((p) => p.id === id)
  if (user) return { preset: user, source: "user" }
  return null
}
