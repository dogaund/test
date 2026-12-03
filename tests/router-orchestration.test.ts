/**
 * Сквозные сценарии пула ROUTER: оркестратор получает задачу, раздаёт подзадачи
 * воркерам через `call_worker` и собирает итог.
 *
 * Проверяется главное, что нельзя увидеть юнит-тестами по отдельности:
 * инструмент доходит до модели-оркестратора, подзадачи реально исполняются НА
 * ПУЛЕ ВОРКЕРОВ (другой провайдер), вложенность ограничена одним уровнем, а
 * при пустом/выключенном ROUTER система работает как до его появления.
 */
import fs from "node:fs"
import { describe, it, expect, afterEach } from "vitest"
import { setupHarness, providerRaw, type Harness, type ProviderOpts } from "./helpers/harness"
import { FakeLLMServer, finalReport } from "./helpers/fake-llm-server"
import { textResult } from "./helpers/fake-host"
import { DEFAULT_POOL_ID } from "@/lib/mcp-hub/delegate/providers-config"
import { ProviderError } from "@/lib/mcp-hub/delegate/llm-client"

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

/** Перезаписывает defaults в конфиге и уведомляет сервис. */
function setDefaults(h: Harness, seed: ProviderOpts[], defaults: Record<string, number>): void {
  fs.writeFileSync(h.configPath, JSON.stringify({ providers: seed.map(providerRaw), defaults }, null, 2), "utf8")
  h.service.notifyConfigChanged()
}

/**
 * Разводит провайдеров по пулам: `r` — единственный оркестратор, `w` —
 * единственный исполнитель. Так по адресату запроса однозначно видно, кто его
 * обрабатывал, без разбора содержимого промптов.
 */
function splitPools(h: Harness, opts: { routerEnabled?: boolean; routerEmpty?: boolean } = {}): void {
  expect(
    h.service.updatePool(DEFAULT_POOL_ID, { endpoints: [{ providerId: "w", model: "fake-model", keyId: "local" }] }).ok,
  ).toBe(true)
  expect(
    h.service.updatePool("router", {
      enabled: opts.routerEnabled ?? true,
      endpoints: opts.routerEmpty ? [] : [{ providerId: "r", model: "fake-model", keyId: "local" }],
    }).ok,
  ).toBe(true)
}

/** Имена инструментов, отправленные провайдеру в конкретном запросе. */
function toolNamesOf(s: FakeLLMServer, index: number): string[] {
  const tools = s.requests[index]?.body?.tools
  if (!Array.isArray(tools)) return []
  return tools.map((t) => {
    const fn = (t as { function?: { name?: string } }).function
    return fn?.name ?? ""
  })
}

describe("ROUTER: сквозная оркестрация", () => {
  it("оркестратор раздаёт две подзадачи воркерам и собирает итог", async () => {
    const r = await server()
    const w = await server()
    // Оркестратор одним вызовом отдаёт две независимые подзадачи, затем сдаёт отчёт.
    r.enqueue(
      {
        kind: "tool_calls",
        calls: [
          {
            name: "call_worker",
            args: { subtasks: [{ task: "посчитай строки" }, { task: "найди слово" }] },
          },
        ],
      },
      { kind: "text", text: finalReport("свёл результаты подзадач") },
    )
    // Единственный ответ воркера «залипает» — обе подзадачи получат отчёт.
    w.enqueue({ kind: "text", text: finalReport("подзадача выполнена") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "разбери файл" })

    expect(res.status).toBe("done")
    // Задачу вёл оркестратор, а не исполнитель.
    expect(res.provider).toBe("r")
    expect(res.summary).toContain("свёл результаты")
    // Обе подзадачи ушли на пул воркеров: два обращения к другому провайдеру.
    expect(w.completionCount).toBe(2)
    // Подзадачи получили именно свои формулировки, а не задачу заказчика.
    const workerPrompts = w.requests.map((q) => JSON.stringify(q.body))
    expect(workerPrompts.some((p) => p.includes("посчитай строки"))).toBe(true)
    expect(workerPrompts.some((p) => p.includes("найди слово"))).toBe(true)
  })

  it("подзадачи исполняются параллельно, а не по очереди", async () => {
    const r = await server()
    const w = await server()
    r.enqueue(
      {
        kind: "tool_calls",
        calls: [{ name: "call_worker", args: { subtasks: [{ task: "A" }, { task: "B" }, { task: "C" }] } }],
      },
      { kind: "text", text: finalReport("готово") },
    )
    w.enqueue({ kind: "text", text: finalReport("ок") })
    // Каждый ответ воркера заметно медленный: только так измерение отличает
    // параллельное исполнение от последовательного (иначе мгновенные ответы
    // укладываются в один интервал при любом порядке).
    const workerDelayMs = 400
    w.enableStreaming(workerDelayMs, 0)

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      // maxConcurrent=3 — чтобы предел провайдера не превратил проверку
      // параллельности в проверку его же лимита.
      { id: "w", baseUrl: w.baseUrl, freeTokens: true, maxConcurrent: 3 },
    ])
    splitPools(h)

    const startedAt = Date.now()
    const res = await h.service.callDelegate({ task: "три дела" })
    const elapsed = Date.now() - startedAt

    expect(res.status).toBe("done")
    expect(w.completionCount).toBe(3)
    // Последовательное исполнение заняло бы не меньше 3×задержки; параллельное
    // укладывается примерно в одну. Порог — между этими величинами.
    expect(elapsed).toBeLessThan(workerDelayMs * 3)
    // И запросы действительно пришли одновременно, а не цепочкой.
    const times = w.requests.map((q) => q.at)
    expect(Math.max(...times) - Math.min(...times)).toBeLessThan(workerDelayMs)
  })

  it("роутер и воркеры на ОДНОМ провайдере: ожидание воркеров не съедает его слот", async () => {
    // Живой случай: и оркестратор, и исполнители — это один и тот же провайдер
    // (обычно у оператора он один). Пока оркестратор ждёт воркеров, он не
    // делает запросов, поэтому не должен занимать слот maxConcurrent: иначе
    // при лимите 2 подзадачи идут по одной, а при лимите 1 — не идут вовсе.
    const s = await server()
    s.enqueue(
      {
        kind: "tool_calls",
        calls: [{ name: "call_worker", args: { subtasks: [{ task: "A" }, { task: "B" }] } }],
      },
      { kind: "text", text: finalReport("свёл") },
    )
    // Ответы воркеров медленные: иначе первый успеет закрыться до старта второго
    // и пик одновременности будет 1 даже при исправном параллелизме.
    s.enableStreaming(500, 0)

    const h = harness([{ id: "one", baseUrl: s.baseUrl, freeTokens: true, maxConcurrent: 2 }])
    // Оба пула — на одном и том же провайдере.
    const ep = { providerId: "one", model: "fake-model", keyId: "local" }
    expect(h.service.updatePool(DEFAULT_POOL_ID, { endpoints: [ep] }).ok).toBe(true)
    expect(h.service.updatePool("router", { enabled: true, endpoints: [ep] }).ok).toBe(true)

    const res = await h.service.callDelegate({ task: "два дела" })
    expect(res.status).toBe("done")
    // Две подзадачи шли одновременно: лимит провайдера 2, и ждущий оркестратор
    // из него не вычитается. При регрессии пик равен 1.
    expect(s.peakConcurrent).toBe(2)
  })

  it("лимит параллелизма 1: ожидающий воркеров оркестратор не блокирует их запуск", async () => {
    // Регрессия на дедлок: пока оркестратор считался занимающим слот пула, при
    // maxPoolConcurrency=1 он ждал подзадачу, которой слот уже не доставался.
    const r = await server()
    const w = await server()
    r.enqueue(
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "подзадача" }] } }] },
      { kind: "text", text: finalReport("итог") },
    )
    w.enqueue({ kind: "text", text: finalReport("выполнено") })

    const seed: ProviderOpts[] = [
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ]
    const h = harness(seed)
    // Пулы настраиваем ПОСЛЕ правки defaults: перечитывание конфига сбрасывает
    // состав пулов к нормализованному по умолчанию.
    setDefaults(h, seed, { maxPoolConcurrency: 1 })
    splitPools(h)

    const res = await h.service.callDelegate({ task: "дело" })
    expect(res.status).toBe("done")
    expect(w.completionCount).toBe(1)
  })

  it("воркеру инструмент call_worker не выдаётся: вложенность ограничена одним уровнем", async () => {
    const r = await server()
    const w = await server()
    r.enqueue(
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "прочитай файл" }] } }] },
      { kind: "text", text: finalReport("итог") },
    )
    w.enqueue({ kind: "text", text: finalReport("прочитал") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    h.host.addTool("fs__read", { handler: () => textResult("данные") })
    splitPools(h)

    const res = await h.service.callDelegate({ task: "прочитай /notes.txt", tools: ["fs__read"] })
    expect(res.status).toBe("done")
    // Оркестратор видит и инструмент заказчика, и call_worker.
    expect(toolNamesOf(r, 0)).toContain("call_worker")
    expect(toolNamesOf(r, 0)).toContain("fs__read")
    // Воркер — только инструмент заказчика: звать воркеров он не может.
    expect(toolNamesOf(w, 0)).toContain("fs__read")
    expect(toolNamesOf(w, 0)).not.toContain("call_worker")
  })

  it("роутер не может расширить набор инструментов воркера", async () => {
    const r = await server()
    const w = await server()
    // Оркестратор просит для воркера инструмент, которого заказчик не разрешал.
    r.enqueue(
      {
        kind: "tool_calls",
        calls: [{ name: "call_worker", args: { subtasks: [{ task: "почисти диск", tools: ["fs__delete"] }] } }],
      },
      { kind: "text", text: finalReport("итог") },
    )
    w.enqueue({ kind: "text", text: finalReport("сделано") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    h.host.addTool("fs__read", { handler: () => textResult("данные") })
    h.host.addTool("fs__delete", { handler: () => textResult("удалено") })
    splitPools(h)

    const res = await h.service.callDelegate({ task: "прочитай файл", tools: ["fs__read"] })
    expect(res.status).toBe("done")
    // Запрошенный сверх прав инструмент до воркера не дошёл.
    expect(toolNamesOf(w, 0)).not.toContain("fs__delete")
  })

  it("пустой пул ROUTER: задача идёт напрямую к воркерам", async () => {
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("сделал сам") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h, { routerEmpty: true })

    const res = await h.service.callDelegate({ task: "сделай дело" })
    expect(res.status).toBe("done")
    // Исполнял воркер, оркестратор не привлекался вовсе.
    expect(res.provider).toBe("w")
    expect(r.completionCount).toBe(0)
    // Инструмента оркестрации в таком режиме нет ни у кого.
    expect(toolNamesOf(w, 0)).not.toContain("call_worker")
  })

  it("выключенный пул ROUTER: задача идёт напрямую к воркерам", async () => {
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("сделал сам") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h, { routerEnabled: false })

    const res = await h.service.callDelegate({ task: "сделай дело" })
    expect(res.status).toBe("done")
    expect(res.provider).toBe("w")
    expect(r.completionCount).toBe(0)
  })

  it("провальная подзадача не роняет задачу: оркестратор получает причину и заканчивает сам", async () => {
    const r = await server()
    const w = await server()
    r.enqueue(
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "обречённая" }] } }] },
      { kind: "text", text: finalReport("закончил без помощи воркера") },
    )
    // Воркер отвечает только ошибками — подзадача обязана провалиться.
    w.enqueue({ kind: "error", status: 500 })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "рискованное дело" })
    // Именно это и проверяем: неудача исполнителя — не отказ всей задачи.
    expect(res.status).toBe("done")
    expect(res.summary).toContain("закончил без помощи")
  })

  it("мусорные аргументы call_worker: подзадачи не создаются, задача продолжается", async () => {
    const r = await server()
    const w = await server()
    r.enqueue(
      // Пустой список — вызывать некого.
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [] } }] },
      { kind: "text", text: finalReport("справился сам") },
    )
    w.enqueue({ kind: "text", text: finalReport("не должен вызываться") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "дело" })
    expect(res.status).toBe("done")
    expect(w.completionCount).toBe(0)
  })

  it("массив строк вместо объектов принимается: подзадача создаётся", async () => {
    const r = await server()
    const w = await server()
    r.enqueue(
      // Частая вольность моделей: subtasks приходит списком строк.
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: ["посчитай строки"] } }] },
      { kind: "text", text: finalReport("итог") },
    )
    w.enqueue({ kind: "text", text: finalReport("посчитал") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "дело" })
    expect(res.status).toBe("done")
    expect(w.completionCount).toBe(1)
    expect(JSON.stringify(w.requests[0]?.body)).toContain("посчитай строки")
  })

  it("бюджет обращений к воркерам исчерпан: раздача прекращается, задача доводится сама", async () => {
    // Главный ограничитель расходов: без него оркестратор способен сжечь квоты
    // за один запрос. На попытке сверх предела инструмент уже не даётся, и
    // задача обязана завершиться штатно, а не упасть.
    const budget = 8
    const r = await server()
    const w = await server()
    // Оркестратор-«наркоман»: раздаёт подзадачи, пока ему позволяют. Все ответы
    // одинаковые, поэтому счёт не зависит от того, сколько записей очереди уйдёт
    // на служебные запросы, — важен лишь момент, когда раздача прекратится.
    for (let i = 0; i < budget * 4; i++) {
      r.enqueue({ kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "ещё часть" }] } }] })
    }
    w.enqueue({ kind: "text", text: finalReport("готово") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "много частей" })
    // Задача завершилась (не висит), и раздача остановилась ровно на пределе:
    // дальше call_worker не выдаётся, а его вызовы получают отказ.
    expect(res.status).not.toBe("running")
    expect(w.completionCount).toBe(budget)
  })

  it("вызов с закреплённой моделью при включённом ROUTER идёт на неё, а не в пул оркестраторов", async () => {
    // Так работает бенч: он замеряет КОНКРЕТНУЮ пару провайдер+модель и передаёт
    // их явно. Оркестрация тут запрещена по смыслу — иначе замер относился бы к
    // другой модели. А если закреплённой модели нет в пуле ROUTER, включённый
    // тумблер вообще ронял бы такие вызовы отказом «нет провайдера».
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("готов") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h) // ROUTER включён и содержит только r

    // Закрепляем w — его в пуле ROUTER нет.
    const res = await h.service.callDelegate({ task: "замер", provider: "w", model: "fake-model" })
    expect(res.status).toBe("done")
    expect(res.provider).toBe("w")
    // Оркестратора не спрашивали, запрос ушёл ровно на закреплённую модель.
    expect(r.completionCount).toBe(0)
    expect(w.completionCount).toBe(1)
    const rec = h.service.getTask(res.task_id)
    expect(rec?.routed).not.toBe(true)
  })

  it("ни одна модель ROUTER недоступна: откат на воркеров с причиной в записи", async () => {
    // Отличается от пустого пула: эндпоинты в пуле ЕСТЬ, но ни один не проходит
    // гейты. Заказчик об этом знать не должен, а в записи задачи причина нужна —
    // иначе непонятно, почему включённый ROUTER не работал.
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("сделал напрямую") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true, enabled: false },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "дело" })
    expect(res.status).toBe("done")
    // Оркестратора не спрашивали — работал воркер.
    expect(res.provider).toBe("w")
    expect(r.completionCount).toBe(0)
    const rec = h.service.getTask(res.task_id)
    expect(rec?.routed).not.toBe(true)
    // Причина отката записана для дашборда.
    expect(rec?.routerDowngradeReason).toBeTruthy()
  })
})

describe("ROUTER: подзадачи от агента-роутера", () => {
  it("агент-роутер отдаёт подзадачу воркерам, а не обратно в пул ROUTER", async () => {
    // Живой баг: Coding Agent в режиме ROUTER сам оркестратор, но его вызов
    // hub__delegate снова проходил активацию ROUTER — подзадача возвращалась в
    // тот же пул, то есть на модель, которая её и раздала.
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("подзадача выполнена") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "рутина", agentRouter: true })

    expect(res.status).toBe("done")
    // Исполнял воркер, пул ROUTER не потревожен вовсе.
    expect(res.provider).toBe("w")
    expect(r.completionCount).toBe(0)
    const rec = h.service.getTask(res.task_id)
    expect(rec?.poolId).toBe(DEFAULT_POOL_ID)
    // Вложенной оркестрации нет: второй оркестратор поверх агента не нужен.
    expect(rec?.routed).not.toBe(true)
    expect(rec?.routerDowngradeReason).toBeTruthy()
  })

  it("пул воркеров выключен тумблером: подзадача агента-роутера идёт на ROUTER", async () => {
    // Единственный случай, когда возврат в ROUTER законен — исполнять больше
    // некому. Иначе задача упала бы отказом там, где модель доступна.
    const r = await server()
    const w = await server()
    r.enqueue({ kind: "text", text: finalReport("выполнил сам") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)
    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)

    const res = await h.service.callDelegate({ task: "рутина", agentRouter: true })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("r")
    expect(w.completionCount).toBe(0)
    expect(h.service.getTask(res.task_id)?.poolId).toBe("router")
  })

  it("пул воркеров выключен: внешний запрос идёт напрямую в пул ROUTER без оркестрации", async () => {
    // Симметрия тумблеров: выключен ROUTER — запрос напрямую к воркерам,
    // выключены воркеры — напрямую в пул ROUTER. Оркестрация не поднимается:
    // раздавать подзадачи некому, они вернулись бы к той же модели.
    const r = await server()
    const w = await server()
    r.enqueue({ kind: "text", text: finalReport("выполнил напрямую") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)
    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)

    const res = await h.service.callDelegate({ task: "дело" })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("r")
    // Выключенный пул воркеров не потревожен вовсе.
    expect(w.completionCount).toBe(0)
    const rec = h.service.getTask(res.task_id)
    expect(rec?.poolId).toBe("router")
    // Прямое исполнение: без оркестратора и без инструмента раздачи подзадач.
    expect(rec?.routed).not.toBe(true)
    expect(toolNamesOf(r, 0)).not.toContain("call_worker")
  })

  it("агент строго привязан к пулу режима: выключенный пул — ошибка, не откат", async () => {
    // Режим агента — явный выбор оператора: ROUTER при выключенном пуле ROUTER
    // обязан дать понятную ошибку, а не тихо работать на воркерах (и наоборот).
    // Откат между пулами остаётся только у делегирования (resolvePool).
    const r = await server()
    const w = await server()

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    // Оба пула включены: каждый режим арендует СВОЙ пул.
    expect(h.service.acquireAgentEndpoint("router")?.providerId).toBe("r")
    expect(h.service.acquireAgentEndpoint("worker")?.providerId).toBe("w")
    expect(h.service.agentPoolDisabledMessage("router")).toBeNull()
    expect(h.service.agentPoolDisabledMessage("worker")).toBeNull()

    // Выключен пул воркеров: режим воркеров падает с точным объяснением,
    // режим ROUTER продолжает работать.
    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)
    expect(h.service.acquireAgentEndpoint("worker")).toBeNull()
    expect(h.service.listAgentModels("worker")).toEqual([])
    expect(h.service.agentPoolDisabledMessage("worker")).toContain("пул «LLM воркеры» выключен")
    expect(h.service.acquireAgentEndpoint("router")?.providerId).toBe("r")

    // Зеркально: воркеры включены, ROUTER выключен.
    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: true }).ok).toBe(true)
    expect(h.service.updatePool("router", { enabled: false }).ok).toBe(true)
    expect(h.service.acquireAgentEndpoint("router")).toBeNull()
    expect(h.service.listAgentModels("router")).toEqual([])
    expect(h.service.agentPoolDisabledMessage("router")).toContain("пул ROUTER выключен")
    expect(h.service.acquireAgentEndpoint("worker")?.providerId).toBe("w")
  })

  it("модельные сбои хода агента не открывают breaker провайдера (ложный blackout пула)", async () => {
    // Живой случай 12.08.2026: шторм ротации — 429 у одной модели, HTTP 500 у
    // другой, таймаут у третьей — набирал 3 «сбоя провайдера», breaker гасил
    // groq и nvidia целиком, resolveEndpoints давал пустой список, и ход
    // умирал с ложным «в пуле 0 эндпоинтов» при живых безлимитных моделях.
    // Сбой МОДЕЛИ держится на её эндпоинте (poolRotator), а провайдерский
    // breaker двигают только auth-ошибки (no-key).
    const w = await server()
    const h = harness([{ id: "w", baseUrl: w.baseUrl, freeTokens: true }])

    const lease = h.service.acquireAgentEndpoint("worker")
    expect(lease).not.toBeNull()
    // Три модельно-скоуповых сбоя подряд (раньше третий открывал breaker).
    lease!.failure(new Error("HTTP 500: Failed to generate completions"))
    lease!.failure(new Error("request-timeout: превышен лимит ожидания"))
    lease!.failure(new Error("HTTP 500: Failed to generate completions"))
    // Провайдер жив: пул не пуст, кандидаты видны диагностике.
    expect(h.service.explainAgentAcquire("worker").total).toBeGreaterThan(0)

    // Auth-ошибки — провайдерские по природе: три подряд открывают breaker.
    lease!.failure(new ProviderError("HTTP 401: unauthorized", 401))
    lease!.failure(new ProviderError("HTTP 401: unauthorized", 401))
    lease!.failure(new ProviderError("HTTP 401: unauthorized", 401))
    expect(h.service.explainAgentAcquire("worker").total).toBe(0)
  })

  it("пересечение пулов: подзадача агента-роутера избегает модель самого агента", async () => {
    // Живой баг: модель роутера состояла И в пуле воркеров, делегирование
    // корректно уходило в пул воркеров — но ротация выбирала там тот же
    // эндпоинт, на котором работает агент («модель сама себе делегирует»).
    const r = await server()
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("подзадача выполнена") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    // Пул воркеров содержит ОБА эндпоинта (пересечение с ROUTER по "r").
    expect(
      h.service.updatePool(DEFAULT_POOL_ID, {
        endpoints: [
          { providerId: "r", model: "fake-model", keyId: "local" },
          { providerId: "w", model: "fake-model", keyId: "local" },
        ],
      }).ok,
    ).toBe(true)
    expect(
      h.service.updatePool("router", {
        enabled: true,
        endpoints: [{ providerId: "r", model: "fake-model", keyId: "local" }],
      }).ok,
    ).toBe(true)

    const res = await h.service.callDelegate({
      task: "рутина",
      agentRouter: true,
      avoidEndpoint: { providerId: "r", model: "fake-model" },
    })

    expect(res.status).toBe("done")
    // Исполнял ДРУГОЙ эндпоинт пула воркеров, а не модель самого агента.
    expect(res.provider).toBe("w")
    expect(r.completionCount).toBe(0)
  })

  it("пересечение пулов: подзадачи оркестратора не возвращаются на его модель", async () => {
    // Тот же класс бага для штатной оркестрации api/mcp: call_worker раздаёт
    // подзадачи по пулу воркеров, где состоит и модель роутера.
    const r = await server()
    const w = await server()
    r.enqueue(
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "посчитай" }] } }] },
      { kind: "text", text: finalReport("свёл результат") },
    )
    w.enqueue({ kind: "text", text: finalReport("подзадача выполнена") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    expect(
      h.service.updatePool(DEFAULT_POOL_ID, {
        endpoints: [
          { providerId: "r", model: "fake-model", keyId: "local" },
          { providerId: "w", model: "fake-model", keyId: "local" },
        ],
      }).ok,
    ).toBe(true)
    expect(
      h.service.updatePool("router", {
        enabled: true,
        endpoints: [{ providerId: "r", model: "fake-model", keyId: "local" }],
      }).ok,
    ).toBe(true)

    const res = await h.service.callDelegate({ task: "дело" })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("r") // сам оркестратор — на пуле ROUTER
    // Подзадача исполнена воркером "w", а не вернулась на модель роутера:
    // у "r" ровно два обращения — раздача подзадач и финальный отчёт.
    expect(w.completionCount).toBe(1)
    expect(r.completionCount).toBe(2)
  })

  it("пересечение пулов: избегание мягкое — единственный эндпоинт не отвергается", async () => {
    // Пул воркеров состоит ТОЛЬКО из модели агента: избегать больше некого,
    // и подзадача честно исполняется на ней, а не падает отказом.
    const r = await server()
    const w = await server()
    r.enqueue({ kind: "text", text: finalReport("выполнил сам — больше некому") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    expect(
      h.service.updatePool(DEFAULT_POOL_ID, {
        endpoints: [{ providerId: "r", model: "fake-model", keyId: "local" }],
      }).ok,
    ).toBe(true)
    expect(
      h.service.updatePool("router", {
        enabled: true,
        endpoints: [{ providerId: "r", model: "fake-model", keyId: "local" }],
      }).ok,
    ).toBe(true)

    const res = await h.service.callDelegate({
      task: "рутина",
      agentRouter: true,
      avoidEndpoint: { providerId: "r", model: "fake-model" },
    })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("r")
    expect(w.completionCount).toBe(0)
  })

  it("выключенный пул воркеров остаётся выключенным после нормализации", async () => {
    // Регресс: normalizePools насильно ставила воркерам enabled=true, и снятый
    // оператором тумблер молча возвращался обратно при следующем сохранении.
    const w = await server()
    const h = harness([{ id: "w", baseUrl: w.baseUrl, freeTokens: true }])

    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)
    expect(h.service.listPools().find((p) => p.id === DEFAULT_POOL_ID)?.enabled).toBe(false)

    // Ещё одна запись конфига (любая) прогоняет нормализацию повторно.
    expect(h.service.updatePool("router", { enabled: false }).ok).toBe(true)
    expect(h.service.listPools().find((p) => p.id === DEFAULT_POOL_ID)?.enabled).toBe(false)
  })

  it("оба пула выключены: делегирование отказывает, а не исполняет тайком", async () => {
    // Выключенный пул не должен исполнять задачи: раньше resolvePool подменял
    // выключенный пул воркерами, и работа продолжалась мимо тумблера.
    const w = await server()
    w.enqueue({ kind: "text", text: finalReport("не должно случиться") })
    const h = harness([{ id: "w", baseUrl: w.baseUrl, freeTokens: true }])

    expect(h.service.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)
    expect(h.service.updatePool("router", { enabled: false }).ok).toBe(true)
    expect(h.service.hasEnabledPool()).toBe(false)

    const res = await h.service.callDelegate({ task: "рутина" })

    // Честный отказ no_provider вместо тихого исполнения на выключенном пуле.
    expect(res.status).toBe("failed")
    // Ни одного запроса к модели: работать было некому.
    expect(w.completionCount).toBe(0)
  })

  it("обычный вызов без признака агента по-прежнему поднимает оркестратора", async () => {
    // Страховка от переусердствования: правка не должна отключить оркестрацию
    // для внешних заказчиков и воркеров.
    const r = await server()
    const w = await server()
    r.enqueue(
      { kind: "tool_calls", calls: [{ name: "call_worker", args: { subtasks: [{ task: "часть" }] } }] },
      { kind: "text", text: finalReport("свёл") },
    )
    w.enqueue({ kind: "text", text: finalReport("готово") })

    const h = harness([
      { id: "r", baseUrl: r.baseUrl, freeTokens: true },
      { id: "w", baseUrl: w.baseUrl, freeTokens: true },
    ])
    splitPools(h)

    const res = await h.service.callDelegate({ task: "дело" })

    expect(res.status).toBe("done")
    expect(res.provider).toBe("r")
    expect(h.service.getTask(res.task_id)?.routed).toBe(true)
  })
})
