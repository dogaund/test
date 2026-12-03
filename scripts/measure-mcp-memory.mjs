#!/usr/bin/env node
/**
 * Стенд замера потребления ОЗУ каждым MCP-сервером (Д61).
 *
 * Зачем: пороги памяти и бейджи в UI раньше опирались на догадку «тяжёлый/лёгкий»,
 * а не на факт. И догадка оказалась неверной В ОБЕ СТОРОНЫ: codebase-memory-mcp был
 * помечен тяжёлым (по его собственному сообщению budget_mb=1070), а на деле берёт
 * 184 МБ; serena считалась лёгкой, а она самая тяжёлая из всех — 431 МБ.
 * Стенд поднимает серверы СТРОГО ПО ОДНОМУ и замеряет память всего дерева
 * процессов — иначе расход соседей приписывался бы измеряемому серверу.
 *
 * Замеряется ПИК за окно наблюдения, а не мгновенное значение: серверы дозагружают
 * данные уже после ответа на handshake, и первый же замер занижал бы результат.
 *
 * Учитывается всё дерево, а не один pid: npx/uvx — это обёртки, реальный процесс
 * сервера всегда дочерний, и RSS самой обёртки ничего не говорит о стоимости.
 *
 * Запуск: node scripts/measure-mcp-memory.mjs [--out <файл>] [--only <имя>]
 */
import { execSync } from "node:child_process"
// Д63: именно cross-spawn, а не spawn из node:child_process. Стенд ДОЛЖЕН поднимать
// серверы тем же способом, что и хаб (SDK внутри тоже использует cross-spawn), иначе
// замеры относились бы не к тому процессу, который реально запускается в работе.
// Попутно это и есть настоящая поддержка Windows: cross-spawn находит npx.cmd по
// PATHEXT и заворачивает его в cmd.exe, а «сырой» spawn с shell:false там падает.
import spawn from "cross-spawn"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const ROOT = process.cwd()
const CONFIG_PATH = path.join(ROOT, "mcp-servers.json")
/** Сколько ждать готовности сервера: npx/uvx могут скачивать пакет. */
const READY_TIMEOUT_MS = 180_000
/** Окно наблюдения после готовности — за него ловим пик. */
const OBSERVE_MS = 16_000
const SAMPLE_EVERY_MS = 2_000

const args = process.argv.slice(2)
const outPath = args.includes("--out") ? args[args.indexOf("--out") + 1] : "lib/mcp-hub/memory-baseline.json"
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null

function resolvePlaceholders(config, allowedDirs) {
  const sub = (v) => {
    let r = v.replaceAll("{{ALLOWED_DIRS}}", allowedDirs.join(","))
    allowedDirs.forEach((d, i) => (r = r.replaceAll(`{{ALLOWED_DIR_${i}}}`, d)))
    return r
  }
  const resolved = (config.args ?? []).flatMap((a) => (a === "{{ALLOWED_DIRS_ARGS}}" ? allowedDirs : [sub(a)]))
  return { ...config, args: resolved }
}

const IS_WINDOWS = process.platform === "win32"

/**
 * Снимок pid -> {ppid, rssKb} по всей системе.
 *
 * Кроссплатформенность (Д62): `ps` есть только в POSIX, на Windows его нет вообще.
 * Там берём тот же набор полей через CIM (`Get-CimInstance Win32_Process`):
 * ProcessId/ParentProcessId/WorkingSetSize. WorkingSetSize — аналог RSS, в БАЙТАХ,
 * поэтому переводим в КБ, иначе результат был бы завышен в 1024 раза.
 */
function snapshotProcesses() {
  const map = new Map()
  if (IS_WINDOWS) {
    // -NoProfile: профиль пользователя может печатать баннеры и ломать разбор.
    const ps = [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)\" }",
    ]
    const out = execSync(ps.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" "), {
      encoding: "utf8",
      maxBuffer: 32 << 20,
    })
    for (const line of out.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/)
      if (m) map.set(+m[1], { ppid: +m[2], rssKb: Math.round(+m[3] / 1024) })
    }
    return map
  }
  const out = execSync("ps -eo pid,ppid,rss --no-headers", { encoding: "utf8", maxBuffer: 8 << 20 })
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/)
    if (m) map.set(+m[1], { ppid: +m[2], rssKb: +m[3] })
  }
  return map
}

/**
 * Память процесса в КБ. Берём PSS (proportional set size), а не RSS: RSS у каждого
 * процесса включает ОБЩИЕ страницы (бинарь node — десятки МБ), поэтому сумма RSS по
 * дереву считает их много раз и завышает результат. Проверено на filesystem: RSS 184 МБ
 * против PSS 139 МБ у одного и того же процесса. PSS делит общие страницы между
 * владельцами, поэтому суммировать его по дереву корректно.
 * Если smaps_rollup недоступен (нет прав/ядро), честно откатываемся к RSS.
 */
function processMemKb(pid, fallbackRssKb) {
  // /proc есть только на Linux. На Windows и macOS PSS недоступен в принципе,
  // поэтому там метрика — WorkingSet/RSS. Это осознанная разница: числа на Windows
  // будут немного выше линуксовых при том же сервере (общие страницы посчитаны
  // у каждого процесса), и сравнивать замеры между ОС напрямую нельзя.
  if (process.platform !== "linux") return fallbackRssKb
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    const m = rollup.match(/^Pss:\s+(\d+) kB/m)
    if (m) return +m[1]
  } catch {}
  return fallbackRssKb
}

/** Суммарная память дерева: сам процесс + все потомки любой глубины. */
function treeRssMb(rootPid, procs) {
  const children = new Map()
  for (const [pid, info] of procs) {
    if (!children.has(info.ppid)) children.set(info.ppid, [])
    children.get(info.ppid).push(pid)
  }
  let totalKb = 0
  const stack = [rootPid]
  const seen = new Set()
  while (stack.length) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    const info = procs.get(pid)
    if (info) totalKb += processMemKb(pid, info.rssKb)
    for (const c of children.get(pid) ?? []) stack.push(c)
  }
  return { mb: Math.round(totalKb / 1024), procCount: seen.size }
}

function killTree(rootPid) {
  if (IS_WINDOWS) {
    // На Windows нет сигналов: process.kill(pid,"SIGKILL") завершает ТОЛЬКО указанный
    // процесс, а дети (реальный сервер под обёрткой npx) остаются жить и занимать
    // память — следующий замер приписал бы её соседу. `taskkill /T` убивает дерево.
    try {
      execSync(`taskkill /PID ${rootPid} /T /F`, { stdio: "ignore" })
    } catch {}
    return
  }
  const procs = snapshotProcesses()
  const children = new Map()
  for (const [pid, info] of procs) {
    if (!children.has(info.ppid)) children.set(info.ppid, [])
    children.get(info.ppid).push(pid)
  }
  const all = []
  const stack = [rootPid]
  while (stack.length) {
    const pid = stack.pop()
    all.push(pid)
    for (const c of children.get(pid) ?? []) stack.push(c)
  }
  // Детей убиваем раньше родителя: иначе обёртка npx умрёт первой и осиротит
  // реальный процесс сервера, а он продолжит занимать память.
  for (const pid of all.reverse()) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
}

async function measureOne(name, config, allowedDirs) {
  const resolved = resolvePlaceholders(config, allowedDirs)
  const child = spawn(resolved.command, resolved.args ?? [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...(config.env ?? {}) },
  })

  let ready = false
  let failure = null
  let stderrTail = ""
  let buf = ""

  child.stderr.on("data", (c) => (stderrTail = (stderrTail + String(c)).slice(-2000)))
  child.on("error", (e) => (failure = e.message))
  child.on("exit", (code, sig) => {
    if (!ready) failure ??= `процесс завершился (code=${code} sig=${sig})`
  })

  child.stdout.on("data", (chunk) => {
    buf += String(chunk)
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        if (msg.id === 1) {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n")
        }
        if (msg.id === 2) ready = true
      } catch {}
    }
  })

  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mem-probe", version: "1" },
      },
    }) + "\n",
  )

  // Пик замеряем и ВО ВРЕМЯ ожидания готовности (Д62). Сервер, который так и не
  // ответил на handshake, всё равно поднял процесс и занял память: codemod
  // распаковывает бинарь, zenith-mcp падает уже после старта node. Для защиты от OOM
  // важна именно стоимость ПОПЫТКИ запуска — без этого замера такие серверы
  // получали бы порог по догадке, то есть ровно то, от чего мы ушли в Д61.
  let startupPeakMb = 0
  const startedAt = Date.now()
  while (!ready && !failure && Date.now() - startedAt < READY_TIMEOUT_MS) {
    const { mb } = treeRssMb(child.pid, snapshotProcesses())
    if (mb > startupPeakMb) startupPeakMb = mb
    // Опрос чаще, чем в фазе наблюдения: zenith-mcp умирает за доли секунды, и на
    // интервале 2 с (как в основном окне) пик не попадал бы в выборку вообще.
    await new Promise((r) => setTimeout(r, 250))
  }

  if (!ready) {
    killTree(child.pid)
    const lastLine = stderrTail.split("\n").filter((l) => l.trim()).pop()
    return {
      name,
      ok: false,
      error: failure ?? "таймаут готовности",
      stderr: lastLine?.trim()?.slice(0, 160),
      // Пик до падения. Может быть 0, если процесс умер быстрее первого опроса —
      // тогда честно не сохраняем число, а не выдаём нуль за замер.
      startupPeakMb: startupPeakMb > 0 ? startupPeakMb : null,
    }
  }

  let peakMb = 0
  let peakProcs = 0
  const until = Date.now() + OBSERVE_MS
  while (Date.now() < until) {
    const { mb, procCount } = treeRssMb(child.pid, snapshotProcesses())
    if (mb > peakMb) {
      peakMb = mb
      peakProcs = procCount
    }
    await new Promise((r) => setTimeout(r, SAMPLE_EVERY_MS))
  }

  // Убедиться, что дерево действительно умерло. Без этого следующий замер шёл бы
  // при живом предыдущем сервере, и его память приписалась бы соседу — то есть
  // весь смысл «по одному за раз» терялся бы молча.
  killTree(child.pid)
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 500))
    const alive = treeRssMb(child.pid, snapshotProcesses()).procCount
    if (alive <= 1 && !snapshotProcesses().has(child.pid)) break
    killTree(child.pid)
  }
  const stillAlive = snapshotProcesses().has(child.pid)
  return { name, ok: true, peakMb, procCount: peakProcs, ...(stillAlive ? { warning: "процесс не завершился" } : {}) }
}

const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
const allowedDirs = config.allowedDirectories?.length ? config.allowedDirectories : [ROOT]
const entries = Object.entries(config.mcpServers).filter(([n]) => !only || n === only)

const results = []
for (const [name, cfg] of entries) {
  process.stdout.write(`замеряю ${name} ... `)
  const r = await measureOne(name, cfg, allowedDirs)
  results.push(r)
  console.log(r.ok ? `${r.peakMb} МБ (процессов: ${r.procCount})` : `НЕ ЗАПУСТИЛСЯ: ${r.error}${r.stderr ? " | " + r.stderr : ""}`)
}

const baseline = {
  measuredAt: new Date().toISOString(),
  note:
    "Пик PSS всего дерева процессов при простое сразу после старта, по одному серверу за раз. " +
    "PSS, а не RSS: RSS каждого процесса включает общие страницы (бинарь node), и сумма по дереву " +
    "считала бы их несколько раз. Это НИЖНЯЯ граница: под нагрузкой (открытая страница в браузере, " +
    "индексация проекта) расход выше.",
  servers: Object.fromEntries(results.filter((r) => r.ok).map((r) => [r.name, r.peakMb])),
  failed: Object.fromEntries(results.filter((r) => !r.ok).map((r) => [r.name, r.stderr ?? r.error])),
  /**
   * Пик памяти у серверов, которые НЕ дошли до готовности (Д62). Держим отдельно от
   * `servers`: это стоимость неудачной ПОПЫТКИ запуска, а не рабочего сервера, и
   * подмешивать её к настоящим замерам нельзя — иначе неотличимо, работает сервер
   * или только тратит память перед падением. Защите от OOM этого достаточно:
   * попытка запуска занимает ровно столько.
   */
  failedStartupPeakMb: Object.fromEntries(
    results.filter((r) => !r.ok && typeof r.startupPeakMb === "number").map((r) => [r.name, r.startupPeakMb]),
  ),
}
// path.resolve, а не path.join: join склеивал абсолютный --out (/tmp/x.json) с ROOT
// и получал несуществующий /vercel/share/v0-project/tmp/x.json, из-за чего стенд
// падал ПОСЛЕ успешного замера, теряя результат. resolve уважает абсолютный путь.
writeFileSync(path.resolve(ROOT, outPath), JSON.stringify(baseline, null, 2) + "\n", "utf8")
console.log(`\nзаписано: ${outPath}`)
