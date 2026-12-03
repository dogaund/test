/**
 * Юнит-гейты каскадного бенч-раннера (§3а ТЗ, шаг 4 §10).
 *
 * Чистая логика через фиктивные BenchRunnerDeps: каскад сит, dead-candidate,
 * квотная пауза с resumeAt, мягкая пауза/стоп, восстановление после рестарта
 * и правило §4 «бейдж из осей» (badgeFromScore + borderlineAxes).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import os from "node:os"
import { BenchRunner, badgeFromScore, borderlineAxes, type BenchPairScore, type BenchRunnerDeps } from "../lib/mcp-hub/delegate/bench-runner"
import type { BenchRunRow } from "../lib/mcp-hub/delegate/persistence"
import type { DelegateResponse } from "../lib/mcp-hub/delegate/types"
import { getHubHome } from "@/lib/mcp-hub/cache-dir"
import { clearStaleBenchRuns } from "../scripts/install-update.mjs"


function score(p: number, k: number, r: number, pDen = 6, kDen = 6, rDen = 8): BenchPairScore {
  return { p, pDen, k, kDen, r, rDen }
}

describe("badgeFromScore: правило заказчика 9.08.2026 (P/K строго 100%, R решает ранг)", () => {
  it("reference: P 6/6, K 6/6, R ≥ 7/8", () => {
    expect(badgeFromScore(score(6, 6, 8))).toBe("reference")
    expect(badgeFromScore(score(6, 6, 7))).toBe("reference")
  })
  it("capable: P/K безупречны, R ниже 7/8", () => {
    expect(badgeFromScore(score(6, 6, 6))).toBe("capable")
    expect(badgeFromScore(score(6, 6, 0))).toBe("capable")
  })
  it("basic: осечка есть, но обе оси не ниже 4/6 — управляемый середняк", () => {
    expect(badgeFromScore(score(5, 6, 8))).toBe("basic") // один флейк P после повтора
    expect(badgeFromScore(score(6, 5, 8))).toBe("basic") // один недобор K
    expect(badgeFromScore(score(4, 4, 5))).toBe("basic") // mistral-nemotron, llama-8b-instant
    expect(badgeFromScore(score(4, 4, 0))).toBe("basic") // R не участвует в вердикте
  })
  it("weak: хотя бы одна ось ниже 4/6 — инструкции не держит, из пулов вон", () => {
    expect(badgeFromScore(score(3, 6, 8))).toBe("weak") // nano-12b-vl: P 3/6
    expect(badgeFromScore(score(6, 3, 8))).toBe("weak") // язык провален при чистом P
    expect(badgeFromScore(score(1, 3, 3))).toBe("weak") // ising
    expect(badgeFromScore(score(4, 3, 3))).toBe("weak") // K тянет вниз, P не спасает
  })
  it("R не влияет на weak/basic: вердикт середняков — только оси P/K", () => {
    for (let r = 0; r <= 8; r++) {
      expect(badgeFromScore(score(4, 4, r))).toBe("basic")
      expect(badgeFromScore(score(3, 4, r))).toBe("weak")
    }
  })
  it("пропорциональность на усечённом знаменателе: 3/3 по K — это 100%, пара проходит", () => {
    expect(badgeFromScore(score(6, 3, 7, 6, 3, 8))).toBe("reference")
    // 2/3 по P — это 66%: до basic (4/6) дотягивает, до 100% нет.
    expect(badgeFromScore(score(2, 3, 0, 3, 3, 8))).toBe("basic")
  })
})

describe("borderlineAxes: пограничные оси (§3 повторяемость)", () => {
  it("R=6/8 при полных P/K: +1 к R меняет capable → reference — ось пограничная", () => {
    expect(borderlineAxes(score(6, 6, 6))).toContain("r")
  })
  it("уверенный reference не пограничен", () => {
    expect(borderlineAxes(score(6, 6, 8))).toEqual([])
  })
  it("basic по P непограничен по R: +1 к R вердикта не меняет (решают P/K)", () => {
    expect(borderlineAxes(score(5, 6, 6))).not.toContain("r")
    // Зато +1 к P дал бы capable — ось P пограничная, пара заслуживает повтора.
    expect(borderlineAxes(score(5, 6, 6))).toContain("p")
  })
})

// ---------------------------------------------------------------------------

type ProbeFn = (req: { task: string; provider?: string; model?: string }) => DelegateResponse

function doneRes(summary: string): DelegateResponse {
  return { task_id: `t${Math.random()}`, status: "done", summary, steps: [] } as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as DelegateResponse
}

function failRes(reason: string, retryable: boolean): DelegateResponse {
  return { task_id: `t${Math.random()}`, status: "failed", summary: "", reason, retryable } as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as DelegateResponse
}

function makeDeps(probe: ProbeFn, overrides: Partial<BenchRunnerDeps> = {}) {
  const rows: BenchRunRow[] = []
  const badges = new Map<string, string | null>()
  const benching: Array<[string, boolean]> = []
  const deps: BenchRunnerDeps = {
    callDelegate: async (req) => probe(req /* contract-cast: частичный стенд аргумента probe: заполнены только поля, которые читает сценарий */ as never),
    workerTextFor: () => "",
    // По умолчанию tool-ворота сита 0 проходят: их провал — отдельные тесты.
    toolCallSeen: () => true,
    benchTaskLog: () => {},
    listPairs: () => [{ providerId: "p1", model: "m1", supportsTools: true }],
    setBadge: (pid, m, badge) => badges.set(`${pid}/${m}`, badge),
    hasBadge: (pid, m) => (badges.get(`${pid}/${m}`) ?? null) !== null,
    badgeAxes: () => null,
    setBenching: (pid, _m, on) => benching.push([pid, on]),
    quotaResumeAt: () => 0,
    saveRun: (row) => {
      const i = rows.findIndex((r) => r.runId === row.runId)
      if (i >= 0) rows[i] = row
      else rows.unshift(row)
    },
    loadRuns: () => [...rows],
    benchAutoResume: () => false,
    log: () => {},
    ...overrides,
  }
  return { deps, rows, badges, benching }
}

/** Крутит фейковые таймеры, пока прогон не завершится (паузы между задачами 8с — тик 4с покрывает их за два прохода). */
async function drain(runner: BenchRunner, maxTicks = 400): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const st = runner.status()
    if (!st || st.status !== "running") return
    await vi.advanceTimersByTimeAsync(4000)
  }
  throw new Error("прогон не завершился за отведённые тики")
}

describe("BenchRunner: каскад и жизненный цикл (§3а)", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("пара без tools помечается skipped-no-tools и не зондируется", async () => {
    let called = 0
    const { deps } = makeDeps(() => {
      called++
      return doneRes("готов")
    }, {
      listPairs: () => [{ providerId: "p1", model: "m1", supportsTools: false }],
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    expect(st?.status).toBe("done")
    expect(st?.pairs[0].state).toBe("skipped-no-tools")
    expect(called).toBe(0)
  })

  it("провал сита 0 → dead-candidate, бейдж не присваивается", async () => {
    const { deps, badges } = makeDeps(() => doneRes("молчу"))
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    expect(st?.pairs[0].state).toBe("dead-candidate")
    expect(badges.size).toBe(0)
  })

  it("сито 0 прошло, все проверки осей провалены → ранний выход после сита 1, weak", async () => {
    const { deps, badges } = makeDeps((req) =>
      /готов/.test(req.task) ? doneRes("готов") : doneRes("непроверяемый ответ"),
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    expect(st?.status).toBe("done")
    expect(st?.pairs[0].state).toBe("done")
    expect(st?.pairs[0].badge).toBe("weak")
    expect(badges.get("p1/m1")).toBe("weak")
  })

  it("квота (429 retryable): пара уходит в quota-deferred с resumeAt, бейджа нет", async () => {
    const resumeAt = Date.now() + 30 * 60_000
    const { deps, badges } = makeDeps((req) => {
      if (/готов/.test(req.task)) return doneRes("готов")
      return failRes("провайдер вернул 429 rate limit", true)
    }, {
      quotaResumeAt: () => resumeAt,
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    expect(st?.pairs[0].state).toBe("quota-deferred")
    expect(st?.pairs[0].resumeAt).toBe(resumeAt)
    expect(badges.size).toBe(0)
    // Прогон завершён (единственная пара отложена), отложенных = 1.
    expect(st?.status).toBe("done")
    expect(st?.progress.pairsDeferred).toBe(1)
  })

  it("инфра-сбой на оси: пара ждёт дотеста, бейдж НЕ выставляется (кейс GLM 5.2)", async () => {
    // Раньше инфра была «вне знаменателя»: все 5xx на осях давали нулевые
    // знаменатели, пара тихо доезжала до done с бейджем по пустоте. Правило
    // заказчика: сбой сети/приложения/лимит = модель не дотестирована.
    let alive = false
    const { deps, badges } = makeDeps((req) => {
      if (/готов/.test(req.task)) {
        alive = true
        return doneRes("готов")
      }
      // Все задачи осей — ретраябельные 5xx.
      return failRes("upstream 502", true)
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    expect(alive).toBe(true)
    expect(st?.pairs[0].state).toBe("quota-deferred")
    expect(st?.pairs[0].state).not.toBe("dead-candidate")
    expect(st?.pairs[0].badge).toBeUndefined()
    expect(badges.size).toBe(0)
  })

  it("badgeFromScore: неизмеренная ось (den=0) — вердикта нет (null), а не basic/weak", () => {
    // Идеальные P и K, но R не мерилась — раньше тихо давало basic (GLM 5.2).
    expect(badgeFromScore(score(6, 6, 0, 6, 6, 0))).toBeNull()
    // K не мерилась вовсе — раньше давало ложный weak (хуже: выкидывает из пулов).
    expect(badgeFromScore(score(0, 0, 0, 0, 0, 0))).toBeNull()
    // Поведенческий ранний weak: K сдана на 2/6, сито 2 пропущено НАМЕРЕННО —
    // это законный вердикт при rDen=0.
    expect(badgeFromScore(score(5, 2, 0, 6, 6, 0))).toBe("weak")
  })

  it("мягкая пауза: state сохраняет sieveResume/taskResume для продолжения", async () => {
    let calls = 0
    const { deps } = makeDeps((req) => {
      calls++
      return /готов/.test(req.task) ? doneRes("готов") : doneRes("мимо")
    })
    const runner = new BenchRunner(deps)
    runner.start()
    // Дать ситу 0 пройти и первой осевой задаче начаться, затем пауза
    // (пауза между задачами 8с — продвигаем с запасом, чтобы цикл её увидел).
    await vi.advanceTimersByTimeAsync(8000)
    runner.pause()
    await vi.advanceTimersByTimeAsync(16000)
    const st = runner.status()
    expect(st?.status).toBe("paused")
    const callsAtPause = calls
    // Продолжение: НЕ начинает с нуля.
    runner.start()
    await drain(runner)
    expect(runner.status()?.status).toBe("done")
    expect(calls).toBeGreaterThan(callsAtPause)
  })

  it("продолжение после паузы подхватывает новые пары, добавленные в пул", async () => {
    // Живой случай: пары прогона фиксировались при первом «Пуске», и модели,
    // добавленные в пул позже, «Продолжить» молча игнорировал.
    let pool = [{ providerId: "p1", model: "m1", supportsTools: true }]
    const { deps, badges } = makeDeps(
      (req) => (/готов/.test(req.task) ? doneRes("готов") : doneRes("мимо")),
      { listPairs: () => pool },
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await vi.advanceTimersByTimeAsync(8000)
    runner.pause()
    await vi.advanceTimersByTimeAsync(16000)
    expect(runner.status()?.status).toBe("paused")
    // Пока прогон на паузе, в пул добавились новые модели.
    pool = [
      ...pool,
      { providerId: "p1", model: "m2", supportsTools: true },
      { providerId: "p1", model: "m3", supportsTools: false },
    ]
    runner.start()
    const st = runner.status()
    expect(st?.pairs.map((p) => p.pair)).toContain("p1/m2")
    // Пара без tools попадает в список, но сразу как skipped-no-tools.
    expect(st?.pairs.find((p) => p.pair === "p1/m3")?.state).toBe("skipped-no-tools")
    expect(st?.progress.pairsTotal).toBe(3)
    await drain(runner)
    // Новая tool-пара реально прогналась и получила вердикт.
    expect(badges.has("p1/m2")).toBe(true)
    expect(runner.status()?.status).toBe("done")
  })

  it("стоп: присвоенные бейджи остаются, прогон cancelled", async () => {
    const { deps, badges } = makeDeps((req) =>
      /готов/.test(req.task) ? doneRes("готов") : doneRes("мимо"),
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner) // единственная пара доехала до weak
    expect(badges.get("p1/m1")).toBe("weak")
    runner.stop()
    // Бейдж после стопа не сброшен.
    expect(badges.get("p1/m1")).toBe("weak")
  })

  it("restore после рестарта хаба: running → paused (без автопуска)", () => {
    const now = Date.now()
    const row: BenchRunRow = {
      runId: "bench-x",
      status: "running",
      startedAt: now - 1000,
      pausedAt: 0,
      finishedAt: 0,
      progress: JSON.stringify({ pairsTotal: 1, pairsDone: 0, pairsDeferred: 0, currentPair: "p1/m1", currentSieve: 1, currentTask: "t1-ru" }),
      pairs: JSON.stringify([{ pair: "p1/m1", state: "running" }]),
      updatedAt: now - 500,
    }
    const { deps } = makeDeps(() => doneRes("готов"), { loadRuns: () => [row] })
    const runner = new BenchRunner(deps)
    runner.restore()
    const st = runner.status()
    expect(st?.status).toBe("paused")
    expect(st?.pairs[0].state).toBe("running") // позиция сохранена для резюме
  })

  it("флаг benching ставится на время прогона пары и снимается после", async () => {
    const { deps, benching } = makeDeps((req) =>
      /готов/.test(req.task) ? doneRes("готов") : doneRes("мимо"),
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(benching[0]).toEqual(["p1", true])
    expect(benching[benching.length - 1]).toEqual(["p1", false])
  })

  it("повторный «Пуск» пропускает уже обенченные пары (перебенч — не кнопка Пуск)", async () => {
    let calls = 0
    const { deps } = makeDeps(() => {
      calls++
      return doneRes("готов")
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(runner.status()?.status).toBe("done")
    const callsAfterFirst = calls
    expect(callsAfterFirst).toBeGreaterThan(0)
    // Пара получила бейдж — второй пуск не должен дергать делегата вовсе,
    // но пара остаётся ВИДИМОЙ в списке как skipped-badged (список не «худеет»).
    const st2 = runner.start()
    expect(st2.progress.pairsTotal).toBe(runner.status()?.pairs.length)
    expect(st2.pairs.some((p) => p.state === "skipped-badged")).toBe(true)
    await drain(runner)
    expect(calls).toBe(callsAfterFirst)
  })

  it("«Пуск» пересчитывает бейдж из сохранённого score, когда бейдж потерян (без перетеста)", async () => {
    let calls = 0
    const { deps, badges } = makeDeps(() => {
      calls++
      return doneRes("готов")
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(runner.status()?.status).toBe("done")
    const donePair = runner.status()?.pairs[0]
    expect(donePair?.state).toBe("done")
    expect(donePair?.score).toBeDefined()
    const callsAfterFirst = calls
    const badgeAfterFirst = badges.get("p1/m1")
    expect(badgeAfterFirst).toBeTruthy()

    // Имитируем потерю бейджа в poolRotator (напр. правка/пересоздание провайдеров):
    // score в стейте прогона остаётся, а бейджа в роторе больше нет.
    badges.clear()

    // «Пуск»: пара должна ВОССТАНОВИТЬ бейдж из score (skipped-badged), а не
    // перетестироваться с нуля.
    const st2 = runner.start()
    const recovered = st2.pairs.find((p) => p.pair === donePair?.pair)
    expect(recovered?.state).toBe("skipped-badged")
    expect(recovered?.badge).toBe(badgeAfterFirst) // тот же вердикт, пересчитан из score
    expect(badges.get("p1/m1")).toBe(badgeAfterFirst) // setBadge вызван повторно
    await drain(runner)
    expect(calls).toBe(callsAfterFirst) // делегат НЕ дёргался — перетеста не было
  })

  it("ось R меряется по сырому тексту воркера, когда отчёт съел формат (кейс nemotron-3-super)", async () => {
    // Модель отвечает на R-задачи идеально, но требуемый задачей JSON гибнет
    // при переупаковке в протокольный отчёт {"summary","steps"} (проба
    // 9.08.2026). Ось R, как и K, обязана видеть сырой ответ: дисциплину
    // формата меряет ось P (ТЗ §2).
    const rawWorker = [
      // проход сита 0 и K-гейтов сита 1 (столица/42+переворот/grep-код)
      "готов Канберра Canberra 42 арогс kcor Код: ZR-7714",
      '{"assumption":"цикл включает верхнюю границу из-за <=","fix":"заменить <= на < to на строке 3"}',
      '{"steps":[{"n":1,"step":"выгрузить данные из localStorage","done_when":"дамп сохранён"},{"n":2,"step":"создать таблицу настроек","done_when":"миграция применена"},{"n":3,"step":"перенести и сверить данные","done_when":"чек-суммы совпали"}]}',
      '{"options":[{"option":"строгий rate limit по ключу клиента","risk":"обход через пул ключей"},{"option":"кеширование ответов на CDN","risk":"устаревшие данные у клиентов"}]}',
      '{"answer":"таймаут при обращении к stripe","evidence":"reason=ETIMEDOUT upstream=api.stripe.com"}',
    ].join("\n")
    // Сита 0-1 отчёт сдаёт (протокол чист — по новым правилам иначе пара
    // ушла бы в ранний weak и до сита 2 не добралась), а на R-задачах
    // summary — пересказ без требуемых JSON: R-гейты по отчёту валятся.
    let call = 0
    const { deps } = makeDeps(() => {
      call++
      // Сито 0 (2 задачи: alive + toolgate) и сито 1 (12 задач) — отчёт годный.
      if (call <= 14) return doneRes(rawWorker)
      return doneRes("готов, план из трёх шагов составлен")
    }, {
      workerTextFor: () => rawWorker,
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const pair = runner.status()?.pairs[0]
    expect(pair?.state).toBe("done")
    // Все 8 R-задач зачтены по сырому тексту — weak из-за R невозможен.
    expect(pair?.score?.rDen).toBe(8)
    expect(pair?.score?.r).toBe(8)
    expect(pair?.badge).not.toBe("weak")
  })

  it("сито 0: живой сырой текст при заваленном JSON-отчёте — НЕ dead-candidate", async () => {
    // Модель отвечает «готов» в сыром тексте, но конвейер не собрал отчёт
    // (status failed, retryable=false — не инфра). По §3 сито 0 меряет связность.
    const { deps } = makeDeps((req) =>
      /готов/.test(req.task) ? failRes("report_parse_failed", false) : doneRes("ok"),
      { workerTextFor: () => "готов" },
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const pair = runner.status()?.pairs[0]
    expect(pair?.state).toBe("done")
  })

  it("tool-ворота сита 0: жива, но инструмент не вызвала — skipped-no-tools, НЕ dead-candidate", async () => {
    // Кейс ising-calibration/модераторов: связно отвечают (alive проходит),
    // но tool-цикла нет — раньше уезжали в сита 1-2 (ложный basic) или
    // прожигали пробы до dead-candidate.
    const { deps, badges } = makeDeps((req) => {
      if (/готов/.test(req.task)) return doneRes("готов")
      return doneRes("Я не могу использовать инструменты, вот рассуждение про безопасность.")
    }, {
      toolCallSeen: () => false,
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const p = runner.status()?.pairs[0]
    expect(p?.state).toBe("skipped-no-tools")
    expect(badges.size).toBe(0)
  })

  it("tool-ворота: реальный tool_call пропускает пару в сита 1-2 даже без верного ответа", async () => {
    // Ворота меряют ФАКТ вызова, не умение найти код — умение меряет сито 1.
    const { deps } = makeDeps((req) =>
      /готов/.test(req.task) ? doneRes("готов") : doneRes("искал, не нашёл"),
      { toolCallSeen: () => true },
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(runner.status()?.pairs[0]?.state).toBe("done") // ворота пройдены, каскад доехал
  })

  it("benchTaskLog: каждая содержательная попытка пишется полностью, с текстом воркера", async () => {
    const entries: Array<Record<string, unknown>> = []
    const { deps } = makeDeps(() => doneRes("готов; ok"), {
      benchTaskLog: (e) => entries.push(e),
      workerTextFor: () => "полный сырой ответ модели без усечения",
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const scored = entries.filter((e) => e.outcome === "scored")
    // Сито 0 (2) + сито 1 (12) минимум — точное число зависит от раннего выхода.
    expect(scored.length).toBeGreaterThanOrEqual(3)
    for (const e of scored) {
      expect(e.workerText).toBe("полный сырой ответ модели без усечения")
      expect(e.pair).toBe("p1/m1")
      expect(typeof e.task).toBe("string")
      expect(typeof e.protocol).toBe("boolean")
    }
  })

  it("startPairs() при идущем прогоне: пара пере-встаёт в очередь, перетест реально происходит", async () => {
    // Дыра, найденная вживую: start() при активном прогоне лишь возобновлял
    // его и ИГНОРИРОВАЛ список — clearBadges снимал бейдж, а перетест молча
    // не происходил (пара оставалась done со старым score, и следующий «Пуск»
    // воскрешал бейдж пересчётом из него).
    let m1Calls = 0
    const { deps, badges } = makeDeps((req) => {
      if (req.model === "m1") m1Calls++
      return doneRes(/готов/.test(req.task) ? "готов" : "ok")
    }, {
      listPairs: () => [
        { providerId: "p1", model: "m1", supportsTools: true },
        { providerId: "p2", model: "m2", supportsTools: true },
      ],
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(runner.status()?.pairs.every((p) => p.state === "done")).toBe(true)
    const callsAfterFirst = m1Calls
    // Имитируем идущий прогон: пауза (state=paused — активная ветка startPairs).
    runner.start()
    runner.pause()
    await vi.advanceTimersByTimeAsync(4000)
    // Точечный перетест p1/m1 в активный прогон.
    runner.startPairs(["p1/m1"])
    const mid = runner.status()?.pairs.find((p) => p.pair === "p1/m1")
    expect(mid?.state).not.toBe("done") // пере-встала в очередь, а не осталась done
    await drain(runner)
    const after = runner.status()?.pairs.find((p) => p.pair === "p1/m1")
    expect(after?.state).toBe("done")
    expect(m1Calls).toBeGreaterThan(callsAfterFirst) // делегат реально дёргался заново
    expect(badges.get("p1/m1")).toBeTruthy() // новый вердикт выставлен
  })

  it("сито 0: разовый инфра-сбой не хоронит пару — единичный повтор", async () => {
    let aliveCalls = 0
    const { deps } = makeDeps((req) => {
      if (/готов/.test(req.task)) {
        aliveCalls++
        if (aliveCalls === 1) return failRes("таймаут сети", true)
        return doneRes("готов")
      }
      return doneRes("ok")
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(aliveCalls).toBe(2)
    expect(runner.status()?.pairs[0]?.state).toBe("done")
  })

  it("сито 0: мёртвая пара хоронится только после двух провалов подряд", async () => {
    // «Мертва» = модель ОТВЕЧАЕТ, но мусором (галлюцинация/пустота), оба раза.
    // Сетевые/инфра-сбои сюда не попадают — они откладывают пару (гейты ниже).
    let aliveCalls = 0
    const { deps } = makeDeps((req) => {
      if (/готов/.test(req.task)) {
        aliveCalls++
        return doneRes("мусорный ответ без нужного слова")
      }
      return doneRes("ok")
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(aliveCalls).toBe(2)
    expect(runner.status()?.pairs[0]?.state).toBe("dead-candidate")
  })

  it("новый «Пуск» после СТОП продолжает пару с недопройденного сита, а не с нуля", async () => {
    const seen: string[] = []
    let stopAfter = 3
    const runnerBox: { r?: BenchRunner } = {}
    // Ответ, сдающий гейты всех сит: иначе по новым правилам каждая сорванная
    // задача сита 1 законно перегоняется (право на одну ошибку), и подсчёт
    // «без повторов пройденного» ловил бы эти повторы, а не рестарт с нуля.
    const goodAnswer = [
      "готов Канберра Canberra 42 арогс kcor Код: ZR-7714",
      '{"assumption":"цикл включает верхнюю границу из-за <=","fix":"заменить <= на <"}',
      '{"steps":[{"n":1,"step":"выгрузить данные","done_when":"дамп сохранён"},{"n":2,"step":"создать таблицу","done_when":"миграция применена"},{"n":3,"step":"перенести данные","done_when":"чек-суммы совпали"}]}',
      '{"options":[{"option":"строгий rate limit","risk":"обход через пул ключей"},{"option":"кеширование на CDN","risk":"устаревшие данные"}]}',
      '{"answer":"таймаут stripe","evidence":"reason=ETIMEDOUT upstream=api.stripe.com"}',
    ].join("\n")
    const { deps } = makeDeps((req) => {
      seen.push(req.task)
      if (seen.length === stopAfter) runnerBox.r?.stop()
      return doneRes(req.task.includes("готов") ? "готов" : goodAnswer)
    })
    const runner = new BenchRunner(deps)
    runnerBox.r = runner
    runner.start()
    await drain(runner)
    expect(runner.status()?.status).toBe("cancelled")
    const doneBeforeRestart = seen.length
    // Пара не добенчена (бейджа нет) → новый пуск берёт её, но продолжает с места.
    stopAfter = -1
    runner.start()
    await drain(runner)
    expect(runner.status()?.status).toBe("done")
    expect(runner.status()?.pairs[0]?.state).toBe("done")
    // Задачи, пройденные до СТОП, не гоняются повторно: общий счёт вызовов равен
    // счёту непрерывного прогона (без повторов уже пройденных).
    const uninterrupted = new Set(seen).size
    expect(seen.length).toBeLessThanOrEqual(uninterrupted + 1)
    expect(seen.length).toBeGreaterThan(doneBeforeRestart)
  })

  it("no_provider (открытый breaker) — инфра: пара откладывается, НЕ dead-candidate", async () => {
    // Лавина 8.08.2026: breaker nvidia открылся на 60с из-за одной мёртвой модели,
    // и все остальные пары провайдера получили no_provider → dead-candidate.
    const { deps } = makeDeps(
      () =>
        ({
          task_id: "",
          status: "failed",
          provider: null,
          steps: [],
          summary: "Делегирование невозможно: провайдер недоступен (circuit breaker).",
          usage: { iterations: 0, workerTokens: 0, free: false },
          reason: "no_provider",
        }) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as DelegateResponse,
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const p = runner.status()?.pairs[0]
    expect(p?.state).toBe("quota-deferred")
    expect(p?.resumeAt).toBeGreaterThan(0)
  })

  it("restart(): перебенчивает ВСЕ пары, игнорируя уже присвоенные бейджи", async () => {
    const { deps, badges } = makeDeps(() => doneRes("готов; ok"))
    badges.set("prov-a/model-x", "reference")
    const runner = new BenchRunner(deps)
    const st = runner.restart()
    expect(st.progress.pairsTotal).toBe(deps.listPairs().length)
    await drain(runner)
    expect(runner.status()?.status).toBe("done")
  })

  it("restart(): старый бейдж снимается СРАЗУ при запуске, не в конце прогона", async () => {
    // Кнопка «Перетестировать» ставит вердикт под сомнение — показывать его
    // (и маршрутизировать по нему лиги) до нового вердикта нельзя.
    const { deps, badges } = makeDeps(() => failRes("upstream 502", true))
    badges.set("p1/m1", "reference")
    const runner = new BenchRunner(deps)
    runner.restart()
    // Сразу после restart(), ДО завершения прогона: бейдж уже снят (null),
    // а не просто отсутствует — setBadge(null) чистит и эндпоинты, и архив.
    expect(badges.get("p1/m1")).toBeNull()
    await drain(runner)
    // Прогон упёрся в инфру — новый вердикт не выставлен, пара ждёт дотеста,
    // и старый reference НЕ вернулся.
    expect(badges.get("p1/m1")).toBeNull()
  })

  it("startPairs(): точечный перетест тоже снимает бейдж выбранной пары сразу", () => {
    const { deps, badges } = makeDeps(() => failRes("upstream 502", true))
    badges.set("p1/m1", "capable")
    const runner = new BenchRunner(deps)
    runner.startPairs(["p1/m1"])
    expect(badges.get("p1/m1")).toBeNull()
  })

  it("лавина breaker: после инфра-сбоя провайдер на удержании, вторая пара НЕ прожигается", async () => {
    // Провайдер отдаёт 429 (breaker OPEN → no_provider) 60 «секунд», потом
    // оживает. Без удержания обе пары были бы отложены за одно окно; с
    // удержанием вторая пара дожидается закрытия breaker и проходит каскад.
    const t0 = Date.now()
    const probe: ProbeFn = () => {
      if (Date.now() - t0 < 60_000) return failRes("no_provider", false)
      return doneRes('готов {"answer":"готов","confidence":1}')
    }
    const { deps } = makeDeps(probe, {
      listPairs: () => [
        { providerId: "p1", model: "m1", supportsTools: true },
        { providerId: "p1", model: "m2", supportsTools: true },
      ],
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    const m1 = st?.pairs.find((p) => p.pair === "p1/m1")
    const m2 = st?.pairs.find((p) => p.pair === "p1/m2")
    // Первая пара поймала breaker и была отложена. С паузой 8с прогон живёт
    // дольше её resumeAt, и цикл сам доиспытывает её в этом же прогоне
    // (провайдер ожил) — done тут не сбой защиты, а работа автодоиспытания.
    expect(["quota-deferred", "done"]).toContain(m1?.state)
    if (m1?.state === "done") expect(m1.badge).toBeTruthy()
    // Суть лавинной защиты: вторая пара НЕ прожглась об открытый breaker —
    // удержание дало ей дождаться закрытия, каскад дошёл до конца с бейджем.
    expect(m2?.state).toBe("done")
    expect(m2?.badge).toBeTruthy()
  })

  it("лавина квоты: после 429 первой пары остальные пары провайдера НЕ прожигаются в то же окно", async () => {
    // Живой прогон 13.08.2026: минутная токен-квота nvidia висит на ключе, а
    // не на модели — очередь прожгла об неё 10 пар подряд. Теперь квотная
    // отсрочка ставит провайдера на удержание до resumeAt (с потолком): m2
    // ждёт конца окна и проходит каскад вместо мгновенного 429.
    const t0 = Date.now()
    const windowMs = 90_000 // квотное окно меньше потолка удержания (15 мин)
    const probe: ProbeFn = () => {
      if (Date.now() - t0 < windowMs) return failRes("провайдер вернул 429 rate limit", true)
      return doneRes('готов {"answer":"готов","confidence":1}')
    }
    const { deps } = makeDeps(probe, {
      listPairs: () => [
        { providerId: "p1", model: "m1", supportsTools: true },
        { providerId: "p1", model: "m2", supportsTools: true },
      ],
      quotaResumeAt: () => t0 + windowMs,
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const st = runner.status()
    const m2 = st?.pairs.find((p) => p.pair === "p1/m2")
    // m2 не прожглась об окно m1: удержание провайдера дало дождаться его
    // конца, каскад дошёл до вердикта.
    expect(m2?.state).toBe("done")
    expect(m2?.badge).toBeTruthy()
    // m1 доиспыталась в этом же прогоне (resumeAt прошёл, автодоиспытание).
    const m1 = st?.pairs.find((p) => p.pair === "p1/m1")
    expect(["quota-deferred", "done"]).toContain(m1?.state)
  })

  it("low_memory (гейт по ОЗУ) — инфра: пара откладывается, НЕ dead-candidate", async () => {
    // Отказ гейта по ОЗУ приходит ДО создания задачи (task_id пуст, retryable
    // не выставлен) — та же природа, что no_provider: модель не пробовали,
    // вердикт о ней по состоянию памяти хаба недопустим.
    const { deps } = makeDeps(
      () =>
        ({
          task_id: "",
          status: "failed",
          provider: null,
          steps: [],
          summary: "Задача не принята: не хватает ОЗУ. Доступно 120 МБ, требуется 656 МБ.",
          usage: { iterations: 0, workerTokens: 0, free: false },
          reason: "low_memory",
        }) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as DelegateResponse,
    )
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const p = runner.status()?.pairs[0]
    expect(p?.state).toBe("quota-deferred")
    expect(p?.resumeAt).toBeGreaterThan(0)
  })

  it("таймаут (retryable-инфра) на сите 0 дважды — откладывается, НЕ dead-candidate", async () => {
    const { deps } = makeDeps(() => failRes("Таймаут задачи (180000 мс)", true))
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    expect(runner.status()?.pairs[0]?.state).toBe("quota-deferred")
  })

  it("разовый инфра-сбой на оси: единичный повтор, задача зачтена, пара доезжает до done", async () => {
    // Инфра теперь не «вне знаменателя», но и одна икота сети не должна
    // откладывать пару: повтор внутри задачи спасает прогон.
    const flaked = new Set<string>()
    const { deps } = makeDeps((req) => {
      if (/готов/.test(req.task)) return doneRes("готов")
      if (!flaked.has(req.task)) {
        flaked.add(req.task)
        return failRes("upstream 502", true)
      }
      return doneRes("мимо") // содержательный ответ (неверный) — в знаменатель
    })
    const runner = new BenchRunner(deps)
    runner.start()
    await drain(runner)
    const p = runner.status()?.pairs[0]
    expect(p?.state).toBe("done")
    // Каждая задача сита 1 посчитана РОВНО один раз: повтор не двоит знаменатель.
    expect(p?.score?.kDen).toBe(6)
    expect(p?.score?.pDen).toBe(6)
  })

  it("sweepUndermeasuredBadges: бейдж по недомеренным осям снимается при старте (кейс GLM 5.2)", () => {
    const { deps, badges } = makeDeps(() => doneRes("ok"), {
      // Сохранённые оси: P/K полные, R не мерилась вовсе — старый ложный basic.
      badgeAxes: () => ({ p: 6, pDen: 6, k: 6, kDen: 6, r: 0, rDen: 0 }),
    })
    badges.set("p1/m1", "basic")
    const runner = new BenchRunner(deps)
    runner.sweepUndermeasuredBadges()
    expect(badges.get("p1/m1")).toBeNull()
  })

  it("sweepUndermeasuredBadges: полный счёт и записи без знаменателей НЕ трогаются", () => {
    // Полные сита — легитимный вердикт; оси без den (старый формат) непроверяемы.
    const full = makeDeps(() => doneRes("ok"), {
      badgeAxes: () => ({ p: 5, pDen: 6, k: 4, kDen: 6, r: 5, rDen: 8 }),
    })
    full.badges.set("p1/m1", "capable")
    new BenchRunner(full.deps).sweepUndermeasuredBadges()
    expect(full.badges.get("p1/m1")).toBe("capable")

    const legacy = makeDeps(() => doneRes("ok"), {
      badgeAxes: () => ({ p: 5, k: 4, r: 5 }) /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as never,
    })
    legacy.badges.set("p1/m1", "capable")
    new BenchRunner(legacy.deps).sweepUndermeasuredBadges()
    expect(legacy.badges.get("p1/m1")).toBe("capable")
  })

  it("sweepUndermeasuredBadges: ранний weak по слабой K легитимен — сито 2 пропущено намеренно", () => {
    const { deps, badges } = makeDeps(() => doneRes("ok"), {
      badgeAxes: () => ({ p: 4, pDen: 6, k: 2, kDen: 6, r: 0, rDen: 0 }),
    })
    badges.set("p1/m1", "weak")
    new BenchRunner(deps).sweepUndermeasuredBadges()
    expect(badges.get("p1/m1")).toBe("weak")
  })
})

/* ARCH5 §4.2: кейсы, перенесённые из хронологических файлов (каждый — в своей обёртке со своими хелперами). */

describe("из arch4-audit-acceptance", () => {

describe("P0-05 / B1 (V39-08): бенчмарк — поведение, не текст исходника", () => {
  const launcher = path.join(process.cwd(), "scripts", "bench-economy.mjs")

  it("--live → РОВНО код 2, без сетевой установки и без вызова провайдера (локальный node, не npx)", () => {
    // Отрицательный контроль: раньше `npx tsx` с пустым npm-кэшем падал
    // ENOTCACHED до старта — код выхода не говорил ничего о самом бенче.
    let status: number | null = null
    let stderr = ""
    try {
      execFileSync(process.execPath, [launcher, "--live"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, npm_config_offline: "true" } })
      status = 0
    } catch (error) {
      status = (error as { status?: number | null }).status ?? null
      stderr = String((error as { stderr?: string }).stderr ?? "")
    }
    expect(status).toBe(2)
    expect(stderr).toContain("--live удалён")
    expect(stderr).not.toMatch(/ENOTCACHED|npm ERR/)
  })

  it("package.json: bench:economy не использует npx/незакреплённый tsx", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")) as { scripts: Record<string, string> }
    expect(pkg.scripts["bench:economy"]).toBe("node scripts/bench-economy.mjs")
    expect(pkg.scripts["bench:economy"]).not.toMatch(/\bnpx\b|\btsx\b/)
  })
})
})

describe("из defects-d5-d9", () => {

beforeEach(() => {
  fs.rmSync(path.join(getHubHome(), "agent"), { recursive: true, force: true })
})

describe("Д9: чистка зависших bench-прогонов при установке", () => {
  it("файл: running/paused удалены, терминальные сохранены", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "d9-root-"))
    fs.mkdirSync(path.join(root, ".mcp-hub"), { recursive: true })
    fs.writeFileSync(path.join(root, ".mcp-hub", "bench-runs.json"), JSON.stringify({
      schemaVersion: 1, updatedAt: 1,
      runs: [
        { runId: "r1", status: "running", startedAt: 3, pausedAt: 0, finishedAt: 0, progress: {}, pairs: [], updatedAt: 3 },
        { runId: "r2", status: "paused", startedAt: 2, pausedAt: 2, finishedAt: 0, progress: {}, pairs: [], updatedAt: 2 },
        { runId: "r3", status: "done", startedAt: 1, pausedAt: 0, finishedAt: 1, progress: {}, pairs: [], updatedAt: 1 },
      ],
    }))
    await clearStaleBenchRuns(root)
    const after = JSON.parse(fs.readFileSync(path.join(root, ".mcp-hub", "bench-runs.json"), "utf8"))
    expect(after.runs.map((r: { runId: string }) => r.runId)).toEqual(["r3"])
  })
  it("БД: running/paused помечены cancelled, done не тронут", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "d9-db-"))
    fs.mkdirSync(path.join(root, ".mcp-hub-cache"), { recursive: true })
    // Установленный root обязан видеть node_modules (в реальности он там есть):
    // чистка БД резолвит better-sqlite3 от корня установки.
    fs.symlinkSync(path.join(process.cwd(), "node_modules"), path.join(root, "node_modules"), "dir")
    const createRequire = (await import("node:module")).createRequire
    const requireFromTest = createRequire(path.join(process.cwd(), "package.json"))
    const Database = requireFromTest("better-sqlite3") as new (file: string) => { prepare: (sql: string) => { run: (...args: unknown[]) => { changes: number }; all: () => Array<Record<string, unknown>> }; close: () => void; exec: (sql: string) => void }
    const db = new Database(path.join(root, ".mcp-hub-cache", "delegate-state.db"))
    db.exec("CREATE TABLE bench_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at INTEGER NOT NULL DEFAULT 0, paused_at INTEGER NOT NULL DEFAULT 0, finished_at INTEGER NOT NULL DEFAULT 0, progress TEXT NOT NULL DEFAULT '{}', pairs TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL)")
    const insert = db.prepare("INSERT INTO bench_runs (run_id, status, started_at, updated_at) VALUES (?, ?, ?, ?)")
    insert.run("r1", "running", 3, 3); insert.run("r2", "paused", 2, 2); insert.run("r3", "done", 1, 1)
    db.close()
    await clearStaleBenchRuns(root)
    const check = new Database(path.join(root, ".mcp-hub-cache", "delegate-state.db"))
    const rows = check.prepare("SELECT run_id, status, finished_at FROM bench_runs ORDER BY run_id").all()
    check.close()
    expect(rows.map((r) => [r.run_id, r.status])).toEqual([["r1", "cancelled"], ["r2", "cancelled"], ["r3", "done"]])
    expect(Number(rows[0].finished_at)).toBeGreaterThan(0)
  })
  it("отсутствие состояния не ошибка (чистая установка)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "d9-empty-"))
    await expect(clearStaleBenchRuns(root)).resolves.toBeUndefined()
  })
})
})
