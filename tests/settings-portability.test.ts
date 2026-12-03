/**
 * Настройки хаба обязаны переживать перенос проекта (копия каталога / выгрузка
 * ZIP), а секрет — НЕ обязан. Раньше `.mcp-hub/` целиком стоял в .gitignore,
 * поэтому выгрузка теряла settings.json: на новой машине все MCP оказывались
 * выключены, а пресет сбивался на "custom". Теперь settings.json трекается, а
 * Bearer-токен вынесен в игнорируемый auth.local.json.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  authFilePath,
  readConfig,
  settingsFilePath,
  writeAuth,
  writeDescriptionMode,
  writeServerEnabled,
} from "@/lib/mcp-hub/config"

const cleanups: Array<() => void> = []

beforeEach(() => vi.stubEnv('MCP_HUB_CONFIG', path.join(process.cwd(), 'tests/fixtures/mcp-servers.json')))
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
  vi.unstubAllEnvs()
})

/** Изолированный «домашний каталог хаба» — как отдельная машина. */
function isolatedHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-home-"))
  const prev = process.env.MCP_HUB_HOME
  process.env.MCP_HUB_HOME = dir
  cleanups.push(() => {
    if (prev === undefined) delete process.env.MCP_HUB_HOME
    else process.env.MCP_HUB_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

describe("Перенос настроек вместе с проектом", () => {
  it("заменяет недоступные пути из другого компьютера на текущий проект", () => {
    const home = isolatedHome()
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      allowedDirectories: [path.join(home, "removed-drive"), path.join(home, "other-machine", "project")],
      serverEnabled: { filesystem: true },
    }))

    expect(readConfig().allowedDirectories).toEqual([process.cwd()])
    expect(readConfig().mcpServers.filesystem?.enabled).toBe(true)
    expect(JSON.parse(fs.readFileSync(settingsFilePath(), "utf-8")).allowedDirectories).toEqual([process.cwd()])
  })

  it("сохраняет доступные каталоги при переносе настроек", () => {
    const home = isolatedHome()
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
      allowedDirectories: [path.join(home, "removed-drive"), home],
    }))
    expect(readConfig().allowedDirectories).toEqual([home])
  })

  it("настройки серверов и режимов переезжают в копию проекта", () => {
    isolatedHome()
    writeServerEnabled("git", true)
    writeServerEnabled("filesystem", false)
    writeDescriptionMode("full")
    const exported = fs.readFileSync(settingsFilePath(), "utf-8")

    // «Другая машина»: пустой каталог + перенесённый settings.json.
    const fresh = isolatedHome()
    fs.writeFileSync(path.join(fresh, "settings.json"), exported, "utf-8")

    const config = readConfig()
    expect(config.descriptionMode).toBe("full")
    expect(config.mcpServers.git?.enabled).toBe(true)
    expect(config.mcpServers.filesystem?.enabled).toBe(false)
    expect(config.activePreset).toBe("custom")
  })

  it("Bearer-токен лежит в auth.local.json и не попадает в settings.json", () => {
    isolatedHome()
    writeAuth(true)
    const auth = readConfig().auth!
    expect(auth.enabled).toBe(true)
    expect(typeof auth.token).toBe("string")

    const settingsRaw = fs.readFileSync(settingsFilePath(), "utf-8")
    expect(settingsRaw).not.toContain(auth.token as string)
    expect(JSON.parse(settingsRaw).auth).toBeUndefined()
    expect(JSON.parse(fs.readFileSync(authFilePath(), "utf-8")).token).toBe(auth.token)
  })

  it("старый settings.json с секцией auth миграцией переносится в auth.local.json", () => {
    const home = isolatedHome()
    const legacyToken = "legacy-token-0123456789"
    fs.writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ auth: { enabled: true, token: legacyToken }, descriptionMode: "full" }),
      "utf-8",
    )

    expect(readConfig().auth?.token).toBe(legacyToken)
    expect(fs.readFileSync(settingsFilePath(), "utf-8")).not.toContain(legacyToken)
    expect(JSON.parse(fs.readFileSync(authFilePath(), "utf-8")).token).toBe(legacyToken)
  })

  it("копия проекта без auth.local.json не требует неизвестного токена", () => {
    isolatedHome()
    writeAuth(true)
    const exported = fs.readFileSync(settingsFilePath(), "utf-8")

    const fresh = isolatedHome()
    fs.writeFileSync(path.join(fresh, "settings.json"), exported, "utf-8")
    const auth = readConfig().auth
    expect(auth?.enabled).toBe(false)
    expect(auth?.token).toBeNull()
  })

  it(".gitignore не скрывает settings.json, но скрывает токен и кэши", () => {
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
    expect(ignored(".mcp-hub/settings.json")).toBe(false)
    expect(ignored(".mcp-hub/auth.local.json")).toBe(true)
    expect(ignored(".mcp-hub/cache/server-tools.json")).toBe(true)
    expect(ignored(".mcp-hub-cache/delegate-tasks.json")).toBe(true)
  })
})
