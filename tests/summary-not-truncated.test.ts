/**
 * Ответ заказчику не должен теряться по дороге.
 *
 * Регрессия, которую закрывают эти тесты: summary резался на 1000 символах, а в
 * инструкции моделе стояла та же цифра. Длинный результат (перевод, функция,
 * отчёт) обрубался на середине — причём молча: заказчик получал огрызок, внешне
 * похожий на полный ответ. Проверяем ВСЮ цепочку до `attempt.summary`, а не
 * отдельную функцию: лимит живёт в двух местах (промпт и срез), и разъехаться
 * они могут независимо.
 */
import { describe, it, expect } from "vitest"
import { WorkerSession } from "@/lib/mcp-hub/delegate/worker"
import type { WorkerLLMClient, WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"

function fakeClient(onComplete: () => WorkerCompletion): WorkerLLMClient {
  return {
    provider: { id: "p", label: "P" } /* contract-cast: частичное поле «provider» стенда: сценарий читает лишь его часть */ as never,
    async complete() {
      return onComplete()
    },
    async probe() {
      return { ttftMs: 10, genMs: 20, outputTokens: 5 }
    },
  }
}

function completion(text: string): WorkerCompletion {
  return {
    text,
    toolCalls: [],
    usage: { inputTokens: 100, outputTokens: 50 },
    finishReason: "stop",
    timing: { ttftMs: 10, genMs: 20 } /* contract-cast: частичное поле «timing» стенда: сценарий читает лишь его часть */ as never,
  }
}

function fakeHost(): DelegateHost {
  return {
    async runTool() {
      return { text: "ok", isError: false } /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never
    },
    resolveToolDefs: () => [],
    isScreenshotTool: () => false,
    storeArtifact: () => null,
    readArtifact: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
}

function makeSession(client: WorkerLLMClient): WorkerSession {
  return new WorkerSession(client, fakeHost(), {
    request: { task: "Перевести раздел документации целиком" },
    visionMode: "none",
    toolCalling: "native",
    maxIterations: 4,
    maxOutputTokens: 4096,
    autoCompressHistory: false,
    contextTokens: 32_768,
    signal: new AbortController().signal,
  })
}

/** Отчёт модели с ответом заданной длины. */
function reportWithSummary(len: number): string {
  // Осмысленный текст, а не повтор одного символа: JSON.stringify экранирует
  // кавычки, и на «живом» тексте проверка ближе к реальности.
  const body = "Пункт документации с пояснением и примером использования. ".repeat(Math.ceil(len / 58)).slice(0, len)
  return JSON.stringify({ summary: body, steps: [{ n: 1, step: "перевод", done_when: "готово" }] })
}

describe("ответ заказчику не обрезается", () => {
  it("длинный ответ (3500 симв.) доходит целиком", async () => {
    const sent = reportWithSummary(3500)
    const expected = JSON.parse(sent).summary as string
    const s = makeSession(fakeClient(() => completion(sent)))
    const attempt = await s.run()
    expect(attempt.jsonError).toBeNull()
    // Побайтовое совпадение с отправленным — «целиком», а не «почти целиком».
    expect(attempt.summary).toBe(expected)
    expect(attempt.summary.length).toBe(3500)
  })

  it("ровно на границе 4000 симв. ничего не теряется", async () => {
    const s = makeSession(fakeClient(() => completion(reportWithSummary(4000))))
    const attempt = await s.run()
    expect(attempt.summary.length).toBe(4000)
  })

  it("прежний лимит 1000 больше не режет", async () => {
    const s = makeSession(fakeClient(() => completion(reportWithSummary(2500))))
    const attempt = await s.run()
    // Ровно 1000 — подпись старой регрессии.
    expect(attempt.summary.length).not.toBe(1000)
    expect(attempt.summary.length).toBe(2500)
  })

  it("инструкция моделе и срез в коде называют ОДНО число", async () => {
    // Расхождение = молчаливая потеря: модель самоограничивается по промпту
    // задолго до того, как срез что-то отрежет.
    const s = makeSession(fakeClient(() => completion(reportWithSummary(100))))
    const systemPrompt = s.historySnapshot()[0].content ?? ""
    expect(systemPrompt).not.toMatch(/(?:4000|1000) символов/)
    const large = makeSession(fakeClient(() => completion(reportWithSummary(12000))))
    expect((await large.run()).summary.length).toBe(12000)
  })
})
