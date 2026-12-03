import { describe, expect, it } from "vitest"
import {
  MAX_PERSIST_CONSECUTIVE_FAILURES,
  MAX_PERSIST_KICKS,
  MAX_PERSIST_STAGNANT_KICKS,
  continuationClaimId,
  newGoalTurn,
  reduceGoal,
  type FinalReplyGates,
  type GoalEvent,
  type GoalTurnState,
  type TurnFinishedFacts,
} from "@/lib/mcp-hub/agent/core/goal/machine"
import { emptyGoalRecord, type GoalPhase, type GoalPhaseStatus, type GoalRecord } from "@/lib/mcp-hub/agent/core/goal/record"
import { goalRecordFromLegacy, migrateChatGoal, type LegacyGoalFields } from "@/lib/mcp-hub/agent/core/goal/migrate"
import { awaitsContinuation, continuationBanner, goalBadgeView, isGoalDone } from "@/lib/mcp-hub/agent/core/goal/derive"
import type { GoalDecision } from "@/lib/mcp-hub/agent/core/goal-decision"

/**
 * [unit] ARCH6 §3: ЕДИНСТВЕННАЯ машина цели reduceGoal (чистая функция).
 *  - таблица межходовых переходов (бывший GoalLifecycleFSM, кейсы перенесены);
 *  - внутриходовое решение по ответу (бывший PersistFlowController);
 *  - события пользователя/хранения (новые: USER_MESSAGE, CONTINUATION_DISABLED, …);
 *  - инварианты G1–G7 на случайных цепочках событий (property-тест);
 *  - миграция формата v41 → v42 (таблица комбинаций легаси-полей).
 * Сессионные сценарии — tests/agent-goal-continuation.test.ts и agent-goal-persist.test.ts.
 */

const NOW = 1_000_000
const clock = { now: () => NOW }
const idle = (over: Partial<GoalPhase> = {}): GoalPhase => ({ status: "idle", kicks: 0, ...over })
const rec = (phase: GoalPhase, over: Partial<GoalRecord> = {}): GoalRecord => ({ ...emptyGoalRecord(), phase, ...over })
const step = (phase: GoalPhase, event: GoalEvent) => {
  const t = reduceGoal({ record: rec(phase) }, event, { now: NOW })
  return { state: t.record.phase, effects: t.effects, changed: t.changed, record: t.record }
}
const facts = (over: Partial<TurnFinishedFacts> = {}): TurnFinishedFacts => ({
  continueAcrossTurns: true, planTurn: false, stopped: false, failed: false, transient: false, rateLimit: false, rateLimitWaitMs: 0,
  accepted: false, realProgress: true, progressKey: "p1", actions: "ok", ...over,
})
const finished = (state: GoalPhase, over: Partial<TurnFinishedFacts> = {}) => step(state, { type: "TURN_FINISHED", facts: facts(over) })
const kick = (state: GoalPhase, over: { afterError?: boolean; planTurn?: boolean; hasRealUserTask?: boolean; lastRole?: string } = {}) =>
  step(state, { type: "KICK_REQUESTED", afterError: false, continueAcrossTurns: true, planTurn: false, hasRealUserTask: true, lastRole: "assistant", ...over })

describe("[unit] машина цели: TURN_FINISHED", () => {
  it.each([
    ["принятый финал → done", idle(), { accepted: true }, "done"],
    ["continueAcrossTurns выключен → без изменений", idle(), { continueAcrossTurns: false }, "idle"],
    ["needs_work с прогрессом → waiting_continue", idle(), {}, "waiting_continue"],
    ["transient-сбой → waiting_retry", idle(), { failed: true, transient: true }, "waiting_retry"],
    ["остановлен пользователем → stopped", idle(), { stopped: true }, "stopped"],
    ["терминальная причина → blocked", idle(), { terminalReason: "loop-guard" }, "blocked"],
    ["план без transient → без изменений", idle(), { planTurn: true }, "idle"],
    ["план с transient-сбоем → waiting_retry (c16 P1-5.3)", idle(), { planTurn: true, failed: true, transient: true }, "waiting_retry"],
    ["закрытая цель не переоткрывается", idle({ status: "done" }), {}, "done"],
    [`${MAX_PERSIST_CONSECUTIVE_FAILURES}-й сбой подряд → blocked`, idle({ failures: MAX_PERSIST_CONSECUTIVE_FAILURES - 1 }), { failed: true, transient: true }, "blocked"],
    [`${MAX_PERSIST_STAGNANT_KICKS} ходов без прогресса → blocked`, idle({ stagnant: MAX_PERSIST_STAGNANT_KICKS - 1, progressKey: "same" }), { realProgress: false, progressKey: "same" }, "blocked"],
    ["предел пинков исчерпан → blocked", idle({ kicks: MAX_PERSIST_KICKS }), {}, "blocked"],
  ] as Array<[string, GoalPhase, Partial<TurnFinishedFacts>, GoalPhaseStatus]>)("%s", (_name: string, state: GoalPhase, over: Partial<TurnFinishedFacts>, expected: GoalPhaseStatus) => {
    expect(finished(state, over).state.status).toBe(expected)
  })

  it("waiting/blocked планируются (SCHEDULE), blocked пишет заметку; пауза — от инъецированных часов", () => {
    const waiting = finished(idle())
    expect(waiting.effects).toEqual([{ type: "SCHEDULE" }])
    expect(waiting.state.nextAt).toBeGreaterThan(clock.now())
    const blocked = finished(idle(), { terminalReason: "причина" })
    expect(blocked.effects.map(e => e.type)).toEqual(["SCHEDULE", "NOTE"])
    expect(blocked.state.reason).toBe("причина")
  })

  it("стагнация копит модели серии без продвижения и сбрасывается реальным прогрессом", () => {
    const first = finished(idle({ progressKey: "k" }), { realProgress: false, progressKey: "k", model: "a" }).state
    const second = finished(first, { realProgress: false, progressKey: "k", model: "b" }).state
    expect(second.stagnant).toBe(2)
    expect(second.stagnantModels).toEqual(["a", "b"])
    const progressed = finished(second, { realProgress: true, progressKey: "k2", model: "c" }).state
    expect(progressed.stagnant).toBe(0)
    expect(progressed.stagnantModels).toEqual([])
  })

  it("неизвестный исход действия оставляет waiting, но с причиной «проверит состояние»", () => {
    const r = finished(idle(), { actions: "unresolved" })
    expect(r.state.status).toBe("waiting_continue")
    expect(r.state.reason).toContain("Результат действия неизвестен")
  })
})

describe("[unit] машина цели: KICK_REQUESTED и жёсткие инварианты §3.11", () => {
  it("инвариант 1: WAITING_RETRY → RUNNING (ретрай transient) НЕ инкрементирует kicks и не пишет пинок", () => {
    const r = kick(idle({ status: "waiting_retry", resumeAfterError: true, kicks: 3 }), { afterError: true })
    expect(r.state.kicks).toBe(3)
    expect(r.effects).toEqual([{ type: "START_TURN", kind: "transient-retry" }])
  })

  it("инвариант 2: WAITING_CONTINUE → RUNNING инкрементирует kicks ровно на +1", () => {
    const r = kick(idle({ status: "waiting_continue", kicks: 3 }))
    expect(r.state.kicks).toBe(4)
    expect(r.effects).toEqual([{ type: "APPEND_KICK", stagnantHint: false }, { type: "START_TURN", kind: "auto-continue" }])
  })

  it("инвариант 3: BLOCKED/DONE/STOPPED таймером не снимаются", () => {
    for (const status of ["blocked", "done", "stopped"] as const) {
      const r = kick(idle({ status, kicks: 1 }))
      expect(r.changed).toBe(false)
      expect(r.effects).toEqual([])
    }
  })

  it.each([
    ["нет настоящей задачи пользователя → пинать нечего", { hasRealUserTask: false }],
    ["последнее сообщение не ассистента → без пинка", { lastRole: "user" }],
  ] as Array<[string, { hasRealUserTask?: boolean; lastRole?: string }]>)("%s", (_name: string, over: { hasRealUserTask?: boolean; lastRole?: string }) => {
    expect(kick(idle({ status: "waiting_continue" }), over).changed).toBe(false)
  })

  it("план: обычный пинок → честный blocked; read-only ретрай transient — разрешён", () => {
    expect(kick(idle({ status: "waiting_continue" }), { planTurn: true }).state.status).toBe("blocked")
    const retry = kick(idle({ status: "waiting_retry", resumeAfterError: true }), { planTurn: true, afterError: true })
    expect(retry.effects).toEqual([{ type: "START_TURN", kind: "transient-retry" }])
  })

  it("предел пинков: следующий пинок → blocked без START_TURN; подсказка стагнации после 3 ходов", () => {
    const capped = kick(idle({ status: "waiting_continue", kicks: MAX_PERSIST_KICKS }))
    expect(capped.state.status).toBe("blocked")
    expect(capped.effects).toEqual([{ type: "SCHEDULE" }])
    expect(kick(idle({ status: "waiting_continue", stagnant: 3 })).effects[0]).toEqual({ type: "APPEND_KICK", stagnantHint: true })
  })

  it("KICK_START_FAILED компенсирует счётчик и снимает сиротский пинок", () => {
    const r = step(idle({ status: "waiting_continue", kicks: 5 }), { type: "KICK_START_FAILED", previousKicks: 4 })
    expect(r.state.kicks).toBe(4)
    expect(r.effects).toEqual([{ type: "DROP_ORPHAN_KICK" }])
  })
})

describe("[unit] машина цели: решения пользователя и claimId", () => {
  it("USER_STOP: активная цель → stopped; закрытая остаётся done; без continueAcrossTurns — без изменений", () => {
    expect(step(idle({ status: "waiting_continue" }), { type: "USER_STOP", continueAcrossTurns: true }).state.status).toBe("stopped")
    expect(step(idle({ status: "done" }), { type: "USER_STOP", continueAcrossTurns: true }).changed).toBe(false)
    expect(step(idle({ status: "waiting_continue" }), { type: "USER_STOP", continueAcrossTurns: false }).changed).toBe(false)
  })

  it("USER_RESOLVE снимает только blocked: continue — серия с чистого листа, satisfied — done", () => {
    const blocked = idle({ status: "blocked", kicks: 7, failures: 3, stagnant: 4 })
    const resumed = step(blocked, { type: "USER_RESOLVE", decision: "continue" })
    expect(resumed.state).toMatchObject({ status: "waiting_continue", kicks: 0, failures: 0, stagnant: 0, nextAt: clock.now() + 1000 })
    expect(step(blocked, { type: "USER_RESOLVE", decision: "satisfied" }).state.status).toBe("done")
    expect(step(idle({ status: "waiting_continue" }), { type: "USER_RESOLVE", decision: "continue" }).changed).toBe(false)
  })

  it("continuationClaimId стабилен для одного события и различает разные срабатывания (V39-07)", () => {
    const timer = { kind: "auto-continue" as const, messageCount: 4, continuation: { nextAt: 10, failures: 0 }, kicks: 2 }
    expect(continuationClaimId(timer)).toBe(continuationClaimId({ ...timer }))
    expect(continuationClaimId(timer)).not.toBe(continuationClaimId({ ...timer, continuation: { nextAt: 20, failures: 0 } }))
    expect(continuationClaimId({ kind: "user", requestId: "r1", messageCount: 1 })).toBe("req:r1")
  })
})

/* ------------------------------------------------------------------------- *
 * Внутриходовое решение по ответу (бывший PersistFlowController).
 * ------------------------------------------------------------------------- */

const decision = (status: GoalDecision["status"], over: Partial<GoalDecision> = {}): GoalDecision => ({
  goalId: "g", kind: "code-change", status, reasons: status === "verified" ? [] : ["причина"], criteria: [], effects: [], checks: [], revision: "r1", decidedAt: NOW, ...over,
})
const gates = (status: GoalDecision["status"], over: Partial<FinalReplyGates> = {}): FinalReplyGates => ({ realWork: true, turnKicked: false, turnHasRecords: true, goalDecision: decision(status), ...over })
const reply = (turn: GoalTurnState, text: string, g: FinalReplyGates, records: never[] = []) => reduceGoal({ record: emptyGoalRecord(), turn }, { type: "FINAL_REPLY", text, gates: g, records }, { now: NOW })

describe("[unit] машина цели: решение по текстовому ответу хода", () => {
  it("Zero-Probe: verified без пробы — приём без лишнего запроса", () => {
    expect(reply(newGoalTurn(false), "Готово, тесты зелёные.", gates("verified")).action).toEqual({ kind: "zero-probe-accept", goalStatus: "verified" })
  })
  it("маркеры незавершённости отменяют быстрый путь — проба", () => {
    const t = reply(newGoalTurn(false), "Сделал. Если хотите, могу ещё добавить тесты.", gates("verified"))
    expect(t.action).toEqual({ kind: "probe" })
    expect(t.turn?.persistProbes).toBe(1)
  })
  it("«yes» на пробу: verified — приём; partial без работы в пинковом ходе — отповедь", () => {
    const probed = newGoalTurn(true)
    expect(reply(probed, "yes", gates("verified")).action).toMatchObject({ kind: "done-accept", goalStatus: "verified", bareConfirm: true })
    expect(reply(probed, "yes", gates("partial", { realWork: false, turnKicked: true })).action).toEqual({ kind: "rebuke" })
  })
  it("blocked / needs_approval на «yes» — ход останавливается без «выполнено»", () => {
    expect(reply(newGoalTurn(true), "yes", gates("blocked")).action).toMatchObject({ kind: "goal-blocked", goalStatus: "blocked" })
  })
  it("голое «нет» — директива продолжать; дословный повтор ×3 — эскалация; бюджет проб — cap-stop", () => {
    expect(reply(newGoalTurn(true), "нет", gates("needs_work")).action).toEqual({ kind: "bare-negative" })
    let turn = newGoalTurn(true)
    const actions: string[] = []
    for (let i = 0; i < 3; i++) { const t = reply(turn, "работаю над этим", gates("needs_work")); turn = t.turn!; actions.push(t.action!.kind) }
    expect(actions.at(-1)).toBe("escalate")
    const after = reduceGoal({ record: emptyGoalRecord(), turn }, { type: "ESCALATED" }, { now: NOW }).turn!
    expect(after.samePersistReplies).toBe(0)
    expect(after.persistProbes).toBe(turn.persistProbes) // бюджет хода не сбрасывается сменой модели
    expect(reply({ ...newGoalTurn(true), persistProbes: 8 }, "ещё немного текста", gates("needs_work")).action).toEqual({ kind: "cap-stop" })
  })
  it("внутриходовые события не меняют хранимую запись", () => {
    expect(reply(newGoalTurn(false), "текст", gates("needs_work")).changed).toBe(false)
  })
})

/* ------------------------------------------------------------------------- *
 * События пользователя и хранения (прежде — ручные мутации полей чата).
 * ------------------------------------------------------------------------- */

describe("[unit] машина цели: события пользователя и хранения", () => {
  const accepted = decision("verified", { acceptedAt: NOW - 1 })
  it("USER_MESSAGE: новое сообщение — idle, серия/решение/resolve сброшены; перезапуск сохраняет принятое решение", () => {
    const base = rec(idle({ status: "blocked", kicks: 4, failures: 2 }), { decision: accepted, resolution: { decision: "continue", at: 1 }, spec: { goalId: "g" } /* contract-cast: частичное поле «spec» стенда: сценарий читает лишь его часть */ as never })
    const fresh = reduceGoal({ record: base }, { type: "USER_MESSAGE", clearDecision: true }, { now: NOW }).record
    expect(fresh).toEqual({ v: 2, spec: base.spec, phase: { status: "idle", kicks: 0 } })
    const rerun = reduceGoal({ record: base }, { type: "USER_MESSAGE", clearDecision: false }, { now: NOW }).record
    expect(rerun.phase).toEqual({ status: "done", kicks: 0 })
    expect(rerun.decision).toEqual(accepted)
    expect(rerun.resolution).toBeUndefined()
  })
  it("CONTINUATION_DISABLED: фаза idle, отметка принятия снята, решение пользователя забыто", () => {
    const t = reduceGoal({ record: rec(idle({ status: "done", kicks: 3 }), { decision: accepted, resolution: { decision: "satisfied", at: 1 } }) }, { type: "CONTINUATION_DISABLED" }, { now: NOW })
    expect(t.record.phase).toEqual({ status: "idle", kicks: 0 })
    expect(t.record.decision?.acceptedAt).toBeUndefined()
    expect(t.record.resolution).toBeUndefined()
    expect(reduceGoal({ record: emptyGoalRecord() }, { type: "CONTINUATION_DISABLED" }, { now: NOW }).changed).toBe(false)
  })
  it("HISTORY_EDITED: активная серия или включённый режим → stopped; простой чат без режима — без изменений", () => {
    expect(step(idle({ status: "waiting_continue", kicks: 2 }), { type: "HISTORY_EDITED", continueAcrossTurns: false }).state).toMatchObject({ status: "stopped", kicks: 2 })
    expect(step(idle(), { type: "HISTORY_EDITED", continueAcrossTurns: false }).changed).toBe(false)
  })
  it("CRASH_RECOVERED: продолжение после аварии; done и stopped не трогаются", () => {
    expect(step(idle({ status: "blocked", failures: 3 }), { type: "CRASH_RECOVERED", continueAcrossTurns: true, uncertain: true }).state).toMatchObject({ status: "waiting_continue", failures: 3, nextAt: NOW + 5000 })
    for (const status of ["done", "stopped"] as const) expect(step(idle({ status }), { type: "CRASH_RECOVERED", continueAcrossTurns: true, uncertain: false }).changed).toBe(false)
  })
  it("GOAL_ACCEPTED / SPEC_DERIVED / TURN_CLAIMED: ходовая часть записи", () => {
    const acceptedT = reduceGoal({ record: rec(idle({ status: "waiting_continue", kicks: 2 })) }, { type: "GOAL_ACCEPTED", decision: decision("partial") }, { now: NOW }).record
    expect(acceptedT.phase).toEqual({ status: "done", kicks: 2 })
    expect(acceptedT.decision?.acceptedAt).toBe(NOW)
    const spec = reduceGoal({ record: rec(idle(), { decision: accepted }) }, { type: "SPEC_DERIVED", spec: { goalId: "n" } /* contract-cast: частичное поле «spec» стенда: сценарий читает лишь его часть */ as never }, { now: NOW }).record
    expect(spec.decision).toBeUndefined()
    expect(reduceGoal({ record: emptyGoalRecord() }, { type: "TURN_CLAIMED", claimId: "c1" }, { now: NOW }).record.lastClaim).toBe("c1")
  })
})

/* ------------------------------------------------------------------------- *
 * Инварианты G1–G7 на случайных цепочках (property-тест, детерминированный ГПСЧ).
 * ------------------------------------------------------------------------- */

function lcg(seed: number) { let s = seed >>> 0; return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32 }

describe("[unit] машина цели: инварианты на 2000 случайных цепочках", () => {
  it("G1 ретрай не тратит пинок · G2 done/stopped не снимаются таймером · G3 done только приёмкой/решением пользователя · G4 kicks ≤ MAX · G5 без режима нет пинка · G6 resolve(continue) обнуляет серию · G7 тотальность", () => {
    const rnd = lcg(42)
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!
    let checks = 0
    for (let chain = 0; chain < 2000; chain++) {
      let record = emptyGoalRecord()
      const persist = rnd() < 0.8
      for (let i = 0; i < 25; i++) {
        const prev = record.phase
        const event: GoalEvent = pick([
          () => ({ type: "TURN_FINISHED", facts: facts({ continueAcrossTurns: persist, accepted: rnd() < 0.1, failed: rnd() < 0.3, transient: rnd() < 0.5, stopped: rnd() < 0.05, realProgress: rnd() < 0.5, progressKey: String(Math.floor(rnd() * 3)), terminalReason: rnd() < 0.05 ? "x" : undefined }) }),
          () => ({ type: "KICK_REQUESTED", afterError: rnd() < 0.5, continueAcrossTurns: persist, planTurn: rnd() < 0.1, hasRealUserTask: true, lastRole: "assistant" }),
          () => ({ type: "USER_STOP", continueAcrossTurns: persist }),
          () => ({ type: "USER_RESOLVE", decision: rnd() < 0.5 ? "continue" : "satisfied" }),
          () => ({ type: "USER_MESSAGE", clearDecision: true }),
          () => ({ type: "CRASH_RECOVERED", continueAcrossTurns: persist, uncertain: false }),
        ] as Array<() => GoalEvent>)()
        const t = reduceGoal({ record }, event, { now: NOW + i })
        checks++
        // G7: тотальность — результат определён, фаза из допустимого множества.
        expect(["idle", "waiting_retry", "waiting_continue", "blocked", "stopped", "done"]).toContain(t.record.phase.status)
        const next = t.record.phase
        if (event.type === "KICK_REQUESTED") {
          const start = t.effects.find(e => e.type === "START_TURN")
          // G1: ретрай после transient — без +1 к kicks.
          if (start?.kind === "transient-retry") expect(next.kicks).toBe(prev.kicks)
          // G2: done/stopped/blocked таймером не снимаются.
          if (["done", "stopped", "blocked"].includes(prev.status)) expect(t.changed).toBe(false)
          // G5: без режима «Добиваться окончания» пинка нет.
          if (!persist) expect(t.effects).toEqual([])
          // G4: пинок не превышает потолок.
          expect(next.kicks).toBeLessThanOrEqual(MAX_PERSIST_KICKS)
        }
        // G3: done — только приёмка хода или решение пользователя «satisfied».
        if (next.status === "done" && prev.status !== "done") {
          const okDone = (event.type === "TURN_FINISHED" && event.facts.accepted) || (event.type === "USER_RESOLVE" && event.decision === "satisfied" && prev.status === "blocked")
          expect(okDone).toBe(true)
        }
        // G6: «разрешить продолжение» стартует серию с чистого листа.
        if (event.type === "USER_RESOLVE" && event.decision === "continue" && prev.status === "blocked") expect(next).toMatchObject({ status: "waiting_continue", kicks: 0, failures: 0, stagnant: 0 })
        record = t.record
      }
    }
    expect(checks).toBe(50_000)
  })
})

/* ------------------------------------------------------------------------- *
 * Миграция v41 → v42: таблица комбинаций легаси-полей.
 * ------------------------------------------------------------------------- */

describe("[unit] миграция цели v41 → v42", () => {
  const spec = { goalId: "g1", kind: "code-change" } /* contract-cast: частичный стенд «spec»: заполнены только поля, нужные сценарию */ as never
  const verified = decision("verified")
  const cases: Array<[string, LegacyGoalFields, Partial<GoalRecord> & { status: GoalPhaseStatus }]> = [
    ["пустой чат", {}, { status: "idle" }],
    ["только GoalSpec", { goal: spec }, { status: "idle", spec }],
    ["решение без приёмки", { goalDecision: verified }, { status: "idle", decision: verified }],
    ["принятое решение", { goalDecision: { ...verified, acceptedAt: 5 } }, { status: "done" }],
    ["persistSatisfied без решения → legacy partial", { persistSatisfied: true }, { status: "done" }],
    ["persistSatisfied + verified без отметки → acceptedAt = decidedAt", { persistSatisfied: true, goalDecision: verified }, { status: "done" }],
    ["persistSatisfied + needs_work → решение пользователя satisfied", { persistSatisfied: true, goalDecision: decision("needs_work") }, { status: "done" }],
    ["waiting + resumeAfterError → waiting_retry", { continuation: { status: "waiting", reason: "r", nextAt: 9, failures: 1, resumeAfterError: true }, persistKicks: 2 }, { status: "waiting_retry" }],
    ["waiting → waiting_continue", { continuation: { status: "waiting", reason: "r", nextAt: 9, failures: 0 } }, { status: "waiting_continue" }],
    ["blocked побеждает persistSatisfied", { continuation: { status: "blocked", reason: "r", nextAt: 0, failures: 0 }, persistSatisfied: true }, { status: "blocked" }],
    ["stopped", { continuation: { status: "stopped", reason: "r", nextAt: 0, failures: 0 } }, { status: "stopped" }],
    ["решение пользователя satisfied", { persistUserResolution: { decision: "satisfied", at: 3 } }, { status: "done" }],
    ["claim и счётчик", { lastCommittedClaim: "c9", persistKicks: 4 }, { status: "idle", lastClaim: "c9" }],
  ]
  it.each(cases)("%s", (_name, legacy, expected) => {
    const record = goalRecordFromLegacy(legacy, NOW)
    expect(record.phase.status).toBe(expected.status)
    if (expected.spec) expect(record.spec).toEqual(expected.spec)
    if (expected.decision) expect(record.decision).toEqual(expected.decision)
    if (expected.lastClaim) expect(record.lastClaim).toBe(expected.lastClaim)
    expect(record.phase.kicks).toBe(legacy.persistKicks ?? 0)
  })
  it("persistSatisfied + verified получает acceptedAt = decidedAt; legacy-решение помечено", () => {
    expect(goalRecordFromLegacy({ persistSatisfied: true, goalDecision: verified }, NOW).decision?.acceptedAt).toBe(verified.decidedAt)
    expect(goalRecordFromLegacy({ persistSatisfied: true }, NOW).decision).toMatchObject({ legacy: true, status: "partial" })
  })
  it("migrateChatGoal удаляет легаси-поля и идемпотентен", () => {
    const chat: Record<string, unknown> = { id: "c", persistMode: true, persistKicks: 2, continuation: { status: "waiting", reason: "r", nextAt: 1, failures: 0 }, goalDecision: verified }
    migrateChatGoal(chat, NOW)
    expect(Object.keys(chat).sort()).toEqual(["goal", "id", "persistMode"])
    const once = structuredClone(chat)
    migrateChatGoal(chat, NOW)
    expect(chat).toEqual(once)
  })
  it("производные: done, ожидание продолжения, баннер и бейдж — только из записи", () => {
    const waiting = { goal: rec(idle({ status: "waiting_retry", reason: "ждём", nextAt: 7 })) }
    expect(isGoalDone(waiting)).toBe(false)
    expect(awaitsContinuation(waiting, true)).toBe(true)
    expect(awaitsContinuation(waiting, false)).toBe(false)
    expect(continuationBanner(waiting)).toEqual({ status: "waiting", reason: "ждём", nextAt: 7 })
    expect(continuationBanner({ goal: rec(idle({ status: "done" })) })).toBeUndefined()
    expect(goalBadgeView({ goal: rec(idle({ status: "done" })) }).legacySatisfied).toBe(true)
  })
})
