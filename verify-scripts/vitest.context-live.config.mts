import {defineConfig} from 'vitest/config'
import {fileURLToPath} from 'node:url'

export default defineConfig({
  resolve:{alias:{'@':fileURLToPath(new URL('../',import.meta.url))}},
  test:{include:['tests/live/context-acceptance.test.ts','verify-scripts/context-live/compaction-canary.test.ts'],environment:'node',maxWorkers:1,env:{MCP_LIVE_CONTEXT_TESTS:'1'}}
})
