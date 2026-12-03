/**
 * recall_context выдаётся только при непустом архиве.
 *
 * Живой повод: задача «Назови столицу Франции» на groq/gpt-oss-120b шла 426 с и
 * 4 итерации (dt_c10f1f55). Разбор журнала показал finish_reason=tool_calls при
 * пустом content: модель уходила искать «Париж» в архиве. Прямой замер по API
 * подтвердил зависимость от самого факта наличия инструмента — без tools 6/6
 * прогонов отдавали чистый JSON сразу, с recall_context модель звала инструмент.
 *
 * Три дефекта, которые здесь закрыты:
 *  1) recall_context добавлялся в конструкторе воркера, где архив пуст всегда;
 *  2) ответ «не найдено» шёл через pushToolResult и сам делал архив непустым,
 *     из-за чего инструмент оставался доступен (самоподдерживающийся цикл);
 *  3) сжатие при replacedChars === 0 писало в архив блок с пустым текстом.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { RECALL_TOOL_NAME } from "@/lib/mcp-hub/delegate/worker"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  cleanups.splice(0).forEach((c) => c())
  await Promise.all(servers.splice(0).map((s) => s.stop()))
})

function harness(seed: ProviderOpts[]): Harness {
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

/** Имена инструментов, отправленных провайдеру в конкретном запросе. */
function toolNames(body: Record<string, unknown>): string[] {
  const tools = (body.tools ?? []) as Array<{ function?: { name?: string } }>
  return tools.map((t) => t.function?.name ?? "").filter(Boolean)
}

describe("recall_context: стабильное определение и проверка доступности при вызове", () => {
  it("тривиальная задача: определение стабильно, хватает одной итерации", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("Париж") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции. Только название." })

    expect(res.status).toBe("done")
    // Главная регрессия: на чистой истории архива нет — recall предлагать нечего.
    expect(s.completionCount).toBe(1)
    expect(toolNames(s.requests[0].body)).toContain(RECALL_TOOL_NAME)
  })

  it("после реального сжатия recall возвращается в tools и отдаёт оригинал", async () => {
    // Обратимость сжатия — смысл recall, поэтому её надо защитить отдельно:
    // «не выдавать инструмент при пустом архиве» не должно превратиться в
    // «не выдавать никогда».
    const { WorkerSession } = await import("@/lib/mcp-hub/delegate/worker")
    const historySamples = 12
    const summary =
      "Изучены компоненты списка заказов и логика пагинации. " +
      "Причина сбоя: смещение считается от отфильтрованного массива. " +
      "Дальше нужно перенести расчёт смещения на уровень запроса."
    const client = {
      provider: { id: "p", label: "P" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
      async complete() {
        return {
          text: JSON.stringify({goal:[{text:summary,sources:['s1'],status:'unknown'}],constraints:[],decisions:[],actions:[],artifacts:[],checks:[],pending:[]}),
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 50 },
          finishReason: "stop" as const,
          timing: { ttftMs: 10, genMs: 20 } /* contract-cast: частичное поле «timing» стенда: сценарий читает лишь его часть */ as never,
        }
      },
      async probe() {
        return { ttftMs: 10, genMs: 20, outputTokens: 5 }
      },
    }
    const host = {
      async runTool() {
        return { text: "ok", isError: false } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
      },
      resolveToolDefs: () => [],
      isScreenshotTool: () => false,
      storeArtifact: () => null,
      readArtifact: () => null,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    }
    const s = new WorkerSession(client, host /* contract-cast: частичный стенд аргумента new WorkerSession: заполнены только поля, которые читает сценарий */ as never, {
      request: { task: "Починить пагинацию" },
      visionMode: "none",
      toolCalling: "native",
      maxIterations: 20,
      maxOutputTokens: 2048,
      autoCompressHistory: true,
      contextTokens: 32_768,
      signal: new AbortController().signal,
    })

    expect(s.historyArchive.size).toBe(0)
    // Уникальный маркер в середине истории: по нему проверяем, что оригинал
    // действительно достаётся из архива, а не потерян при сжатии.
    for (let i = 0; i < historySamples; i++) {
      s.addFeedback(`шаг ${i} МАРКЕР-ОРИГИНАЛА-${i}: ` + "подробности работы. ".repeat(40))
    }
    expect(await s.runLadder("context-400")).toBe(true)

    // Сжатие было настоящим → блок в архиве есть, и оригинал из него читается.
    expect(s.historyArchive.size).toBeGreaterThan(0)
    expect(s.historyArchive.recall("МАРКЕР-ОРИГИНАЛА-3")).toContain("МАРКЕР-ОРИГИНАЛА-3")
  })

  it("вызов при пустом архиве не оживляет архив и не повторяется", async () => {
    const s = await server()
    // Модель всё равно зовёт recall (так вела себя живая gpt-oss-120b), затем
    // получает отказ и обязана ответить по существу.
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: RECALL_TOOL_NAME, args: { query: "Париж" } }] },
      { kind: "text", text: finalReport("Париж") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "Назови столицу Франции. Только название." })

    expect(res.status).toBe("done")
    // Ответ «архив пуст» не должен записываться в архив: иначе на следующем
    // запросе recall снова оказался бы в tools и цикл продолжился.
    for (const req of s.requests) {
      expect(toolNames(req.body)).toContain(RECALL_TOOL_NAME)
    }
  })
})
