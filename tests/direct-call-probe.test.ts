/**
 * Д68: ПРЯМОЕ обращение к паре «провайдер + модель» не стоит в очереди за пулом.
 *
 * Пул с его удержаниями — механизм РАСПРЕДЕЛЕНИЯ нагрузки между парами. Когда пара
 * названа явно, распределять нечего, и единственный осмысленный вопрос — отвечает ли
 * она сейчас. Ответ даёт живая проба (тот же путь, что кнопка «проверить подключение»):
 * доступна — работаем немедленно, недоступна — немедленный отказ С ПРИЧИНОЙ.
 *
 * Живой повод: пара стояла под удержанием, задача 239 из 240 с ждала его снятия и
 * падала безымянным `no_provider`, а ручная проверка отвечала успехом за секунду —
 * окно лимита давно истекло. Снять запись было нечем: заголовков x-ratelimit-* этот
 * провайдер не присылает, поэтому канал Н10 (`remaining > 0`) молчал.
 */
import { describe, it, expect, afterEach } from "vitest"
import { PoolRotator } from "../lib/mcp-hub/delegate/rotation"
import { isDirectCall } from "../lib/mcp-hub/delegate/types"
import { setupHarness, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness(seed: ProviderOpts[]): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  cleanups.push(() => void s.stop())
  return s
}

/** Доступ к ротатору сервиса — тот же приём, что в active-probes.test.ts. */
function rotatorOf(h: Harness) {
  return (
    h.service as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as {
      poolRotator: {
        recordFailure: (...a: unknown[]) => unknown
        snapshot: (p: string, m: string, k: string) => { quotaHeldUntil: number; heldUntilByDim: Record<string, number> } | null
      }
    }
  ).poolRotator
}

const REPORT = '{"summary":"готово","steps":[]}'

describe("Д68: снятие удержания по свежей улике живой пробы", () => {
  it("активное календарное удержание снимается", () => {
    const r = new PoolRotator()
    // Пара упёрлась в суточный лимит → удержание до сброса окна.
    r.recordFailure("p", "m", "k", "quota", "requests per day exceeded", null)
    expect(r.snapshot("p", "m", "k")!.heldUntilByDim.rpd!).toBeGreaterThan(Date.now())

    expect(r.clearHoldsByLiveProbe("p", "m", "k")).toBe(true)

    const snap = r.snapshot("p", "m", "k")!
    expect(snap.heldUntilByDim.rpd ?? 0).toBe(0)
    // Легаси-поле обязано уйти вместе с размерностями, иначе агрегат held() всё
    // равно считает пару удержанной и проба ничего не меняет.
    expect(snap.quotaHeldUntil).toBe(0)
  })

  it("не трогает удержание ДРУГОЙ пары: снимаем ровно то, что проверили", () => {
    const r = new PoolRotator()
    r.recordFailure("p", "m1", "k", "quota", "requests per day exceeded", null)
    r.recordFailure("p", "m2", "k", "quota", "requests per day exceeded", null)

    r.clearHoldsByLiveProbe("p", "m1", "k")

    expect(r.snapshot("p", "m1", "k")!.heldUntilByDim.rpd ?? 0).toBe(0)
    expect(r.snapshot("p", "m2", "k")!.heldUntilByDim.rpd!).toBeGreaterThan(Date.now())
  })

  it("без активных удержаний возвращает false (нечего снимать)", () => {
    const r = new PoolRotator()
    expect(r.clearHoldsByLiveProbe("p", "m", "k")).toBe(false)
  })
})

describe("Д68: прямое обращение при удержании пары", () => {
  it("проба ответила успехом — задача выполняется немедленно, а не ждёт освобождения", async () => {
    const s = await server()
    // Первый запрос — проба, второй — сама задача.
    s.enqueue({ kind: "text", text: "ok" }, { kind: "text", text: REPORT })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])
    const rot = rotatorOf(h)
    // Суточное удержание: до его конца часы, порог ожидания пула заведомо меньше,
    // поэтому прежний код давал немедленный `no_provider` без всякой проверки.
    rot.recordFailure("p", "fake-model", "local", "quota", "requests per day exceeded", null)

    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p", model: "fake-model" })

    expect(res.status).toBe("done")
    expect(rot.snapshot("p", "fake-model", "local")!.heldUntilByDim.rpd ?? 0).toBe(0)
  })

  it("проба ответила отказом — немедленный провал С ПРИЧИНОЙ от провайдера", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 429, body: "rate limit exceeded" })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])
    rotatorOf(h).recordFailure("p", "fake-model", "local", "quota", "requests per day exceeded", null)

    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p", model: "fake-model" })

    expect(res.status).toBe("failed")
    expect(res.reason).toBe("no_provider")
    // Причина обязана быть названа: безымянный «нет доступного эндпоинта» и был
    // тем, что заставляло искать проблему вслепую.
    // Причина живёт в `summary` (поля `detail` у результата нет — tsc/тест это поймали).
    expect(res.summary).toContain("проба подключения")
    // И проба действительно состоялась, а не была пропущена.
    expect(s.completionCount).toBeGreaterThanOrEqual(1)
  })

  it("обычный (не прямой) вызов сохраняет логику пула: пробы нет, работает лестница", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: REPORT })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])
    rotatorOf(h).recordFailure("p", "fake-model", "local", "quota", "requests per day exceeded", null)

    // Модель не пинится → это выбор пула, а не прямое обращение. Обход удержаний
    // здесь недопустим: он бы бил в лимит, который пул только что зафиксировал.
    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p" })

    expect(res.status).toBe("failed")
    expect(s.completionCount).toBe(0)
  })

  // --- видимость в панели «Пул задач делегирования» -------------------------
  // Прямые задачи ходят мимо удержаний пула, но пропадать из панели не должны:
  // иначе целый класс задач становится невидимым, а именно так и был потерян
  // разбор Д67 (пять «провалов без имени модели» никто не связывал с задачами).

  it("прямая задача попадает в реестр и помечена признаком direct", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: REPORT })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])

    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p", model: "fake-model" })

    // Задача обязана быть в общем списке — том самом, что отдаёт панель.
    const listed = h.service.listTasks().find((t) => t.id === res.task_id)
    expect(listed).toBeDefined()
    expect(isDirectCall(listed!)).toBe(true)
  })

  it("задача из пула в реестре есть, но признака direct у неё нет", async () => {
    const s = await server()
    s.enqueue({ kind: "text", text: REPORT })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])

    // Провайдер назван, модель — нет: пару выбирает пул, значит это не «direct».
    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p" })

    const listed = h.service.listTasks().find((t) => t.id === res.task_id)
    expect(listed).toBeDefined()
    expect(isDirectCall(listed!)).toBe(false)
  })

  it("отказ прямой задачи тоже виден в реестре (а не теряется до создания записи)", async () => {
    const s = await server()
    s.enqueue({ kind: "error", status: 429, body: "rate limit exceeded" })
    const h = harness([{ id: "p", baseUrl: s.baseUrl, freeTokens: true, models: ["fake-model"] }])
    rotatorOf(h).recordFailure("p", "fake-model", "local", "quota", "requests per day exceeded", null)

    const res = await h.service.callDelegate({ task: "посчитай 17+25", provider: "p", model: "fake-model" })

    // Ранний отказ возвращает пустой task_id БЕЗ записи в реестре; прямая ветка
    // обязана падать уже после создания задачи, иначе провал не разобрать в панели.
    expect(res.task_id).not.toBe("")
    const listed = h.service.listTasks().find((t) => t.id === res.task_id)
    expect(listed?.status).toBe("failed")
    expect(isDirectCall(listed!)).toBe(true)
  })
})
