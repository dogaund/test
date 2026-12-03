/**
 * ARCH6 §4.3 / §9.2: матрица политики режимов.
 *
 * 1) Снимок: buildPolicy для всех 8 режимов чата × 2 профиля методик
 *    (+ режимы воркера) совпадает с tests/policy-matrix.snapshot.json —
 *    любое изменение числа или флага в таблице видно в ревью одним диффом.
 * 2) Правило «оси не знают друг о друге»: Q и E различаются ТОЛЬКО в
 *    context (+ единственное документированное перекрёстное поле
 *    access.phaseCheckpointDenial — инструмент экономии); single и persist —
 *    ТОЛЬКО в completion; normal и plan — ТОЛЬКО в access/prompt/completion.planTurn.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { buildPolicy, buildWorkerPolicy, type TurnPolicy } from "@/lib/mcp-hub/agent/core/policy/build"
import { accessOverride, modeOf, storedModeDelta, storedModePatch, workerModeOf, type ModeSelection } from "@/lib/mcp-hub/agent/core/policy/mode"
import type { ExperimentFlags } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"

const FLAGS = ["loopGuard", "exploreScout", "phaseCheckpoint", "deltaRead", "lazyTools", "maskBatches", "ttlContinuation", "repoMapState"] as const
const experiments = (on: boolean): ExperimentFlags => Object.fromEntries(FLAGS.map(flag => [flag, on])) as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as ExperimentFlags
const PROFILES = {
  "all-on": { experiments: experiments(true), codeIndex: { enabled: true, skeletonReadThresholdLines: 250 }, prompt: { agentSystemPrompt: null, agentsGlobalFile: null } },
  "all-off": { experiments: experiments(false), codeIndex: { enabled: false, skeletonReadThresholdLines: 0 }, prompt: { agentSystemPrompt: null, agentsGlobalFile: null } },
} as const

const MODES: ModeSelection[] = (["quality", "economy"] as const).flatMap(context =>
  (["single", "persist"] as const).flatMap(completion => (["normal", "plan"] as const).map(access => modeOf(null, { context, completion, access }))))
const key = (m: ModeSelection) => `${m.context}/${m.completion}/${m.access}`

function matrix(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [profile, snapshot] of Object.entries(PROFILES)) {
    for (const mode of MODES) out[`${profile}:${key(mode)}`] = buildPolicy(mode, snapshot /* contract-cast: частичный стенд аргумента buildPolicy: заполнены только поля, которые читает сценарий */ as never)
    for (const autoCompressHistory of [true, false]) {
      const mode = workerModeOf({ autoCompressHistory })
      // ARCH7 7.3: политика роли subagent — buildWorkerPolicy (доступ workerAccessSpecOf + профиль worker CONTEXT_TABLE).
      out[`${profile}:worker:autoCompress=${autoCompressHistory}`] = buildWorkerPolicy(mode, snapshot /* contract-cast: частичный стенд аргумента buildPolicy: заполнены только поля, которые читает сценарий */ as never)
    }
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>
}

/** Поля верхнего уровня (и access/completion по полям), в которых две политики различаются. */
function diffFields(a: TurnPolicy, b: TurnPolicy): string[] {
  const out: string[] = []
  for (const section of ["context", "completion", "access", "prompt"] as const) {
    const x = a[section] as unknown /* contract-cast: частичный стенд «x»: заполнены только поля, нужные сценарию */ as Record<string, unknown>, y = b[section] as unknown /* contract-cast: частичный стенд «y»: заполнены только поля, нужные сценарию */ as Record<string, unknown>
    for (const field of new Set([...Object.keys(x), ...Object.keys(y)])) if (JSON.stringify(x[field]) !== JSON.stringify(y[field])) out.push(`${section}.${field}`)
  }
  return out
}

describe("ARCH6: матрица политики режимов", () => {
  it("снимок таблицы политики совпадает с tests/policy-matrix.snapshot.json", () => {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "policy-matrix.snapshot.json")
    expect(matrix()).toEqual(JSON.parse(fs.readFileSync(file, "utf8")))
  })

  for (const [profile, snapshot] of Object.entries(PROFILES)) {
    const policy = (m: Partial<ModeSelection>) => buildPolicy(modeOf(null, m), snapshot /* contract-cast: частичный стенд аргумента buildPolicy: заполнены только поля, которые читает сценарий */ as never)
    for (const base of MODES) {
      it(`${profile} ${key(base)}: Q↔E меняет только context (+ access.phaseCheckpointDenial)`, () => {
        const other = policy({ ...base, context: base.context === "economy" ? "quality" : "economy" })
        for (const field of diffFields(policy(base), other)) expect(field.startsWith("context.") || field === "access.phaseCheckpointDenial").toBe(true)
      })
      it(`${profile} ${key(base)}: single↔persist меняет только completion.continueAcrossTurns`, () => {
        const other = policy({ ...base, completion: base.completion === "persist" ? "single" : "persist" })
        expect(diffFields(policy(base), other)).toEqual(["completion.continueAcrossTurns"])
      })
      it(`${profile} ${key(base)}: normal↔plan не трогает context`, () => {
        const other = policy({ ...base, access: base.access === "plan" ? "normal" : "plan" })
        for (const field of diffFields(policy(base), other)) expect(field.startsWith("context.")).toBe(false)
      })
    }
  }

  it("политика заморожена: ядро не может поменять режим посреди хода", () => {
    const p = buildPolicy(modeOf(null, { context: "economy" }), PROFILES["all-on"] /* contract-cast: частичный стенд аргумента buildPolicy: заполнены только поля, которые читает сценарий */ as never)
    expect(Object.isFrozen(p) && Object.isFrozen(p.context) && Object.isFrozen(p.access) && Object.isFrozen(p.completion) && Object.isFrozen(p.mode)).toBe(true)
  })
})

describe("ARCH6: хранимые флаги ↔ ModeSelection (единственное место чтения)", () => {
  it("modeOf: отсутствующие флаги — quality/single/normal; переопределение оси сильнее хранимого", () => {
    expect(modeOf(undefined)).toEqual({ context: "quality", completion: "single", access: "normal" })
    expect(modeOf({ tokenEconomy: true, persistMode: true, planMode: true })).toEqual({ context: "economy", completion: "persist", access: "plan" })
    expect(modeOf({ planMode: true }, accessOverride(false)).access).toBe("normal")
    expect(modeOf({}, accessOverride(undefined)).access).toBe("normal")
  })

  it("storedModeDelta: пишет поле, если запрошенное отличается от ХРАНИМОГО (undefined → false тоже запись)", () => {
    expect(storedModeDelta({}, { access: "normal" })).toEqual({ planMode: false })
    expect(storedModeDelta({ planMode: false }, { access: "normal" })).toEqual({})
    expect(storedModeDelta({ planMode: true, persistMode: true }, { access: "plan", completion: "single" })).toEqual({ persistMode: false })
    expect(storedModeDelta({ persistMode: true }, {})).toEqual({})
  })

  it("storedModePatch — обратное отображение modeOf", () => {
    for (const mode of MODES) expect(modeOf(storedModePatch(mode))).toEqual(mode)
  })

  it("режим воркера: autoCompressHistory=false — quality, иначе economy; всегда single/normal", () => {
    expect(workerModeOf({})).toEqual({ context: "economy", completion: "single", access: "normal" })
    expect(workerModeOf({ autoCompressHistory: false }).context).toBe("quality")
  })
})
