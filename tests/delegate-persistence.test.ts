/**
 * Покрытие ТЗ «Персистентность состояния ротации и годовая статистика» (§7).
 *
 * Все сценарии работают в изолированном временном каталоге через env
 * MCP_HUB_CACHE_DIR (§7.10) и не трогают рабочую .mcp-hub-cache/. Каждый тест
 * создаёт свой каталог и своё соединение DelegatePersistence, закрывая его в
 * cleanup.
 */

import { describe, it, expect, afterEach } from "vitest"
import Database from "better-sqlite3"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DelegatePersistence, type EndpointStateRow } from "@/lib/mcp-hub/delegate/persistence"
import { PoolRotator, endpointStateKey } from "@/lib/mcp-hub/delegate/rotation"

// --- Изоляция: временный каталог + соединение на тест ------------------------

const cleanups: Array<() => void> = []
const prevEnv = process.env.MCP_HUB_CACHE_DIR

afterEach(() => {
  for (const c of cleanups.splice(0)) {
    try {
      c()
    } catch {
      // best-effort
    }
  }
  if (prevEnv === undefined) delete process.env.MCP_HUB_CACHE_DIR
  else process.env.MCP_HUB_CACHE_DIR = prevEnv
})

interface Captured {
  errors: string[]
  warns: string[]
}

/** Свежий каталог + персистентность с перехватом логов; регистрирует cleanup. */
function setup(): { dir: string; p: DelegatePersistence; log: Captured } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
  process.env.MCP_HUB_CACHE_DIR = dir
  const log: Captured = { errors: [], warns: [] }
  const p = new DelegatePersistence()
  p.logger = {
    info: () => {},
    warn: (m) => log.warns.push(m),
    error: (m) => log.errors.push(m),
  }
  cleanups.push(() => {
    p.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, p, log }
}

/** EndpointStateRow с разумными дефолтами (переопределяемыми). */
function stateRow(over: Partial<EndpointStateRow> = {}): EndpointStateRow {
  const providerId = over.providerId ?? "openai"
  const model = over.model ?? "gpt-x"
  const keyId = over.keyId ?? "k1"
  return {
    stateKey: over.stateKey ?? endpointStateKey(providerId, model, keyId),
    providerId,
    model,
    keyId,
    avgTps: over.avgTps ?? 0,
    avgTtftMs: over.avgTtftMs ?? 0,
    avgLatencyMs: over.avgLatencyMs ?? 0,
    tasksDone: over.tasksDone ?? 0,
    tasksFailed: over.tasksFailed ?? 0,
    workerTokens: over.workerTokens ?? 0,
    consecutiveFailures: over.consecutiveFailures ?? 0,
    breakerOpenUntil: over.breakerOpenUntil ?? 0,
    lastHealth: over.lastHealth ?? "ok",
    lastDetail: over.lastDetail ?? null,
    lastUsedAt: over.lastUsedAt ?? null,
    // --- Квоты (схема v2, §квоты/§пробы) ---
    windowStartedAt: over.windowStartedAt ?? 0,
    windowTokens: over.windowTokens ?? 0,
    windowBestTps: over.windowBestTps ?? 0,
    throttled: over.throttled ?? 0,
    throttledTps: over.throttledTps ?? 0,
    quotaHeldUntil: over.quotaHeldUntil ?? 0,
    learnedQuotaTokens: over.learnedQuotaTokens ?? 0,
    quotaHits: over.quotaHits ?? 0,
    probeTokens: over.probeTokens ?? 0,
    updatedAt: over.updatedAt ?? Date.now(),
  }
}

const DAY = 24 * 60 * 60 * 1000

describe("SQLite-персистентность ротации (ТЗ §7)", () => {
  // §7.1 -------------------------------------------------------------------
  it("§7.1 round-trip состояния: снапшоты эквивалентны после рестарта", () => {
    const { p } = setup()

    // Наполняем PoolRotator реальными успехами/провалами.
    const a = new PoolRotator()
    a.recordSuccess("openai", "gpt-x", "k1", { latencyMs: 800, genMs: 2000, ttftMs: 300, outputTokens: 400, workerTokens: 500 })
    a.recordSuccess("openai", "gpt-x", "k1", { latencyMs: 600, genMs: 1500, ttftMs: 250, outputTokens: 300, workerTokens: 350 })
    a.recordFailure("anthropic", "claude", "k2", "error", "boom")

    // Флаш грязных строк → БД.
    const dirty = a.takeDirtyRows()
    expect(dirty.length).toBe(2)
    p.saveEndpointStates(dirty)

    // Новый процесс: читаем из БД и восстанавливаем новый ротатор.
    const loaded = p.loadEndpointStates()
    expect(loaded.length).toBe(2)
    const b = new PoolRotator()
    b.restore(loaded)

    for (const ep of [
      { providerId: "openai", model: "gpt-x", keyId: "k1" },
      { providerId: "anthropic", model: "claude", keyId: "k2" },
    ]) {
      const before = a.snapshot(ep.providerId, ep.model, ep.keyId)!
      const after = b.snapshot(ep.providerId, ep.model, ep.keyId)!
      // Эквивалентность 1:1 по метрико-значимым полям (breaker закрыт в обоих).
      expect(after.avgTps).toBeCloseTo(before.avgTps, 6)
      expect(after.avgTtftMs).toBe(before.avgTtftMs)
      expect(after.avgLatencyMs).toBe(before.avgLatencyMs)
      expect(after.tasksDone).toBe(before.tasksDone)
      expect(after.tasksFailed).toBe(before.tasksFailed)
      expect(after.workerTokens).toBe(before.workerTokens)
      expect(after.consecutiveFailures).toBe(before.consecutiveFailures)
      expect(after.breakerOpenUntil).toBe(before.breakerOpenUntil)
      expect(after.lastHealth).toBe(before.lastHealth)
      expect(after.lastUsedAt).toBe(before.lastUsedAt)
    }
    // Восстановленные строки НЕ грязные (не будут переписаны зря).
    expect(b.hasDirty()).toBe(false)
  })

  // §7.2 -------------------------------------------------------------------
  it("§7.2 half-open при восстановлении: открытый breaker → пробная фаза, провал снова открывает", () => {
    setup()
    const now = Date.now()
    // breaker был открыт до now+10м на момент сохранения.
    const row = stateRow({ breakerOpenUntil: now + 10 * 60 * 1000, tasksDone: 3, lastHealth: "error" })

    const r = new PoolRotator()
    r.restore([row], now)
    const snap = r.snapshot("openai", "gpt-x", "k1")!
    // Не восстановлен открытым: breakerOpenUntil сведён к now (мгновенный half-open).
    expect(snap.breakerOpenUntil).toBe(now)
    expect(snap.breakerOpenUntil).toBeLessThanOrEqual(Date.now())

    // Провал пробного вызова half-open немедленно снова открывает breaker.
    const outcome = r.recordFailure("openai", "gpt-x", "k1", "error", "half-open probe failed")
    expect(outcome.wasHalfOpen).toBe(true)
    expect(outcome.breakerOpened).toBe(true)
    expect(r.snapshot("openai", "gpt-x", "k1")!.breakerOpenUntil).toBeGreaterThan(Date.now())
  })

  // §7.3 -------------------------------------------------------------------
  it("§7.3 коалесинг: 100 изменений одного эндпоинта → одна грязная строка → один UPSERT", () => {
    const { p } = setup()
    const r = new PoolRotator()
    for (let i = 0; i < 100; i++) {
      r.recordSuccess("openai", "gpt-x", "k1", { latencyMs: 500 + i, genMs: 1000, ttftMs: 200, outputTokens: 100 })
    }
    const dirty = r.takeDirtyRows()
    expect(dirty.length).toBe(1) // коалесинг: сотня изменений — одна строка
    expect(dirty[0].tasksDone).toBe(100)

    p.saveEndpointStates(dirty)
    const loaded = p.loadEndpointStates()
    expect(loaded.length).toBe(1)
    expect(loaded[0].tasksDone).toBe(100)
    // После забора грязных набор очищен.
    expect(r.hasDirty()).toBe(false)
  })

  // §7.4 -------------------------------------------------------------------
  it("§7.4 роллапы: суммы/счётчики сходятся с сырыми, средневзвешенный TPS корректен", () => {
    const { p } = setup()
    const at = Date.now()
    const sk = endpointStateKey("openai", "gpt-x", "k1")
    // 3 успешные задачи + 1 провал в одном часе.
    const tasks = [
      { ok: true, genMs: 1000, tokensOut: 200, ttftMs: 300 },
      { ok: true, genMs: 2000, tokensOut: 500, ttftMs: 400 },
      { ok: true, genMs: 1000, tokensOut: 300, ttftMs: 200 },
      { ok: false, genMs: 0, tokensOut: 0, ttftMs: 0 },
    ]
    for (const t of tasks) {
      p.recordEvent({
        kind: "task",
        at,
        poolId: "default",
        stateKey: sk,
        providerId: "openai",
        model: "gpt-x",
        keyId: "k1",
        ok: t.ok,
        genMs: t.genMs,
        ttftMs: t.ttftMs,
        tokensOut: t.tokensOut,
      })
    }

    const hourly = p.queryHistory({ from: at - DAY, to: at + DAY, granularity: "hour" })
    expect(hourly.length).toBe(1)
    const h = hourly[0]
    expect(h.tasksOk).toBe(3)
    expect(h.tasksFail).toBe(1)
    expect(h.tokensOut).toBe(1000)
    expect(h.genMsSum).toBe(4000)
    // Средневзвешенный TPS = tokensOut*1000/genMsSum = 1000*1000/4000 = 250.
    expect(h.avgTps).toBeCloseTo(250, 6)
    // Средний TTFT = (300+400+200)/3 = 300.
    expect(h.avgTtftMs).toBe(300)

    // Дневной роллап сходится с часовым по суммам.
    const daily = p.queryHistory({ from: at - DAY, to: at + DAY, granularity: "day" })
    expect(daily.length).toBe(1)
    expect(daily[0].tasksOk).toBe(3)
    expect(daily[0].tokensOut).toBe(1000)
    expect(daily[0].avgTps).toBeCloseTo(250, 6)

    // probe в роллап НЕ попадает (§4.1).
    p.recordEvent({ kind: "probe", at, stateKey: sk, providerId: "openai", model: "gpt-x", keyId: "k1", ok: true, ttftMs: 100, genMs: 100 })
    const afterProbe = p.queryHistory({ from: at - DAY, to: at + DAY, granularity: "hour" })
    expect(afterProbe[0].tasksOk).toBe(3) // без изменений
  })

  // §7.5 -------------------------------------------------------------------
  it("§7.5 retention: сырые события старше 30 дней удаляются, роллапы остаются", () => {
    const { p } = setup()
    const now = Date.now()
    const old = now - (30 * 24 * 60 * 60 * 1000) - DAY
    const sk = endpointStateKey("openai", "gpt-x", "k1")
    const base = { stateKey: sk, providerId: "openai", model: "gpt-x", keyId: "k1", taskId: "t", poolId: "default" }

    // Старый и свежий свитч (kind=switch попадает и в сырые, и в роллап).
    p.recordEvent({ kind: "switch", at: old, reason: "rate-limit", extra: { from: null, to: { providerId: "openai", model: "gpt-x", keyId: "k1" } }, ...base })
    p.recordEvent({ kind: "switch", at: now, reason: "explore", extra: { from: null, to: { providerId: "openai", model: "gpt-x", keyId: "k1" } }, ...base })

    expect(p.countSwitches({ from: 0, to: now + DAY })).toBe(2)
    const rollupsBefore = p.queryHistory({ from: old - DAY, to: now + DAY, granularity: "day" })
    const switchesRolledBefore = rollupsBefore.reduce((s, r) => s + r.switches, 0)
    expect(switchesRolledBefore).toBe(2)

    p.runJanitor(new Set([sk]), now)

    // Сырое старое событие ушло, свежее осталось.
    expect(p.countSwitches({ from: 0, to: now + DAY })).toBe(1)
    // Роллапы вечные — обе записи на месте.
    const rollupsAfter = p.queryHistory({ from: old - DAY, to: now + DAY, granularity: "day" })
    expect(rollupsAfter.reduce((s, r) => s + r.switches, 0)).toBe(2)
  })

  it("§7.5b janitor удаляет мёртвые строки состояния, но щадит активные и свежие", () => {
    const { p } = setup()
    const now = Date.now()
    const staleGone = stateRow({ stateKey: "gone", providerId: "old", updatedAt: now - 91 * DAY })
    const staleActive = stateRow({ stateKey: "active", providerId: "keep", updatedAt: now - 91 * DAY })
    const fresh = stateRow({ stateKey: "fresh", providerId: "new", updatedAt: now - DAY })
    p.saveEndpointStates([staleGone, staleActive, fresh])

    // «active» ещё в конфиге → не удаляем, хоть и старый.
    p.runJanitor(new Set(["active"]), now)

    const keys = new Set(p.loadEndpointStates().map((r) => r.stateKey))
    expect(keys.has("gone")).toBe(false) // старый + нет в конфиге → удалён
    expect(keys.has("active")).toBe(true) // старый, но в конфиге → цел
    expect(keys.has("fresh")).toBe(true) // свежий → цел
  })

  // §7.6 -------------------------------------------------------------------
  it("§7.6 corruption recovery: мусорный файл БД → чистый старт, файл в карантине", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir
    // Подсовываем мусор вместо валидной БД.
    fs.writeFileSync(path.join(dir, "delegate-state.db"), "this is not a sqlite database file at all")

    const log: Captured = { errors: [], warns: [] }
    const p = new DelegatePersistence()
    p.logger = { info: () => {}, warn: (m) => log.warns.push(m), error: (m) => log.errors.push(m) }
    cleanups.push(() => {
      p.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })

    // Не падаем: старт с пустой БД.
    expect(p.loadEndpointStates()).toEqual([])
    p.saveEndpointStates([stateRow()])
    expect(p.loadEndpointStates().length).toBe(1)

    // Старый файл перемещён в карантин и ошибка залогирована.
    const quarantined = fs.readdirSync(dir).filter((f) => f.includes(".corrupt-") || f.includes(".error-"))
    expect(quarantined.length).toBeGreaterThan(0)
    expect(log.errors.some((m) => m.includes("непригодна"))).toBe(true)
  })

  // §7.7 -------------------------------------------------------------------
  it("§7.7 несовместимая версия схемы: schema_version из будущего → карантин + чистая БД", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir
    const file = path.join(dir, "delegate-state.db")
    // Готовим валидную БД, но с версией из будущего.
    const seed = new Database(file)
    seed.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    seed.prepare("INSERT INTO meta(key, value) VALUES('schema_version', '999')").run()
    seed.close()

    const log: Captured = { errors: [], warns: [] }
    const p = new DelegatePersistence()
    p.logger = { info: () => {}, warn: (m) => log.warns.push(m), error: (m) => log.errors.push(m) }
    cleanups.push(() => {
      p.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })

    // Стартуем с чистой БД (пустое состояние, запись работает).
    expect(p.loadEndpointStates()).toEqual([])
    p.saveEndpointStates([stateRow()])
    expect(p.loadEndpointStates().length).toBe(1)
    // Старый файл переименован.
    const quarantined = fs.readdirSync(dir).filter((f) => f.includes(".error-") || f.includes(".corrupt-"))
    expect(quarantined.length).toBeGreaterThan(0)
  })

  // Д27-следствие ------------------------------------------------------------
  it("миграция 6: скорости, выученные по сломанному замеру, сбрасываются", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir
    const file = path.join(dir, "delegate-state.db")

    // Готовим «старую» БД штатным путём (чтобы схема была настоящей), кладём
    // отравленные скорости и откатываем версию на 5 — как у пользователя,
    // обновляющегося с версии до фикса Д27.
    const seeder = new DelegatePersistence()
    seeder.saveEndpointStates([
      stateRow({ avgTps: 3384, windowBestTps: 3400, tasksDone: 42, workerTokens: 12_345, avgTtftMs: 250 }),
    ])
    seeder.close()
    const back = new Database(file)
    back.prepare("UPDATE meta SET value = '5' WHERE key = 'schema_version'").run()
    back.close()

    const p = new DelegatePersistence()
    cleanups.push(() => {
      p.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })

    const rows = p.loadEndpointStates()
    expect(rows).toHaveLength(1)
    // Отравленная скорость обнулена → код трактует это как «данных нет» и
    // переучится с первых корректных замеров.
    expect(rows[0].avgTps).toBe(0)
    expect(rows[0].windowBestTps).toBe(0)
    // Верно измеренное не потеряно: счётчики задач и токенов на месте.
    expect(rows[0].tasksDone).toBe(42)
    expect(rows[0].workerTokens).toBe(12_345)
    expect(rows[0].avgTtftMs).toBe(250)
  })

  it("миграция 7: бейдж скорости в UI не показывает замеры до фикса", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir
    const file = path.join(dir, "delegate-state.db")

    // Бейдж и график считают TPS ИЗ ЖУРНАЛА, а не из endpoint_state. Кладём
    // отравленные события (2125 ток/с) и откатываем версию на 6 — состояние
    // тогда уже обнулялось, но интерфейс всё равно показывал старое число.
    const seeder = new DelegatePersistence()
    for (let i = 0; i < 5; i++) {
      seeder.recordEvent({
        kind: "probe",
        stateKey: "p\u0000m\u0000k",
        providerId: "p",
        model: "m",
        ok: true,
        genMs: 100,
        tokensOut: 212,
        at: Date.now() - i * 1_000,
      })
    }
    expect(seeder.modelSpeedBadge("p", "m").trendTps).toBeGreaterThan(2_000)
    seeder.close()
    const back = new Database(file)
    back.prepare("UPDATE meta SET value = '6' WHERE key = 'schema_version'").run()
    back.close()

    const p = new DelegatePersistence()
    cleanups.push(() => {
      p.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })

    // Точки погашены → бейдж честно говорит «скорость неизвестна» вместо того,
    // чтобы показывать значение, расходящееся с реальным поведением.
    expect(p.modelSpeedBadge("p", "m").trendTps).toBe(0)
    // Сами события остались: история успехов и расход токенов не потеряны.
    expect(p.modelSpeedBadge("p", "m").lastSampleAt).toBeGreaterThan(0)
  })

  // §7.8 -------------------------------------------------------------------
  it("§7.8 отказ записи статистики не бросает исключение", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    // Ставим на место каталога кэша ФАЙЛ — mkdir внутри open() упадёт, ошибка
    // должна быть поглощена (доставка ответа задачи важнее статистики).
    const asFile = path.join(dir, "not-a-dir")
    fs.writeFileSync(asFile, "x")
    process.env.MCP_HUB_CACHE_DIR = path.join(asFile, "cache")

    const log: Captured = { errors: [], warns: [] }
    const p = new DelegatePersistence()
    p.logger = { info: () => {}, warn: (m) => log.warns.push(m), error: (m) => log.errors.push(m) }
    cleanups.push(() => {
      p.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })

    // Ни одна из операций не должна бросить наружу.
    expect(() =>
      p.recordEvent({ kind: "task", ok: true, stateKey: "s", providerId: "p", model: "m", keyId: "k", genMs: 100, tokensOut: 10 }),
    ).not.toThrow()
    expect(() => p.saveEndpointStates([stateRow()])).not.toThrow()
    expect(p.loadEndpointStates()).toEqual([])
    // И залогирована как ошибка.
    expect(log.errors.length).toBeGreaterThan(0)
  })

  // §7.9 -------------------------------------------------------------------
  it("§7.9 kill-safety (смоук): запись без close → повторное открытие видит данные (WAL)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir

    const p1 = new DelegatePersistence()
    p1.saveEndpointStates([stateRow({ stateKey: "survivor", tasksDone: 7 })])
    p1.recordEvent({ kind: "switch", reason: "explore", stateKey: "survivor", providerId: "openai", model: "gpt-x", keyId: "k1", extra: { from: null, to: { providerId: "openai", model: "gpt-x", keyId: "k1" } } })
    // ВНИМАНИЕ: p1 намеренно НЕ закрываем (эмуляция kill -9).

    // Новое соединение на тот же файл — WAL доигрывается, данные на месте.
    const p2 = new DelegatePersistence()
    cleanups.push(() => {
      p1.close()
      p2.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const loaded = p2.loadEndpointStates()
    expect(loaded.find((r) => r.stateKey === "survivor")?.tasksDone).toBe(7)
    expect(p2.countSwitches()).toBe(1)
  })

  // §3.1 принудительный флаш перед закрытием -------------------------------
  it("§3.1 pre-close флаш: грязные строки сбрасываются в БД при close() (SIGINT/SIGTERM)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-persist-"))
    process.env.MCP_HUB_CACHE_DIR = dir

    const p1 = new DelegatePersistence()
    // Эмулируем сервис: грязная строка накоплена, но 2с-флашер ещё не сработал.
    const pending = [stateRow({ stateKey: "dirty-on-exit", tasksDone: 42 })]
    let flushed = false
    const unregister = p1.registerPreCloseFlush(() => {
      flushed = true
      p1.saveEndpointStates(pending)
    })
    // close() — то, что вызывает обработчик SIGINT/SIGTERM/beforeExit.
    p1.close()
    expect(flushed).toBe(true)

    // Новое соединение видит строку, записанную pre-close флашером.
    const p2 = new DelegatePersistence()
    cleanups.push(() => {
      unregister()
      p2.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const loaded = p2.loadEndpointStates()
    expect(loaded.find((r) => r.stateKey === "dirty-on-exit")?.tasksDone).toBe(42)

    // Отписанный флашер больше не вызывается.
    let calledAgain = false
    const un2 = p2.registerPreCloseFlush(() => {
      calledAgain = true
    })
    un2()
    p2.close()
    expect(calledAgain).toBe(false)
  })

  // §8.6 -------------------------------------------------------------------
  it("§8.6 в журнале свитчей нет секретов: только идентификаторы и причины", () => {
    const { p } = setup()
    p.recordEvent({
      kind: "switch",
      reason: "model-switch",
      cause: "rate-limit",
      detail: "смена модели «gpt-x» → «gpt-y»: 429",
      stateKey: endpointStateKey("openai", "gpt-y", "k1"),
      providerId: "openai",
      model: "gpt-y",
      keyId: "k1",
      taskId: "task-42",
      poolId: "default",
      extra: { from: { providerId: "openai", model: "gpt-x", keyId: "k1" }, to: { providerId: "openai", model: "gpt-y", keyId: "k1" } },
    })
    const rows = p.querySwitches({ limit: 10 })
    expect(rows.length).toBe(1)
    const row = rows[0]
    // extra содержит только from/to с идентификаторами — никаких секретов/промптов.
    expect(row.from).toEqual({ providerId: "openai", model: "gpt-x", keyId: "k1" })
    expect(row.to).toEqual({ providerId: "openai", model: "gpt-y", keyId: "k1" })
    const serialized = JSON.stringify(row)
    expect(serialized).not.toMatch(/sk-[A-Za-z0-9]{16,}/) // нет API-ключей вида sk-...
    expect(serialized).not.toMatch(/Bearer\s/i)
    expect(row.reason).toBe("model-switch")
    expect(row.cause).toBe("rate-limit")
  })

  it("firstDataAt отражает горизонт истории", () => {
    const { p } = setup()
    expect(p.firstDataAt()).toBeNull()
    const early = Date.now() - 100 * DAY
    const earlyDayBucket = Math.floor(early / DAY) * DAY
    p.recordEvent({ kind: "task", at: early, ok: true, stateKey: "s", providerId: "p", model: "m", keyId: "k", genMs: 100, tokensOut: 10 })
    p.recordEvent({ kind: "task", at: Date.now(), ok: true, stateKey: "s", providerId: "p", model: "m", keyId: "k", genMs: 100, tokensOut: 10 })
    // Горизонт = min(самое раннее сырое событие, начало самого раннего дневного бакета).
    expect(p.firstDataAt()).toBe(earlyDayBucket)
  })
})
