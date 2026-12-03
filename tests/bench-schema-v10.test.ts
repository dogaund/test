/**
 * Схема v10 (ТЗ бенча, шаг 2 §10): бейджи в EndpointState + bench_runs +
 * настройки. Покрытие по §8.7: идемпотентность миграции (реплей на текущей
 * схеме), значения по умолчанию для старых строк, round-trip через рестарт.
 *
 * Изоляция — как в delegate-persistence.test.ts: временный каталог через
 * MCP_HUB_CACHE_DIR, своё соединение на тест, cleanup после каждого.
 */
import { describe, it, expect, afterEach } from "vitest"
import Database from "better-sqlite3"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DelegatePersistence, type BenchRunRow, type EndpointStateRow } from "@/lib/mcp-hub/delegate/persistence"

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

function setup(): { dir: string; p: DelegatePersistence } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bench-v10-"))
  process.env.MCP_HUB_CACHE_DIR = dir
  const p = new DelegatePersistence()
  cleanups.push(() => {
    p.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { dir, p }
}

/** Минимальная валидная строка состояния с переопределениями. */
function stateRow(over: Partial<EndpointStateRow> = {}): EndpointStateRow {
  const providerId = over.providerId ?? "nvidia"
  const model = over.model ?? "m1"
  const keyId = over.keyId ?? "k1"
  return {
    stateKey: `${providerId}|${model}|${keyId}`,
    providerId,
    model,
    keyId,
    avgTps: 0,
    avgTtftMs: 0,
    avgLatencyMs: 0,
    tasksDone: 0,
    tasksFailed: 0,
    workerTokens: 0,
    consecutiveFailures: 0,
    breakerOpenUntil: 0,
    lastHealth: null,
    lastDetail: null,
    lastUsedAt: null,
    windowStartedAt: 0,
    windowTokens: 0,
    windowBestTps: 0,
    throttled: 0,
    throttledTps: 0,
    quotaHeldUntil: 0,
    learnedQuotaTokens: 0,
    quotaHits: 0,
    probeTokens: 0,
    updatedAt: Date.now(),
    ...over,
  }
}

function benchRun(over: Partial<BenchRunRow> = {}): BenchRunRow {
  return {
    runId: "bench-2026-08-08-1",
    status: "running",
    startedAt: 1000,
    pausedAt: 0,
    finishedAt: 0,
    progress: JSON.stringify({ pairsTotal: 27, pairsDone: 3, pairsDeferred: 1, currentPair: "nvidia/m1", currentSieve: 2, currentTask: "R1-ru" }),
    pairs: JSON.stringify([
      { pair: "groq/llama-3.3-70b", state: "done", badge: "capable" },
      { pair: "nvidia/minimax-m3", state: "quota-deferred", resumeAt: 1754500000000, sieveResume: 2, taskResume: "R1-ru" },
    ]),
    updatedAt: Date.now(),
    ...over,
  }
}

describe("схема v10: бейджи + bench_runs (ТЗ бенча §8.7)", () => {
  it("v10.1 бейдж пары: round-trip через рестарт, оси и момент сохраняются", () => {
    const { p } = setup()
    p.saveEndpointStates([
      stateRow({ badge: "reference", badgeAxes: JSON.stringify({ p: 6, k: 6, r: 8 }), badgeAt: 12345 }),
    ])
    p.close()

    const p2 = new DelegatePersistence()
    cleanups.push(() => p2.close())
    const rows = p2.loadEndpointStates()
    expect(rows).toHaveLength(1)
    expect(rows[0].badge).toBe("reference")
    expect(JSON.parse(rows[0].badgeAxes ?? "{}")).toEqual({ p: 6, k: 6, r: 8 })
    expect(rows[0].badgeAt).toBe(12345)
  })

  it("v10.2 старые строки без бейджа: badge=null, badgeAt=0 (unrated по умолчанию)", () => {
    const { p } = setup()
    p.saveEndpointStates([stateRow()])
    const rows = p.loadEndpointStates()
    expect(rows[0].badge).toBeNull()
    expect(rows[0].badgeAxes).toBeNull()
    expect(rows[0].badgeAt).toBe(0)
  })

  it("v10.3 миграция идемпотентна: реплей на текущей схеме не падает, данные целы", () => {
    const { dir, p } = setup()
    p.saveEndpointStates([stateRow({ badge: "capable", badgeAt: 777 })])
    p.saveBenchRun(benchRun())
    p.close()

    // Откатываем номер схемы на 9 — реплей migrations[10] на БД, где колонки
    // и таблица уже есть (образец v9: «duplicate column name» не допускается).
    const db = new Database(path.join(dir, "delegate-state.db"))
    db.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run()
    db.close()

    const p2 = new DelegatePersistence()
    cleanups.push(() => p2.close())
    const rows = p2.loadEndpointStates()
    expect(rows[0].badge).toBe("capable")
    expect(rows[0].badgeAt).toBe(777)
    expect(p2.loadBenchRuns()).toHaveLength(1)
  })

  it("v10.4 bench_runs: round-trip, инкрементальный апдейт той же строки, удаление", () => {
    const { p } = setup()
    p.saveBenchRun(benchRun())
    let runs = p.loadBenchRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe("running")
    const progress = JSON.parse(runs[0].progress) as { pairsDone: number }
    expect(progress.pairsDone).toBe(3)
    const pairs = JSON.parse(runs[0].pairs) as Array<{ pair: string; state: string; resumeAt?: number }>
    expect(pairs[1].state).toBe("quota-deferred")
    expect(pairs[1].resumeAt).toBe(1754500000000)

    // Инкрементальное обновление прогресса — та же строка (UPSERT, без дублей).
    p.saveBenchRun(benchRun({ status: "paused", pausedAt: 2000, progress: JSON.stringify({ pairsDone: 9 }) }))
    runs = p.loadBenchRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0].status).toBe("paused")
    expect(runs[0].pausedAt).toBe(2000)

    p.deleteBenchRun(runs[0].runId)
    expect(p.loadBenchRuns()).toHaveLength(0)
  })

  it("v10.5 bench_runs переживает рестарт (пуск/пауза/прогресс — как задачи делегата)", () => {
    const { p } = setup()
    p.saveBenchRun(benchRun({ runId: "a", startedAt: 100 }))
    p.saveBenchRun(benchRun({ runId: "b", startedAt: 200, status: "done", finishedAt: 300 }))
    p.close()

    const p2 = new DelegatePersistence()
    cleanups.push(() => p2.close())
    const runs = p2.loadBenchRuns()
    expect(runs).toHaveLength(2)
    // Свежие первыми (ORDER BY started_at DESC) — для восстановления активного.
    expect(runs[0].runId).toBe("b")
    expect(runs[1].runId).toBe("a")
  })
})
