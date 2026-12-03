/**
 * Оверрайды описаний инструментов (ТЗ «Источники инструментов», п.1.2).
 *
 * Файл `.mcp-hub/tool-overrides.json` — отдельный от settings.json, потому что
 * оверрайды переживают смену пресетов (writePreset перезаписывает toolSettings
 * целиком) и действуют на ВСЕ типы источников: stdio/http/sse/cli/plugin.
 *
 * - `description` — текст, который уходит модели ВМЕСТО оригинала (до compact-режима).
 * - `hidden: true` — инструмент вообще не отдаётся модели (сильнее enabledTools).
 * - `originalHash` — sha1 оригинального описания на момент правки: если сервер
 *   обновился и оригинал изменился, UI помечает оверрайд «устаревшим».
 */

import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"

import { getHubHome } from "../cache-dir"
import type { ToolOverride } from "../types"

const FILE_VERSION = 1

export interface ToolOverridesFile {
  version: number
  overrides: Record<string, Record<string, ToolOverride>>
}

function overridesFilePath(): string {
  return path.join(getHubHome(), "tool-overrides.json")
}

/** sha1 оригинального описания — для детекции дрейфа после обновления сервера. */
export function hashDescription(description: string | undefined): string {
  return "sha1-" + createHash("sha1").update(description ?? "", "utf-8").digest("hex")
}

/** Читает файл оверрайдов; отсутствие/битый JSON = пустой набор (мягкая деградация). */
export function readToolOverrides(): Record<string, Record<string, ToolOverride>> {
  try {
    const raw = fs.readFileSync(overridesFilePath(), "utf-8")
    const parsed = JSON.parse(raw) as Partial<ToolOverridesFile>
    if (!parsed || typeof parsed !== "object" || typeof parsed.overrides !== "object" || !parsed.overrides) {
      return {}
    }
    return parsed.overrides
  } catch {
    return {}
  }
}

function persist(overrides: Record<string, Record<string, ToolOverride>>): void {
  try {
    fs.mkdirSync(getHubHome(), { recursive: true })
    const file: ToolOverridesFile = { version: FILE_VERSION, overrides }
    fs.writeFileSync(overridesFilePath(), JSON.stringify(file, null, 2) + "\n", "utf-8")
  } catch {
    // Read-only FS: работаем с состоянием в памяти.
  }
}

/**
 * Сохраняет оверрайд одного инструмента (read-modify-write).
 * Пустая строка description = «нет своей версии текста» (остаётся только hidden).
 * Если и текст пуст, и hidden=false — запись удаляется целиком.
 */
export function writeToolOverride(
  server: string,
  tool: string,
  patch: { description?: string | null; hidden?: boolean; originalDescription?: string },
): Record<string, Record<string, ToolOverride>> {
  const all = readToolOverrides()
  const serverMap = { ...(all[server] ?? {}) }
  const existing = serverMap[tool] ?? {}

  const next: ToolOverride = { ...existing, updatedAt: Date.now() }
  if (patch.description !== undefined) {
    const text = patch.description === null ? "" : patch.description.trim()
    if (text === "") delete next.description
    else next.description = text
  }
  if (patch.hidden !== undefined) next.hidden = patch.hidden
  if (!next.hidden) delete next.hidden
  // Хэш оригинала фиксируем при каждом сохранении: оверрайд «свежий» относительно
  // описания, которое пользователь видел в момент правки.
  if (patch.originalDescription !== undefined) {
    next.originalHash = hashDescription(patch.originalDescription)
    next.originalSnapshot = patch.originalDescription
  }

  if (next.description === undefined && next.hidden !== true) {
    delete serverMap[tool]
  } else {
    serverMap[tool] = next
  }

  if (Object.keys(serverMap).length === 0) delete all[server]
  else all[server] = serverMap
  persist(all)
  return all
}

/** Сбрасывает оверрайд инструмента к оригиналу (удаляет запись). */
export function deleteToolOverride(server: string, tool: string): Record<string, Record<string, ToolOverride>> {
  const all = readToolOverrides()
  if (all[server]) {
    const serverMap = { ...all[server] }
    delete serverMap[tool]
    if (Object.keys(serverMap).length === 0) delete all[server]
    else all[server] = serverMap
    persist(all)
  }
  return all
}

/** Каскадная чистка при удалении сервера (ТЗ п.3.4). */
export function deleteServerOverrides(server: string): void {
  const all = readToolOverrides()
  if (all[server]) {
    delete all[server]
    persist(all)
  }
}

/** Перенос оверрайдов при переименовании сервера (ТЗ п.4.3, одна транзакция). */
export function renameServerOverrides(oldName: string, newName: string): void {
  const all = readToolOverrides()
  if (all[oldName]) {
    all[newName] = all[oldName]
    delete all[oldName]
    persist(all)
  }
}
