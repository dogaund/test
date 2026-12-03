/**
 * Единый резолвер каталога кэша подсистемы делегирования (§F доводочного ТЗ).
 *
 * По базовому ТЗ персистентность живёт в `.mcp-hub-cache/` в каталоге проекта
 * (по образцу result-store). Для тестов и нестандартных деплоев путь можно
 * переопределить env-переменной MCP_HUB_CACHE_DIR.
 *
 * Здесь же — единая константа CHARS_PER_TOKEN для конвертации «символы →
 * токены» (консервативная оценка ~4 символа на токен, как в lib/mcp-hub/tokens.ts).
 */

import path from "node:path"

/**
 * Домашний каталог хаба — где живут пользовательские настройки (settings.json)
 * и кэши подсистем.
 *
 * По умолчанию — `.mcp-hub/` В КАТАЛОГЕ ПРОЕКТА (как и `.mcp-hub-cache/` ниже),
 * чтобы настройки уезжали вместе с проектом при выгрузке ZIP и переживали
 * пересоздание машины. Раньше по умолчанию был `~/.mcp-hub` в домашнем
 * каталоге, из-за чего настройки терялись при переносе проекта.
 *
 * Переопределяется env-переменной MCP_HUB_HOME (абсолютный или относительный
 * путь) — для тестов и нестандартных деплоев.
 */
export function getHubHome(): string {
  const override = process.env.MCP_HUB_HOME
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(process.cwd(), ".mcp-hub")
}

/** Каталог кэша: env-override либо `.mcp-hub-cache/` в корне проекта. */
export function getCacheDir(): string {
  const override = process.env.MCP_HUB_CACHE_DIR
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(process.cwd(), ".mcp-hub-cache")
}

/**
 * Консервативная оценка «символов на токен» для savedTokens (§E).
 * Реальные токенизаторы (cl100k/o200k) дают ~4 символа/токен на JSON и
 * английском тексте; для русского оценка ещё консервативнее.
 */
const CHARS_PER_TOKEN = 4

/** Конвертация символов в токены: round(savedChars / 4), не меньше нуля. */
export function charsToTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.round(chars / CHARS_PER_TOKEN)
}
