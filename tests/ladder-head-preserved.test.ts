/**
 * К1: инвариант головы истории при сжатии.
 *
 * По ТЗ выжимка ступени 2/3 заменяет блок МЕЖДУ «system + исходная постановка
 * задачи» и дословным хвостом. Регрессия, которую закрывают эти тесты: середина
 * начиналась с индекса 1, т.е. в выжимку уходила сама постановка задачи — после
 * первого же сжатия модель узнавала цель работы из собственного пересказа и
 * начинала дрейфовать от задания.
 */
import { describe, it, expect } from "vitest"
import { WorkerSession } from "@/lib/mcp-hub/delegate/worker"
const HISTORY_SAMPLES = 6
import type { WorkerLLMClient, WorkerCompletion } from "@/lib/mcp-hub/delegate/llm-client"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"

const TASK = "Починить пагинацию в списке заказов и не сломать фильтры"

/** Выжимка, которая проходит validateSummary: связная, ≥3× короче блока. */
const GOOD_SUMMARY =
  "Изучены компоненты списка заказов и текущая логика пагинации. " +
  "Найдена причина сбоя: смещение считается от отфильтрованного массива. " +
  "Дальше нужно перенести расчёт смещения на уровень запроса."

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
    text: text === GOOD_SUMMARY ? JSON.stringify({ goal: [{ text, sources: ['s1'], status: 'unknown' }], constraints: [], decisions: [], actions: [], artifacts: [], checks: [], pending: [] }) : text,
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

function makeSession(client: WorkerLLMClient, overrides: Partial<ConstructorParameters<typeof WorkerSession>[2]> = {}): WorkerSession {
  return new WorkerSession(client, fakeHost(), {
    request: { task: TASK, context: "монорепозиторий, Next.js" },
    visionMode: "none",
    toolCalling: "native",
    maxIterations: 20,
    maxOutputTokens: 2048,
    autoCompressHistory: true,
    contextTokens: 32_768,
    signal: new AbortController().signal,
    ...overrides,
  })
}

/** Раздувает историю так, чтобы средний блок заведомо был непустым. */
function growHistory(s: WorkerSession, messages: number): void {
  for (let i = 0; i < messages; i++) {
    ;(s as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as {messages: import('@/lib/mcp-hub/delegate/llm-client').ChatMessage[]}).messages.push({role:'assistant',content:`шаг ${i}: ` + "подробный отчёт об изменениях и наблюдениях. ".repeat(40)})
  }
}

describe("К1: исходная постановка задачи остаётся дословной после сжатия", () => {
  it("ступень 2 заменяет только середину: messages[0] и messages[1] неизменны", async () => {
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)))
    const before = s.historySnapshot()
    const systemBefore = before[0].content
    const taskBefore = before[1].content
    // Постановка задачи действительно содержит текст задания — иначе тест
    // проверял бы не то, что нужно.
    expect(taskBefore).toContain(TASK)

    growHistory(s, HISTORY_SAMPLES + 6)
    const tailBefore=s.historySnapshot().slice(-7)
    expect(await s.runLadder("context-400")).toBe(true)

    const after = s.historySnapshot()
    // State is an ephemeral request suffix; the system cache prefix is immutable.
    expect(after[0].content).toBe(systemBefore)
    expect(after.some(message=>message.economyState)).toBe(false)
    expect(after[2].content).not.toContain("СОСТОЯНИЕ ЗАДАЧИ")
    // А вот постановка задачи не перерисовывается вообще — только дословно.
    expect(after[1].content).toBe(taskBefore)
    // Сразу за головой — вставленная выжимка, а не остаток старой середины.
    expect(after[2].content).toContain("СЖАТАЯ ИСТОРИЯ")
    expect(after[2].content).toContain("Найдена причина сбоя")
    // The complete budgeted tail stays verbatim, not just its last message.
    expect(after.length).toBe(10)
    expect(after.slice(3)).toEqual(tailBefore)
  })

  it("ступень 3 (скриптовый fallback) тоже сохраняет голову дословно", async () => {
    // Модель отдаёт мусор → выжимка не проходит валидацию → ступень 3.
    const s = makeSession(fakeClient(() => completion("нет")))
    const taskBefore = s.historySnapshot()[1].content

    growHistory(s, HISTORY_SAMPLES + 6)
    expect(await s.runLadder("context-400")).toBe(true)

    const after = s.historySnapshot()
    expect(after[1].content).toBe(taskBefore)
    expect(after[2].content).toContain("ступень 3")
  })

  it("повторное сжатие не съедает постановку задачи и на втором проходе", async () => {
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)))
    const taskBefore = s.historySnapshot()[1].content

    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder("context-400")
    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder("context-400")

    const after = s.historySnapshot()
    expect(after[1].content).toBe(taskBefore)
    expect(after[1].content).toContain(TASK)
    expect(s.compressions).toBe(2)
  })

  it("когда сжимать нечего (голова + хвост), ладдер честно возвращает false", async () => {
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)))
    // Сообщений меньше, чем голова + хвост → середина пустая.
    growHistory(s, 2)
    expect(await s.runLadder("preflight-hard")).toBe(false)
    // Ничего не потеряно: история осталась как была.
    expect(s.historySnapshot()[1].content).toContain(TASK)
  })
})

describe('общий суммаризатор worker: полнота и отмена', () => {
  it('не принимает даже завершённый JSON с finishReason=length', async () => {
    let calls = 0
    const s = makeSession(fakeClient(() => { calls++; return { ...completion(GOOD_SUMMARY), finishReason: 'length' } }))
    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder('context-400')
    expect(calls).toBe(3)
    expect(s.historySnapshot()[2].content).toContain('ступень 3')
    expect(s.historySnapshot()[2].content).not.toContain('Найдена причина сбоя')
  })

  it('повторяет обрезанный ответ из оригиналов и учитывает оба вызова', async () => {
    let calls = 0, starts = 0, ends = 0
    const s = makeSession(fakeClient(() => ({ ...completion(GOOD_SUMMARY), finishReason: ++calls === 1 ? 'length' : 'stop' })), {
      onRequestStart: () => { starts++ }, onRequestEnd: () => { ends++ },
    })
    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder('context-400')
    expect([calls, starts, ends]).toEqual([2, 2, 2])
    expect(s.tokensIn).toBe(200)
    expect(s.tokensOut).toBe(100)
    expect(s.historySnapshot()[2].content).toContain('ступень 2')
  })

  it('при отказе одного чанка не применяет успешную часть вместо всей истории', async () => {
    let calls = 0
    const s = makeSession(fakeClient(() => {
      if (++calls === 2) throw Object.assign(new Error('quota'), { status: 429 })
      return completion(GOOD_SUMMARY)
    }), { contextTokens: 8192 })
    growHistory(s, HISTORY_SAMPLES + 45)
    await s.runLadder('context-400')
    expect(calls).toBe(2)
    expect(s.historySnapshot()[2].content).toContain('ступень 3')
    expect(s.historySnapshot()[2].content).not.toContain('Найдена причина сбоя')
    expect(s.historyArchive.size).toBeGreaterThan(0)
  })

  it('отмена не заменяет историю поздним ответом или скриптовым fallback', async () => {
    const abort = new AbortController()
    const s = makeSession(fakeClient(() => { abort.abort(); return completion(GOOD_SUMMARY) }), { signal: abort.signal })
    growHistory(s, HISTORY_SAMPLES + 6)
    const before = s.historySnapshot()
    expect(await s.runLadder('context-400')).toBe(false)
    expect(s.historySnapshot()).toEqual(before)
    expect(s.historyArchive.size).toBe(0)
  })

  it('освобождает резерв и флаг служебного вызова при ошибке пейсера', async () => {
    let starts = 0, ends = 0, calls = 0
    const s = makeSession(fakeClient(() => { calls++; return completion(GOOD_SUMMARY) }), {
      onRequestStart: () => { starts++; throw new Error('pacing cancelled') },
      onRequestEnd: () => { ends++ },
    })
    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder('context-400')
    expect([starts, ends, calls]).toEqual([1, 1, 0])
    expect((s as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as { internalCallActive: boolean }).internalCallActive).toBe(false)
  })

  it('не ограничивает ответ прежним служебным потолком 1200 токенов', async () => {
    let reservedOutput = 0
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)), {
      maxOutputTokens: 8192,
      onRequestStart: request => { reservedOutput = request?.maxOutputTokens ?? 0 },
    })
    growHistory(s, HISTORY_SAMPLES + 6)
    await s.runLadder('context-400')
    expect(reservedOutput).toBeGreaterThan(1200)
    expect(reservedOutput).toBeLessThanOrEqual(8192)
    expect(s.historySnapshot()[2].content).toContain('ступень 2')
  })
})

describe("К3: оценка промпта не удваивает постановку задачи", () => {
  it("historyChars уже включает system и постановку задачи", () => {
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)))
    const snap = s.historySnapshot()
    const headChars = (snap[0].content?.length ?? 0) + (snap[1].content?.length ?? 0)
    // Именно поэтому сервис не имеет права прибавлять к historyChars отдельно
    // посчитанные символы промпта: постановка задачи попала бы в оценку дважды.
    expect(s.historyChars()).toBe(headChars)
    expect(s.historyChars()).toBeGreaterThan(TASK.length)
  })

  it("historySnapshot — копия: мутация извне не портит состояние сессии", () => {
    const s = makeSession(fakeClient(() => completion(GOOD_SUMMARY)))
    const before = s.historyChars()
    const snap = s.historySnapshot()
    ;(snap[1] as { content?: string }).content = ""
    expect(s.historyChars()).toBe(before)
  })
})
