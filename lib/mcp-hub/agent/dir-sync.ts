/**
 * Синхронизация папок проектов агента со списком разрешённых директорий хаба.
 *
 * Контракт (закреплён в ТЗ): создание проекта добавляет его папку в
 * allowedDirectories, удаление — убирает. Побочный эффект добавления/удаления —
 * перезапуск MCP-серверов, читающих {{ALLOWED_DIRS}}: это существующее
 * поведение хаба, о нём предупреждает его же UI.
 *
 * Логика вынесена из API-маршрутов, чтобы тестироваться без HTTP: манипуляции
 * с manager'ом принимаются через узкий интерфейс, а тесты подставляют фейк.
 */

import path from "node:path"
import { writeAllowedDirectories } from "@/lib/mcp-hub/config"
import { readHubConfig } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import type { HubSettingsSnapshot } from "@/lib/mcp-hub/settings-port"
import type { HubSettingKey } from "@/lib/mcp-hub/hub-settings-reactions"

/**
 * Узкий срез McpHubManager — ровно то, что нужно для синка. ARCH7 §2.5 (7.5):
 * сеттера-зеркала каталогов нет — список пишется в настройки, хаб читает его из
 * снимка, а applySettingsChange даёт прежние побочные действия (журнал, roots).
 */
export interface DirSyncManager {
  settings(): HubSettingsSnapshot
  applySettingsChange(keys: readonly HubSettingKey[], before: HubSettingsSnapshot): Promise<void>
  restartServersUsingPlaceholders(placeholders: string[], reason: string): Promise<string[]>
}

const DIR_PLACEHOLDERS = ["{{ALLOWED_DIR", "{{ALLOWED_URL_PATTERNS_ARGS}}"]

/**
 * Добавляет папку в список (если её там нет) и перезапускает зависящие серверы.
 * Возвращает, была ли папка в списке ДО вызова — это значение сохраняется в
 * проекте как dirWasPreexisting и управляет поведением при удалении.
 */
export async function ensureDirAllowed(dir: string, manager: DirSyncManager): Promise<{ wasPreexisting: boolean }> {
  const resolved = path.resolve(dir)
  const current = readHubConfig().allowedDirectories
  const wasPreexisting = current.some((d) => path.resolve(d) === resolved)
  if (!wasPreexisting) {
    // Д6 (P2): папка проекта — ПЕРВОЙ в списке, а не в конец. Серверы без
    // capability roots перезапускаются с раскрытием плейсхолдеров по этому
    // списку, и git-сервер завода привязан к {{ALLOWED_DIR_0}}: пока папка
    // проекта добавлялась последней, репозиторием навсегда оставался каталог
    // установки хаба, и git__git_status в рабочей папке падал «outside the
    // allowed repository». Файловым и браузерным серверам порядок безразличен
    // (они получают весь список), а единственный заводской потребитель
    // ALLOWED_DIR_0 — git. Ограничение mcp-server-git (один --repository)
    // остаётся: при нескольких проектах git привязан к последнему созданному.
    const next = [resolved, ...current]
    const before = manager.settings()
    writeAllowedDirectories(next)
    await manager.applySettingsChange(["allowedDirectories"], before)
    await manager.restartServersUsingPlaceholders(DIR_PLACEHOLDERS, `добавлена папка проекта агента: ${resolved}`)
  }
  return { wasPreexisting }
}

/** Убирает папку из списка (если она там есть) и перезапускает зависящие серверы. */
export async function removeDirAllowed(dir: string, manager: DirSyncManager): Promise<void> {
  const resolved = path.resolve(dir)
  const current = readHubConfig().allowedDirectories
  const next = current.filter((d) => path.resolve(d) !== resolved)
  if (next.length === current.length) return
  // Пустой список конфиг сам заменит на cwd — но лучше не доводить: одна
  // корневая директория хаба остаётся всегда.
  const before = manager.settings()
  writeAllowedDirectories(next)
  await manager.applySettingsChange(["allowedDirectories"], before)
  await manager.restartServersUsingPlaceholders(DIR_PLACEHOLDERS, `удалена папка проекта агента: ${resolved}`)
}
