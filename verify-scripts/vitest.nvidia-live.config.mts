import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('../', import.meta.url)) } },
  test: { include: ['verify-scripts/nvidia-live/*.test.ts'], environment: 'node', maxWorkers: 1, setupFiles: ['tests/setup-isolate-hub-home.ts', 'verify-scripts/nvidia-live/pacing-setup.ts'] },
})
