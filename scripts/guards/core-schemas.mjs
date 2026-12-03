#!/usr/bin/env node
/**
 * ARCH7 R29 (этап 7.6): перезапись снимка схем ядра
 * scripts/guards/baselines/core-schemas.json. Снимок строит
 * scripts/core-schema-snapshot.ts (через тест tests/contracts/core-tools.test.ts
 * в режиме MCP_HUB_CORE_SCHEMAS=write); гард R29 затем сверяет бюджеты и хэш
 * исходников. Запуск: pnpm guard:schemas.
 */
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const result = spawnSync(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["vitest", "run", "tests/contracts/core-tools.test.ts", "-t", "R29"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, MCP_HUB_CORE_SCHEMAS: "write" },
})
process.exit(result.status ?? 1)
