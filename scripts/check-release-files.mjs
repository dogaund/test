#!/usr/bin/env node
// check-release-files.mjs — S21 (РП-6 п.4): release-files.json соответствует
// дереву. Проверяет: (1) формат mcp-hub-release-files-v1; (2) каждый файл
// списка существует и его sha256 совпадает; (3) ни одного управляемого файла
// дерева (managedName) вне списка. Запускается в pnpm guard ПОСЛЕ сборки
// релиза (scripts/package-release.mjs); до неё — ошибкой не считается режим
// --if-present (для dev-прогона без релиза guard вызывает с --allow-missing,
// тогда сверка только для существующих записей).
//
// Негативный контроль: подмена байта в файле из списка → проверка обязана упасть.

import { readFileSync, existsSync } from "node:fs"
import { createHash } from "node:crypto"
import { resolve, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const allowMissing = process.argv.includes("--allow-missing")

const { managedName } = await import(join(root, "scripts/update-archive.mjs"))

const manifestPath = join(root, "release-files.json")
if (!existsSync(manifestPath)) {
  if (allowMissing) { console.log("check-release-files: release-files.json нет (dev-режим, --allow-missing) — пропуск"); process.exit(0) }
  console.error("check-release-files: FAIL — release-files.json отсутствует (запустите node scripts/package-release.mjs)")
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
if (manifest.format !== "mcp-hub-release-files-v1" || !Array.isArray(manifest.files)) {
  console.error("check-release-files: FAIL — неверный формат манифеста")
  process.exit(1)
}

const hash = data => createHash("sha256").update(data).digest("hex")
const problems = []
const listed = new Set()
for (const { path: rel, sha256 } of manifest.files) {
  listed.add(rel)
  const full = join(root, rel)
  if (!existsSync(full)) { problems.push(`${rel}: файла нет в дереве`); continue }
  const actual = hash(readFileSync(full))
  if (actual !== sha256) problems.push(`${rel}: sha256 не совпадает (манифест ${sha256.slice(0, 8)}…, дерево ${actual.slice(0, 8)}…)`)
}

// управляемые файлы дерева — все в списке (кроме самого release-files.json)
if (!allowMissing) {
  const { readdirSync, statSync } = await import("node:fs")
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = resolve(root, full).slice(root.length + 1).split("\\").join("/")
      if (entry.isDirectory()) {
        if (rel === ".mcp-hub" || rel === ".mcp-hub-cache" || rel === ".next" || rel === "node_modules" || rel === ".git" || rel === "reports/local" || rel === "logs" || rel === "bench-results") continue
        walk(full)
      } else if (entry.isFile() && managedName(rel) && rel !== "release-files.json" && !listed.has(rel)) {
        problems.push(`${rel}: управляемый файл отсутствует в release-files.json (пересоберите релиз)`)
      }
    }
  }
  walk(root)
}

if (problems.length) {
  console.error(`check-release-files: FAIL — ${problems.length} расхождений:`)
  for (const p of problems.slice(0, 20)) console.error("  " + p)
  process.exit(1)
}
console.log(`check-release-files: OK — ${manifest.files.length} файлов, sha256 и состав совпадают с деревом`)
