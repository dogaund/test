#!/usr/bin/env node
// check-doc-links.mjs — R32-doc-links (S21, РП-6 п.2, Д14): каждая ссылка вида
// `*-ARCH7-*.md` (в бэктиках или просто в тексте) в корневых .md указывает на
// СУЩЕСТВУЮЩИЙ файл. Ссылки на документы, не входящие в архив, разрешены
// ТОЛЬКО в формате аннотации: «имя» (документ не входит в архив; ...) —
// проверяется наличие самой пометки, голое имя без пометки — ошибка.
//
// Использование: node scripts/check-doc-links.mjs [--root DIR] [--self-test-neg]
//   exit 0 — все ссылки валидны; exit 1 — список битых ссылок в stderr.
//   --self-test-neg — встроенный негативный контроль (R32): создаёт временный
//   .md с битой ссылкой и требует, чтобы проверка её ПОЙМАЛА (для
//   pnpm guard:negative; см. также scripts/guards/negative-control.mjs).
// Подключено в pnpm guard как правило R32-doc-links.

import { existsSync, readdirSync, readFileSync, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { tmpdir } from "node:os"

// ---------- встроенный негативный контроль ----------
if (process.argv.includes("--self-test-neg")) {
  const neg = mkdtempSync(join(tmpdir(), "r32neg-"))
  try {
    writeFileSync(join(neg, "NEG-TEST.md"), "# негативный контроль R32\nСм. `REPORT-TZ-ARCH7-NOPE.md` для деталей.\n")
    const res = spawnSelfCheck(neg)
    if (res === 0) { console.error("R32-doc-links негативный контроль: FAIL — битая ссылка НЕ поймана"); process.exit(1) }
    console.log("R32-doc-links негативный контроль: OK — битая ссылка поймана")
    process.exit(0)
  } finally { rmSync(neg, { recursive: true, force: true }) }
}
function spawnSelfCheck(dir) {
  // простой повтор проверки в каталоге без вложенного процесса: сама функция ниже
  return checkDir(dir) ? 0 : 1
}

const root = resolve(process.argv.includes("--root") ? process.argv[process.argv.indexOf("--root") + 1] : process.cwd())

function checkDir(rootDir) {
  // корневые .md (не подкаталоги; NODE/README в подкаталогах не входят)
  const rootMd = readdirSync(rootDir).filter(f => f.endsWith(".md") && statSync(join(rootDir, f)).isFile())

  const MISSING_NOTE = "документ не входит в архив"
  const broken = []
  const checked = []

  for (const file of rootMd) {
    const text = readFileSync(join(rootDir, file), "utf8")
    // ссылки на ARCH7-документы: `NAME.md` или NAME.md (без http/пути)
    const pattern = /`?([A-Za-z0-9._-]*-ARCH7-[A-Za-z0-9._-]*\.md)`?/g
    let m
    while ((m = pattern.exec(text)) !== null) {
      const name = m[1]
      const at = m.index
      if (name.startsWith("TZ-ARCH7-S21")) continue // само ТЗ — вход, не артефакт
      const exists = existsSync(join(rootDir, name))
      if (exists) { checked.push(`${file}: ${name}`); continue }
      // файла нет: разрешено ТОЛЬКО с пометкой аннотации рядом (в той же строке)
      const line = text.slice(0, at).lastIndexOf("\n") + 1
      const lineEnd = text.indexOf("\n", at)
      const lineText = text.slice(line, lineEnd === -1 ? undefined : lineEnd)
      if (lineText.includes(MISSING_NOTE)) { checked.push(`${file}: ${name} (аннотация)`); continue }
      broken.push(`${file}:${text.slice(0, at).split("\n").length}: ${name} — файл отсутствует и нет пометки «${MISSING_NOTE}»`)
    }
  }

  if (broken.length) {
    console.error(`R32-doc-links: FAIL — ${broken.length} битых ссылок:`)
    for (const b of broken) console.error("  " + b)
    return false
  }
  console.log(`R32-doc-links: OK — ${checked.length} ссылок на ARCH7-документы проверены, битых нет (корневых .md: ${rootMd.length})`)
  return true
}

process.exit(checkDir(root) ? 0 : 1)
