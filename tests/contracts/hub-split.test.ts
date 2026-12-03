/**
 * ARCH7 §2.5, §8.2 строка 7.5 (этап Р): контракт разделения хаба.
 *
 *  1. manager.ts упразднён; части хаба существуют (бюджеты строк — гард R33).
 *  2. У фасада нет сеттеров и геттеров-зеркал (55 удалённых методов), у хаба — полей-копий настроек.
 *  3. Хаб читает HubSettingsSnapshot через SettingsPort НА КАЖДЫЙ вызов: смена
 *     значения в порте видна следующему вызову без всякого сеттера.
 *  4. Производные кэши (компактные схемы, ревизия tools/list) ключуются снимком.
 *  5. Реакции applySettingsChange дают те же строки журнала, что и прежние сеттеры.
 *  6. Файловый порт перечитывает settings.json по mtime: запись функцией config.ts
 *     видна следующему снимку и хабу без сеттера и без глобальных полей.
 */
import fs from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { McpHubManager } from "@/lib/mcp-hub/hub"
import { fileSettingsPort, hubSettingsOf, type HubSettingsSnapshot, type SettingsPort } from "@/lib/mcp-hub/settings-port"
import { writeListMaxRows, writeSchemaMode } from "@/lib/mcp-hub/config"
import { readHubConfig, readHubUserSettings } from "@/lib/mcp-hub/agent/core/policy/settings-snapshot"
import type { HubConfig } from "@/lib/mcp-hub/types"
import { BASH_TOOL_NAME } from "@/lib/mcp-hub/bash-tool"

const ROOT = process.cwd()

const REMOVED_MIRRORS = [
  "setAllowedDirectories", "setDirsEnforced", "setBashEnabled", "setAllowedOrigins", "setOriginsEnforced", "setAuth",
  "setMaxResultChars", "setCleanResults", "setLazyStart", "setIdleShutdownMinutes", "setListMaxRows", "setAgentMaxIterations",
  "setLogSinceAuto", "setToolListShortenUnchanged", "setDelegateExternalEnabled", "setNoiseFilter", "setDedupResults",
  "setExperiments", "setScreenshotDiff", "setScreenshotMaxWidth", "setScreenshotJpegQuality", "setObservationTools",
  "setDescriptionMode", "setSchemaMode", "setToolExposureMode", "setServerAliases", "setActivePreset", "setSearchSettings",
  "setMemoryGuardSettings", "setCodeIndexSettings", "setLoggingSettings", "applyAllowedDirectories", "applyAllowedOrigins",
  "getDirsEnforced", "getBashEnabled", "getAllowedOrigins", "getOriginsEnforced", "getAuth", "getAllowedDirectories",
  "getMemoryGuardSettings", "getCodeIndexSettings", "getSearchSettings", "getLazyStart", "getIdleShutdownMinutes",
  "getListMaxRows", "getAgentMaxIterations", "getLogSinceAuto", "getToolListShortenUnchanged", "getDelegateExternalEnabled",
  "getObservationTools", "getToolExposureMode", "getMaxResultChars", "getCleanResults", "getServerAliases", "getActivePreset",
]

/** Порт с подменяемыми полями конфигурации: файлы hub-home не меняются. */
function overridePort(patch: () => Partial<HubConfig>) {
  const reads = { count: 0 }
  const port: SettingsPort = {
    snapshot: (): HubSettingsSnapshot => {
      reads.count++
      return hubSettingsOf({ ...readHubConfig(), ...patch() }, readHubUserSettings())
    },
    experimentEnabled: () => false,
  }
  return { port, reads }
}

/** Фиктивный подключённый сервер (живой процесс в контрактном тесте не поднимаем). */
function attach(manager: McpHubManager, name: string, schema: Record<string, unknown>) {
  const servers: Map<string, unknown> = Reflect.get(manager, "servers")
  servers.set(name, {
    state: {
      name, status: "connected", config: { command: "noop", args: [] },
      tools: [{ name: "probe", description: "Пробный инструмент.\n\nДлинное описание второго абзаца.", inputSchema: schema }],
      lastError: null, connectedAt: Date.now(), lastCheckedAt: Date.now(), retryCount: 0, autoRestarts: 0, consecutiveFailures: 0, lazyPending: false,
    },
    client: null, retryTimer: null, stabilityTimer: null, downSinceConnect: false,
  })
}

const managers: McpHubManager[] = []
const make = (port?: SettingsPort) => {
  const manager = port ? new McpHubManager(port) : new McpHubManager()
  managers.push(manager)
  return manager
}
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.dispose()
})

describe("ARCH7 7.5: структура хаба", () => {
  it("manager.ts упразднён, части хаба на месте", () => {
    expect(fs.existsSync(path.join(ROOT, "lib/mcp-hub/manager.ts"))).toBe(false)
    for (const part of ["server-lifecycle", "server-health", "tool-directory", "external-endpoint", "hub-snapshot", "hub"]) {
      expect(fs.existsSync(path.join(ROOT, `lib/mcp-hub/${part}.ts`))).toBe(true)
    }
  })

  it("у фасада нет сеттеров и геттеров-зеркал, у хаба нет полей-копий настроек", () => {
    const manager = make()
    for (const name of REMOVED_MIRRORS) expect(Reflect.get(manager, name), name).toBeUndefined()
    for (const field of ["allowedDirectories", "dirsEnforced", "bashEnabled", "schemaMode", "toolSettings", "lazyStart"]) {
      expect(Reflect.has(manager, field), field).toBe(false)
    }
  })
})

describe("ARCH7 7.5: снимок настроек на каждый вызов", () => {
  it("галочка консоли из порта действует на следующий вызов без сеттера", async () => {
    let bash = false
    const { port, reads } = overridePort(() => ({ bashEnabled: bash }))
    const manager = make(port)
    expect(manager.getExposedTools().map(t => t.name)).not.toContain(BASH_TOOL_NAME)
    bash = true
    expect(manager.getExposedTools().map(t => t.name)).toContain(BASH_TOOL_NAME)
    expect(manager.getSnapshot().bashEnabled).toBe(true)
    expect(reads.count).toBeGreaterThan(2)
  })

  it("режим схем из порта: компактная ↔ полная схема без setSchemaMode (кэш ключуется режимом)", () => {
    let schemaMode: HubConfig["schemaMode"] = "compact"
    const { port } = overridePort(() => ({ schemaMode }))
    const manager = make(port)
    const schema = { type: "object", $schema: "http://json-schema.org/draft-07/schema#", additionalProperties: false, properties: { path: { type: "string", description: "Путь к файлу.\nВторая строка описания параметра." } }, required: ["path"] }
    attach(manager, "probe-srv", schema)
    const compact = manager.getAggregatedTools(true, false).find(t => t.server === "probe-srv")?.inputSchema
    expect(compact).not.toBe(schema)
    schemaMode = "full"
    expect(manager.getAggregatedTools(true, false).find(t => t.server === "probe-srv")?.inputSchema).toBe(schema)
    schemaMode = "compact"
    expect(manager.getAggregatedTools(true, false).find(t => t.server === "probe-srv")?.inputSchema).toEqual(compact)
  })

  it("ревизия tools/list пересчитывается при смене настроек выдачи в снимке", () => {
    let toolExposureMode: HubConfig["toolExposureMode"] = "all"
    const { port } = overridePort(() => ({ toolExposureMode }))
    const manager = make(port)
    attach(manager, "probe-srv", { type: "object" })
    const all = manager.listToolsForClient(null).revision
    toolExposureMode = "hybrid"
    expect(manager.listToolsForClient(null).revision).not.toBe(all)
    toolExposureMode = "all"
    expect(manager.listToolsForClient(null).revision).toBe(all)
  })

  it("каталоги и сайты для guard'ов — из снимка (callWithinBoundaries)", () => {
    const dir = path.join(ROOT, "lib")
    let allowedDirectories = [dir]
    const { port } = overridePort(() => ({ allowedDirectories, dirsEnforced: true, originsEnforced: true, allowedOrigins: [] }))
    const manager = make(port)
    expect(manager.callWithinBoundaries({ path: path.join(dir, "x.ts") })).toBe(true)
    allowedDirectories = [path.join(ROOT, "tests")]
    expect(manager.callWithinBoundaries({ path: path.join(dir, "x.ts") })).toBe(false)
  })
})

describe("ARCH7 7.5: реакции вместо сеттеров", () => {
  it("applySettingsChange пишет те же строки журнала, что прежние сеттеры", async () => {
    let schemaMode: HubConfig["schemaMode"] = "compact"
    const { port } = overridePort(() => ({ schemaMode, bashEnabled: false }))
    const manager = make(port)
    const before = manager.settings()
    schemaMode = "minimal"
    await manager.applySettingsChange(["schemaMode", "bashEnabled"], before)
    const messages = manager.logger.list({ limit: 10 }).map(e => e.message)
    expect(messages).toContain("Режим схем инструментов: минимальный (только required)")
    expect(messages.some(m => m.startsWith("Доступ к консоли выключен"))).toBe(true)
  })
})

describe("ARCH7 7.5: файловый порт — перечитывание по mtime", () => {
  // Значения подобраны разной длины: ключ свежести — (путь, mtimeMs, size), поэтому
  // смена видна и на ФС с грубым mtime (две записи в одну миллисекунду).
  it("запись функцией config.ts видна следующему снимку порта", () => {
    writeSchemaMode("full")
    expect(fileSettingsPort.snapshot().schemaMode).toBe("full")
    writeSchemaMode("compact")
    expect(fileSettingsPort.snapshot().schemaMode).toBe("compact")
    writeListMaxRows(7)
    expect(fileSettingsPort.snapshot().listMaxRows).toBe(7)
    writeListMaxRows(1234)
    expect(fileSettingsPort.snapshot().listMaxRows).toBe(1234)
  })

  it("хаб с портом по умолчанию читает свежий снимок на каждый вызов (без сеттера)", () => {
    const manager = make()
    writeListMaxRows(42)
    expect(manager.settings().listMaxRows).toBe(42)
    writeListMaxRows(4200)
    expect(manager.settings().listMaxRows).toBe(4200)
    // Повторное чтение без изменения файла даёт те же значения (кэш по mtime в config.ts).
    expect(manager.settings().listMaxRows).toBe(4200)
  })
})
