import { readChatData, writeChatData } from "./agent/chat-storage"
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import type { Readable } from "node:stream"
import Database from "better-sqlite3"
import { getHubHome, getCacheDir } from "./cache-dir"
import { configFilePath } from "./config"
import { providersConfigPath } from "./delegate/providers-config"
import { IMPORTED_ENV_FILE, portableEnvName } from "./imported-environment"
import { cleanBackupBrowser, type BackupManifest } from "./backup-types"
import { readBackup, safeBackupPath, writeBackup, type BackupSource } from "./backup-format"
import { SCHEMA_VERSION } from "./delegate/persistence"
import { SEMANTIC_CACHE_DIR, semanticModelDir } from "./search/semantic"
import { fileURLToPath, pathToFileURL } from "node:url"

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local", ".env.test", ".env.test.local"]
const PROJECT_SKIP = new Set(["node_modules", ".next", ".cache", ".mcp-hub", ".mcp-hub-cache", ".mcp-hub-transfers", "restored-projects", "__pycache__", ".venv", "venv"])
const sessions = globalThis as typeof globalThis & { __hubBackupImports?: Map<string, ImportSession> }
interface ImportSession { directory: string; manifest: BackupManifest; expires: number }
const imports: Map<string, ImportSession> = sessions.__hubBackupImports ??= new Map<string, ImportSession>()
export interface ExportOptions { projectFiles: boolean; browser?: unknown }
export interface BackupLocations { home: string; cache: string; servers: string; providers: string; app: string; semantic?: string; semanticCache?: string }
function backupLocations(): BackupLocations {
  return { home: getHubHome(), cache: getCacheDir(), servers: configFilePath(), providers: providersConfigPath(), app: process.cwd(), semantic: semanticModelDir(), semanticCache: SEMANTIC_CACHE_DIR }
}


function exists(file: string): boolean { return fs.existsSync(file) }
function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))
}
async function readJson(file: string): Promise<any> {
  return JSON.parse(await fsp.readFile(file, "utf8"))
}
async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fsp.writeFile(file, JSON.stringify(value, null, 2), { mode: 0o600 })
}

/** Disk-backed compressed export; memory use does not scale with attachment/DB size. */
export async function createStateBackup(options: ExportOptions, hooks: {
  runtime: unknown
  snapshotDatabase: (file: string) => Promise<void>
}, locations: BackupLocations = backupLocations()): Promise<{ directory: string; file: string; manifest: BackupManifest }> {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-hub-export-"))
  const sources: BackupSource[] = []
  const { home, cache, app } = locations
  const warnings: string[] = []
  let byteCount = 0
  const warn = (message: string) => { if (warnings.length < 500) warnings.push(message) }
  const addData = (name: string, value: unknown) => {
    const data = Buffer.from(JSON.stringify(value))
    sources.push({ name, data, size: data.length, mode: 0o600 }); byteCount += data.length
  }
  async function walk(source: string, prefix: string, project = false): Promise<void> {
    if (sources.length >= 200_000) throw new Error("Копия превышает 200 000 файлов и каталогов")
    const stat = await fsp.lstat(source)
    if (stat.isSymbolicLink()) { warn(`Символическая ссылка не включена: ${source}`); return }
    safeBackupPath(prefix)
    if (stat.isDirectory()) {
      sources.push({ name: prefix, size: 0, mode: stat.mode & 0o777, directory: true })
      for (const name of (await fsp.readdir(source)).sort()) {
        const item = path.join(source, name)
        if (project && (PROJECT_SKIP.has(name) || /\.(?:pre-import|restore)-[0-9a-f-]{36}$/i.test(name) || inside(home, item) || inside(cache, item) || inside(directory, item))) continue
        if (!project && (/\.(?:tmp|lock)$/.test(name) || /(?:-wal|-shm)$/.test(name) || name.startsWith(".export-"))) continue
        const entryName = `${prefix}/${name}`
        try { safeBackupPath(entryName) } catch { warn(`Непереносимое имя файла не включено: ${item}`); continue }
        await walk(item, entryName, project)
      }
    } else if (stat.isFile()) {
      sources.push({ name: prefix, source, size: stat.size, mode: stat.mode & 0o777, mtime: stat.mtimeMs })
      byteCount += stat.size
      if (sources.length > 200_000 || byteCount > 50 * 1024 ** 3) throw new Error("Копия превышает 200 000 записей или 50 ГБ. Уменьшите объём файлов проектов.")
    } else warn(`Специальный файл не включён: ${source}`)
  }
  try {
    // Copy state roots in full, including credentials, blobs, plugins and caches.
    for (const [source, prefix] of [[home, "home"], [cache, "cache"]]) {
      if (!exists(source)) continue
      for (const name of (await fsp.readdir(source)).sort()) {
        // ТЗ «Гибридный кодовый индекс»: code-graph.sqlite и каталоги
        // code-graphs/ + code-index-worker/ не уезжают в ZIP-бэкапы — индекс
        // детерминированно восстанавливается по исходникам проекта за секунды,
        // а компилят воркера пересоздаётся при первом обращении.
        if (name === "backup-runtime.json" || name === IMPORTED_ENV_FILE || (prefix === "cache" && (name === "delegate-state.db" || name === "code-graph.sqlite" || name === "code-graphs" || name === "code-index-worker")) || /(?:-wal|-shm|\.tmp|\.lock)$/.test(name) || name.startsWith(".export-")) continue
        await walk(path.join(source, name), `${prefix}/${name}`)
      }
    }
    const database = path.join(directory, "delegate-state.db")
    await hooks.snapshotDatabase(database)
    await walk(database, "cache/delegate-state.db")
    await walk(locations.servers, "config/mcp-servers.json")
    if (exists(locations.providers)) await walk(locations.providers, "config/llm-providers.json")
    for (const name of ENV_FILES) if (exists(path.join(app, name))) await walk(path.join(app, name), `config/${name}`)
    addData("home/backup-runtime.json", hooks.runtime)

    const envNames = new Set<string>(["MAX_ENDPOINT_SWITCHES"])
    function collectEnvironment(value: unknown, key = "") {
      if (typeof value === "string") {
        if (/^(?:apiKeyEnv|adminApiKeyEnv)$/.test(key)) envNames.add(value)
        for (const match of value.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) envNames.add(match[1])
      } else if (Array.isArray(value)) value.forEach((entry) => collectEnvironment(entry))
      else if (value && typeof value === "object") Object.entries(value).forEach(([name, entry]) => collectEnvironment(entry, name))
    }
    for (const file of [locations.providers, locations.servers, path.join(home, "settings.json"), path.join(home, "user-servers.json")]) {
      if (exists(file)) collectEnvironment(await readJson(file))
    }
    let importedEnvironment: Record<string, unknown> = {}
    if (exists(path.join(home, IMPORTED_ENV_FILE))) importedEnvironment = await readJson(path.join(home, IMPORTED_ENV_FILE))
    const environment = Object.fromEntries([...new Set([...envNames, ...Object.keys(importedEnvironment)])]
      .filter(portableEnvName).flatMap((name) => {
        const value = process.env[name] ?? importedEnvironment[name]
        return typeof value === "string" ? [[name, value]] : []
      }))
    addData(`home/${IMPORTED_ENV_FILE}`, environment)

    const projectFile = path.join(home, "agent", "projects.json")
    const rawProjects = exists(projectFile) ? (await readJson(projectFile)).projects : []
    if (!Array.isArray(rawProjects)) throw new Error("Повреждён список проектов")
    const manifest: BackupManifest = {
      format: "mcp-hub-backup", version: 1, createdAt: new Date().toISOString(), projectFiles: options.projectFiles,
      semanticModel: Boolean(locations.semantic && exists(locations.semantic)),
      projects: rawProjects.map((p) => ({ id: p.id, name: p.name, dir: p.dir })), projectRoots: [],
      locations: { home, cache, providers: locations.providers, app },
      browser: cleanBackupBrowser(options.browser), files: 0, bytes: 0, chats: 0, providers: 0, models: 0, warnings,
    }
    if (manifest.semanticModel) await walk(locations.semantic!, "semantic/model")
    if (options.projectFiles) {
      for (const project of [...manifest.projects].sort((a, b) => a.dir.length - b.dir.length)) {
        if (!/^[a-zA-Z0-9_-]+$/.test(project.id) || !path.isAbsolute(project.dir) || !exists(project.dir)) {
          warn(`Недоступна папка проекта «${project.name}»: сохранены настройки и чаты, файлы отсутствуют`); continue
        }
        const projectStat = await fsp.lstat(project.dir)
        if (projectStat.isSymbolicLink() || !projectStat.isDirectory()) {
          warn(`Папка проекта «${project.name}» является ссылкой или не является каталогом: сохранены настройки и чаты, файлы не включены`); continue
        }
        const existing = manifest.projectRoots.find((root) => inside(root.source, project.dir))
        if (existing) { project.root = existing.id; project.relative = path.relative(existing.source, project.dir).split(path.sep).join("/"); continue }
        // Do not recursively capture a filesystem root or an ancestor of the app.
        if (project.dir === path.parse(project.dir).root || (inside(project.dir, app) && path.resolve(project.dir) !== app)) {
          warn(`Слишком широкая папка проекта «${project.name}»: файлы не включены`); continue
        }
        const root = { id: project.id, source: path.resolve(project.dir) }
        manifest.projectRoots.push(root)
        project.root = root.id; project.relative = ""
        await walk(root.source, `projects/${root.id}`, true)
      }
    }
    if (exists(locations.providers)) {
      const providers = (await readJson(locations.providers)).providers ?? []
      manifest.providers = providers.length
      manifest.models = providers.reduce((sum: number, p: any) => sum + (p.models?.length ?? (p.model ? 1 : 0)), 0)
    }
    manifest.chats = sources.filter((entry) => /^home\/agent\/chats\/[^/]+\.json$/.test(entry.name)).length
    manifest.files = sources.filter((entry) => !entry.directory).length
    manifest.bytes = byteCount
    if (Buffer.byteLength(JSON.stringify(manifest)) > 1024 * 1024) throw new Error("Слишком большой список проектов или настроек интерфейса")
    const file = path.join(directory, "state.mcphub")
    await writeBackup(file, manifest, sources)
    return { directory, file, manifest }
  } catch (error) { await fsp.rm(directory, { recursive: true, force: true }); throw error }
}

function validateManifest(manifest: BackupManifest) {
  if (!Array.isArray(manifest.projects) || manifest.projects.length > 10_000 || !Array.isArray(manifest.projectRoots) ||
      !Array.isArray(manifest.warnings) || manifest.warnings.some((x) => typeof x !== "string") || !Number.isFinite(Date.parse(manifest.createdAt))) throw new Error("Повреждён манифест копии")
  const roots = new Set<string>()
  for (const root of manifest.projectRoots) {
    if (!/^[a-zA-Z0-9_-]+$/.test(root.id) || roots.has(root.id) || typeof root.source !== "string") throw new Error("Повреждены пути проектов")
    roots.add(root.id)
  }
  const ids = new Set<string>()
  for (const project of manifest.projects) {
    if (!/^[a-zA-Z0-9_-]+$/.test(project.id) || ids.has(project.id) || typeof project.name !== "string" || typeof project.dir !== "string" ||
        (project.root && !roots.has(project.root))) throw new Error("Повреждён список проектов")
    ids.add(project.id)
    if (project.relative) safeBackupPath(`projects/${project.root}/${project.relative}`)
  }
  manifest.browser = cleanBackupBrowser(manifest.browser)
  if (manifest.locations && Object.values(manifest.locations).some((value) => typeof value !== "string" || value.length > 4096)) throw new Error("Повреждены исходные каталоги состояния")
}

async function validateStagedState(directory: string, manifest: BackupManifest) {
  validateManifest(manifest)
  if (manifest.semanticModel && (!exists(path.join(directory, "semantic", "model")) || !(await fsp.stat(path.join(directory, "semantic", "model"))).isDirectory())) throw new Error("Отсутствуют файлы семантической модели")
  for (const section of ["home", "cache", "config"]) await fsp.mkdir(path.join(directory, section), { recursive: true })
  // Validate control JSON, treating uploaded files, blobs and plugin sources as
  // opaque bytes: an attachment named *.json need not be valid JSON.
  async function checkJson(folder: string) {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name)
      if (entry.isFile() && entry.name.endsWith(".json")) {
        if ((await fsp.stat(file)).size > 128 * 1024 ** 2) throw new Error("Файл состояния JSON превышает 128 МБ")
        await readJson(file)
      }
    }
  }
  await checkJson(path.join(directory, "home"))
  await checkJson(path.join(directory, "cache"))
  if (exists(path.join(directory, "home", "cache"))) await checkJson(path.join(directory, "home", "cache"))
  const config = path.join(directory, "config")
  for (const name of await fsp.readdir(config)) if (!["mcp-servers.json", "llm-providers.json", ...ENV_FILES].includes(name) || !(await fsp.stat(path.join(config, name))).isFile()) throw new Error("Неизвестный файл конфигурации в копии")
  if (!exists(path.join(config, "mcp-servers.json"))) throw new Error("Нет конфигурации MCP-серверов")
  await readJson(path.join(config, "mcp-servers.json"))
  if (exists(path.join(config, "llm-providers.json"))) {
    const providers = await readJson(path.join(config, "llm-providers.json"))
    if (!Array.isArray(providers.providers)) throw new Error("Повреждён реестр провайдеров")
  }
  const projectsFile = path.join(directory, "home", "agent", "projects.json")
  const projects = exists(projectsFile) ? (await readJson(projectsFile)).projects : []
  if (!Array.isArray(projects) || projects.length !== manifest.projects.length || new Set(projects.map((p: any) => p.id)).size !== projects.length || projects.some((p: any) => !manifest.projects.some((m) => m.id === p.id && m.dir === p.dir))) throw new Error("Список проектов не соответствует манифесту")
  const chats = path.join(directory, "home", "agent", "chats")
  if (exists(chats)) for (const name of await fsp.readdir(chats)) {
    if (!/^[A-Za-z0-9_-]+\.json$/.test(name)) throw new Error("Недопустимый файл чата")
    const chat = await readJson(path.join(chats, name))
    if (chat.id !== name.slice(0, -5) || !Array.isArray(chat.messages) || !manifest.projects.some((p) => p.id === chat.projectId)) throw new Error("Повреждён чат или его связь с проектом")
  }
  for (const root of manifest.projectRoots) {
    const folder = path.join(directory, "projects", root.id)
    if (!exists(folder) || !(await fsp.stat(folder)).isDirectory()) throw new Error("Отсутствуют файлы проекта")
  }
  const database = path.join(directory, "cache", "delegate-state.db")
  if (!exists(database)) throw new Error("Нет базы лимитов и статистики")
  const db = new Database(database, { readonly: true, fileMustExist: true })
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Повреждена база данных")
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name))
    for (const name of ["endpoint_state", "events", "meta", "rollup_hourly", "rollup_daily"]) if (!tables.has(name)) throw new Error(`В базе нет таблицы ${name}`)
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined
    if (Number(row?.value ?? 0) > SCHEMA_VERSION) throw new Error("Копия создана более новой версией MCP Hub")
  } finally { db.close() }
}

export async function inspectStateBackup(input: Readable): Promise<{ token: string; manifest: BackupManifest; projectsDirectory: string }> {
  for (const [token, session] of imports) if (session.expires < Date.now()) {
    imports.delete(token); await fsp.rm(session.directory, { recursive: true, force: true })
  }
  if (imports.size >= 3) throw new Error("Уже загружены три копии для восстановления. Завершите импорт или повторите через 30 минут")
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-hub-import-"))
  try {
    const manifest = await readBackup(input, directory)
    await validateStagedState(directory, manifest)
    const token = randomUUID()
    imports.set(token, { directory, manifest, expires: Date.now() + 30 * 60_000 })
    const cleanup = setTimeout(() => { void discardStateBackup(token).catch(() => {}) }, 30 * 60_000)
    cleanup.unref?.()
    return { token, manifest, projectsDirectory: path.join(process.cwd(), "restored-projects") }
  } catch (error) { await fsp.rm(directory, { recursive: true, force: true }); throw error }
}

export async function discardStateBackup(token: string): Promise<void> {
  const session = imports.get(token)
  if (!session) return
  imports.delete(token)
  await fsp.rm(session.directory, { recursive: true, force: true })
}

/** Only full path prefixes are remapped, never arbitrary chat text or code. */
function remapPath(value: string, mappings: Array<[string, string]>): string {
  if (value.startsWith("file://")) {
    try {
      let original = fileURLToPath(value)
      if (/^\/[A-Za-z]:/.test(original)) original = original.slice(1)
      const mapped = remapPath(original, mappings)
      return mapped === original ? value : pathToFileURL(mapped).href
    } catch { return value }
  }
  for (const [from, to] of mappings.sort((a, b) => b[0].length - a[0].length)) {
    const norm = value.replace(/\\/g, "/"), prefix = from.replace(/\\/g, "/").replace(/\/$/, "")
    const windows = /^[A-Za-z]:/.test(prefix)
    const match = windows ? norm.toLowerCase() : norm
    const target = windows ? prefix.toLowerCase() : prefix
    if (match === target || match.startsWith(target + "/")) return path.join(to, ...norm.slice(prefix.length).split("/").filter(Boolean))
  }
  return value
}
function remapConfig(value: any, mappings: Array<[string, string]>): any {
  if (typeof value === "string") return remapPath(value, mappings)
  if (Array.isArray(value)) return value.map((entry) => remapConfig(entry, mappings))
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, remapConfig(entry, mappings)]))
  return value
}

function remapToolArguments(value: any, mappings: Array<[string, string]>): any {
  if (Array.isArray(value)) return value.map((item) => remapToolArguments(item, mappings))
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /path|file|directory|^cwd$|^dir$|^url$|^uri$/i.test(key) ? remapConfig(item, mappings) : remapToolArguments(item, mappings)]))
}

interface Replacement { target: string; staged?: string; previous?: string; installed?: boolean }
/** Rename-based replacement with rollback, including failures during runtime reload. */
export async function replaceStateTransaction(entries: Replacement[], reload: () => Promise<void>, beforeRollback?: () => Promise<void>): Promise<void> {
  const id = randomUUID()
  const prepared: Replacement[] = []
  try {
    for (const entry of entries) {
      await fsp.mkdir(path.dirname(entry.target), { recursive: true })
      if (exists(entry.target) && (await fsp.lstat(entry.target)).isSymbolicLink()) throw new Error("Каталог назначения не должен быть символической ссылкой")
      // Stage next to its target: renames remain atomic across different drives.
      const local = `${entry.target}.restore-${id}`
      prepared.push({ target: entry.target, staged: entry.staged ? local : undefined })
      if (entry.staged) await fsp.cp(entry.staged, local, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false })
    }
    for (const entry of prepared) {
      if (exists(entry.target)) { entry.previous = `${entry.target}.pre-import-${id}`; await fsp.rename(entry.target, entry.previous) }
      if (entry.staged) { await fsp.rename(entry.staged, entry.target); entry.installed = true }
    }
    await reload()
  } catch (error) {
    const failures: unknown[] = []
    try { await beforeRollback?.() } catch (failure) { failures.push(failure) }
    for (const entry of [...prepared].reverse()) {
      try {
        if (entry.installed) await fsp.rm(entry.target, { recursive: true, force: true })
        if (entry.previous && exists(entry.previous)) await fsp.rename(entry.previous, entry.target)
        if (entry.staged) await fsp.rm(entry.staged, { recursive: true, force: true })
      } catch (failure) { failures.push(failure) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "Не удалось полностью отменить импорт. Не удаляйте файлы .pre-import-: они нужны для восстановления прежнего состояния.")
    throw error
  }
  // A previous complete copy is intentionally retained beside each restored root.
}

export async function restoreStateBackup(token: string, hooks: {
  beforeCommit: () => Promise<void>
  reload: () => Promise<void>
  rollbackRuntime: () => Promise<void>
  stopFailedRuntime?: () => Promise<void>
}, locations: BackupLocations = backupLocations()): Promise<{ browser: BackupManifest["browser"]; projectsDirectory: string }> {
  const session = imports.get(token)
  if (!session || session.expires < Date.now()) throw new Error("Копия для импорта не найдена или истекли 30 минут. Загрузите файл заново.")
  const { directory, manifest } = session
  await validateStagedState(directory, manifest)
  const { home, cache, app } = locations
  const projectsDirectory = path.join(app, "restored-projects")
  const mappings: Array<[string, string]> = manifest.projectRoots.map((root) => [root.source, path.join(projectsDirectory, root.id)])
  if (manifest.locations) mappings.push([manifest.locations.home, home], [manifest.locations.cache, cache], [manifest.locations.app, app])
  const projectsFile = path.join(directory, "home", "agent", "projects.json")
  if (exists(projectsFile)) {
    const projects = await readJson(projectsFile)
    for (const project of projects.projects) project.dir = remapPath(project.dir, mappings)
    await writeJson(projectsFile, projects)
  }
  for (const relative of ["home/settings.json", "home/user-servers.json", "home/user-presets.json", "config/mcp-servers.json"]) {
    const file = path.join(directory, relative)
    if (exists(file)) await writeJson(file, remapConfig(await readJson(file), mappings))
  }
  // Keep deployment overrides portable as well as the project settings.
  for (const name of ENV_FILES) {
    const file = path.join(directory, "config", name)
    if (!exists(file)) continue
    let text = await fsp.readFile(file, "utf8")
    const envPaths = [["MCP_HUB_HOME", home], ["MCP_HUB_CACHE_DIR", cache], ["MCP_HUB_PROVIDERS_CONFIG", locations.providers]]
    if (locations.semanticCache) envPaths.push(["TRANSFORMERS_CACHE", locations.semanticCache])
    for (const [key, target] of envPaths) {
      text = text.replace(new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, "gm"), `${key}=${JSON.stringify(target.replace(/\\/g, "/"))}`)
    }
    await fsp.writeFile(file, text, { mode: 0o600 })
  }
  const snapshots = path.join(directory, "cache", "snapshots")
  if (exists(snapshots)) for (const name of await fsp.readdir(snapshots)) {
    const index = path.join(snapshots, name, "index.json")
    if (exists(index)) await writeJson(index, remapConfig(await readJson(index), mappings))
  }
  // A restored process cannot resume a request or command from the old machine.
  const chats = path.join(directory, "home", "agent", "chats")
  if (exists(chats)) for (const name of await fsp.readdir(chats)) if (name.endsWith(".json")) {
    const file = path.join(chats, name), chat = readChatData(file)
    if (!chat) continue
    if (chat.runStatus === "running" || chat.runStatus === "awaiting-confirm") {
      chat.runStatus = "idle"
      chat.messages ??= []
      chat.messages.push({ role: "system-note", text: "Активный ход завершён при восстановлении резервной копии. Продолжите работу новым сообщением.", at: Date.now() })
    }
    if (typeof chat.browserUrl === "string") chat.browserUrl = remapPath(chat.browserUrl, mappings)
    for (const message of chat.messages ?? []) for (const call of ("toolCalls" in message ? message.toolCalls ?? [] : [])) {
      if (typeof call.args === "string") {
        try { call.args = JSON.stringify(remapToolArguments(JSON.parse(call.args), mappings)) } catch { /* older text-only arguments */ }
      }
    }
    writeChatData(file, chat)
  }
  const entries: Replacement[] = [{ target: home, staged: path.join(directory, "home") }, { target: cache, staged: path.join(directory, "cache") }]
  if (locations.semantic) entries.push({ target: locations.semantic, staged: manifest.semanticModel ? path.join(directory, "semantic", "model") : undefined })
  if (manifest.projectRoots.length) entries.push({ target: projectsDirectory, staged: path.join(directory, "projects") })
  for (const [name, target] of [["mcp-servers.json", locations.servers], ["llm-providers.json", locations.providers], ...ENV_FILES.map((name) => [name, path.join(app, name)])]) {
    const staged = path.join(directory, "config", name)
    entries.push({ target, staged: exists(staged) ? staged : undefined })
  }
  // Fold configured paths located inside another state root into its staged tree.
  for (const entry of [...entries].sort((a, b) => a.target.length - b.target.length)) {
    const parent = entries.find((other) => other !== entry && other.staged && inside(other.target, entry.target))
    if (!parent) continue
    if (parent.target === entry.target) throw new Error("Каталоги состояния не должны совпадать")
    const nested = path.join(parent.staged!, path.relative(parent.target, entry.target))
    await fsp.rm(nested, { recursive: true, force: true })
    if (entry.staged) await fsp.cp(entry.staged, nested, { recursive: true })
    entries.splice(entries.indexOf(entry), 1)
  }
  let stopped = false
  try {
    stopped = true
    await hooks.beforeCommit()
    await replaceStateTransaction(entries, hooks.reload, hooks.stopFailedRuntime)
    imports.delete(token)
    // Cleanup cannot turn an already committed restore into a reported failure.
    await fsp.rm(directory, { recursive: true, force: true }).catch(() => {})
    const browser = cleanBackupBrowser(manifest.browser)
    for (const scope of ["local", "session"] as const) {
      for (const [key, value] of Object.entries(browser[scope])) if (key.startsWith("agent-browser-url:")) browser[scope][key] = remapPath(value, mappings)
    }
    return { browser, projectsDirectory }
  } catch (error) {
    if (stopped) await hooks.rollbackRuntime()
    // The staging copy may have been remapped; force a fresh inspection before retry.
    imports.delete(token)
    await fsp.rm(directory, { recursive: true, force: true })
    throw error
  }
}
