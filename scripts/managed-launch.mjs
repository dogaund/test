import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { inspectArchive, extractManaged } from "./update-archive.mjs"
import { createTransaction, applyTransaction, rollbackTransaction } from "./update-transaction.mjs"
import { acquireProcessLock } from "./update-lock.mjs"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const control = path.join(root, ".mcp-hub-updater")
const statusFile = path.join(control, "status.json")
const pendingFile = path.join(control, "pending.json")
const journalFile = path.join(control, "transaction.json")
const ownerFile = path.join(control, "owner.json")
const logFile = path.join(root, "logging.log")
const port = Number(process.env.PORT || 3000)
const env = { ...process.env, MCP_HUB_MANAGED_UPDATES: control }
let child = null, stopping = false, releaseOwner

function settings() {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(root, ".mcp-hub", "settings.json"), "utf8")).logging
    return { enabled: value?.enabled !== false, level: value?.level ?? "info" }
  } catch { return { enabled: true, level: "info" } }
}
function scrub(value) {
  return String(value).replace(/(Bearer\s+)[^\s]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|password|secret|authorization|token)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]").slice(0, 32000)
}
function log(level, message) {
  const config = settings()
  if (!config.enabled || ({ debug: 0, info: 1, warn: 2, error: 3 })[level] < ({ debug: 0, info: 1, warn: 2, error: 3 })[config.level]) return
  const line = `${new Date().toISOString()} ${level.toUpperCase()} [launcher] ${scrub(message)}\n`
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 20 * 1024 * 1024) fs.renameSync(logFile, logFile + ".previous")
    fs.appendFileSync(logFile, line)
  } catch { /* Logging cannot stop recovery. */ }
  if (level !== "debug") process.stdout.write(line)
}
async function writeJson(file, object) {
  const temp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(temp, JSON.stringify(object), { mode: 0o600 })
  await fsp.rename(temp, file)
}
async function status(state, detail, release) { await writeJson(statusFile, { state, detail, release, at: new Date().toISOString() }) }
async function readJson(file) { try { return JSON.parse(await fsp.readFile(file, "utf8")) } catch { return null } }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

function run(args, cwd = root) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, args, { cwd, env, windowsHide: true })
    let tail = ""
    const consume = (stream, level) => stream.on("data", buffer => {
      const chunk = buffer.toString("utf8")
      process.stdout.write(chunk)
      tail = (tail + chunk).slice(-4000)
      if (settings().level === "debug") log("debug", `${level}: ${chunk}`)
    })
    consume(proc.stdout, "stdout"); consume(proc.stderr, "stderr")
    proc.once("error", reject)
    proc.once("exit", (code, signal) => code === 0 ? resolve() : reject(Error(`Сборка завершилась: code=${code}, signal=${signal}; ${tail}`)))
  })
}

function start() {
  const next = path.join(root, "node_modules", "next", "dist", "bin", "next")
  if (!fs.existsSync(next)) throw Error("Не найден node_modules/next. Сначала установите зависимости обычным способом.")
  child = spawn(process.execPath, [next, "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["inherit", "pipe", "pipe"],
  })
  const started = child
  for (const [stream, level] of [[started.stdout, "stdout"], [started.stderr, "stderr"]]) {
    stream.on("data", buffer => {
      const line = buffer.toString("utf8")
      process.stdout.write(line)
      if (settings().level === "debug") log("debug", `app ${level} pid=${started.pid}: ${line}`)
      else if (level === "stderr") log("error", `app stderr pid=${started.pid}: ${line}`)
    })
  }
  started.once("error", error => log("error", `Запуск не удался: ${error.stack ?? error}`))
  started.once("exit", (code, signal) => {
    if (child === started) child = null
    log(stopping ? "info" : "error", `Приложение завершилось: pid=${started.pid}, code=${code}, signal=${signal}`)
    if (!stopping && process.platform === "win32" && settings().level === "debug") void windowsEvents(started.pid)
  })
  log("info", `Приложение запущено: pid=${started.pid}, port=${port}`)
}

async function windowsEvents(pid) {
  // Event Log access inherits console permissions; no elevation or account changes.
  const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $start=(Get-Date).AddMinutes(-3); try { Get-WinEvent -FilterHashtable @{LogName='Application','System'; StartTime=$start; Level=1,2,3} -MaxEvents 30 -ErrorAction Stop | Select-Object TimeCreated,Id,ProviderName,LogName,Message | ConvertTo-Json -Depth 3 -Compress } catch { Write-Error $_; exit 2 }`
  const command = Buffer.from(script, "utf16le").toString("base64")
  const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", command], { windowsHide: true })
  let output = "", error = ""
  ps.stdout.on("data", chunk => { output = (output + chunk).slice(-100000) })
  ps.stderr.on("data", chunk => { error = (error + chunk).slice(-4000) })
  const timeout = setTimeout(() => ps.kill(), 10000)
  ps.once("error", cause => { clearTimeout(timeout); log("debug", `Журнал Windows недоступен: ${cause.message}`) })
  ps.once("exit", code => {
    clearTimeout(timeout)
    if (code !== 0) { log("debug", `Не удалось прочитать события Windows: ${error || `code=${code}`}`); return }
    try {
      for (const item of [JSON.parse(output)].flat()) {
        const message = String(item.Message ?? "").slice(0, 1000)
        if (/node(?:\.exe)?|next(?:\.exe)?|resource.exhaustion/i.test(message) || /node|application error|windows error reporting/i.test(item.ProviderName ?? "")) {
          log("debug", `Windows event (связь со сбоем не подтверждена, pid=${pid}): ${item.LogName} ${item.Id} ${item.ProviderName}: ${message}`)
        }
      }
    } catch (cause) { log("debug", `Не удалось разобрать журнал Windows: ${cause.message}`) }
  })
}

async function stop() {
  if (!child) return
  stopping = true
  const proc = child
  await new Promise(resolve => {
    if (proc.exitCode !== null || proc.signalCode !== null) { resolve(); return }
    proc.once("exit", resolve)
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true })
      killer.on("error", error => log("error", `taskkill: ${error.message}`))
    } else { try { process.kill(-proc.pid, "SIGTERM") } catch { proc.kill("SIGTERM") } }
    setTimeout(() => {
      if (child === proc) {
        log("error", "Не удалось остановить приложение; обновление прервано")
        if (process.platform !== "win32") { try { process.kill(-proc.pid, "SIGKILL") } catch { /* no process */ } }
        resolve()
      }
    }, 15000)
  })
  if (child === proc) throw Error("Процесс приложения всё ещё работает")
  stopping = false
}

async function healthy(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && child) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/config`, { signal: AbortSignal.timeout(1500) })
      if (response.ok) return true
    } catch { /* not ready */ }
    await pause(1000)
  }
  return false
}

async function rollback(journal) {
  log("warn", `Откат версии ${journal.release}`)
  await rollbackTransaction(root, journal)
}

async function install(request) {
  const archive = path.resolve(control, request.file)
  if (!archive.startsWith(control + path.sep)) throw Error("Недопустимый путь архива")
  const lock = await fsp.readFile(path.join(root, "pnpm-lock.yaml"))
  const inspected = await inspectArchive(archive, lock)
  const stage = path.join(control, `stage-${Date.now()}-${process.pid}`)
  await fsp.mkdir(stage)
  try {
    await status("preparing", "Проверка и распаковка архива", inspected.release)
    await extractManaged(archive, inspected, stage)
    const { journal, incoming } = await createTransaction(root, inspected.entries, inspected.release)
    const backup = journal.backup
    try {
      await status("installing", "Остановка приложения и замена исходников", inspected.release)
      await stop()
      await applyTransaction(root, stage, journal, incoming)
      await status("building", "Сборка новой версии", inspected.release)
      await run([path.join(root, "node_modules", "next", "dist", "bin", "next"), "build", "--webpack"])
      start()
      await status("checking", "Проверка запуска", inspected.release)
      if (!await healthy()) throw Error("Новая версия не прошла проверку запуска")
      await pause(3000)
      if (!child) throw Error("Новая версия завершилась сразу после запуска")
      await fsp.rm(journalFile, { force: true })
      await status("success", "Новая версия работает. Предыдущая сохранена для отката.", inspected.release)
      log("info", `Обновление ${inspected.release} установлено; резерв: ${backup}`)
    } catch (error) {
      await status("rollback", `Ошибка: ${error.message}; возврат предыдущей версии`, inspected.release)
      if (child) await stop()
      await rollback(journal)
      start()
      const recovered = await healthy()
      await status("failed", `${error.message}; ${recovered ? "предыдущая версия восстановлена" : "предыдущая версия восстановлена на диске, но не запустилась"}`, inspected.release)
      log("error", `Обновление отклонено: ${error.stack ?? error}; восстановление=${recovered}`)
    }
  } finally { await fsp.rm(stage, { recursive: true, force: true }); await fsp.rm(archive, { force: true }) }
}

async function main() {
  await fsp.mkdir(control, { recursive: true })
  releaseOwner = await acquireProcessLock(ownerFile)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/config`, { signal: AbortSignal.timeout(1500) })
    if (response) throw Error(`Порт ${port} уже занят. Закройте предыдущий экземпляр приложения перед запуском.`)
  } catch (error) { if (!/fetch failed|timeout|aborted/i.test(error.message)) throw error }
  const previous = await readJson(journalFile)
  if (previous) { await rollback(previous); await status("failed", "Незавершённое обновление откачено после перезапуска", previous.release) }
  else if (["preparing", "installing", "building", "checking", "rollback"].includes((await readJson(statusFile))?.state)) {
    await status("failed", "Процесс запуска прервался до завершения обновления; исходная версия сохранена")
  }
  start()
  if (!await healthy()) log("warn", "Приложение не прошло проверку запуска; проверьте сборку и порт")
  for (;;) {
    if (!child) { await pause(3000); if (!child) { log("warn", "Повторный запуск после сбоя"); start() } }
    const pending = await readJson(pendingFile)
    if (pending) {
      await fsp.rm(pendingFile, { force: true })
      try { await install(pending) } catch (error) { log("error", `Обновление: ${error.stack ?? error}`); await status("failed", error.message); if (!child) start() }
    }
    await pause(1000)
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  void stop().finally(async () => { await releaseOwner?.(); process.exit(0) })
})
main().catch(async error => {
  log("error", `Критическая ошибка процесса запуска: ${error.stack ?? error}`)
  await releaseOwner?.()
  process.exitCode = 1
})
