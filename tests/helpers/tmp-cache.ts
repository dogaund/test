/**
 * Уникальный MCP_HUB_CACHE_DIR во временном каталоге на каждый тест (§H.2, §F).
 * Использование:
 *   const cache = useTmpCache()   // в beforeEach/afterEach через setup/cleanup
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export interface TmpCache {
  dir: string
  cleanup: () => void
}

/** Создаёт временный каталог и выставляет MCP_HUB_CACHE_DIR. */
export function setupTmpCache(prefix = "mcp-hub-test-"): TmpCache {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const prev = process.env.MCP_HUB_CACHE_DIR
  process.env.MCP_HUB_CACHE_DIR = dir
  return {
    dir,
    cleanup: () => {
      if (prev === undefined) delete process.env.MCP_HUB_CACHE_DIR
      else process.env.MCP_HUB_CACHE_DIR = prev
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        // темп-каталог уберёт ОС
      }
    },
  }
}
