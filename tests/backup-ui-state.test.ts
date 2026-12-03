import { afterEach, describe, expect, it, vi } from "vitest"
import { captureBackupBrowser, restoreBackupBrowser } from "@/components/backup-browser-state"
import { beginBackup, backupBusy } from "@/lib/mcp-hub/backup-lock"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { config } from "@/proxy"

function storage() {
  const values = new Map<string, string>()
  return { get length() { return values.size }, key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}
afterEach(() => vi.unstubAllGlobals())

describe("browser backup preferences", () => {
  it("restores application preferences and removes old ones without affecting unrelated storage", () => {
    const local = storage(), session = storage()
    vi.stubGlobal("localStorage", local); vi.stubGlobal("sessionStorage", session)
    local.setItem("agent-last-location", "chat-1"); local.setItem("mcp-hub:tab", "settings"); local.setItem("other-app", "keep")
    session.setItem("mcp-hub:filter", "saved")
    const copy = captureBackupBrowser()
    local.setItem("agent-last-location", "chat-2"); local.setItem("agent-browser-url:new", "obsolete")
    restoreBackupBrowser(copy)
    expect(local.getItem("agent-last-location")).toBe("chat-1")
    expect(local.getItem("agent-browser-url:new")).toBeNull()
    expect(local.getItem("other-app")).toBe("keep")
    expect(session.getItem("mcp-hub:filter")).toBe("saved")
  })

  it("rolls browser preferences back after a write failure", () => {
    const local = storage(), session = storage()
    vi.stubGlobal("localStorage", local); vi.stubGlobal("sessionStorage", session)
    local.setItem("mcp-hub:tab", "servers")
    const setter = local.setItem
    vi.spyOn(local, "setItem").mockImplementation((key, value) => {
      if (value === "bad") throw new Error("storage full")
      setter(key, value)
    })
    expect(() => restoreBackupBrowser({ local: { "mcp-hub:tab": "bad" }, session: {} })).toThrow("storage full")
    expect(local.getItem("mcp-hub:tab")).toBe("servers")
  })
})

it("prevents simultaneous export/import and releases the lock", () => {
  const release = beginBackup()
  try { expect(backupBusy()).toBe(true); expect(() => beginBackup()).toThrow() }
  finally { release() }
  expect(backupBusy()).toBe(false)
})

it("streams backup uploads without Next Proxy body buffering while keeping other routes covered", () => {
  for (const url of ["/api/backup/export", "/api/backup/inspect", "/api/backup/restore"]) {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(false)
  }
  for (const url of ["/api/agent/chats", "/api/config", "/_next/static/app.js", "/"]) {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true)
  }
})
