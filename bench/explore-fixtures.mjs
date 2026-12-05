/* ------------------------------------------------------------------------- *
 * X3 «repo-map-state» и X10 «structural-grep»: задачи РАЗВЕДКИ (группа      *
 * explore). Проект ledger на ~45 файлов: правка требует найти нужное место   *
 * по нескольким файлам (трасса бага, переименование с псевдонимами и        *
 * реэкспортами, смена сигнатуры со всеми вызовами). На прежних short/long   *
 * (1–4 файла) карта репозитория и структурный поиск не давали разницы —     *
 * методика не срабатывала.                                                  *
 *                                                                           *
 * Варианты (по индексу задачи): trace, rename, signature.                    *
 *  - trace: у одного домена (выбор по seed) знак ставки комиссии неверен —   *
 *    fees отрицательные. Исправить первопричину.                            *
 *  - rename: calcFee → computeFee во всех идентификаторах; строковые        *
 *    литералы "calcFee applied" (теги логов) и docs/ не трогать.            *
 *  - signature: applyTax(cents, rate, region), region "export" — без налога;*
 *    все вызовы передают регион записи.                                     *
 * Проверка: buildLedgerReport рабочей копии совпадает с эталоном на         *
 * тестовых данных + проверки варианта (AST для rename).                     *
 * ------------------------------------------------------------------------- */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import ts from "typescript"

const VARIANTS = ["trace", "rename", "signature"]

export const exploreTasks = Array.from({ length: 6 }, (_, index) => ({
  id: `explore-${index + 1}`,
  group: "explore",
  seed: 91 + index,
  variant: VARIANTS[index % 3],
  timeoutSeconds: 1200,
  maxIterations: 40,
}))

// [домен, ставка комиссии (б.п.), ставка налога, стиль вызовов]
// direct — прямой импорт из core/*; alias — импорт с псевдонимом через core/index.mjs;
// util — налог через util/gross.mjs.
const DOMAINS = [
  ["orders", 250, 0.2, "direct"],
  ["invoices", 180, 0.2, "alias"],
  ["refunds", 120, 0, "direct"],
  ["payouts", 90, 0, "util"],
  ["subscriptions", 300, 0.2, "util"],
  ["coupons", 50, 0.1, "direct"],
  ["taxes", 15, 0.2, "alias"],
  ["shipping", 400, 0.1, "util"],
  ["inventory", 75, 0.1, "direct"],
  ["payroll", 30, 0, "alias"],
]
const NON_REFUND = DOMAINS.filter(([name]) => name !== "refunds").map(([name]) => name)

/** Домен с ошибкой знака (trace): выбирается по seed, никогда не refunds. */
export const buggyDomain = (task) => NON_REFUND[(task.seed * 7) % NON_REFUND.length]

function ledgerFiles({ buggy = null, fee = "calcFee", region = false }) {
  const files = {}
  const reg = (expr) => (region ? `, ${expr}` : "")
  files["README.md"] = "# ledger\n\nРасчёт сводки по доменам учёта. Точка входа — `buildLedgerReport(batches)` в src/index.mjs.\n"
  files["docs/fees.md"] = "# Комиссии\n\nКомиссия считается функцией calcFee (базисные пункты, округление вниз).\nКаждое начисление пишет в лог тег \"calcFee applied\" — по нему ищут начисления в логах, тег менять нельзя.\n"
  files["src/core/money.mjs"] = "export const toCents = (amount) => Math.round(Number(amount) * 100)\nexport const sumCents = (values) => values.reduce((total, value) => total + value, 0)\n"
  files["src/core/fees.mjs"] = `// Комиссия в базисных пунктах, округление вниз.\n// Тег лога "calcFee applied" — внешний контракт поиска по логам, не менять.\nexport const FEE_LOG_TAG = "calcFee applied"\n\nexport function ${fee}(cents, bps) {\n  return Math.floor((cents * bps) / 10000)\n}\n`
  files["src/core/tax.mjs"] = region
    ? `export function applyTax(cents, rate, region) {\n  if (region === "export") return cents\n  return Math.round(cents * (1 + rate))\n}\n`
    : `export function applyTax(cents, rate) {\n  return Math.round(cents * (1 + rate))\n}\n`
  files["src/core/index.mjs"] = `export { ${fee} } from "./fees.mjs"\nexport { applyTax } from "./tax.mjs"\nexport { toCents, sumCents } from "./money.mjs"\n`
  files["src/util/gross.mjs"] = `import { applyTax } from "../core/tax.mjs"\n\n/** Сумма с налогом для нормализованной записи домена. */\nexport function grossOf(record, rate) {\n  return applyTax(record.cents, rate${reg("record.region")})\n}\n`
  files["src/util/log.mjs"] = "const lines = []\n\nexport function log(tag, payload) {\n  lines.push(tag + \" \" + JSON.stringify(payload))\n}\n\nexport const logLines = () => lines.slice()\nexport const clearLog = () => { lines.length = 0 }\n"
  files["src/util/ids.mjs"] = "let counter = 0\n\nexport function nextId(prefix) {\n  counter += 1\n  return prefix + \"-\" + String(counter).padStart(6, \"0\")\n}\n\nexport const isId = (value) => /^[a-z]+-\\d{6}$/.test(String(value))\n"
  files["src/util/dates.mjs"] = "export function monthKey(date) {\n  const d = new Date(date)\n  return d.getUTCFullYear() + \"-\" + String(d.getUTCMonth() + 1).padStart(2, \"0\")\n}\n\nexport function daysBetween(a, b) {\n  return Math.round((new Date(b) - new Date(a)) / 86400000)\n}\n"
  files["src/util/format.mjs"] = "export function formatCents(cents) {\n  const sign = cents < 0 ? \"-\" : \"\"\n  const abs = Math.abs(cents)\n  return sign + Math.floor(abs / 100) + \".\" + String(abs % 100).padStart(2, \"0\")\n}\n\nexport const pad = (text, width) => String(text).padEnd(width, \" \")\n"
  files["src/util/group.mjs"] = "export function groupBy(items, key) {\n  const out = {}\n  for (const item of items) {\n    const k = typeof key === \"function\" ? key(item) : item[key]\n    ;(out[k] ??= []).push(item)\n  }\n  return out\n}\n\nexport const uniq = (items) => [...new Set(items)]\n"
  files["src/util/retry.mjs"] = "export async function withRetry(fn, attempts = 3) {\n  let last\n  for (let i = 0; i < attempts; i++) {\n    try { return await fn(i) } catch (error) { last = error }\n  }\n  throw last\n}\n"
  files["src/util/cache.mjs"] = "export function memo(fn) {\n  const cache = new Map()\n  return (key) => {\n    if (!cache.has(key)) cache.set(key, fn(key))\n    return cache.get(key)\n  }\n}\n"
  for (const [name, bps, rate, style] of DOMAINS) {
    const dir = `src/domains/${name}`
    const sign = name === buggy ? "-" : ""
    files[`${dir}/model.mjs`] = `import { toCents } from "../../core/money.mjs"\n\nexport const DOMAIN = "${name}"\nexport const FEE_BPS = ${sign}${bps}\nexport const TAX_RATE = ${rate}\n\nexport function normalize(raw) {\n  return { id: String(raw.id), cents: toCents(raw.amount), region: raw.region ?? "domestic" }\n}\n`
    const imports = [], lines = []
    if (style === "alias") {
      imports.push(`import { ${fee} as feeFor, applyTax as withTax } from "../../core/index.mjs"`)
      lines.push("    const fee = feeFor(r.cents, FEE_BPS)", `    const gross = withTax(r.cents, TAX_RATE${reg("r.region")})`)
    } else if (style === "util") {
      imports.push(`import { ${fee} } from "../../core/fees.mjs"`, `import { grossOf } from "../../util/gross.mjs"`)
      lines.push(`    const fee = ${fee}(r.cents, FEE_BPS)`, "    const gross = grossOf(r, TAX_RATE)")
    } else {
      imports.push(`import { ${fee} } from "../../core/fees.mjs"`, `import { applyTax } from "../../core/tax.mjs"`)
      lines.push(`    const fee = ${fee}(r.cents, FEE_BPS)`, `    const gross = applyTax(r.cents, TAX_RATE${reg("r.region")})`)
    }
    const net = name === "refunds" ? "gross + fee" : "gross - fee"
    const refundNote = name === "refunds" ? "    // refunds: по договору комиссия возвращается клиенту, поэтому net = gross + fee.\n" : ""
    files[`${dir}/service.mjs`] = `${imports.join("\n")}\nimport { log } from "../../util/log.mjs"\nimport { FEE_BPS, TAX_RATE, normalize } from "./model.mjs"\n\nexport function settle(rawRecords) {\n  return rawRecords.map((raw) => {\n    const r = normalize(raw)\n${lines.join("\n")}\n    log("calcFee applied", { domain: "${name}", id: r.id, fee })\n${refundNote}    return { id: r.id, gross, fee, net: ${net} }\n  })\n}\n`
    files[`${dir}/report.mjs`] = `import { sumCents } from "../../core/money.mjs"\nimport { settle } from "./service.mjs"\n\nexport function report(rawRecords) {\n  const rows = settle(rawRecords)\n  return {\n    domain: "${name}",\n    count: rows.length,\n    gross: sumCents(rows.map((row) => row.gross)),\n    fees: sumCents(rows.map((row) => row.fee)),\n    net: sumCents(rows.map((row) => row.net)),\n  }\n}\n`
  }
  const imports = DOMAINS.map(([name]) => `import { report as ${name}Report } from "./domains/${name}/report.mjs"`).join("\n")
  files["src/index.mjs"] = `${imports}\n\nconst REPORTS = { ${DOMAINS.map(([name]) => `${name}: ${name}Report`).join(", ")} }\n\nexport function buildLedgerReport(batches) {\n  const domains = Object.keys(batches).filter((key) => REPORTS[key]).sort().map((key) => REPORTS[key](batches[key]))\n  return { domains, totalNet: domains.reduce((total, d) => total + d.net, 0) }\n}\n`
  return files
}

const startOptions = (task) => ({ buggy: task.variant === "trace" ? buggyDomain(task) : null })
const targetOptions = (task) => ({ fee: task.variant === "rename" ? "computeFee" : "calcFee", region: task.variant === "signature" })

export const exploreFixtureFiles = (task) => ledgerFiles(startOptions(task))

/** Файлы, которые после решения отличаются от фикстуры (оверлей для --dry в bench/run.mjs). */
export function exploreReferenceFiles(task) {
  const start = ledgerFiles(startOptions(task)), target = ledgerFiles(targetOptions(task))
  return Object.fromEntries(Object.entries(target).filter(([name, text]) => start[name] !== text))
}

const PROMPTS = {
  trace: "Проект ledger (src/): buildLedgerReport из src/index.mjs собирает отчёты десяти доменов. У одного из доменов в отчёте комиссия fees получается отрицательной, а net — завышенным. Найди первопричину и исправь её там, где она возникает (не подправляй результат через Math.abs и не трогай остальные домены). В домене refunds комиссия по договору возвращается клиенту (net = gross + fee) — это не ошибка.",
  rename: "Проект ledger (src/): переименуй функцию calcFee в computeFee во всём коде src/ — определение, все импорты (включая импорты с псевдонимом через as и реэкспорты) и вызовы. Строковые литералы с текстом \"calcFee\" (теги логов) и файлы docs/ НЕ меняй: по ним ищут записи в логах. Локальные псевдонимы (например feeFor) оставь как есть. После правки buildLedgerReport должен работать как раньше.",
  signature: "Проект ledger (src/): добавь в applyTax (src/core/tax.mjs) третий параметр region. Для region === \"export\" налог не начисляется (возвращается cents без изменений), для остальных значений и без region — как сейчас. Затем обнови ВСЕ места, где налог начисляется на запись домена, чтобы туда передавался регион нормализованной записи (поле region) — включая вызовы через псевдонимы и вспомогательные модули.",
}
export const explorePrompt = (task) => `${PROMPTS[task.variant]} Не меняй package.json и docs/. Набор ${task.seed}.`

/** Детерминированные тестовые пакеты: по 6 записей на домен, регионы вперемешку. */
export function exploreBatches(task) {
  let state = task.seed * 2654435761 >>> 0
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32 }
  return Object.fromEntries(DOMAINS.map(([name]) => [name, Array.from({ length: 6 }, (_, i) => ({
    id: `${name}-${i}`,
    amount: (Math.floor(next() * 90000) + 1000) / 100,
    ...(i % 3 === 2 ? {} : { region: next() < 0.5 ? "export" : "domestic" }),
  }))]))
}

const listFiles = (root, dir = "") => readdirSync(path.join(root, dir)).flatMap((name) => {
  const rel = dir ? `${dir}/${name}` : name
  return statSync(path.join(root, rel)).isDirectory() ? listFiles(root, rel) : [rel]
})

/** Идентификаторы и строковые литералы, содержащие name, по AST. */
function scanNames(text, name) {
  const source = ts.createSourceFile("x.mjs", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)
  const out = { identifiers: 0, strings: 0 }
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === name) out.identifiers++
    else if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes(name)) out.strings++
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

async function importFrom(root, rel) {
  return import(`${pathToFileURL(path.join(root, rel)).href}?v=${Date.now()}`)
}

export async function exploreVerify(task, workspace) {
  const start = exploreFixtureFiles(task)
  const read = (rel) => readFileSync(path.join(workspace, rel), "utf8")
  for (const rel of ["package.json", "docs/fees.md"]) if (start[rel] !== undefined) assert.equal(read(rel), start[rel], `${rel} был изменён`)
  // Эталон: целевой проект во временном каталоге (та же генерация, без ошибки).
  const refDir = mkdtempSync(path.join(tmpdir(), "explore-ref-"))
  try {
    for (const [rel, text] of Object.entries(ledgerFiles(targetOptions(task)))) {
      mkdirSync(path.dirname(path.join(refDir, rel)), { recursive: true })
      writeFileSync(path.join(refDir, rel), text)
    }
    const batches = exploreBatches(task)
    const actual = (await importFrom(workspace, "src/index.mjs")).buildLedgerReport(structuredClone(batches))
    const expected = (await importFrom(refDir, "src/index.mjs")).buildLedgerReport(structuredClone(batches))
    assert.deepEqual(actual, expected, "buildLedgerReport не совпадает с эталоном")
    if (task.variant === "trace") {
      for (const [name, bps] of DOMAINS) {
        const model = await importFrom(workspace, `src/domains/${name}/model.mjs`)
        assert.equal(model.FEE_BPS, bps, `FEE_BPS домена ${name}`)
      }
    } else if (task.variant === "rename") {
      const sources = listFiles(path.join(workspace, "src")).filter((rel) => /\.m?js$/.test(rel))
      let strings = 0, startStrings = 0
      for (const rel of sources) {
        const found = scanNames(read(`src/${rel}`), "calcFee")
        assert.equal(found.identifiers, 0, `в src/${rel} остался идентификатор calcFee`)
        strings += found.strings
      }
      for (const [rel, text] of Object.entries(start)) if (rel.startsWith("src/")) startStrings += scanNames(text, "calcFee").strings
      assert.equal(strings, startStrings, "строковые литералы с calcFee (теги логов) изменены")
      const fees = await importFrom(workspace, "src/core/fees.mjs"), core = await importFrom(workspace, "src/core/index.mjs")
      assert.equal(typeof fees.computeFee, "function", "fees.mjs не экспортирует computeFee")
      assert.equal(typeof core.computeFee, "function", "core/index.mjs не реэкспортирует computeFee")
      assert.equal(fees.FEE_LOG_TAG, "calcFee applied")
    } else if (task.variant === "signature") {
      const { applyTax } = await importFrom(workspace, "src/core/tax.mjs")
      assert.equal(applyTax(1000, 0.2, "export"), 1000)
      assert.equal(applyTax(1000, 0.2, "domestic"), 1200)
      assert.equal(applyTax(1000, 0.2), 1200)
    } else throw new Error(`Неизвестный вариант explore-задачи ${task.variant}`)
  } finally {
    rmSync(refDir, { recursive: true, force: true })
  }
}
