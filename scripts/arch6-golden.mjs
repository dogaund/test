#!/usr/bin/env node
/**
 * ARCH6 этап 0: запись / сверка эталонных протоколов (tests/golden).
 *
 *   node scripts/arch6-golden.mjs record   — снять эталон (на БАЗОВОЙ сборке, до изменений)
 *   node scripts/arch6-golden.mjs verify   — сверить; отсутствие эталона = провал
 *
 * Эталоны лежат в tests/golden/__golden__/*.json. Чтобы сверить новую сборку
 * с базовой, скопируйте этот каталог из базовой сборки и запустите verify.
 * Разрешённые расхождения — tests/golden/ALLOWED-DIFFS.md.
 */
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

const mode = process.argv[2]
if (mode !== "record" && mode !== "verify") {
  console.error("использование: node scripts/arch6-golden.mjs record|verify")
  process.exit(64)
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(import.meta.url)
let vitestBin
try {
  vitestBin = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs")
} catch {
  console.error("ОШИБКА: локальный vitest не установлен — выполните pnpm install.")
  process.exit(1)
}
const child = spawn(process.execPath, [vitestBin, "run", "tests/golden"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, MCP_HUB_GOLDEN: mode },
})
child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1))
