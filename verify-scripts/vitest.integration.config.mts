import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

/**
 * ИНТЕГРАЦИОННЫЙ / nightly профиль (аудит тестов ARCH4 §5):
 * реальные процессы MCP ЗАКРЕПЛЁННЫХ версий (devDependency
 * @modelcontextprotocol/server-filesystem — без непинованного npx -y),
 * установка и обновление. Запуск: pnpm test:integration.
 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } },
  test: {
    include: ["tests/integration/**/*.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    expect: { requireAssertions: true },
    setupFiles: ["tests/setup-isolate-hub-home.ts"],
  },
})
