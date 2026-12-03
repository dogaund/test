import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

/**
 * Реплей-стенд ARCH7 (офлайн): node scripts/arch7-replay.mjs.
 * Не входит в pnpm test — без манифеста кейс пропускается.
 */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } },
  test: {
    include: ["tests/replay/**/*.replay.ts"],
    environment: "node",
    testTimeout: 3_600_000,
    expect: { requireAssertions: true },
    setupFiles: ["tests/setup-isolate-hub-home.ts"],
    pool: "forks",
    fileParallelism: false,
  },
})
