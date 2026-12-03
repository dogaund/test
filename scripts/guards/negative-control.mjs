#!/usr/bin/env node
/**
 * ARCH7 §8.4: негативный контроль архитектурных гардов (pnpm guard:negative).
 *
 * 1. Копирует дерево (без node_modules — оно подключается ссылкой) во
 *    временный каталог и прогоняет гард: должен пройти (положительный контроль).
 * 2. Для каждой мутации из negative-controls.json (append / prepend / delete /
 *    replace {from, to} / create — новый файл) вносит ОДНО нарушение,
 *    прогоняет гард и требует: код выхода 1 и тег правила в выводе. Если у
 *    мутации задано поле depcruise, то же требуется от scripts/guards/depcruise.mjs
 *    (dependency-cruiser). Затем откатывает мутацию.
 *
 * Код выхода: 0 — каждое нарушение поймано своим правилом; 1 — иначе.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const { controls } = JSON.parse(fs.readFileSync(path.join(root, "scripts/guards/negative-controls.json"), "utf8"))
const COPY = ["lib", "app", "components", "hooks", "tests", "scripts", "bench", "verify-scripts", "reports"]
// tsconfig.json нужен dependency-cruiser (алиас "@/"); корневые *.json копируются ниже.

// Ускорение (замеры S21: 217 с последовательно): мутации независимы, поэтому
// идут пулом из N копий дерева (N = число ядер, ≤ 4; GUARD_NEGATIVE_JOBS
// переопределяет). Каждая копия обрабатывает свою очередь мутаций по одной
// (мутация → гард → откат), вывод — в исходном порядке контролей.
const JOBS = Math.max(1, Math.min(Number(process.env.GUARD_NEGATIVE_JOBS ?? 0) || Math.min(4, os.availableParallelism?.() ?? os.cpus().length), controls.length || 1))

function makeCopy() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guard-negative-"))
  for (const dir of COPY) if (fs.existsSync(path.join(root, dir))) fs.cpSync(path.join(root, dir), path.join(tmp, dir), { recursive: true })
  // *.md: отчёт A/B (REPORT-ARCH7-AB.md) читает гард R30.
  for (const file of fs.readdirSync(root)) if (/\.(?:json|ts|mts|mjs|md)$/.test(file) && fs.statSync(path.join(root, file)).isFile()) fs.copyFileSync(path.join(root, file), path.join(tmp, file))
  fs.symlinkSync(path.join(root, "node_modules"), path.join(tmp, "node_modules"), "junction")
  return tmp
}

function runNode(cwd, script) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = ""
    child.stdout.setEncoding("utf8").on("data", d => { stdout += d })
    child.stderr.setEncoding("utf8").on("data", d => { stderr += d })
    child.on("close", status => resolve({ status, stdout, stderr }))
  })
}
const runGuard = cwd => runNode(cwd, "scripts/check-architecture-guards.mjs")
const runDepcruise = cwd => runNode(cwd, "scripts/guards/depcruise.mjs")

async function runControl(tmp, control) {
  const out = []
  const file = path.join(tmp, control.file)
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null
  if (control.op === "append") fs.writeFileSync(file, original + control.text)
  else if (control.op === "prepend") fs.writeFileSync(file, control.text + original)
  else if (control.op === "delete") fs.rmSync(file)
  else if (control.op === "create") { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, control.text) }
  else if (control.op === "replace") {
    if (!original?.includes(control.from)) throw new Error(`негативный контроль ${control.id}: в ${control.file} нет фрагмента для замены`)
    fs.writeFileSync(file, original.replace(control.from, control.to))
  }
  try {
    const [run, dc] = await Promise.all([runGuard(tmp), control.depcruise ? runDepcruise(tmp) : Promise.resolve(null)])
    const output = `${run.stdout}\n${run.stderr}`
    const caught = run.status === 1 && output.includes(`[${control.rule}]`)
    out.push({ id: control.id, rule: control.rule, ok: caught, detail: caught ? "поймано" : `код ${run.status}, тег ${control.rule} ${output.includes(`[${control.rule}]`) ? "есть" : "НЕТ"}` })
    if (dc) {
      const dcOutput = `${dc.stdout}\n${dc.stderr}`
      const dcCaught = dc.status === 1 && dcOutput.includes(`[${control.depcruise}]`)
      out.push({ id: `${control.id} (depcruise)`, rule: control.depcruise, ok: dcCaught, detail: dcCaught ? "поймано" : `код ${dc.status}, тег ${control.depcruise} ${dcOutput.includes(`[${control.depcruise}]`) ? "есть" : "НЕТ"}` })
    }
  } finally {
    if (original === null) fs.rmSync(file, { force: true })
    else fs.writeFileSync(file, original)
  }
  return out
}

const copies = Array.from({ length: JOBS }, makeCopy)
try {
  const results = []
  const [clean, cleanDc] = await Promise.all([runGuard(copies[0]), runDepcruise(copies[JOBS > 1 ? 1 : 0])])
  results.push({ id: "positive-control", rule: "—", ok: clean.status === 0, detail: clean.status === 0 ? "0 нарушений" : (clean.stderr || clean.stdout).split("\n").slice(0, 3).join(" | ") })
  results.push({ id: "positive-control-depcruise", rule: "—", ok: cleanDc.status === 0, detail: cleanDc.status === 0 ? "0 нарушений" : (cleanDc.stderr || cleanDc.stdout).split("\n").slice(0, 3).join(" | ") })

  const perControl = new Array(controls.length)
  let next = 0
  await Promise.all(copies.map(async tmp => {
    while (next < controls.length) {
      const index = next++
      perControl[index] = await runControl(tmp, controls[index])
    }
  }))
  for (const r of perControl) results.push(...r)

  for (const r of results) console.log(`${r.ok ? "OK  " : "FAIL"} ${r.id.padEnd(40)} ${r.rule.padEnd(36)} ${r.detail}`)
  const failed = results.filter(r => !r.ok)
  console.log(failed.length ? `НЕГАТИВНЫЙ КОНТРОЛЬ: ${failed.length} из ${results.length} не прошли` : `НЕГАТИВНЫЙ КОНТРОЛЬ: ${results.length}/${results.length} (параллельно: ${JOBS})`)
  process.exitCode = failed.length ? 1 : 0
} finally {
  for (const tmp of copies) fs.rmSync(tmp, { recursive: true, force: true })
}
