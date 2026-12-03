import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { APPLICATION_RELEASE } from "@/lib/application-version"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

const exec = promisify(execFile)
const MAX_ARCHIVE = 250 * 1024 * 1024
function control() {
  const value = process.env.MCP_HUB_MANAGED_UPDATES
  if (!value || path.resolve(value) !== path.join(process.cwd(), ".mcp-hub-updater")) return null
  return value
}
function localOnly(request: Request) {
  if (request.headers.has("cf-ray") || request.headers.has("cf-connecting-ip") || request.headers.get("sec-fetch-site") === "cross-site") return false
  try {
    const target = new URL(request.url)
    // Next.js can reconstruct request.url with its internal hostname. Host is
    // the address the browser actually requested; forwarded headers are ignored.
    const host = request.headers.get("host") ?? target.host
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) return false
    const visible = new URL(`${target.protocol}//${host}`)
    if (!["http:", "https:"].includes(visible.protocol)) return false
    const origin = request.headers.get("origin")
    if (!origin) return true
    const source = new URL(origin)
    return source.origin === visible.origin
  } catch { return false }
}

async function authorize(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  if (!localOnly(request)) return Response.json({ error: "Обновление доступно только из локального интерфейса" }, { status: 403 })
  return null
}
async function readJson(file: string) {
  try { return JSON.parse(await fsp.readFile(file, "utf8")) } catch { return null }
}
async function busy(dir: string) {
  const state = await readJson(path.join(dir, "status.json"))
  return fs.existsSync(path.join(dir, "pending.json")) || fs.existsSync(path.join(dir, "transaction.json")) || ["preparing", "installing", "building", "checking", "rollback"].includes(state?.state)
}

export async function GET(request: Request) {
  const denied = await authorize(request); if (denied) return denied
  const dir = control()
  return Response.json({ managed: !!dir, currentRelease: APPLICATION_RELEASE, status: dir ? await readJson(path.join(dir, "status.json")) : null }, { headers: { "cache-control": "no-store" } })
}

export async function POST(request: Request) {
  const denied = await authorize(request); if (denied) return denied
  const dir = control()
  if (!dir) return Response.json({ error: "Запустите приложение через pnpm managed" }, { status: 409 })
  if (await busy(dir)) return Response.json({ error: "Обновление уже выполняется" }, { status: 409 })
  if (!request.body) return Response.json({ error: "Выберите ZIP-архив" }, { status: 400 })
  const token = randomBytes(18).toString("hex")
  const file = `upload-${token}.zip`, destination = path.join(dir, file)
  let size = 0
  const limit = new Transform({ transform(chunk, _encoding, callback) {
    size += chunk.length
    callback(size <= MAX_ARCHIVE ? null : new Error("Архив больше 250 МБ"), chunk)
  } })
  try {
    await pipeline(Readable.fromWeb(request.body as import("node:stream/web").ReadableStream), limit, fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }))
    const { stdout } = await exec(process.execPath, [path.join(process.cwd(), "scripts", "update-archive.mjs"), "inspect", destination, path.join(process.cwd(), "pnpm-lock.yaml")], { timeout: 30000, maxBuffer: 1024 * 1024 })
    const info = JSON.parse(stdout) as { release: string; files: number; codeBytes: number }
    const previous = await readJson(path.join(dir, "preview.json"))
    if (previous?.file && /^upload-[a-f0-9]{36}\.zip$/.test(previous.file)) await fsp.rm(path.join(dir, previous.file), { force: true })
    await fsp.writeFile(path.join(dir, "preview.json"), JSON.stringify({ token, file, ...info, createdAt: Date.now() }), { mode: 0o600 })
    return Response.json({ token, ...info, archiveBytes: size })
  } catch (cause) {
    await fsp.rm(destination, { force: true })
    const detail = cause && typeof cause === "object" && "stderr" in cause ? String(cause.stderr) : ""
    const message = detail || (cause instanceof Error ? cause.message : String(cause))
    return Response.json({ error: message.slice(0, 1200) }, { status: 400 })
  }
}

export async function PUT(request: Request) {
  const denied = await authorize(request); if (denied) return denied
  const dir = control()
  if (!dir) return Response.json({ error: "Запустите приложение через pnpm managed" }, { status: 409 })
  if (await busy(dir)) return Response.json({ error: "Обновление уже выполняется" }, { status: 409 })
  const preview = await readJson(path.join(dir, "preview.json"))
  const body = await request.json().catch(() => ({}))
  if (!preview || preview.token !== body.token || !fs.existsSync(path.join(dir, preview.file)) || Date.now() - preview.createdAt > 30 * 60_000) return Response.json({ error: "Проверка архива устарела; загрузите его ещё раз" }, { status: 409 })
  try {
    await fsp.rename(path.join(dir, "preview.json"), path.join(dir, "pending.json"))
    return Response.json({ queued: true, release: preview.release })
  } catch (cause) { return Response.json({ error: cause instanceof Error ? cause.message : "Не удалось запустить обновление" }, { status: 409 }) }
}
