/**
 * Изоляция тестов от рабочего состояния хаба.
 *
 * Менеджер — синглтон, и setToolSettings пишет настройки на диск. Без этого
 * файла тесты правили реальный .mcp-hub/settings.json: в нём оставались
 * поддельные серверы вроде probe-srv и снятые галочки SYSTEM, а кэш
 * server-tools.json затирался пустым каталогом тестового прогона. Поэтому
 * подменяем оба каталога на временные ДО первого импорта модулей хаба —
 * getHubHome()/getCacheDir() читают env при каждом вызове.
 *
 * Аудит тестов ARCH4 (§4): гарантированная уборка. Раньше каждый тест-файл
 * оставлял после прогона свой каталог mcp-hub-tests-* (после одного аудита —
 * 275 каталогов). Теперь: один каталог на тест-файл/процесс воркера, уборка —
 * в afterAll этого файла (пул может быть убит сигналом без 'exit'), дубль —
 * в обработчике 'exit'; каталоги, брошенные убитыми процессами, выметаются
 * при следующем запуске по возрасту (> 24 ч).
 */
import fs from "node:fs"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll } from "vitest"

const ROOT_ENV = "MCP_HUB_TESTS_ROOT"

/** Выметание брошенных каталогов прошлых прогонов (возраст > 24 ч). */
function sweepStaleTestRoots(): void {
  try {
    const entries = fs.readdirSync(tmpdir(), { withFileTypes: true })
    const dayMs = 24 * 60 * 60 * 1000
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("mcp-hub-tests-")) continue
      const full = path.join(tmpdir(), entry.name)
      try {
        if (Date.now() - fs.statSync(full).mtimeMs > dayMs) fs.rmSync(full, { recursive: true, force: true })
      } catch { /* параллельный прогон/гонка — не трогаем */ }
    }
  } catch { /* tmpdir недоступен — просто пропускаем */ }
}

function removeRoot(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* занят/уже убран — подберёт sweep */ }
}

let root = process.env[ROOT_ENV]
if (!root || !fs.existsSync(root)) {
  root = mkdtempSync(path.join(tmpdir(), "mcp-hub-tests-"))
  process.env[ROOT_ENV] = root
  // Основная уборка — afterAll (пул воркеров может быть завершён сигналом,
  // и тогда 'exit' не выполнится); страховка — обработчик 'exit'.
  process.on("exit", () => removeRoot(root!))
  sweepStaleTestRoots()
}

process.env.MCP_HUB_HOME = path.join(root, "home")
process.env.MCP_HUB_CACHE_DIR = path.join(root, "cache")
// A real manager must never load the application's configured providers or
// launch background probes with real credentials during tests.
process.env.MCP_HUB_PROVIDERS_CONFIG = path.join(root, "llm-providers.json")
writeFileSync(process.env.MCP_HUB_PROVIDERS_CONFIG, JSON.stringify({ providers: [], probes: { enabled: false } }))

// ТЗ V39 §4: перед удалением корня — дождаться завершения калибровочных
// записей (барьер по событию, не sleep).
afterAll(async () => {
  try {
    const { flushCalibrationWrites } = await import("../lib/mcp-hub/agent/context-calibration-store")
    await flushCalibrationWrites()
  } catch { /* модуль не загружался в этом файле — писать нечего */ }
  removeRoot(root!)
})
