/**
 * STRESS-профиль кодового индекса (аудит тестов ARCH4 §4).
 *
 * Полномасштабные фиксации, убранные из обязательного PR-прогона ради
 * скорости и воспроизводимости (малые управляемые лимиты — в
 * tests/arch-invariants-code-index.test.ts):
 *  - массовая правка 600 файлов за пределами чанка 500 (REBIND_CHUNK_SIZE);
 *  - обход > 20 000 файлов (CODE_INDEX_WALK_LIMIT) с защитой ghost-файлов.
 *
 * Запуск: pnpm test:stress (Linux и Windows, профиль «Интеграция / nightly»).
 */
import { describe, expect, it, afterAll } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"

import { REBIND_CHUNK_SIZE } from "@/lib/mcp-hub/code-index/schema"
import { CODE_INDEX_WALK_LIMIT } from "@/lib/mcp-hub/code-index/types"
import { collectGhosts, walkRoots } from "@/lib/mcp-hub/code-index/worker-entry"
import { closeCodeIndexes, codeIndexFor } from "@/lib/mcp-hub/code-index/service"

const settings = () => ({ enabled: true, maxFileBytes: 2 * 1024 * 1024 })

afterAll(async () => {
  await closeCodeIndexes()
})

describe("stress: полномасштабные фикстуры кодового индекса", () => {
  it("массовая правка 600 файлов (за пределами чанка 500) не теряет ни одного imported_by", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stress-refs-600-"))
    try {
      // Контроль профиля: чанк — продуктовые 500 (малый чанк тестируется в PR-прогоне).
      expect(REBIND_CHUNK_SIZE).toBe(500)
      fs.writeFileSync(path.join(root, "lib.ts"), "export function core() { return 1 }\n")
      for (let i = 0; i < 600; i++) {
        fs.writeFileSync(path.join(root, `imp-${i}.ts`), `import { core } from './lib'\nexport const v${i} = core()\n`)
      }
      const service = codeIndexFor(root, settings)
      await service.ensureIndexed()
      const libAbs = path.join(root, "lib.ts")
      let refs = await service.getRefs(libAbs, {})
      expect(refs).toContain("(direct: 600)")
      // Инкрементальный коммит 600 графов: и newFileIds, и foreign-ключи идут
      // чанками ≤ 500 — ни одно ребро не должно потеряться.
      for (let i = 0; i < 600; i++) {
        fs.writeFileSync(path.join(root, `imp-${i}.ts`), `import { core } from './lib'\n// правка ${i}\nexport const v${i} = core()\n`)
      }
      await service.reindexFilesNow(Array.from({ length: 600 }, (_, i) => path.join(root, `imp-${i}.ts`)))
      // Готовность SQLite — по подтверждённому коммиту, без sleep.
      await service.waitCommits()
      refs = await service.getRefs(libAbs, {})
      expect(refs).toContain("(direct: 600)")
      await service.close()
    } finally {
      await closeCodeIndexes()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)

  it(">20k файлов: truncated=true; живые файлы за потолком НЕ удаляются как ghosts", () => {
    const root = mkdtempSync(path.join(tmpdir(), "stress-walk-20k-"))
    try {
      // Контроль профиля: лимит — продуктовые 20 000 (малый лимит тестируется в PR-прогоне).
      expect(CODE_INDEX_WALK_LIMIT).toBe(20_000)
      // 205 каталогов × 100 файлов = 20 500: потолок проверяется на входе в
      // каждый каталог, поэтому обход остановится ровно на 20 000.
      const dirs = Math.ceil((CODE_INDEX_WALK_LIMIT + 500) / 100)
      for (let d = 0; d < dirs; d++) {
        const dir = path.join(root, `d${String(d).padStart(3, "0")}`)
        fs.mkdirSync(dir)
        for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(dir, `f${i}.ts`), "x")
      }
      const walked = walkRoots([root], root, 1024 * 1024)
      expect(walked.truncated).toBe(true)
      expect(walked.files.length).toBe(CODE_INDEX_WALK_LIMIT)

      const present = new Set(walked.files.map(file => file.absPath))
      const beyond: string[] = []
      for (let d = 0; d < dirs; d++) {
        for (let i = 0; i < 100; i++) {
          const abs = path.join(root, `d${String(d).padStart(3, "0")}`, `f${i}.ts`)
          if (!present.has(abs)) beyond.push(abs)
        }
      }
      expect(beyond.length).toBeGreaterThan(0)
      expect(beyond.every(abs => fs.existsSync(abs))).toBe(true)

      // truncated=true: массовое удаление «отсутствующих» ЗАПРЕЩЕНО — только
      // подтверждённые fs.existsSync призраки; живые помечаются skippedLive.
      const missing = path.join(root, "gone.ts")
      const verdict = collectGhosts([beyond[0], missing], present, true)
      expect(verdict.ghosts).toEqual([missing])
      expect(verdict.skippedLive).toBe(1)

      // truncated=false: обычная семантика — все отсутствующие считаются призраками.
      const full = collectGhosts([beyond[0], missing], present, false)
      expect(full.ghosts.sort()).toEqual([beyond[0], missing].sort())
      expect(full.skippedLive).toBe(0)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)
})
