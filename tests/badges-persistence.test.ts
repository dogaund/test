/**
 * Переносимость бейджей и прогонов бенча (TZ-badges-persistence §7).
 *
 * ЗАЧЕМ ЭТИ ТЕСТЫ. Бейджи жили только в `.mcp-hub-cache/delegate-state.db`, а
 * этот каталог в .gitignore — поэтому перенос проекта в новую сессию сжигал часы
 * замеров. Здесь проверяется, что вердикты и прогоны переезжают вместе с
 * проектом и что ни один из способов их снова потерять не работает.
 */
import { describe, it, expect, afterEach } from "vitest"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { BadgesStore } from "@/lib/mcp-hub/delegate/badges-store"
import { BenchRunsStore, mergeBenchRuns } from "@/lib/mcp-hub/delegate/bench-runs-store"
import { PoolRotator, type BadgeExport } from "@/lib/mcp-hub/delegate/rotation"
import type { BenchRunRow } from "@/lib/mcp-hub/delegate/persistence"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/** Изолированный «домашний каталог хаба» — как отдельная машина. */
function isolatedHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-badges-"))
  const prev = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = dir
  cleanups.push(() => {
    if (prev === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function badgesFile(home: string): string {
  return path.join(home, "badges.json")
}

function readBadgesFile(home: string): { pairs: Array<Record<string, unknown>> } {
  return JSON.parse(fs.readFileSync(badgesFile(home), "utf-8")) as { pairs: Array<Record<string, unknown>> }
}

/** Те самые 7 пар из рабочей копии — чек-лист миграции (TZ §9). */
const REAL_BADGES: BadgeExport[] = [
  { providerId: "nvidia", model: "nvidia/nemotron-3-ultra-550b-a55b", badge: "reference", axes: { p: 6, k: 6, r: 7 }, at: 1_786_264_150_219 },
  { providerId: "nvidia", model: "z-ai/glm-5.2", badge: "reference", axes: { p: 6, k: 5, r: 7 }, at: 1_786_264_150_220 },
  { providerId: "groq", model: "openai/gpt-oss-safeguard-20b", badge: "reference", axes: { p: 6, k: 5, r: 6 }, at: 1_786_264_150_221 },
  { providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: { p: 5, k: 4, r: 5 }, at: 1_786_264_150_222 },
  { providerId: "groq", model: "llama-3.1-8b-instant", badge: "basic", axes: { p: 3, k: 2, r: 2 }, at: 1_786_264_150_223 },
  { providerId: "nvidia", model: "google/diffusiongemma-26b-a4b-it", badge: "basic", axes: { p: 3, k: 3, r: 2 }, at: 1_786_264_150_224 },
  { providerId: "nvidia", model: "meta/llama-3.1-8b-instruct", badge: "basic", axes: { p: 2, k: 2, r: 2 }, at: 1_786_264_150_225 },
]

/** Кладёт вердикты в ротатор так, как это делает бенч. */
function seed(r: PoolRotator, list: BadgeExport[]): void {
  for (const b of list) r.setBadge(b.providerId, b.model, b.badge, b.axes, b.at)
}

describe("Бейджи переезжают вместе с проектом", () => {
  it(".gitignore не скрывает badges.json и bench-runs.json, но скрывает токен и кэш", () => {
    const repository = isolatedHome()
    execFileSync("git", ["init", "-q", repository])
    fs.copyFileSync(path.join(process.cwd(), ".gitignore"), path.join(repository, ".gitignore"))
    const ignored = (relPath: string): boolean => {
      try {
        execFileSync("git", ["check-ignore", "-q", "--no-index", relPath], { cwd: repository })
        return true
      } catch {
        return false
      }
    }
    // Главное: вердикты и прогоны обязаны уезжать с проектом.
    expect(ignored(".mcp-hub/badges.json")).toBe(false)
    expect(ignored(".mcp-hub/bench-runs.json")).toBe(false)
    // А секрет и рантайм-кэш — наоборот, обязаны оставаться локальными.
    expect(ignored(".mcp-hub/auth.local.json")).toBe(true)
    expect(ignored(".mcp-hub-cache/delegate-state.db")).toBe(true)
  })

  it("7 вердиктов переживают перенос: файл → чистая копия → те же бейджи, оси и метки", () => {
    const home = isolatedHome()
    const store = new BadgesStore()
    const source = new PoolRotator()
    seed(source, REAL_BADGES)
    for (const e of source.exportBadges()) {
      store.set({ providerId: e.providerId, model: e.model, badge: e.badge, axes: e.axes as unknown /* contract-cast: частичное поле «axes» стенда: сценарий читает лишь его часть */ as Record<string, unknown>, at: e.at })
    }
    store.flush()
    expect(readBadgesFile(home).pairs).toHaveLength(7)

    // «Другая машина»: пустой ротатор (БД потеряна) + перенесённый файл.
    const fresh = new PoolRotator()
    const fromFile = new BadgesStore().list().map((r) => ({
      providerId: r.providerId,
      model: r.model,
      badge: r.badge as BadgeExport["badge"],
      axes: r.axes as BadgeExport["axes"],
      at: r.at,
    }))
    fresh.importBadges(fromFile)

    // Метку присвоения сверяем через exportBadges: archivedBadge отдаёт только
    // вердикт и оси, без `at`.
    const restoredAt = new Map(fresh.exportBadges().map((e) => [`${e.providerId}\u0000${e.model}`, e.at]))
    for (const b of REAL_BADGES) {
      expect(fresh.badgeFor(b.providerId, b.model)).toBe(b.badge)
      expect(restoredAt.get(`${b.providerId}\u0000${b.model}`)).toBe(b.at)
      expect(fresh.badgeAxesFor(b.providerId, b.model)).toMatchObject(b.axes as unknown /* contract-cast: частичный стенд аргумента toMatchObject: заполнены только поля, которые читает сценарий */ as Record<string, number>)
    }
  })

  it("незнакомые поля осей переносятся без потерь", () => {
    const home = isolatedHome()
    const store = new BadgesStore()
    // Оси шире {p,k,r}: знаменатели и языковая разбивка, плюс поле из будущего.
    store.set({
      providerId: "nvidia",
      model: "z-ai/glm-5.2",
      badge: "reference",
      axes: { p: 6, k: 6, r: 7, pDen: 6, kDen: 6, rDen: 8, kRu: 3, kRuDen: 3, kEn: 3, kEnDen: 3, futureAxis: 42 },
      at: 1_000,
    })
    store.flush()

    const axes = readBadgesFile(home).pairs[0].axes as Record<string, unknown>
    expect(axes.kRuDen).toBe(3)
    expect(axes.futureAxis).toBe(42)
    // И после перечитывания файла поле по-прежнему на месте.
    expect((new BadgesStore().list()[0].axes as Record<string, unknown>).futureAxis).toBe(42)
  })

  it("модель со слэшем в имени не теряется (ключ структурный, а не склейка)", () => {
    isolatedHome()
    const store = new BadgesStore()
    store.set({ providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: null, at: 5 })
    store.flush()

    const list = new BadgesStore().list()
    expect(list).toHaveLength(1)
    expect(list[0].providerId).toBe("groq")
    expect(list[0].model).toBe("openai/gpt-oss-20b")
  })

  it("в badges.json не попадает keyId", () => {
    const home = isolatedHome()
    const store = new BadgesStore()
    store.set({ providerId: "groq", model: "llama-3.1-8b-instant", badge: "basic", axes: { p: 3, k: 2, r: 2 }, at: 7 })
    store.flush()

    const raw = fs.readFileSync(badgesFile(home), "utf-8")
    expect(raw).not.toContain("keyId")
    expect(Object.keys(readBadgesFile(home).pairs[0])).toEqual(["providerId", "model", "badge", "axes", "at"])
  })
})

describe("Разрешение конфликта файла и БД", () => {
  it("файл новее — выигрывает файл", () => {
    isolatedHome()
    const r = new PoolRotator()
    r.setBadge("groq", "openai/gpt-oss-20b", "basic", { p: 1, k: 1, r: 1 }, 100)
    r.importBadges([{ providerId: "groq", model: "openai/gpt-oss-20b", badge: "reference", axes: { p: 6, k: 6, r: 6 }, at: 200 }])
    expect(r.badgeFor("groq", "openai/gpt-oss-20b")).toBe("reference")
  })

  it("БД новее — выигрывает БД, и запись возвращается на дозапись в файл", () => {
    isolatedHome()
    const r = new PoolRotator()
    r.setBadge("groq", "openai/gpt-oss-20b", "reference", { p: 6, k: 6, r: 6 }, 300)
    const stale = r.importBadges([
      { providerId: "groq", model: "openai/gpt-oss-20b", badge: "basic", axes: { p: 1, k: 1, r: 1 }, at: 200 },
    ])
    expect(r.badgeFor("groq", "openai/gpt-oss-20b")).toBe("reference")
    expect(stale).toHaveLength(1)
    expect(stale[0].badge).toBe("reference")
  })

  it("метки равны — выигрывает файл как явно перенесённый пользователем", () => {
    isolatedHome()
    const r = new PoolRotator()
    r.setBadge("groq", "openai/gpt-oss-20b", "basic", { p: 1, k: 1, r: 1 }, 500)
    const stale = r.importBadges([
      { providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: { p: 4, k: 4, r: 4 }, at: 500 },
    ])
    expect(r.badgeFor("groq", "openai/gpt-oss-20b")).toBe("capable")
    expect(stale).toHaveLength(0)
  })

  it("самолечение: пустой файл + вердикты в БД → все они уезжают в файл", () => {
    isolatedHome()
    const r = new PoolRotator()
    seed(r, REAL_BADGES)
    const stale = r.importBadges([]) // файла нет — читать нечего
    expect(stale).toHaveLength(7)

    const store = new BadgesStore()
    for (const e of stale) {
      store.set({ providerId: e.providerId, model: e.model, badge: e.badge, axes: e.axes as unknown /* contract-cast: частичное поле «axes» стенда: сценарий читает лишь его часть */ as Record<string, unknown>, at: e.at })
    }
    store.flush()
    expect(new BadgesStore().list()).toHaveLength(7)
  })
})

describe("Живучесть хранилища", () => {
  it("снятие бейджа удаляет запись из файла", () => {
    isolatedHome()
    const store = new BadgesStore()
    store.set({ providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: null, at: 10 })
    store.flush()
    expect(new BadgesStore().list()).toHaveLength(1)

    store.delete("groq", "openai/gpt-oss-20b")
    store.flush()
    expect(new BadgesStore().list()).toHaveLength(0)
  })

  it("битый JSON не роняет хаб: стор стартует пустым и переписывает файл", () => {
    const home = isolatedHome()
    fs.writeFileSync(badgesFile(home), '{"schemaVersion":1,"pairs":[{"providerId":"gr', "utf-8")

    const store = new BadgesStore()
    expect(() => store.list()).not.toThrow()
    expect(store.list()).toHaveLength(0)

    store.set({ providerId: "groq", model: "llama-3.1-8b-instant", badge: "basic", axes: null, at: 11 })
    store.flush()
    expect(new BadgesStore().list()).toHaveLength(1)
  })

  it("мусорные записи отбрасываются, годные сохраняются", () => {
    const home = isolatedHome()
    fs.writeFileSync(
      badgesFile(home),
      JSON.stringify({
        schemaVersion: 1,
        pairs: [
          { providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: null, at: 1 },
          { providerId: "", model: "x", badge: "basic" }, // нет провайдера
          { providerId: "groq", model: "y", badge: "невнятный" }, // неизвестный вердикт
        ],
      }),
      "utf-8",
    )
    const list = new BadgesStore().list()
    expect(list).toHaveLength(1)
    expect(list[0].model).toBe("openai/gpt-oss-20b")
  })

  it("не загруженный стор не затирает уже накопленные вердикты при flush", () => {
    isolatedHome()
    const first = new BadgesStore()
    first.set({ providerId: "groq", model: "openai/gpt-oss-20b", badge: "capable", axes: null, at: 1 })
    first.flush()

    // Свежий экземпляр ни разу не читал файл — flush не должен его обнулить.
    new BadgesStore().flush()
    expect(new BadgesStore().list()).toHaveLength(1)
  })
})

describe("Прогоны бенча переносятся и досчитываются", () => {
  const run = (runId: string, status: string, updatedAt: number, pairsDone = 0): BenchRunRow => ({
    runId,
    status,
    startedAt: updatedAt,
    pausedAt: 0,
    finishedAt: 0,
    progress: JSON.stringify({ pairsTotal: 38, pairsDone }),
    pairs: JSON.stringify([{ pair: "groq/openai/gpt-oss-20b", state: "done" }]),
    updatedAt,
  })

  it("незавершённый прогон переживает перенос вместе с прогрессом", () => {
    isolatedHome()
    const store = new BenchRunsStore()
    store.save(run("bench-2026-08-09-40659", "running", 1_000, 20))
    store.flush()

    const restored = new BenchRunsStore().list()
    expect(restored).toHaveLength(1)
    expect(restored[0].runId).toBe("bench-2026-08-09-40659")
    expect(JSON.parse(restored[0].progress).pairsDone).toBe(20)
  })

  it("прогресс хранится структурой, а не экранированной строкой", () => {
    const home = isolatedHome()
    const store = new BenchRunsStore()
    store.save(run("bench-1", "running", 1_000, 5))
    store.flush()

    const raw = JSON.parse(fs.readFileSync(path.join(home, "bench-runs.json"), "utf-8")) as {
      runs: Array<{ progress: unknown }>
    }
    expect(typeof raw.runs[0].progress).toBe("object")
    expect((raw.runs[0].progress as { pairsDone: number }).pairsDone).toBe(5)
  })

  it("ретеншн: живые прогоны сохраняются все, терминальных не больше трёх", () => {
    isolatedHome()
    const store = new BenchRunsStore()
    store.save(run("live-1", "running", 10))
    store.save(run("live-2", "paused", 11))
    for (let i = 0; i < 6; i++) store.save(run(`old-${i}`, i % 2 === 0 ? "done" : "cancelled", 100 + i))
    store.flush()

    const list = new BenchRunsStore().list()
    const live = list.filter((r) => r.status === "running" || r.status === "paused")
    const terminal = list.filter((r) => r.status === "done" || r.status === "cancelled")
    expect(live).toHaveLength(2)
    expect(terminal).toHaveLength(3)
    // Отброшены самые старые, а не произвольные.
    expect(terminal.map((r) => r.runId).sort()).toEqual(["old-3", "old-4", "old-5"])
  })

  it("слияние прогонов: новее по updatedAt выигрывает, при равенстве — файл", () => {
    const dbRows = [run("a", "running", 100, 1), run("b", "running", 500, 9)]
    const fileRows = [run("a", "running", 200, 7), run("b", "running", 500, 3)]
    const merged = mergeBenchRuns(dbRows, fileRows)

    const byId = new Map(merged.map((r) => [r.runId, r]))
    expect(JSON.parse(byId.get("a")!.progress).pairsDone).toBe(7) // файл новее
    expect(JSON.parse(byId.get("b")!.progress).pairsDone).toBe(3) // метки равны → файл
  })

  it("прогон, которого нет в файле, не теряется при слиянии", () => {
    const merged = mergeBenchRuns([run("only-db", "running", 100, 4)], [])
    expect(merged).toHaveLength(1)
    expect(merged[0].runId).toBe("only-db")
  })
})
