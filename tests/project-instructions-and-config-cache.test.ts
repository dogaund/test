/**
 * Правки 5 и 10 ревью tz13-c3:
 *  - AGENTS.md от корня до папки проекта в системном промпте (Codex-style),
 *    лимит 32 КБ, ближние к проекту файлы важнее дальних, кэш по mtime;
 *  - кэш чтения настроек по (mtimeNs, size): повторные readSettings не ходят
 *    на диск, записи и внешние правки инвалидируют кэш.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import {
  collectProjectInstructions,
  resetProjectInstructionsCache,
} from "../lib/mcp-hub/agent/project-instructions"

const bases: string[] = []
const previousHome = process.env.MCP_HUB_HOME

/** Свежая изолированная база на тест: выше неё гарантированно нет AGENTS.md. */
function freshBase(): string {
  const base = mkdtempSync(path.join(tmpdir(), "mcp-hub-agents-"))
  bases.push(base)
  return base
}

/** Запись с принудительным сдвигом mtime: на overlayfs гранулярность может
 *  быть грубее наносекунды, а два одинаковых по длине файла в одну миллисекунду
 *  не должны делить кэш (в тесте сдвигаем время руками, как это делает любая
 *  реальная правка спустя время). */
function writeShifted(file: string, text: string, shiftMs = 2000) {
  writeFileSync(file, text)
  const now = new Date(Date.now() + shiftMs)
  utimesSync(file, now, now)
}

afterAll(() => {
  if (previousHome === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = previousHome
  for (const base of bases) rmSync(base, { recursive: true, force: true })
})

beforeEach(() => resetProjectInstructionsCache())

function writeAgents(dir: string, text: string, name = "AGENTS.md") {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), text)
}

describe("collectProjectInstructions (правка 5: AGENTS.md; ревью c4 — от корня git-репозитория)", () => {
  it("склеивает файлы от корня git-репозитория к проекту, ближние дополняют дальние", () => {
    const base = freshBase()
    const project = path.join(base, "repo", "lvl1", "project")
    mkdirSync(path.join(base, "repo", ".git"), { recursive: true }) // корень репозитория
    writeAgents(path.join(base, "repo"), "правило корня репозитория")
    writeAgents(path.join(base, "repo", "lvl1"), "правило первого уровня")
    writeAgents(project, "правило проекта")
    const text = collectProjectInstructions(project)!
    expect(text).toContain("правило корня репозитория")
    expect(text).toContain("правило первого уровня")
    expect(text).toContain("правило проекта")
    expect(text.indexOf("правило корня репозитория")).toBeLessThan(text.indexOf("правило проекта"))
  })

  it("ревью c4 (P0-2): без .git собирается ТОЛЬКО папка проекта — чужие AGENTS.md выше не попадают в промпт", () => {
    const base = freshBase()
    const project = path.join(base, "lvl1", "lvl2", "project")
    writeAgents(base, "правило корня") // на два уровня выше проекта, .git нет
    writeAgents(path.join(base, "lvl1"), "правило первого уровня")
    writeAgents(project, "правило проекта")
    const text = collectProjectInstructions(project)!
    expect(text).toContain("правило проекта")
    expect(text).not.toContain("правило корня")
    expect(text).not.toContain("правило первого уровня")
  })

  it("ревью c4 (P0-2): .git файл (worktree) тоже корень репозитория", () => {
    const base = freshBase()
    const project = path.join(base, "wt", "project")
    mkdirSync(path.join(base, "wt"), { recursive: true })
    writeFileSync(path.join(base, "wt", ".git"), "gitdir: ../main/.git/worktrees/wt\n")
    writeAgents(path.join(base, "wt"), "правило воркитри")
    writeAgents(project, "правило проекта")
    const text = collectProjectInstructions(project)!
    expect(text).toContain("правило воркитри")
    expect(text).toContain("правило проекта")
  })

  it("ревью c4 (P0-2): глобальный файл — отдельной настройкой, идёт ПЕРЕД инструкциями репозитория", () => {
    const base = freshBase()
    const project = path.join(base, "repo2", "project")
    mkdirSync(path.join(base, "repo2", ".git"), { recursive: true })
    writeAgents(path.join(base, "repo2"), "правило репозитория")
    writeAgents(project, "правило проекта")
    const globalFile = path.join(base, "GLOBAL-AGENTS.md")
    writeFileSync(globalFile, "персональное правило владельца")
    const text = collectProjectInstructions(project, { globalFile })!
    expect(text).toContain("персональное правило владельца")
    expect(text).toContain("правило репозитория")
    expect(text.indexOf("персональное правило владельца")).toBeLessThan(text.indexOf("правило репозитория"))
    // без настройки глобального файла нет
    expect(collectProjectInstructions(project)).not.toContain("персональное правило владельца")
  })

  it("agents.md (нижний регистр) тоже находится", () => {
    const base = freshBase()
    const project = path.join(base, "case-insensitive")
    writeAgents(project, "нижний регистр", "agents.md")
    expect(collectProjectInstructions(project)).toContain("нижний регистр")
  })

  it("нет AGENTS.md по пути — null, пустой проект — null", () => {
    const base = freshBase()
    expect(collectProjectInstructions(path.join(base, "no-agents"))).toBeNull()
    expect(collectProjectInstructions("")).toBeNull()
  })

  it("при превышении 32 КБ режутся дальние (внешние) файлы, ближний сохраняется; многобайтовые символы не режутся", () => {
    const base = freshBase()
    const project = path.join(base, "repo3", "project")
    mkdirSync(path.join(base, "repo3", ".git"), { recursive: true })
    // ~70 КБ кириллицей (2 байта/символ) — проверяем и UTF-8-безопасность обрезки
    writeAgents(path.join(base, "repo3"), "дальнийёюя ".repeat(10_000))
    writeAgents(project, "ближнее правило")
    const text = collectProjectInstructions(project)!
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual((32 * 1024) + 512)
    expect(text).toContain("ближнее правило")
    expect(text).toContain("обрезан лимитом")
    // обрезанный кусок — валидная UTF-8 строка без U+FFFD (ревью c4: subarray резал многобайтовые)
    const truncated = text.slice(0, text.indexOf("\n[AGENTS.md обрезан"))
    expect(truncated).not.toContain("\uFFFD")
  })

  it("кэш по mtime: неизменённый файл не перечитывается, правка видна сразу", () => {
    const base = freshBase()
    const project = path.join(base, "cached")
    mkdirSync(project, { recursive: true })
    const file = path.join(project, "AGENTS.md")
    writeShifted(file, "версия 1")
    const before = statSync(file).mtimeMs
    expect(collectProjectInstructions(project)).toContain("версия 1")
    writeShifted(file, "версия 2", 4000)
    expect(statSync(file).mtimeMs).toBeGreaterThan(before)
    // mtime обновился — кэш инвалидирован, новое содержание видно без сброса
    expect(collectProjectInstructions(project)).toContain("версия 2")
  })

  it("одноимённый каталог AGENTS.md не принимается за файл", () => {
    const base = freshBase()
    const project = path.join(base, "dir-not-file")
    mkdirSync(path.join(project, "AGENTS.md"), { recursive: true })
    expect(collectProjectInstructions(project)).toBeNull()
  })
})

describe("кэш настроек по mtime (правка 10)", () => {
  it("повторное readSettings с тем же mtime отдаёт тот же объект (без хождения на диск)", async () => {
    const base = freshBase()
    process.env.MCP_HUB_HOME = path.join(base, "home")
    const { readSettings } = await import("../lib/mcp-hub/config")
    const settingsFile = path.join(process.env.MCP_HUB_HOME!, "settings.json")
    mkdirSync(process.env.MCP_HUB_HOME!, { recursive: true })
    writeShifted(settingsFile, JSON.stringify({ agentMaxIterations: 12 }))
    const first = readSettings()
    const second = readSettings()
    expect(second).toBe(first)
    expect(first.agentMaxIterations).toBe(12)
    // Внешняя правка файла меняет mtime — кэш инвалидируется сам
    writeShifted(settingsFile, JSON.stringify({ agentMaxIterations: 33 }), 4000)
    const third = readSettings()
    expect(third).not.toBe(first)
    expect(third.agentMaxIterations).toBe(33)
  })

  it("после записи через API (updateSettings) читается свежее значение", async () => {
    const base = freshBase()
    process.env.MCP_HUB_HOME = path.join(base, "home")
    const { readSettings, writeExperiments } = await import("../lib/mcp-hub/config")
    writeExperiments(["bash-filter"])
    expect(readSettings().experiments).toEqual(["bash-filter"])
    writeExperiments(["loop-guard", "lazy-tools"])
    expect(readSettings().experiments).toEqual(["loop-guard", "lazy-tools"])
  })
})
