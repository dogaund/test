/**
 * ARCH7 §4.3 (этап 7.6b): карта репозитория в <state> обновляется, когда изменилось
 * больше 5 % ВСЕГО индекса (добавлены, удалены или изменили sha256 файлы), а не
 * только файлов самой карты (долг 7.6, отчёт S6 §5 п.7).
 */
import { describe, expect, it } from "vitest"
import { indexChangedShare } from "@/lib/mcp-hub/code-index/index-drift"

function index(count: number, prefix = "src/f"): Map<string, string> {
  return new Map(Array.from({ length: count }, (_, i) => [`${prefix}${i}.ts`, `sha-${i}`]))
}

describe("мера изменения индекса для карты в <state>", () => {
  it("одинаковые отпечатки — 0", () => {
    expect(indexChangedShare(index(100), index(100))).toBe(0)
  })

  it("пустые отпечатки — 0", () => {
    expect(indexChangedShare(new Map(), new Map())).toBe(0)
  })

  it("изменённый sha256 считается изменением файла", () => {
    const next = index(100)
    for (let i = 0; i < 5; i++) next.set(`src/f${i}.ts`, `sha-new-${i}`)
    expect(indexChangedShare(index(100), next)).toBeCloseTo(0.05)
  })

  it("добавленные и удалённые файлы считаются относительно большего индекса", () => {
    const next = index(100)
    next.delete("src/f0.ts")
    next.set("src/new.ts", "sha-x")
    // удалён 1, добавлен 1; размер — 100
    expect(indexChangedShare(index(100), next)).toBeCloseTo(0.02)
  })

  it("правка файлов вне карты тоже считается (мера — весь индекс)", () => {
    const previous = new Map([...index(10, "src/map"), ...index(90, "src/other")])
    const next = new Map(previous)
    for (let i = 0; i < 6; i++) next.set(`src/other${i}.ts`, `sha-edit-${i}`)
    expect(indexChangedShare(previous, next)).toBeGreaterThan(0.05)
  })
})
