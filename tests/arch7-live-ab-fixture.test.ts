/**
 * S21, Д1 (ТЗ §2.1): единый рецепт коммита фикстуры.
 *
 * Дефект: bench/run.mjs и scripts/arch7-live-ab.mjs несли ПОХОЖИЕ, но РАЗНЫЕ
 * рецепты git-коммита фикстуры (identity "MCP Bench"/"MCP AB", сообщение
 * "benchmark fixture"/"ab fixture"). fixtureCommit(task) считает SHA-1 от
 * commit-объекта с ПЕРВОЙ парой — живой A/B падал с «Фикстура не совпала…»
 * на первой задаче каждого эксперимента, до единого LLM-вызова. --dry эту
 * ветку не задевает, поэтому дефект дожил до живого прогона s20.
 *
 * Тест: материализуем задачи КАЖДОЙ группы во временный каталог, выполняем
 * ЕДИНЫЙ рецепт (FIXTURE_COMMIT_COMMANDS + FIXTURE_GIT_ENV) и сверяем
 * `git rev-parse HEAD` с fixtureCommit(task). Дополнительно — инвариант
 * «рецепт соответствует fixtureCommit»: identity и сообщение в экспортах
 * совпадают с теми, из которых fixtureCommit строит commit-объект.
 */
import { describe, it, expect } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { taskDefinitions, fixtureCommit, materializeFixture, FIXTURE_GIT_ENV, FIXTURE_COMMIT_COMMANDS } from "../bench/fixtures.mjs"

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } }).trim()
}

describe("S21 Д1: единый рецепт коммита фикстуры (commitFixture)", () => {
  const dirs: string[] = []
  const mk = () => { const d = mkdtempSync(path.join(tmpdir(), "s21-fixture-")); dirs.push(d); return d }

  // representatives каждой группы фикстур (short/long/stress/cmd/loop/context)
  const groups = new Map(taskDefinitions.map(t => [t.group, t]))
  const tasks = [...groups.values()]
  it("в taskDefinitions есть все группы фикстур (тест их покрывает)", () => {
    for (const g of ["short", "long", "stress", "cmd"]) expect(groups.has(g), `группа ${g}`).toBe(true)
  })

  for (const task of tasks) {
    it(`фикстура ${task.id} (${task.group}): git-коммит по единому рецепту совпадает с fixtureCommit()`, () => {
      const dir = mk()
      materializeFixture(task, dir)
      for (const cmd of FIXTURE_COMMIT_COMMANDS) {
        execFileSync(cmd[0], cmd.slice(1) as string[], { cwd: dir, env: { ...process.env, ...FIXTURE_GIT_ENV }, stdio: "pipe" })
      }
      const head = git(["rev-parse", "HEAD"], dir)
      expect(head).toBe(fixtureCommit(task))
    })
  }

  it("рецепт соответствует fixtureCommit: identity и сообщение те же, из которых считается SHA-1", () => {
    // fixtureCommit строит: author/committer "MCP Bench <bench@example.invalid> 1704067200 +0000"
    // и сообщение "benchmark fixture". Рецепт обязан использовать то же самое —
    // иначе SHA-разбор никогда не сойдётся (это и был дефект s19).
    expect(FIXTURE_GIT_ENV.GIT_AUTHOR_NAME).toBe("MCP Bench")
    expect(FIXTURE_GIT_ENV.GIT_AUTHOR_EMAIL).toBe("bench@example.invalid")
    expect(FIXTURE_GIT_ENV.GIT_COMMITTER_NAME).toBe("MCP Bench")
    expect(FIXTURE_GIT_ENV.GIT_COMMITTER_EMAIL).toBe("bench@example.invalid")
    const commitCmd = FIXTURE_COMMIT_COMMANDS[FIXTURE_COMMIT_COMMANDS.length - 1]
    expect(commitCmd[commitCmd.length - 1]).toBe("benchmark fixture")
  })

  it("детерминизм: повторный материализ + коммит даёт тот же SHA-1", () => {
    const task = tasks[0]
    const a = mk(), b = mk()
    for (const dir of [a, b]) {
      materializeFixture(task, dir)
      for (const cmd of FIXTURE_COMMIT_COMMANDS) {
        execFileSync(cmd[0], cmd.slice(1) as string[], { cwd: dir, env: { ...process.env, ...FIXTURE_GIT_ENV }, stdio: "pipe" })
      }
    }
    expect(git(["rev-parse", "HEAD"], a)).toBe(git(["rev-parse", "HEAD"], b))
  })

  it.afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
})
