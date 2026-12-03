/**
 * §H.3.3 vision-маршрутизация: фильтр инструментов по vision-способности,
 * замена image-блоков текстовой заглушкой + артефакт, флаг visionDowngraded
 * на уровне задачи (сквозной сценарий через сервис).
 */
import { describe, it, expect, afterEach } from "vitest"
import { filterToolsForVision, processResultForVision } from "@/lib/mcp-hub/delegate/vision"
import type { ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer } from "./helpers/fake-llm-server"
import { imageResult, textResult } from "./helpers/fake-host"

const defs: ToolDef[] = [
  { name: "browser__take_screenshot", description: "скрин", inputSchema: {} },
  { name: "browser__take_snapshot", description: "текстовый снапшот", inputSchema: {} },
  { name: "fs__read", description: "чтение", inputSchema: {} },
]
const isScreenshot = (name: string) => name === "browser__take_screenshot"

describe("filterToolsForVision (§6)", () => {
  it("vision:none выпиливает screenshot-инструменты и добавляет подсказку", () => {
    const r = filterToolsForVision(defs, isScreenshot, "none")
    expect(r.defs.map((d) => d.name)).not.toContain("browser__take_screenshot")
    expect(r.defs.map((d) => d.name)).toContain("browser__take_snapshot")
    expect(r.removed).toEqual(["browser__take_screenshot"])
    expect(r.downgraded).toBe(true)
    expect(r.promptHint).toMatch(/снапшот|Скриншот/)
  })

  it("vision:weak оставляет инструменты, но предупреждает в промпте", () => {
    const r = filterToolsForVision(defs, isScreenshot, "weak")
    expect(r.defs).toHaveLength(3)
    expect(r.downgraded).toBe(false)
    expect(r.promptHint).toMatch(/НЕНАДЁЖНО/)
  })

  it("vision:full ничего не трогает", () => {
    const r = filterToolsForVision(defs, isScreenshot, "full")
    expect(r.defs).toHaveLength(3)
    expect(r.downgraded).toBe(false)
    expect(r.promptHint).toBeNull()
  })
})

describe("processResultForVision (§6)", () => {
  it("vision:none: image-блок → заглушка + артефакт в result-store", () => {
    const stored: Record<string, string> = {}
    let seq = 0
    const store = (_label: string, text: string) => {
      const id = `res_${++seq}`
      stored[id] = text
      return id
    }
    const r = processResultForVision(
      [
        { type: "text", text: "перед картинкой" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
      "none",
      store,
    )
    expect(r.replacedImage).toBe(true)
    expect(r.text).toContain("перед картинкой")
    expect(r.text).toMatch(/скрыто|vision/)
    expect(Object.keys(r.artifacts)).toHaveLength(1)
    const artId = Object.values(r.artifacts)[0]
    expect(stored[artId]).toContain("image/png") // само изображение сохранено
  })

  it("vision:full: изображение сохраняется как артефакт И уходит модели image-блоком (Д47)", () => {
    const r = processResultForVision([{ type: "image", data: "aGVsbG8=" }], "full", () => "res_x")
    // Д47: замены заглушкой при full больше НЕТ — картинка доезжает до модели.
    expect(r.replacedImage).toBe(false)
    expect(r.images).toEqual([{ mimeType: "image/*", data: "aGVsbG8=" }])
    expect(r.artifacts).toHaveProperty("image_1", "res_x")
  })
})

// --- Сквозной сценарий через сервис ---------------------------------------

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
})
function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}
async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  servers.push(s)
  return s
}

describe("visionDowngraded на уровне задачи (§6)", () => {
  it("vision:none + screenshot в whitelist → инструмент выпилен, visionDowngraded=true", async () => {
    const s = await server()
    // Воркер сразу выдаёт финальный отчёт — screenshot-инструмента у него нет.
    s.enqueue({ kind: "text", text: '{"summary":"готово","steps":[]}' })
    const h = harness([{ id: "blind", baseUrl: s.baseUrl, vision: "none" }])
    h.host.addTool("browser__take_screenshot", { screenshot: true, handler: () => imageResult() })

    const res = await h.service.callDelegate({ task: "посмотри страницу", tools: ["browser__take_screenshot"] })
    expect(res.status).toBe("done")
    expect(res.visionDowngraded).toBe(true)
    // Screenshot-инструмент не публиковался воркеру → он его не вызывал.
    expect(h.host.callCounts.get("browser__take_screenshot") ?? 0).toBe(0)
  })

  it("vision:weak: screenshot остаётся, image-результат → артефакт наружу", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "browser__take_screenshot", args: {} }] },
      { kind: "text", text: '{"summary":"готово","steps":[]}' },
    )
    const h = harness([{ id: "weak", baseUrl: s.baseUrl, vision: "weak" }])
    h.host.addTool("browser__take_screenshot", { screenshot: true, handler: () => imageResult() })

    const res = await h.service.callDelegate({ task: "глянь", tools: ["browser__take_screenshot"] })
    expect(res.status).toBe("done")
    // weak не выпиливает инструмент → downgraded=false, но изображение сохранено артефактом.
    expect(res.visionDowngraded).toBeFalsy()
    expect(h.host.callCounts.get("browser__take_screenshot")).toBe(1)
    expect(Object.keys(res.artifacts ?? {}).length).toBeGreaterThan(0)
  })

  it("vision:full + текстовый инструмент → без даунгрейда", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: {} }] },
      { kind: "text", text: '{"summary":"ок","steps":[]}' },
    )
    const h = harness([{ id: "seeing", baseUrl: s.baseUrl, vision: "full" }])
    h.host.addTool("fs__read", { handler: () => textResult("содержимое файла") })
    const res = await h.service.callDelegate({ task: "прочитай", tools: ["fs__read"] })
    expect(res.status).toBe("done")
    expect(res.visionDowngraded).toBeFalsy()
  })
})

describe("vision:full — картинка ДОЕЗЖАЕТ до модели, а не подменяется заглушкой", () => {
  it("processResultForVision(full) отдаёт image-блоки без даунгрейда", () => {
    const res = processResultForVision(
      [
        { type: "text", text: "снято" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
      "full",
      () => "res_1",
    )
    expect(res.images).toEqual([{ mimeType: "image/png", data: "aGVsbG8=" }])
    expect(res.replacedImage).toBe(false)
    expect(res.text).toContain("приложено")
    // Артефакт сохраняется и при full — оркестратор всё равно может посмотреть.
    expect(Object.keys(res.artifacts)).toEqual(["image_1"])
  })

  it("сквозной: скриншот у vision:full-воркера приходит провайдеру image_url-блоком", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "browser__take_screenshot", args: {} }] },
      { kind: "text", text: '{"summary":"на скриншоте красный квадрат","steps":[]}' },
    )
    const h = harness([{ id: "seeing", baseUrl: s.baseUrl, vision: "full" }])
    h.host.addTool("browser__take_screenshot", { screenshot: true, handler: () => imageResult("QUJD", "image/png") })

    const res = await h.service.callDelegate({ task: "посмотри страницу", tools: ["browser__take_screenshot"] })
    expect(res.status).toBe("done")
    // Последний запрос к LLM обязан содержать user-сообщение с image_url data-URI.
    const last = s.requests[s.requests.length - 1].body as {
      messages: Array<{ role: string; content: unknown }>
    }
    const blocks = last.messages
      .filter((m) => Array.isArray(m.content))
      .flatMap((m) => m.content as Array<{ type?: string; image_url?: { url?: string } }>)
    const img = blocks.find((b) => b.type === "image_url")
    expect(img?.image_url?.url).toBe("data:image/png;base64,QUJD")
  })

  it("сквозной: при vision:none image_url в запросах НЕ появляется", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: '{"summary":"готово","steps":[]}' })
    const h = harness([{ id: "blind", baseUrl: s.baseUrl, vision: "none" }])
    h.host.addTool("fs__read", { handler: () => textResult("текст") })
    const res = await h.service.callDelegate({ task: "прочитай", tools: ["fs__read"] })
    expect(res.status).toBe("done")
    for (const r of s.requests) {
      const body = r.body as { messages?: Array<{ content: unknown }> }
      for (const m of body.messages ?? []) expect(Array.isArray(m.content)).toBe(false)
    }
  })
})
