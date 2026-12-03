import fs from "node:fs/promises"
import path from "node:path"
import net from "node:net"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline/promises"
import { managedName } from "./update-archive.mjs"
import { createTransaction, applyTransaction, rollbackTransaction } from "./update-transaction.mjs"
import { acquireProcessLock } from "./update-lock.mjs"

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const hash = data => createHash("sha256").update(data).digest("hex")
async function json(file) { try { return JSON.parse(await fs.readFile(file, "utf8")) } catch (error) { if (error.code === "ENOENT") return null; throw error } }
async function portBusy(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: "127.0.0.1", port })
    socket.setTimeout(1500)
    const done = busy => { socket.destroy(); resolve(busy) }
    socket.once("connect", () => done(true)); socket.once("error", () => done(false)); socket.once("timeout", () => done(true))
  })
}
async function build(root) {
  // Д9 (P3): заметка о куче — next build на машинах с 4 ГБ ОЗУ может упасть по
  // памяти; повторная установка с ограничением кучи проходит.
  console.log("Сборка: next build. Если она упадёт по нехватке памяти (машины с 4 ГБ ОЗУ), повторите установку с NODE_OPTIONS=--max-old-space-size=3072")
  const proc = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "build", "--webpack"], { cwd: root, stdio: "inherit", windowsHide: true })
  await new Promise((resolve, reject) => {
    proc.once("error", reject)
    proc.once("exit", code => code === 0 ? resolve() : reject(Error(`Сборка завершилась с кодом ${code}. Если причина — нехватка памяти (машины с 4 ГБ ОЗУ), повторите установку с NODE_OPTIONS=--max-old-space-size=3072`)))
  })
}

/**
 * Д9 (P3): чистка «зависших» bench-прогонов делегата при установке пакета.
 * Прогоны running/paused принадлежат процессу прежней установки и в архиве
 * давно мертвы, но restore() при старте нового хаба поднимает их из БД/файла и
 * при включённом benchAutoResume сам продолжает — квоты расходуются вхолостую.
 * Файл .mcp-hub/bench-runs.json: незавершённые записи удаляются (терминальные
 * остаются для истории). БД .mcp-hub-cache/delegate-state.db: помечаются
 * cancelled (таблица живёт в кэше и переживёт установку). Обычное восстановление
 * после рестарта работающего хаба (фича §3а) не затрагивается — этот код
 * выполняется только установщиком обновления. Экспорт — для тестов (правило 6).
 */
export async function clearStaleBenchRuns(root) {
  const file = path.join(root, ".mcp-hub", "bench-runs.json")
  try {
    const raw = await fs.readFile(file, "utf8")
    const data = JSON.parse(raw)
    if (data && Array.isArray(data.runs)) {
      const kept = data.runs.filter(row => row && row.status !== "running" && row.status !== "paused")
      if (kept.length !== data.runs.length) {
        await fs.writeFile(file, JSON.stringify({ ...data, runs: kept }, null, 2) + "\n")
        console.log(`bench-прогоны прежней установки очищены (файл): ${data.runs.length - kept.length} незавершённых удалено`)
      }
    }
  } catch (error) { if (error.code !== "ENOENT") console.error(`bench-runs.json не очищен: ${error.message}`) }
  const dbFile = path.join(root, ".mcp-hub-cache", "delegate-state.db")
  try {
    await fs.access(dbFile)
    const requireFromRoot = createRequire(path.join(root, "package.json"))
    const Database = requireFromRoot("better-sqlite3")
    const db = new Database(dbFile)
    try {
      const info = db.prepare("UPDATE bench_runs SET status='cancelled', finished_at=MAX(finished_at, ?), paused_at=0 WHERE status IN ('running','paused')").run(Date.now())
      if (info.changes > 0) console.log(`bench-прогоны прежней установки очищены (БД): ${info.changes} помечено cancelled`)
    } finally { db.close() }
  } catch (error) { if (error.code !== "ENOENT") console.error(`delegate-state.db не очищен: ${error.message}`) }
}

export async function installUpdate(destination, options = {}) {
  const root = await fs.realpath(path.resolve(destination))
  const sourceRoot = await fs.realpath(source)
  if (root === sourceRoot || root.startsWith(sourceRoot + path.sep) || sourceRoot.startsWith(root + path.sep)) throw Error("Распакуйте обновление отдельно от установленного приложения")
  await fs.access(path.join(root, "node_modules/next/dist/bin/next"))
  const currentLock = await fs.readFile(path.join(root, "pnpm-lock.yaml"))
  if (!currentLock.equals(await fs.readFile(path.join(source, "pnpm-lock.yaml")))) throw Error("Зависимости отличаются. Автономная замена отменена без изменения приложения; используйте обновление через отдельную ветку GitHub и установку зависимостей.")
  const port = Number(process.env.PORT || 3000)
  if (await portBusy(port)) throw Error(`Закройте работающее приложение на порту ${port} и повторите установку`)
  const control = path.join(root, ".mcp-hub-updater")
  await fs.mkdir(control, { recursive: true })
  const releaseLock = await acquireProcessLock(path.join(control, "owner.json"))
  let stage, journal
  try {
    const previous = await json(path.join(control, "transaction.json"))
    if (previous) await rollbackTransaction(root, previous)
    const manifest = await json(path.join(source, "release-files.json"))
    if (!manifest || manifest.format !== "mcp-hub-release-files-v1" || !Array.isArray(manifest.files)) throw Error("Не найден полный манифест релиза")
    const release = await json(path.join(source, "update-manifest.json"))
    if (release?.format !== "mcp-hub-full-update" || release.version !== 1 || release.dataSchema !== 1) throw Error("Неподдерживаемый формат обновления")
    stage = await fs.mkdtemp(path.join(control, "stage-offline-"))
    const names = new Set()
    for (const entry of manifest.files) {
      const name = entry.path
      if (typeof name !== "string" || !managedName(name) || names.has(name) || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === ".." || part.includes(":")) || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw Error("Небезопасный манифест релиза")
      names.add(name)
      const original = path.join(source, name)
      const stat = await fs.lstat(original)
      if (!stat.isFile()) throw Error(`Недопустимый тип файла: ${name}`)
      const bytes = await fs.readFile(original)
      if (hash(bytes) !== entry.sha256) throw Error(`Файл изменён или повреждён: ${name}`)
      const output = path.join(stage, name)
      await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, bytes, { mode: stat.mode & 0o111 ? 0o755 : 0o644 })
    }
    for (const required of ["package.json", "pnpm-lock.yaml", "app/page.tsx", "scripts/managed-launch.mjs", "update-manifest.json"]) if (!names.has(required)) throw Error(`Архив неполный: ${required}`)
    await fs.writeFile(path.join(stage, "release-files.json"), JSON.stringify(manifest))
    names.add("release-files.json")
    const transaction = await createTransaction(root, [...names].map(name => ({ name })), release.release)
    journal = transaction.journal
    await applyTransaction(root, stage, journal, transaction.incoming)
    await clearStaleBenchRuns(root)
    await (options.build ?? build)(root)
    await fs.rm(path.join(control, "transaction.json"))
    console.log(`Обновление ${release.release} установлено. Резерв исходников и сборки: ${journal.backup}`)
    return { release: release.release, backup: journal.backup }
  } catch (error) {
    if (journal) await rollbackTransaction(root, journal)
    throw error
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true })
    await releaseLock()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let destination = process.argv[2]
  if (!destination) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    try { destination = (await prompt.question("Путь к установленному MCP Hub (не к распакованному обновлению): ")).trim().replace(/^\"|\"$/g, "") } finally { prompt.close() }
  }
  try { if (!destination) throw Error("Не указана папка установленного приложения"); await installUpdate(destination) }
  catch (error) { console.error(`Установка не завершена: ${error.message}`); process.exitCode = 1 }
}
