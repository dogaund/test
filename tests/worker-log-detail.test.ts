/**
 * Д69: ПОЛНОТА лога диалога воркера — того, что панель показывает в разборе задачи.
 *
 * Пробел, из-за которого тесты появились: по логу нельзя было восстановить ход
 * диалога. Не хватало трёх вещей:
 *  1) намерения модели вызвать инструмент вместе с аргументами (в логе жили только
 *     РЕЗУЛЬТАТЫ, поэтому «модель спросила не то» и «инструмент вернул не то»
 *     выглядели одинаково);
 *  2) самих кадров при vision — оставалась лишь пометка «приложено изображений: N»,
 *     и проверить, что именно увидела модель, было нечем;
 *  3) честной отметки об усечении — текст молча обрывался, причём предел 2000
 *     символов срезал уже system-промпт.
 */
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult, imageResult } from "./helpers/fake-host"
import {
  WORKER_LOG_IMAGE_MAX_CHARS,
  WORKER_LOG_IMAGE_TOTAL_MAX_CHARS,
  WORKER_LOG_TEXT_MAX,
} from "../lib/mcp-hub/delegate/types"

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

describe("Д69 §1 вызов инструмента с аргументами", () => {
  it("в логе есть запись tool_call с именем и аргументами", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/секрет.txt", lines: 10 } }] },
      { kind: "text", text: finalReport("прочитал") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", { handler: () => textResult("содержимое") })

    const res = await h.service.callDelegate({ task: "прочитай файл", tools: ["fs__read"] })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    const call = task?.log.find((e) => e.role === "tool_call")
    expect(call).toBeDefined()
    expect(call?.tool).toBe("fs__read")
    // Аргументы дословно: по ним видно, ЧТО модель просила.
    expect(call?.args).toContain("/секрет.txt")
    expect(call?.args).toContain("10")
  })

  it("намерение записано ДАЖЕ если инструмент упал исключением", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "fs__read", args: { path: "/нет.txt" } }] },
      { kind: "text", text: finalReport("не смог") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])
    h.host.addTool("fs__read", {
      handler: () => {
        throw new Error("диск отвалился")
      },
    })

    const res = await h.service.callDelegate({ task: "прочитай файл", tools: ["fs__read"] })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    // Запись намерения делается ДО исполнения, поэтому упавший вызов не исчезает.
    expect(task?.log.some((e) => e.role === "tool_call" && e.tool === "fs__read")).toBe(true)
    // И результат-ошибка тоже виден — вместе они дают полную картину хода.
    expect(task?.log.some((e) => e.role === "tool" && e.text.includes("диск отвалился"))).toBe(true)
  })

  it("вызов вне whitelist тоже попадает в лог как намерение", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "shell__rm", args: { path: "/" } }] },
      { kind: "text", text: finalReport("отказано") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "удали всё", tools: [] })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    // Заблокированная попытка — самое интересное для разбора, её нельзя терять.
    expect(task?.log.some((e) => e.role === "tool_call" && e.tool === "shell__rm")).toBe(true)
  })
})

describe("Д69 §2 кадры vision в логе", () => {
  it("в логе лежат сами изображения, а не только их количество", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "browser__shot", args: {} }] },
      { kind: "text", text: finalReport("посмотрел") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, vision: "full" }])
    h.host.addTool("browser__shot", { handler: () => imageResult("aGVsbG8=", "image/png") })

    const res = await h.service.callDelegate({ task: "сделай снимок", tools: ["browser__shot"] })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    const withImages = task?.log.find((e) => e.images && e.images.length > 0)
    expect(withImages).toBeDefined()
    expect(withImages?.images?.[0]).toEqual({ mimeType: "image/png", data: "aGVsbG8=" })
  })

  it("слишком крупный кадр в журнал не попадает, но пометка об этом есть", async () => {
    const s = await server()
    s.enqueue(
      { kind: "tool_calls", calls: [{ name: "browser__shot", args: {} }] },
      { kind: "text", text: finalReport("посмотрел") },
    )
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, vision: "full" }])
    // Кадр сверх предела на запись: держать такое в памяти хаба нельзя.
    const huge = "A".repeat(WORKER_LOG_IMAGE_MAX_CHARS + 10)
    h.host.addTool("browser__shot", { handler: () => imageResult(huge, "image/png") })

    const res = await h.service.callDelegate({ task: "сделай снимок", tools: ["browser__shot"] })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    const entry = task?.log.find((e) => e.text.includes("приложено изображений"))
    expect(entry).toBeDefined()
    // Кадра нет — иначе одна задача способна съесть память процесса.
    expect(entry?.images).toBeUndefined()
    // Но факт пропажи назван прямо: молчание читалось бы как «модель не получала кадр».
    expect(entry?.text).toContain("в журнал не попало 1")
  })

  it("суммарный бюджет кадров задачи ограничен: старые кадры выгружаются", async () => {
    const s = await server()
    // Кадр берём у самого предела на запись, а вызовов — с запасом: воркер
    // упирается в собственные ограничения раньше, чем исполнит все ходы
    // (замер показал 12 кадров и 4.2 МБ на 30 вызовах — ниже бюджета, и
    // выгрузка законно не запускалась). Нужен объём, заведомо перекрывающий
    // WORKER_LOG_IMAGE_TOTAL_MAX_CHARS.
    const frame = "A".repeat(WORKER_LOG_IMAGE_MAX_CHARS)
    const calls = Math.ceil(WORKER_LOG_IMAGE_TOTAL_MAX_CHARS / frame.length) + 2
    for (let i = 0; i < calls; i++) {
      s.enqueue({ kind: "tool_calls", calls: [{ name: "browser__shot", args: { n: i } }] })
    }
    s.enqueue({ kind: "text", text: finalReport("посмотрел") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, vision: "full", maxContextTokens: 1_000_000 }])
    h.host.addTool("browser__shot", { handler: () => imageResult(frame, "image/png") })

    const res = await h.service.callDelegate({
      task: "снимай",
      tools: ["browser__shot"],
      // Лимит итераций живёт в budget: писать maxIterations верхним уровнем
      // бессмысленно — поле молча игнорировалось бы.
      budget: { maxIterations: calls + 2 },
    })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)
    const log = task?.log ?? []

    const totalChars = log.reduce(
      (sum, e) => sum + (e.images ?? []).reduce((s2, img) => s2 + img.data.length, 0),
      0,
    )
    // Главное: память задачи ограничена — именно это защищает хаб от OOM-kill.
    expect(totalChars).toBeLessThanOrEqual(WORKER_LOG_IMAGE_TOTAL_MAX_CHARS)
    // Свежие кадры сохранены: выгружаются старые, а не все подряд.
    expect(totalChars).toBeGreaterThan(0)
    // Выгрузка объявлена в тексте, а не сделана молча.
    expect(log.some((e) => e.text.includes("выгружены из журнала"))).toBe(true)
  })
})

describe("Д69 §3 честное усечение", () => {
  it("сверхдлинный ответ модели помечен исходной длиной, обычный — без пометки", async () => {
    const s = await server()
    // Берём именно ответ МОДЕЛИ: результаты инструментов режутся бюджетом
    // контекста до 8000 символов ещё до записи в лог (проверено при отладке
    // этого теста), поэтому усечение лога на них не воспроизводится.
    const huge = "щ".repeat(WORKER_LOG_TEXT_MAX + 500)
    s.enqueue({ kind: "text", text: huge }, { kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "ответь длинно" })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    const big = task?.log.find((e) => e.text.startsWith("щ"))
    expect(big).toBeDefined()
    // Показана честная исходная длина, а не молчаливый обрыв.
    expect(big?.fullChars).toBe(WORKER_LOG_TEXT_MAX + 500)
    expect(big?.text.length).toBe(WORKER_LOG_TEXT_MAX)

    // У обычных сообщений пометки нет — иначе UI пугал бы усечением всегда.
    const small = task?.log.find((e) => e.role === "user")
    expect(small?.fullChars).toBeUndefined()
  })

  it("system-промпт больше не обрывается на 2000 символах", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: finalReport("готово") })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true }])

    const res = await h.service.callDelegate({ task: "просто ответь" })
    const task = h.service.listTasks().find((t) => t.id === res.task_id)

    const sys = task?.log.find((e) => e.role === "system")
    expect(sys).toBeDefined()
    // Прежний предел 2000 срезал системный промпт; теперь он влезает целиком.
    expect(sys?.fullChars).toBeUndefined()
    expect(sys!.text.length).toBeGreaterThan(1000)
  })
})
