import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { Readable } from "node:stream"
import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"
import Database from "better-sqlite3"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DelegatePersistence } from "@/lib/mcp-hub/delegate/persistence"
import { createStateBackup, inspectStateBackup, restoreStateBackup, discardStateBackup, replaceStateTransaction, type BackupLocations } from "@/lib/mcp-hub/state-backup"
import { readBackup, safeBackupPath } from "@/lib/mcp-hub/backup-format"

const roots: string[] = [], tokens: string[] = []
const previousCache = process.env.MCP_HUB_CACHE_DIR
afterEach(async () => {
  for (const token of tokens.splice(0)) await discardStateBackup(token)
  for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true })
  if (previousCache === undefined) delete process.env.MCP_HUB_CACHE_DIR
  else process.env.MCP_HUB_CACHE_DIR = previousCache
})

async function locations(): Promise<BackupLocations> {
  const app = await fsp.mkdtemp(path.join(os.tmpdir(), "hub-backup-test-"))
  roots.push(app)
  const home = path.join(app, ".mcp-hub"), cache = path.join(app, ".mcp-hub-cache")
  await fsp.mkdir(home); await fsp.mkdir(cache)
  return { app, home, cache, servers: path.join(app, "mcp-servers.json"), providers: path.join(app, "llm-providers.json"), semantic: path.join(app, ".cache", "transformers", "test-model") }
}
async function json(file: string, value: unknown) { await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, JSON.stringify(value)) }
async function fixture(symlinkProject = false) {
  const source = await locations()
  let project = path.join(source.app, "my-project")
  await fsp.mkdir(project)
  if (symlinkProject) {
    const link = path.join(source.app, "linked-project")
    await fsp.symlink(project, link, process.platform === "win32" ? "junction" : "dir")
    project = link
  }
  await fsp.writeFile(path.join(project, "main.ts"), "export const answer = 42\n")
  await fsp.writeFile(path.join(project, "poetry.lock"), "lock contents")
  await fsp.mkdir(path.join(project, "node_modules")); await fsp.writeFile(path.join(project, "node_modules", "large"), "excluded")
  await json(source.servers, { mcpServers: { files: { command: "npx", args: [project] } } })
  await json(source.providers, { providers: [{ id: "p", model: "m", models: [{ id: "m", reasoningEffort: "high" }], keys: [{ id: "k", apiKey: "secret-key" }] }] })
  await json(path.join(source.home, "settings.json"), { allowedDirectories: [project], llmProxy: { enabled: true, url: "127.0.0.1:52812" }, agentMaxIterations: 55 })
  await json(path.join(source.home, "agent", "projects.json"), { projects: [{ id: "ap_test", name: "project", dir: project, settings: { poolMode: "router" } }] })
  await json(path.join(source.home, "agent", "chats", "ac_test.json"), { id: "ac_test", projectId: "ap_test", model: "p/m", reasoningEffort: "high", runStatus: "idle", messages: [{ role: "user", text: "hello" }] })
  await fsp.mkdir(path.join(source.home, "agent", "uploads", "ac_test"), { recursive: true })
  await fsp.writeFile(path.join(source.home, "agent", "uploads", "ac_test", "binary.bin"), Buffer.alloc(1024 * 1024, 137))
  await fsp.writeFile(path.join(source.home, "agent", "uploads", "ac_test", "broken.json"), "this is an opaque uploaded file, not JSON")
  await fsp.mkdir(source.semantic!, { recursive: true }); await fsp.writeFile(path.join(source.semantic!, "model.onnx"), "model weights")
  await fsp.writeFile(path.join(source.app, ".env.local"), `MCP_HUB_HOME="${source.home}"\nMCP_HUB_CACHE_DIR="${source.cache}"\n`)
  await json(path.join(source.home, "chatgpt-auth.local.json"), { access: "access-token", refresh: "refresh-token", expires: 9999999999999 })
  await json(path.join(source.home, "user-presets.json"), [{ id: "preset" }])
  process.env.MCP_HUB_CACHE_DIR = source.cache
  const persistence = new DelegatePersistence()
  // Initialize the actual current schema, then add data while WAL is active.
  const first = path.join(source.app, "initial.db")
  await persistence.exportSnapshotTo(first)
  const connection = new Database(path.join(source.cache, "delegate-state.db"))
  connection.pragma("journal_mode=WAL")
  connection.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)").run("backup-test", "quota-and-history-marker")
  const exported = await createStateBackup({ projectFiles: true, browser: { local: { "agent-last-location": "chat", "mcp-hub:tab": "settings", unrelated: "not exported" }, session: {} } }, {
    runtime: { logger: { entries: [], nextId: 1 }, usage: {} }, snapshotDatabase: (file) => persistence.exportSnapshotTo(file),
  }, source)
  connection.close(); persistence.close()
  roots.push(exported.directory)
  return { source, exported, project }
}

describe("application state round trip", () => {
  it("keeps a backup importable when a project root is a symbolic link", async () => {
    const { exported } = await fixture(true)
    expect(exported.manifest.projectRoots).toEqual([])
    expect(exported.manifest.warnings.some((warning) => warning.includes("является ссылкой"))).toBe(true)
    const staged = await inspectStateBackup(fs.createReadStream(exported.file)); tokens.push(staged.token)
    expect(staged.manifest.projects).toHaveLength(1)
  })

  it("restores settings, providers, secrets, chats, uploads, project sources and a consistent SQLite snapshot", async () => {
    const { exported } = await fixture()
    const staged = await inspectStateBackup(fs.createReadStream(exported.file)); tokens.push(staged.token)
    expect(staged.manifest).toMatchObject({ files: expect.any(Number), projects: [expect.objectContaining({ id: "ap_test" })], chats: 1, providers: 1, models: 1 })
    expect(staged.manifest.browser.local).not.toHaveProperty("unrelated")
    const target = await locations()
    await json(path.join(target.home, "old.json"), { old: true })
    await json(target.servers, { old: true })
    const reload = vi.fn(async () => {})
    const result = await restoreStateBackup(staged.token, { beforeCommit: async () => {}, reload, rollbackRuntime: async () => {} }, target)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(target.home, "old.json"))).toBe(false)
    const settings = JSON.parse(await fsp.readFile(path.join(target.home, "settings.json"), "utf8"))
    const restored = path.join(target.app, "restored-projects", "ap_test")
    expect(settings.allowedDirectories).toEqual([restored])
    expect(settings.llmProxy.url).toBe("127.0.0.1:52812")
    expect(JSON.parse(await fsp.readFile(target.providers, "utf8")).providers[0].keys[0].apiKey).toBe("secret-key")
    expect(JSON.parse(await fsp.readFile(path.join(target.home, "chatgpt-auth.local.json"), "utf8")).refresh).toBe("refresh-token")
    expect(JSON.parse(await fsp.readFile(path.join(target.home, "agent", "projects.json"), "utf8")).projects[0].dir).toBe(restored)
    expect(JSON.parse(await fsp.readFile(path.join(target.home, "agent", "chats", "ac_test.json"), "utf8")).reasoningEffort).toBe("high")
    expect(await fsp.readFile(path.join(restored, "poetry.lock"), "utf8")).toBe("lock contents")
    expect(fs.existsSync(path.join(restored, "node_modules"))).toBe(false)
    expect((await fsp.readFile(path.join(target.home, "agent", "uploads", "ac_test", "binary.bin"))).equals(Buffer.alloc(1024 * 1024, 137))).toBe(true)
    expect(await fsp.readFile(path.join(target.home, "agent", "uploads", "ac_test", "broken.json"), "utf8")).toContain("opaque uploaded")
    expect(await fsp.readFile(path.join(target.semantic!, "model.onnx"), "utf8")).toBe("model weights")
    expect(await fsp.readFile(path.join(target.app, ".env.local"), "utf8")).toContain(target.home)
    const database = new Database(path.join(target.cache, "delegate-state.db"), { readonly: true })
    expect(database.prepare("SELECT value FROM meta WHERE key='backup-test'").pluck().get()).toBe("quota-and-history-marker")
    database.close()
    expect(result.browser.local["mcp-hub:tab"]).toBe("settings")
  })

  it("rolls every root back when runtime reload fails", async () => {
    const { exported } = await fixture()
    const staged = await inspectStateBackup(fs.createReadStream(exported.file)); tokens.push(staged.token)
    const target = await locations()
    await json(path.join(target.home, "original.json"), { keep: true })
    await json(target.servers, { keep: true })
    const rollbackRuntime = vi.fn(async () => {}), stopFailedRuntime = vi.fn(async () => {})
    await expect(restoreStateBackup(staged.token, { beforeCommit: async () => {}, reload: async () => { throw new Error("reload failed") }, rollbackRuntime, stopFailedRuntime }, target)).rejects.toThrow("reload failed")
    expect(JSON.parse(await fsp.readFile(target.servers, "utf8"))).toEqual({ keep: true })
    expect(fs.existsSync(path.join(target.home, "original.json"))).toBe(true)
    expect(fs.existsSync(path.join(target.home, "agent"))).toBe(false)
    expect(rollbackRuntime).toHaveBeenCalledTimes(1)
    expect(stopFailedRuntime).toHaveBeenCalledTimes(1)
  })

  it("restores previous targets after a rename fails halfway through replacement", async () => {
    const root = await locations()
    const a = path.join(root.app, "a"), b = path.join(root.app, "b"), sa = path.join(root.app, "sa"), sb = path.join(root.app, "sb")
    await fsp.writeFile(a, "old-a"); await fsp.writeFile(b, "old-b"); await fsp.writeFile(sa, "new-a"); await fsp.writeFile(sb, "new-b")
    const realRename = fsp.rename.bind(fsp)
    const spy = vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      if (String(from).includes(".restore-") && to === b) throw new Error("simulated Windows sharing violation")
      return realRename(from, to)
    })
    try { await expect(replaceStateTransaction([{ target: a, staged: sa }, { target: b, staged: sb }], async () => {})).rejects.toThrow("sharing violation") }
    finally { spy.mockRestore() }
    expect(await fsp.readFile(a, "utf8")).toBe("old-a")
    expect(await fsp.readFile(b, "utf8")).toBe("old-b")
  })
})

describe("backup input validation", () => {
  it.each(["../escape", "/tmp/escape", "home/../../escape", "home/C:/escape", "home/a\\b", "home/a:stream", "home/CON", "home/trailing."])("rejects unsafe path %s", (name) => {
    expect(() => safeBackupPath(name)).toThrow()
  })

  it("rejects corrupt checksums without writing outside the staging directory", async () => {
    const target = await locations()
    const manifest = { format: "mcp-hub-backup", version: 1, files: 1, bytes: 3 }
    const data = [{ type: "manifest", manifest }, { type: "file", name: "home/a", size: 3 }, { type: "data", value: Buffer.from("abc").toString("base64") },
      { type: "file-end", sha256: createHash("sha256").update("wrong").digest("hex") }, { type: "end", files: 1, bytes: 3 }]
    await expect(readBackup(Readable.from([gzipSync(data.map((entry) => JSON.stringify(entry)).join("\n") + "\n")]), target.home)).rejects.toThrow("контрольная сумма")
  })

  it("rejects truncated and unknown-version files before replacement", async () => {
    for (const input of [Buffer.from("not an archive"), gzipSync(JSON.stringify({ type: "manifest", manifest: { format: "mcp-hub-backup", version: 99 } }) + "\n")]) {
      await expect(inspectStateBackup(Readable.from([input]))).rejects.toThrow()
    }
  })
})
