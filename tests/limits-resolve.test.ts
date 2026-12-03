import { describe, it, expect } from "vitest"
import { resolveEffective, SOURCE_PRIORITY, type BySource } from "../lib/mcp-hub/delegate/limits"

const at = 1_000

describe("resolveEffective — единый резолвер приоритета источников", () => {
  it("порядок приоритета: declared > headers > 429", () => {
    expect(SOURCE_PRIORITY).toEqual(["declared", "headers", "429"])
  })

  it("declared перебивает headers (ручной максимальный приоритет)", () => {
    const bs: BySource = {
      declared: { limit: 30, updatedAt: at },
      headers: { limit: 1000, updatedAt: at + 5 },
    }
    const won = resolveEffective(bs)
    expect(won).toMatchObject({ limit: 30, source: "declared" })
  })

  it("headers перебивает 429, когда declared нет", () => {
    const bs: BySource = {
      headers: { limit: 8000, updatedAt: at },
      "429": { limit: 5000, updatedAt: at + 5 },
    }
    expect(resolveEffective(bs)).toMatchObject({ limit: 8000, source: "headers" })
  })

  it("429 выигрывает, когда только он и есть", () => {
    const bs: BySource = { "429": { limit: 250, updatedAt: at } }
    expect(resolveEffective(bs)).toMatchObject({ limit: 250, source: "429" })
  })

  it("declared = 0 → безлимит (unlimited), победитель declared", () => {
    const bs: BySource = {
      declared: { limit: 0, updatedAt: at },
      headers: { limit: 1000, updatedAt: at + 5 },
      "429": { limit: 500, updatedAt: at + 9 },
    }
    const won = resolveEffective(bs)
    expect(won).toMatchObject({ limit: 0, source: "declared", unlimited: true })
  })

  it("headers/429 = 0 НЕ считается безлимитом (только ручной 0 = безлимит)", () => {
    // headers c limit<=0 — это отсутствие данных, а не намеренный безлимит.
    const bs: BySource = { headers: { limit: 0, updatedAt: at }, "429": { limit: 250, updatedAt: at + 5 } }
    const won = resolveEffective(bs)
    expect(won).toMatchObject({ limit: 250, source: "429" })
    expect(won?.unlimited).toBeFalsy()
  })

  it("пустой bySource → undefined", () => {
    expect(resolveEffective({})).toBeNull()
  })
})
