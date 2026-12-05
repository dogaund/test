/* ------------------------------------------------------------------------- *
 * X4 «script-tools»: задачи АГРЕГАЦИИ (группа aggregate). Нужен только      *
 * сводный итог по 24 файлам данных — сами файлы агенту не нужны. Это ровно  *
 * тот случай, под который сделан run_script (песочница: цепочка read-only   *
 * вызовов, наружу — только print). Рука A читает файлы по одному (или       *
 * пишет скрипт через run_command); рука B может свести всё одним вызовом.    *
 * На прежних short/long агрегировать было нечего — run_script не вызывался. *
 *                                                                           *
 * Варианты (по индексу задачи): sales, services, logs. 24 файла — с запасом *
 * под лимит run_script (≤ 30 вызовов инструментов).                         *
 * ------------------------------------------------------------------------- */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"

const VARIANTS = ["sales", "services", "logs"]

export const aggregateTasks = Array.from({ length: 6 }, (_, index) => ({
  id: `aggregate-${index + 1}`,
  group: "aggregate",
  seed: 131 + index,
  variant: VARIANTS[index % 3],
  timeoutSeconds: 900,
  maxIterations: 30,
}))

function rng(seed) {
  let state = (seed * 2654435761) >>> 0
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32 }
}
const pick = (next, items) => items[Math.floor(next() * items.length)]

const REGIONS = ["north", "south", "east", "west", "central", "islands"]
const QUARTERS = ["q1", "q2", "q3", "q4"]
const SKUS = ["A-100", "A-200", "B-110", "B-310", "C-005", "C-090", "D-777", "E-404"]
const STATUSES = ["paid", "paid", "paid", "refunded", "pending"]
const TEAMS = ["core", "billing", "growth", "infra", "data"]
const NODES = ["node-a", "node-b", "node-c", "node-d"]
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat"]
const CODES = ["E101", "E102", "E205", "E301", "E302", "E404", "E500"]

/** Сырые данные варианта: { relPath: object|string }. */
function data(task) {
  const next = rng(task.seed)
  const files = {}
  if (task.variant === "sales") {
    for (const region of REGIONS) for (const quarter of QUARTERS) {
      files[`data/sales/${region}-${quarter}.json`] = Array.from({ length: 18 }, (_, i) => ({
        id: `${region}-${quarter}-${i}`, sku: pick(next, SKUS), qty: 1 + Math.floor(next() * 9), unitCents: 100 * (5 + Math.floor(next() * 60)), status: pick(next, STATUSES),
      }))
    }
  } else if (task.variant === "services") {
    const names = Array.from({ length: 24 }, (_, i) => `svc-${String(i + 1).padStart(2, "0")}`)
    const deprecated = new Set(names.filter(() => next() < 0.2))
    for (const name of names) {
      const deps = names.filter((other) => other !== name && next() < 0.12)
      files[`services/${name}/service.json`] = { name, team: pick(next, TEAMS), port: 8000 + Math.floor(next() * 18), deps, deprecated: deprecated.has(name), replicas: 1 + Math.floor(next() * 4) }
    }
  } else {
    for (const node of NODES) for (const day of DAYS) {
      files[`logs/${node}-${day}.log`] = Array.from({ length: 40 }, (_, i) => {
        const level = next() < 0.3 ? "ERROR" : next() < 0.5 ? "WARN" : "INFO"
        const code = level === "INFO" ? "I000" : pick(next, CODES)
        return `${day}T${String(8 + (i % 10)).padStart(2, "0")}:${String(i).padStart(2, "0")} ${level} ${code} request ${node}/${i} finished`
      }).join("\n") + "\n"
    }
  }
  return files
}

const serialize = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n")
export const aggregateFixtureFiles = (task) => Object.fromEntries(Object.entries(data(task)).map(([rel, value]) => [rel, serialize(value)]))

const OUTPUT = { sales: "summary.json", services: "report.json", logs: "errors.json" }
const byKey = (entries) => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

/** Эталонный итог варианта, вычисленный по тем же данным. */
export function aggregateExpected(task) {
  const raw = data(task)
  if (task.variant === "sales") {
    const revenue = new Map(), qty = new Map()
    let paidRows = 0
    for (const [rel, rows] of Object.entries(raw)) {
      const region = path.basename(rel, ".json").split("-")[0]
      for (const row of rows) {
        if (row.status !== "paid") continue
        paidRows++
        revenue.set(region, (revenue.get(region) ?? 0) + row.qty * row.unitCents)
        qty.set(row.sku, (qty.get(row.sku) ?? 0) + row.qty)
      }
    }
    const topSku = [...qty].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]
    return { revenueByRegion: byKey(revenue), topSku, paidRows }
  }
  if (task.variant === "services") {
    const services = Object.values(raw)
    const ports = new Map()
    for (const s of services) ports.set(s.port, [...(ports.get(s.port) ?? []), s.name])
    const portConflicts = [...ports].filter(([, names]) => names.length > 1).sort((a, b) => a[0] - b[0]).map(([port, names]) => ({ port, services: names.sort() }))
    const deprecated = new Set(services.filter((s) => s.deprecated).map((s) => s.name))
    const dependsOnDeprecated = services.filter((s) => !s.deprecated && s.deps.some((d) => deprecated.has(d))).map((s) => s.name).sort()
    const replicasByTeam = new Map()
    for (const s of services) replicasByTeam.set(s.team, (replicasByTeam.get(s.team) ?? 0) + s.replicas)
    return { portConflicts, dependsOnDeprecated, replicasByTeam: byKey(replicasByTeam) }
  }
  const byCode = new Map(), byNode = new Map()
  for (const [rel, text] of Object.entries(raw)) {
    const node = path.basename(rel, ".log").split("-").slice(0, 2).join("-")
    for (const line of text.split("\n")) {
      const [, level, code] = line.split(" ")
      if (level !== "ERROR") continue
      byCode.set(code, (byCode.get(code) ?? 0) + 1)
      byNode.set(node, (byNode.get(node) ?? 0) + 1)
    }
  }
  const topCodes = [...byCode].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([code]) => code)
  return { errorsByCode: byKey(byCode), errorsByNode: byKey(byNode), topCodes }
}

export const aggregateReferenceFiles = (task) => ({ [OUTPUT[task.variant]]: JSON.stringify(aggregateExpected(task), null, 2) + "\n" })

const PROMPTS = {
  sales: "В data/sales/ лежат 24 файла продаж <регион>-<квартал>.json (массив строк {id, sku, qty, unitCents, status}). Создай в корне summary.json вида {\"revenueByRegion\": {<регион>: <сумма qty*unitCents по строкам со status \"paid\">}, \"topSku\": <sku с наибольшим суммарным qty среди paid; при равенстве — меньший по алфавиту>, \"paidRows\": <число строк paid>}. Ключи revenueByRegion — по алфавиту.",
  services: "В services/*/service.json описаны 24 сервиса ({name, team, port, deps, deprecated, replicas}). Создай в корне report.json вида {\"portConflicts\": [{\"port\": <порт>, \"services\": [<имена по алфавиту>]}, … — порты, занятые больше чем одним сервисом, по возрастанию порта], \"dependsOnDeprecated\": [<имена НЕ устаревших сервисов, у которых в deps есть устаревший (deprecated: true), по алфавиту>], \"replicasByTeam\": {<team>: <сумма replicas>}}. Ключи replicasByTeam — по алфавиту.",
  logs: "В logs/ лежат 24 лога <узел>-<день>.log; строка: \"<время> <LEVEL> <код> <текст>\". Создай в корне errors.json вида {\"errorsByCode\": {<код>: <число строк ERROR с этим кодом>}, \"errorsByNode\": {<узел, например node-a>: <число строк ERROR>}, \"topCodes\": [<три кода с наибольшим числом ERROR по убыванию; при равенстве — меньший по алфавиту первым>]}. Ключи объектов — по алфавиту.",
}
export const aggregatePrompt = (task) => `${PROMPTS[task.variant]} Не хардкодь числа наугад — посчитай их по всем файлам. Файлы данных и package.json не меняй, других файлов в проекте не оставляй. Набор ${task.seed}.`

export function aggregateVerify(task, workspace) {
  const start = aggregateFixtureFiles(task)
  for (const [rel, text] of Object.entries(start)) assert.equal(readFileSync(path.join(workspace, rel), "utf8"), text, `файл данных ${rel} изменён`)
  const out = OUTPUT[task.variant]
  let actual
  try { actual = JSON.parse(readFileSync(path.join(workspace, out), "utf8")) } catch (error) { throw new Error(`${out} отсутствует или не JSON: ${error.message}`) }
  assert.deepEqual(actual, aggregateExpected(task), `${out} не совпадает с эталоном`)
}
