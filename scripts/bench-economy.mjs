#!/usr/bin/env node
/**
 * ТЗ V39-08: запуск офлайн-бенча экономии БЕЗ npx и сетевой установки.
 *
 * Раньше `pnpm bench:economy` = `npx tsx …`: tsx не закреплён в
 * зависимостях, и с пустым npm-кэшем + npm_config_offline=true скрипт падал
 * ENOTCACHED ещё до старта. Теперь бенч исполняется локально установленным и
 * закреплённым в lockfile vitest (он же транспилирует TS) по отдельному
 * конфигу verify-scripts/vitest.bench-economy.config.mts.
 *
 * Коды выхода: 2 — `--live` (удалён; провайдер НЕ вызывается); 1 — провал
 * обязательного офлайн-условия (отчёт сохраняется); 0 — все ворота пройдены.
 *
 * ARCH5 §4.3: отчёты по умолчанию пишутся в reports/local/ (не входят в
 * release-files.json — локальный прогон не ломает SHA-256 архива). Релизные
 * отчёты reports/*.json|md перезаписываются только с `--write-release-reports`.
 */
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const LIVE_EXIT_CODE = 2

if (process.argv.includes("--live")) {
  console.error("ОШИБКА: флаг --live удалён (аудит ARCH4 P0-05): офлайн-бенч не делает LLM-запросов. Живой стенд — verify-scripts/context-live.")
  process.exit(LIVE_EXIT_CODE)
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(import.meta.url)
let vitestBin
try {
  vitestBin = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs")
} catch {
  console.error("ОШИБКА: локальный vitest не установлен — выполните pnpm install (сетевой npx не используется).")
  process.exit(1)
}
// ARCH7 §5.2: «bench:economy --offline» — прогон на каждом PR (pnpm ci, .githooks/pre-push).
// Бенч всегда офлайн; флаг --offline принимается явно и ничего не меняет.
const writeRelease = process.argv.includes("--write-release-reports") || process.env.MCP_HUB_BENCH_WRITE_RELEASE === "1"
const reportDir = process.env.MCP_HUB_BENCH_REPORT_DIR ?? (writeRelease ? path.join(root, "reports") : path.join(root, "reports", "local"))
const child = spawn(process.execPath, [vitestBin, "run", "--config", path.join(root, "verify-scripts", "vitest.bench-economy.config.mts")], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, MCP_HUB_BENCH_REPORT_DIR: reportDir, ...(writeRelease ? { MCP_HUB_BENCH_WRITE_RELEASE: "1" } : {}) },
})
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1))
