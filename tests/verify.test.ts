import { describe, it, expect } from "vitest"
import { verifyStep, type VerifyContext } from "@/lib/mcp-hub/delegate/verify"
import type { DelegateStep } from "@/lib/mcp-hub/delegate/types"

function ctx(over: Partial<VerifyContext> = {}): VerifyContext {
  return {
    summary: "",
    report: {},
    artifacts: {},
    readArtifact: () => null,
    runTool: async () => "",
    ...over,
  }
}

function step(verify: DelegateStep["verify"]): DelegateStep {
  return { id: "s1", description: "шаг", verify }
}

describe("verifyStep — базовые типы (§7 / H.3.4)", () => {
  it("tool_call: contains → verified/failed", async () => {
    const ok = await verifyStep(step({ type: "tool_call", tool: "fs__read", expect: { contains: "PASS" } }), ctx({ runTool: async () => "результат: PASS" }))
    expect(ok.status).toBe("verified")
    const bad = await verifyStep(step({ type: "tool_call", tool: "fs__read", expect: { contains: "PASS" } }), ctx({ runTool: async () => "ничего" }))
    expect(bad.status).toBe("failed")
  })

  it("tool_call: jsonPath к текстовому выводу → unverifiable, не failed (регресс)", async () => {
    // Живой случай: роутер задал jsonPath "$.names" для fs__list_directory,
    // который отвечает плоским текстом. failed уводил задачу в циклы «исправь
    // и повтори» с pace-ожиданиями по минуте — воркер не контролирует формат
    // вывода инструмента, повторы заведомо бессмысленны.
    const r = await verifyStep(
      step({ type: "tool_call", tool: "fs__list_directory", expect: { jsonPath: "$.names", contains: "package.json" } }),
      ctx({ runTool: async () => "[DIR] app\n[FILE] package.json" }),
    )
    expect(r.status).toBe("unverifiable")
    expect(r.evidence).toContain("неприменима")
  })

  it("tool_call: jsonPath к JSON-выводу работает как раньше", async () => {
    const ok = await verifyStep(
      step({ type: "tool_call", tool: "fs__list", expect: { jsonPath: "names", contains: "package.json" } }),
      ctx({ runTool: async () => '{"names":["app","package.json"]}' }),
    )
    expect(ok.status).toBe("verified")
    // Значение по пути ЕСТЬ, но не совпало — честный failed: воркер мог
    // сделать работу неправильно, повтор осмыслен.
    const bad = await verifyStep(
      step({ type: "tool_call", tool: "fs__list", expect: { jsonPath: "names", contains: "нет-такого" } }),
      ctx({ runTool: async () => '{"names":["app"]}' }),
    )
    expect(bad.status).toBe("failed")
  })

  it("tool_call: синтаксически сломанный regex → unverifiable", async () => {
    const r = await verifyStep(
      step({ type: "tool_call", tool: "fs__read", expect: { regex: "([недо" } }),
      ctx({ runTool: async () => "что угодно" }),
    )
    expect(r.status).toBe("unverifiable")
  })

  it("json_path: помечается weak-evidence", async () => {
    const r = await verifyStep(step({ type: "json_path", path: "data.count", expect: { gt: 5 } }), ctx({ report: { data: { count: 9 } } }))
    expect(r.status).toBe("verified")
    expect(r.weakEvidence).toBe(true)
  })

  it("regex по artifact читает ТЕКСТ из result-store, а не result_id (регресс)", async () => {
    const store: Record<string, string> = { r1: "содержимое с TOKEN_OK внутри" }
    const r = await verifyStep(
      step({ type: "regex", source: "artifact", pattern: "TOKEN_OK" }),
      ctx({ artifacts: { out: "r1" }, readArtifact: (id) => store[id] ?? null }),
    )
    expect(r.status).toBe("verified")
    expect(r.weakEvidence).toBeFalsy() // artifact-evidence — сильная
  })

  it("этап без верификатора → unverified", async () => {
    const r = await verifyStep(step(undefined), ctx())
    expect(r.status).toBe("unverified")
  })
})

describe("verify-scripts каталог (§G.3)", () => {
  it("file-exists.mjs на существующем файле → verified", async () => {
    const r = await verifyStep(
      step({ type: "script", scriptId: "file-exists.mjs", args: { path: "package.json" } }),
      ctx(),
    )
    expect(r.status).toBe("verified")
    expect(r.evidence).toContain("существует")
  })

  it("file-exists.mjs на отсутствующем файле → failed с evidence", async () => {
    const r = await verifyStep(
      step({ type: "script", scriptId: "file-exists.mjs", args: { path: "does-not-exist-xyz.txt" } }),
      ctx(),
    )
    expect(r.status).toBe("failed")
    expect(r.evidence).toContain("отсутствует")
  })

  it("traversal scriptId '../etc/passwd' → отказ ДО запуска процесса", async () => {
    const r = await verifyStep(step({ type: "script", scriptId: "../etc/passwd" }), ctx())
    expect(r.status).toBe("unverifiable")
    expect(r.evidence).toContain("недопустимый scriptId")
  })

  it("несуществующий scriptId → unverifiable (не найден)", async () => {
    const r = await verifyStep(step({ type: "script", scriptId: "nope.mjs" }), ctx())
    expect(r.status).toBe("unverifiable")
    expect(r.evidence).toContain("не найден")
  })
})
