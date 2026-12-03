import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

/**
 * STRESS-профиль (аудит тестов ARCH4 §4/§5): полномасштабные фиксации
 * кодового индекса — 600 файлов за пределами чанка 500 и обход >20 000
 * файлов (в обязательном PR-прогоне те же пути покрыты малыми управляемыми
 * лимитами). Linux и Windows. Запуск: pnpm test:stress.
 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } },
  test: {
    include: ["tests/stress/**/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
    expect: { requireAssertions: true },
    setupFiles: ["tests/setup-isolate-hub-home.ts"],
  },
})
