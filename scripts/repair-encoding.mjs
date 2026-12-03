#!/usr/bin/env node
/**
 * Точечная починка U+FFFD (потерянные при записи байты в кириллице).
 * Эталон — либо каталог с чистой копией (первый аргумент), либо git HEAD.
 * Строка с FFFD превращается в регэксп, где каждый FFFD — 1–3 любых символа;
 * если в эталоне ровно одна подходящая строка — подставляем её.
 *
 *   node scripts/repair-encoding.mjs [эталонный-каталог] [--apply] [файлы...]
 *
 * Без --apply — только отчёт. Без списка файлов — все *.ts/*.tsx/*.mjs/*.md
 * с FFFD по данным `git grep` (или полного обхода, если git недоступен).
 */
import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs"
import { join } from "node:path"
import { execSync } from "node:child_process"

const args = process.argv.slice(2)
const apply = args.includes("--apply")
const rest = args.filter((a) => a !== "--apply")
const etalonDir = rest[0] && existsSync(rest[0]) && statSync(rest[0]).isDirectory() ? rest[0] : null
let files = rest.slice(etalonDir ? 1 : 0)

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

if (files.length === 0) {
  try {
    files = execSync(`git grep -Il $'\\uFFFD' -- '*.ts' '*.tsx' '*.mjs' '*.md'`, {
      encoding: "utf8",
      shell: "/bin/bash",
    })
      .split("\n")
      .filter(Boolean)
  } catch {
    files = []
  }
  if (files.length === 0) {
    console.log("Файлов с U+FFFD не найдено — чинить нечего.")
    process.exit(0)
  }
}

let totalFixed = 0
let totalLeft = 0
for (const f of files) {
  const cur = readFileSync(f, "utf8").split("\n")
  let ref = null
  if (etalonDir && existsSync(join(etalonDir, f))) {
    ref = readFileSync(join(etalonDir, f), "utf8").split("\n")
  } else {
    try {
      ref = execSync(`git show HEAD:${JSON.stringify(f)}`, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }).split("\n")
    } catch {
      console.log(`${f}: нет эталона (ни каталога, ни git HEAD) — пропущен`)
      continue
    }
  }
  let fixed = 0
  for (let i = 0; i < cur.length; i++) {
    if (!cur[i].includes("\uFFFD")) continue
    // Ряд FFFD подряд часто замещает ОДИН многобайтовый символ — схлопываем
    // последовательности в один wildcard, иначе шаблон требует лишних символов.
    const rx = new RegExp("^" + cur[i].split(/\uFFFD+/).map(esc).join("[\\s\\S]{1,4}") + "$")
    const cand = [...new Set(ref.filter((l) => rx.test(l) && !l.includes("\uFFFD")))]
    if (cand.length === 1) {
      cur[i] = cand[0]
      fixed++
    } else {
      totalLeft++
      console.log(`  НЕ ПОЧИНЕНО ${f}:${i + 1} (кандидатов в эталоне: ${cand.length})`)
    }
  }
  if (fixed > 0 && apply) writeFileSync(f, cur.join("\n"))
  console.log(`${f}: ${apply ? "починено" : "можно починить"} ${fixed}`)
  totalFixed += fixed
}
console.log(`Итого: ${totalFixed} строк${apply ? "" : " (запустите с --apply для записи)"}, не починено: ${totalLeft}`)
process.exit(totalLeft > 0 ? 1 : 0)
