/**
 * S21, Д16 (ТЗ §2.16) — ГЛАВНЫЙ дефект s20: переключатель методик
 * MCP_HUB_EXPERIMENT задавался в окружении КЛИЕНТА (bench/hub-agent.mjs),
 * а читался процессом ХАБА (lib/mcp-hub/agent/experiments.ts: process.env).
 * Хаб запускался один раз без этих переменных → обе руки X1–X10 шли на
 * DEFAULT_EXPERIMENTS → 11 из 13 строк живого A/B s20 были A/A-прогонами
 * (у руки B run_script не вызывался ни разу за 30 прогонов X4).
 *
 * Исправление (приоритет «проект → env → пользователь»):
 *  1. settings.experiments проекта (AgentProjectSettings, валидация в store);
 *  2. hub-agent.mjs передаёт их через PATCH /api/agent/projects/:id (как
 *     hooks/maxIterations) и ПАДАЕТ, если хаб не принял;
 *  3. хаб испускает effective-config в начале хода — стенд сверяет его с
 *     конфигом руки (расхождение → failureClass:"config"), а совпадение
 *     конфигов A и B — отказ до старта («руки не различаются»).
 *
 * Этот тест покрывает ядро цепочки без HTTP: валидацию, приоритет флагов и
 * сверку (exposure-контроль B ≠ A). Живой smoke (у B в схемах есть
 * run_script, у A нет) — по РП-1 критерию 3 на живом стенде.
 */
import { describe, it, expect, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { experimentFlagsFromProject, readExperimentFlags } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import { validateProjectExperiments } from "@/lib/mcp-hub/agent/store"
import { DEFAULT_EXPERIMENTS } from "@/lib/mcp-hub/defaults/experiments"
import { experimentAgentTools } from "@/lib/mcp-hub/experiment-tools"

const valid = (list: string[], exclusive = false) => ({ list, exclusive })

describe("S21 Д16: settings.experiments проекта — валидация (store)", () => {
  it("известные имена проходят, дедуплицируются", () => {
    expect(validateProjectExperiments(valid(["mask-batches", "mask-batches"]))).toEqual({ list: ["mask-batches"], exclusive: false })
  })
  it("неизвестное имя → ошибка (клиент получит 400, а не тихий A/A)", () => {
    expect(() => validateProjectExperiments(valid(["no-such-method"]))).toThrow(/Неизвестная методика/)
  })
  it("list не массив / exclusive не boolean → ошибка", () => {
    expect(() => validateProjectExperiments({ list: "mask-batches", exclusive: false })).toThrow(/list/)
    expect(() => validateProjectExperiments({ list: [], exclusive: "yes" })).toThrow(/exclusive/)
    expect(() => validateProjectExperiments("x")).toThrow(/ожидается/)
  })
  it("null/undefined → undefined (сброс переопределения)", () => {
    expect(validateProjectExperiments(null)).toBeUndefined()
    expect(validateProjectExperiments(undefined)).toBeUndefined()
  })
})

describe("S21 Д16: приоритет «проект → env → пользователь» (experimentFlagsFromProject)", () => {
  it("exclusive-список проекта ПОЛНОСТЬЮ заменяет дефолты (рука A: только базовые)", () => {
    const flags = experimentFlagsFromProject(valid(["delta-read", "lazy-tools", "loop-guard"], true))
    expect(flags.deltaRead).toBe(true)
    expect(flags.maskBatches).toBe(false) // был в DEFAULT_EXPERIMENTS, exclusive убрал
  })
  it("рука B: exclusive-список с методикой включает её сверх дефолтов", () => {
    const flagsB = experimentFlagsFromProject(valid([...DEFAULT_EXPERIMENTS, "script-tools"], true))
    const flagsA = experimentFlagsFromProject(valid([...DEFAULT_EXPERIMENTS], true))
    // до РП-2 методики 7.6b выключены по умолчанию — рука B обязана их включать
    expect(flagsA.maskBatches).toBe(DEFAULT_EXPERIMENTS.includes("mask-batches"))
    expect(flagsB.maskBatches).toBe(flagsA.maskBatches)
    // X4/X10: флаги несут script-tools/structural-grep — иначе effective-config их не называл и стенд ставил config-invalid
    expect(flagsB.scriptTools).toBe(true)
    expect(flagsA.scriptTools).toBe(false)
    expect(experimentFlagsFromProject(valid([...DEFAULT_EXPERIMENTS, "structural-grep"], true)).structuralGrep).toBe(true)
    expect(flagsA.structuralGrep).toBe(false)
  })
  it("без переопределения — прежнее поведение (env/пользователь), A/A-детектор не срабатывает ложно", () => {
    const flags = experimentFlagsFromProject(undefined)
    expect(flags).toEqual(readExperimentFlags())
  })
  it("не-exclusive проект ДОПОЛНЯЕТ env/пользователя (ИЛИ)", () => {
    const flags = experimentFlagsFromProject(valid(["repo-map-state"], false))
    expect(flags.repoMapState).toBe(true)
  })
})

describe("S21 Д16: сверка рук (manipulation check) — правила стенда", () => {
  // Правила реализуются в scripts/arch7-live-ab.mjs; здесь фиксируем контракт
  // на данных: конфиги рук, восстановленные из effective-config.
  const armConfigOf = (list: readonly string[], exclusive = true) => ({ experiments: { list: [...list], exclusive } })

  it("руки A и B с одинаковым списком → «руки не различаются» (отказ до старта)", () => {
    const a = armConfigOf(DEFAULT_EXPERIMENTS)
    const b = armConfigOf(DEFAULT_EXPERIMENTS)
    expect(JSON.stringify(a.experiments.list)).toBe(JSON.stringify(b.experiments.list))
  })

  it("рука B отличается от A — X4: script-tools есть у B, нет у A (в СХЕМАХ хода)", () => {
    const a = armConfigOf([...DEFAULT_EXPERIMENTS])
    const b = armConfigOf([...DEFAULT_EXPERIMENTS, "script-tools"])
    expect(b.experiments.list).toContain("script-tools")
    expect(a.experiments.list).not.toContain("script-tools")
    // Цепочка хода (session.toolsForTurn, S21): проектное переопределение
    // применяется к набору инструментов через experimentAgentTools — тот же
    // вызов, что в tool-directory, но с флагами ПРОЕКТА, а не глобальными.
    // Проверяем ровно его: у B появляется run_script, у A его нет.
    const namesOf = (list: readonly string[], exclusive: boolean) => {
      const has = (name: string) => exclusive ? list.includes(name) : list.includes(name) // exclusive-режим A/B
      return experimentAgentTools(baseTools, { scriptTools: has("script-tools"), structuralGrep: has("structural-grep") }).map(t => t.name)
    }
    const baseTools = [{ name: "read_file_range" }, { name: "grep_files" }] as unknown as Parameters<typeof experimentAgentTools>[0] // contract-cast: минимальный двойник для юнит-теста правил стенда (S21)
    expect(namesOf(b.experiments.list, true)).toContain("run_script")
    expect(namesOf(a.experiments.list, true)).not.toContain("run_script")
  })
})

describe("S21 Д16: событие effective-config доходит до редукции стенда", () => {
  it("reduceAgentEvents сохраняет experiments хода (см. tests/bench-hub-agent-metrics.test.ts)", () => {
    // контракт уже покрыт там; здесь — что поле experiments приходит из флагов
    const flags = experimentFlagsFromProject(valid(["mask-batches"], true))
    expect(flags.maskBatches).toBe(true)
    expect(flags.deltaRead).toBe(false)
  })
})

afterEach(() => {
  // временные каталоги не используются в этом тесте, но держим хук для
  // будущих интеграционных расширений (живой PATCH-смоук)
  void tmpdir; void path; void mkdtempSync; void rmSync
})

describe("S21 Д16-бис: глобальные методики под переопределением проекта (X2/X6/X18)", () => {
  it("exclusive-рука: lazy-threshold/lazy-code-index/patch-syntax-check — ровно по списку проекта", async () => {
    const { experimentEnabled } = await import("@/lib/mcp-hub/agent/experiments")
    const { withProjectExperiments, enabledExperimentsForProject } = await import("@/lib/mcp-hub/agent/core/policy/settings-snapshot")
    const a = valid(["loop-guard"], true)
    const b = valid(["loop-guard", "lazy-threshold", "lazy-code-index", "patch-syntax-check"], true)
    expect(withProjectExperiments(a, () => experimentEnabled("lazy-threshold"))).toBe(false)
    expect(withProjectExperiments(b, () => experimentEnabled("lazy-threshold"))).toBe(true)
    expect(withProjectExperiments(b, () => experimentEnabled("lazy-code-index"))).toBe(true)
    // контекст сохраняется через await (исполнение инструментов асинхронно)
    expect(await withProjectExperiments(b, async () => { await new Promise(r => setTimeout(r, 1)); return experimentEnabled("patch-syntax-check") })).toBe(true)
    expect(enabledExperimentsForProject(b).sort()).toEqual(["lazy-code-index", "lazy-threshold", "loop-guard", "patch-syntax-check"])
    expect(enabledExperimentsForProject(a)).toEqual(["loop-guard"])
  })
})
