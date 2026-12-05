/**
 * ТЗ(13), финальная правка: методики экономии включаются не только переменной
 * окружения MCP_HUB_EXPERIMENT, но и галочками интерфейса (настройки хаба,
 * поле experiments). Здесь проверяется семантика объединения и валидация
 * PATCH /api/config (через сеттеры конфига).
 */
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { experimentEnabled, enabledExperiments } from "../lib/mcp-hub/agent/experiments"
import { ARCH7_76_DEFAULT_ON, DEFAULT_EXPERIMENTS, EXPERIMENT_NAMES, EXPERIMENTS_REVISION, normalizeSavedExperiments } from "../lib/mcp-hub/defaults/experiments"
import { readSettings, writeExperiments } from "../lib/mcp-hub/config"

const home = mkdtempSync(path.join(tmpdir(), "mcp-hub-exp-"))
const previousHome = process.env.MCP_HUB_HOME
const previousEnv = process.env.MCP_HUB_EXPERIMENT
process.env.MCP_HUB_HOME = home
afterAll(() => {
  if (previousHome === undefined) delete process.env.MCP_HUB_HOME
  else process.env.MCP_HUB_HOME = previousHome
  if (previousEnv === undefined) delete process.env.MCP_HUB_EXPERIMENT
  else process.env.MCP_HUB_EXPERIMENT = previousEnv
})

function writeSettings(experiments: string[] | undefined, experimentsRevision?: number) {
  const settings: Record<string, unknown> = {}
  if (experiments !== undefined) settings.experiments = experiments
  // Текущий UI (writeExperiments) всегда сохраняет список вместе с
  // experimentsRevision. Ревизия < 3 (или её отсутствие — старый файл) — это
  // миграция: normalizeSavedExperiments принудительно добавляет механизмы
  // ядра ARCH7_76_DEFAULT_ON, поэтому тесты семантики «галочек UI» обязаны
  // писать ревизию, а тесты миграции ниже — наоборот, пишут без неё.
  if (experimentsRevision !== undefined) settings.experimentsRevision = experimentsRevision
  writeFileSync(path.join(home, "settings.json"), JSON.stringify(settings))
}

describe("методики ТЗ(13) из настроек интерфейса", () => {
  it("без поля experiments включены методики по умолчанию (правка 3 ревью)", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(undefined)
    for (const name of DEFAULT_EXPERIMENTS) expect(experimentEnabled(name)).toBe(true)
    expect(experimentEnabled("anchors")).toBe(false)
    expect(enabledExperiments().sort()).toEqual([...DEFAULT_EXPERIMENTS].sort())
  })

  it("включаются полем experiments (галочка UI)", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(["bash-filter"], EXPERIMENTS_REVISION)
    expect(experimentEnabled("bash-filter")).toBe(true)
    expect(experimentEnabled("loop-guard")).toBe(false)
    expect(experimentEnabled("lazy-tools")).toBe(false)
    expect(enabledExperiments()).toEqual(["bash-filter"])
  })

  it("пустой явный список выключает всё (выбор владельца уважается)", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings([], EXPERIMENTS_REVISION)
    expect(experimentEnabled("bash-filter")).toBe(false)
    expect(enabledExperiments()).toEqual([])
  })

  it("env и настройки объединяются по ИЛИ без дублей", () => {
    process.env.MCP_HUB_EXPERIMENT = "loop-guard"
    writeSettings(["bash-filter", "loop-guard"], EXPERIMENTS_REVISION)
    expect(experimentEnabled("bash-filter")).toBe(true)
    expect(experimentEnabled("loop-guard")).toBe(true)
    expect(enabledExperiments().sort()).toEqual(["bash-filter", "loop-guard"])
  })

  it("неизвестные имена из настроек не включают методику", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(["no-such-method", ""], EXPERIMENTS_REVISION)
    expect(experimentEnabled("no-such-method")).toBe(false)
    expect(enabledExperiments()).toEqual([])
  })

  it("битый settings.json пересевается из базового — методики по умолчанию", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeFileSync(path.join(home, "settings.json"), "{not json")
    // Пересев из mcp-servers.json даёт свежий overlay без поля experiments,
    // а без поля действует дефолт правки 3 — измеренные методики включены.
    expect(experimentEnabled("bash-filter")).toBe(true)
    expect(experimentEnabled("anchors")).toBe(false)
  })

  it("writeExperiments сохраняет список в settings.json", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(undefined)
    writeExperiments(["bash-filter", "loop-guard"])
    const saved = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8"))
    expect(saved.experiments).toEqual(["bash-filter", "loop-guard"])
    expect(experimentEnabled("loop-guard")).toBe(true)
  })

  it("список имён методик стабилен (ARCH7 7.1–7.2: удалены anchors/sparse-lines/stable-prefix/code-bundle/ast-skeleton/post-patch-status/economy-telemetry/ingest-normalization; 2026-12-05: удалены read-window-200/merge-repeat-reads/truncate-expand, добавлен lazy-code-index)", () => {
    expect(EXPERIMENT_NAMES).toEqual(["bash-filter", "loop-guard", "lazy-tools", "agent-compact-tools", "explore-scout", "delta-read", "phase-checkpoint", "mask-batches", "lazy-threshold", "repo-map-state", "patch-syntax-check", "ttl-continuation", "script-tools", "phase-effort", "structural-grep", "lazy-code-index", "relevance-retrieval", "cheap-summary"])
  })

  it("дефолт методик — измеренные H2/H4/H3 + Ingest t=0 + компакт-схемы + Delta-Read; замороженные выключены (ARCH7 7.1)", () => {
    expect(DEFAULT_EXPERIMENTS).toEqual(["bash-filter", "loop-guard", "lazy-tools", "agent-compact-tools", "delta-read", "mask-batches", "lazy-threshold", "patch-syntax-check", "ttl-continuation"])
    for (const frozen of ["explore-scout", "phase-checkpoint"]) expect(DEFAULT_EXPERIMENTS).not.toContain(frozen)
  })
})

describe("ARCH7 7.1: миграция сохранённого списка методик", () => {
  it("список до заморозки (без experimentsRevision) теряет explore-scout/phase-checkpoint и удалённые имена; файл переписан", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(["bash-filter", "explore-scout", "phase-checkpoint", "code-bundle", "ast-skeleton"])
    expect(experimentEnabled("bash-filter")).toBe(true)
    expect(experimentEnabled("explore-scout")).toBe(false)
    expect(experimentEnabled("phase-checkpoint")).toBe(false)
    // ARCH7 7.6 (ревизия 3): список до 7.6 получает механизмы ядра, включённые по умолчанию.
    expect(enabledExperiments()).toEqual(["bash-filter", ...ARCH7_76_DEFAULT_ON])
    const saved = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8"))
    expect(saved.experiments).toEqual(["bash-filter", ...ARCH7_76_DEFAULT_ON])
    expect(saved.experimentsRevision).toBe(EXPERIMENTS_REVISION)
  })

  it("явный выбор после 7.1 (writeExperiments) уважает замороженные методики", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeSettings(undefined)
    writeExperiments(["explore-scout", "phase-checkpoint"])
    expect(experimentEnabled("explore-scout")).toBe(true)
    expect(experimentEnabled("phase-checkpoint")).toBe(true)
    const saved = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8"))
    expect(saved.experimentsRevision).toBe(EXPERIMENTS_REVISION)
  })

  it("профиль экономии в settings.json мигрирует: поля абляции и мёртвые поля сводки удаляются, costMode=true → manual", () => {
    delete process.env.MCP_HUB_EXPERIMENT
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ experiments: ["bash-filter"], experimentsRevision: EXPERIMENTS_REVISION, tokenEconomy: { revision: 6, costMode: true, smallArrivalCaps: false, existingEconomy: false, economyThreshold: false, summaryOutputTokens: 0, maxInputTokens: 0, maxOutputTokens: 0, maxRequests: 3 } }))
    const economy = readSettings().tokenEconomy as Record<string, unknown> | undefined
    expect(economy).toMatchObject({ revision: 6, maxRequests: 3, thresholdMode: "manual" })
    const saved = JSON.parse(readFileSync(path.join(home, "settings.json"), "utf8"))
    for (const key of ["costMode", "smallArrivalCaps", "existingEconomy", "economyThreshold", "summaryOutputTokens", "maxInputTokens", "maxOutputTokens"]) {
      expect(key in (economy ?? {})).toBe(false)
      expect(key in saved.tokenEconomy).toBe(false)
    }
  })

  it("normalizeSavedExperiments: дубли и неизвестные имена отбрасываются", () => {
    expect(normalizeSavedExperiments(["loop-guard", "loop-guard", "anchors", 3], EXPERIMENTS_REVISION)).toEqual(["loop-guard"])
    expect(normalizeSavedExperiments(["explore-scout"], undefined)).toEqual([...ARCH7_76_DEFAULT_ON])
    expect(normalizeSavedExperiments(["explore-scout"], EXPERIMENTS_REVISION)).toEqual(["explore-scout"])
  })

  it("ARCH7 7.6: список ревизии 2 сохраняет выбор и получает механизмы ядра; ревизия 3 — уважается целиком", () => {
    expect(EXPERIMENTS_REVISION).toBe(3)
    expect(normalizeSavedExperiments(["explore-scout"], 2)).toEqual(["explore-scout", ...ARCH7_76_DEFAULT_ON])
    expect(normalizeSavedExperiments([], 3)).toEqual([])
    for (const name of ARCH7_76_DEFAULT_ON) expect(DEFAULT_EXPERIMENTS).toContain(name)
    expect(DEFAULT_EXPERIMENTS).not.toContain("repo-map-state")
    expect(DEFAULT_EXPERIMENTS).not.toContain("lazy-code-index")
  })

  it("2026-12-05: сохранённые настройки с удалёнными методиками X5/X15/X16 загружаются — имена отбрасываются", () => {
    const saved = ["loop-guard", "read-window-200", "merge-repeat-reads", "truncate-expand", "cheap-summary"]
    expect(normalizeSavedExperiments(saved, 3)).toEqual(["loop-guard", "cheap-summary"])
    expect(normalizeSavedExperiments(saved, 2)).toEqual(["loop-guard", "cheap-summary", ...ARCH7_76_DEFAULT_ON])
    for (const name of ["read-window-200", "merge-repeat-reads", "truncate-expand"]) expect(EXPERIMENT_NAMES as readonly string[]).not.toContain(name)
  })
})
