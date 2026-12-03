import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

/** ТЗ V39-08: офлайн-бенч экономии как отдельный профиль (не входит в PR-прогон). */
export default defineConfig({
  test: {
    include: ["bench/economy-offline.bench-run.mts"],
    environment: "node",
    testTimeout: 300_000,
    setupFiles: ["tests/setup-isolate-hub-home.ts"],
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("..", import.meta.url)),
    },
  },
})
