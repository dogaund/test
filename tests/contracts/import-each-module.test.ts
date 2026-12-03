/**
 * ARCH7 §5.1 (гард R27): изолированный импорт КАЖДОГО модуля lib/**.
 *
 * Цикл импорта ломает рантайм только тогда, когда значение читается при
 * загрузке модуля (TDZ: «Cannot access X before initialization»). Порядок
 * загрузки зависит от того, какой модуль импортирован первым, поэтому в s2
 * TDZ проявился лишь в 63 тест-файлах с «неудачной» точкой входа. Здесь
 * каждый модуль — точка входа в СВЕЖЕМ реестре (vi.resetModules), то есть
 * проверяются все порядки загрузки, которые даёт lib/**.
 *
 * Список модулей не перечисляется вручную: обход каталога lib/ находит новые
 * файлы сам. Исключения — только с причиной и записью в
 * scripts/guards/baselines/import-isolation-excluded.json (гард R27).
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))

/** Модули, которые нельзя импортировать вне их среды исполнения (путь → причина). */
const ISOLATION_EXCLUDED = new Map<string, string>([
])

function listLibModules(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listLibModules(full, acc)
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) acc.push(path.relative(ROOT, full).split(path.sep).join("/"))
  }
  return acc
}

const modules = listLibModules(path.join(ROOT, "lib")).filter(file => !ISOLATION_EXCLUDED.has(file)).sort()

describe("ARCH7 R27: изолированный импорт модулей lib/**", () => {
  it("обход нашёл модули lib/**", () => {
    expect(modules.length).toBeGreaterThan(200)
  })

  it.each(modules)("%s импортируется первым в свежем реестре модулей", async (file: string) => {
    vi.resetModules()
    const mod: unknown = await import(/* @vite-ignore */ path.join(ROOT, file))
    expect(mod).toBeTypeOf("object")
  }, 20_000)
})
