/**
 * Галочка «хранить модель на диске при отключении».
 *
 * Зачем тесты: выключенная семантика освобождала только ОЗУ, а веса
 * (`model.onnx`, ~507 МБ) продолжали лежать в `.cache/transformers` мёртвым
 * грузом. Теперь по умолчанию они удаляются, и здесь проверяется главное: что
 * удаление считает и сносит ИМЕННО каталог нужной модели, не задевая чужие
 * файлы в том же кэше, и что дефолт галочки — выключено.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resolveSearchSettings } from "../lib/mcp-hub/config"

const MODEL_REL = path.join("minishlab", "potion-multilingual-128M")

let cacheDir: string
let semantic: typeof import("../lib/mcp-hub/search/semantic")

/**
 * SEMANTIC_CACHE_DIR читает TRANSFORMERS_CACHE на уровне модуля, поэтому модуль
 * импортируется ЗАНОВО после подмены переменной — иначе тест сносил бы реальный
 * кэш проекта на 507 МБ.
 */
beforeEach(async () => {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-disk-"))
  process.env.TRANSFORMERS_CACHE = cacheDir
  vi.resetModules()
  semantic = await import("../lib/mcp-hub/search/semantic")
})

afterEach(() => {
  delete process.env.TRANSFORMERS_CACHE
  fs.rmSync(cacheDir, { recursive: true, force: true })
})

/** Кладёт фейковые веса нужного размера в каталог модели. */
function writeFakeWeights(bytes: number): void {
  const dir = path.join(cacheDir, MODEL_REL, "onnx")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "model.onnx"), Buffer.alloc(bytes))
}

describe("хранение весов семантической модели на диске", () => {
  it("по умолчанию галочка выключена", () => {
    expect(resolveSearchSettings().semanticKeepModelOnDisk).toBe(false)
    // Настройки из прошлых версий не содержат поля вовсе — дефолт обязан быть false,
    // иначе апгрейд молча оставил бы 507 МБ на диске.
    expect(resolveSearchSettings({ semanticEnabled: false }).semanticKeepModelOnDisk).toBe(false)
    expect(resolveSearchSettings(null).semanticKeepModelOnDisk).toBe(false)
  })

  it("включённая галочка сохраняется как есть", () => {
    expect(resolveSearchSettings({ semanticKeepModelOnDisk: true }).semanticKeepModelOnDisk).toBe(true)
    // Мусорное значение не должно превращаться в true.
    expect(
      resolveSearchSettings({ semanticKeepModelOnDisk: "yes" as unknown /* contract-cast: частичное поле «semanticKeepModelOnDisk» стенда: сценарий читает лишь его часть */ as boolean }).semanticKeepModelOnDisk,
    ).toBe(false)
  })

  it("считает размер весов на диске и возвращает 0, когда их нет", () => {
    expect(semantic.semanticModelDiskBytes()).toBe(0)
    writeFakeWeights(2048)
    expect(semantic.semanticModelDiskBytes()).toBe(2048)
  })

  it("удаление сносит веса и возвращает освобождённый объём", () => {
    writeFakeWeights(4096)
    const freed = semantic.purgeSemanticModelFromDisk()

    expect(freed).toBe(4096)
    expect(fs.existsSync(semantic.semanticModelDir())).toBe(false)
    expect(semantic.semanticModelDiskBytes()).toBe(0)
    // Повторный вызов безопасен и ничего не «освобождает» второй раз.
    expect(semantic.purgeSemanticModelFromDisk()).toBe(0)
  })

  it("удаляет только каталог своей модели, а не весь кэш transformers", () => {
    writeFakeWeights(1024)
    const foreign = path.join(cacheDir, "other-org", "other-model")
    fs.mkdirSync(foreign, { recursive: true })
    fs.writeFileSync(path.join(foreign, "weights.bin"), Buffer.alloc(512))

    semantic.purgeSemanticModelFromDisk()

    // Ключевое: снос всего SEMANTIC_CACHE_DIR затронул бы чужие веса.
    expect(fs.existsSync(path.join(foreign, "weights.bin"))).toBe(true)
    expect(fs.existsSync(cacheDir)).toBe(true)
  })

  it("каталог модели лежит внутри кэша transformers", () => {
    expect(semantic.semanticModelDir()).toBe(path.join(cacheDir, MODEL_REL))
  })
})
