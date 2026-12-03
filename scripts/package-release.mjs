#!/usr/bin/env node
/**
 * Сборка релизных пакетов линии tz19-arch7 (ТЗ ARCH7: одно ядро для чата и MCP-Hub; этап 7.8 — разбор делегирования: delegate/service.ts и delegate/rotation.ts разделены на части с прежним публичным контрактом, потолки R5 2500/2000).
 * 1) Регенерирует release-files.json (управляемые файлы + sha256).
 * 2) Собирает mcp-hub-update-*.zip (манифест + release-files.json).
 * 3) Собирает mcp-hub-install-full-*.zip (обновление + docs/состояние).
 */
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
// S21 (РП-6 п.4): имя релиза параметризовано. Формат tz8-<дата>-tz19-arch7-s<x>.
const releaseArg = process.argv.find(a => a.startsWith("--release="))?.slice("--release=".length)
  ?? process.env.MCP_HUB_RELEASE
  ?? "tz8-2026-11-29-tz19-arch7-s21"
const hash = data => createHash("sha256").update(data).digest("hex")

// Единый источник управляемых имён — тот же модуль, что использует установщик.
const { managedName } = await import(path.join(root, "scripts/update-archive.mjs"))

function walkManaged() {
  const files = []
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).split(path.sep).join("/")
      if (entry.isDirectory()) {
        // ARCH5 §4.3: локальные отчёты бенча (reports/local) — не релиз.
        if (rel === ".mcp-hub" || rel === ".mcp-hub-cache" || rel === ".next" || rel === "node_modules" || rel === ".git" || rel === "reports/local") continue
        visit(full)
      } else if (entry.isFile() && managedName(rel)) {
        // release-files.json НЕ входит в собственный манифест (само-ссылка):
        // установщик пишет его в stage отдельно из прочитанного манифеста.
        if (rel === "release-files.json") continue
        files.push(rel)
      }
    }
  }
  visit(root)
  return [...new Set(files)].sort()
}

const managed = walkManaged()
const manifest = { format: "mcp-hub-release-files-v1", files: managed.map(p => ({ path: p, sha256: hash(fs.readFileSync(path.join(root, p))) })) }
fs.writeFileSync(path.join(root, "release-files.json"), JSON.stringify(manifest))
console.log("release-files.json:", manifest.files.length, "файлов")

// --- директория сборки ---
const outDir = "/home/z/my-project/download"
fs.mkdirSync(outDir, { recursive: true })
const stage = fs.mkdtempSync("/tmp/pkg-stage-")

// update-пакет: манифестные файлы + release-files.json
const updateFiles = [...managed, "release-files.json"]
const updateDir = path.join(stage, "update")
for (const rel of updateFiles) {
  const target = path.join(updateDir, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.join(root, rel), target)
}
const zip = (dir, outFile, names) => execFileSync("zip", ["-q", "-X", outFile, ...names], { cwd: dir })
const updateZip = path.join(outDir, `mcp-hub-update-${releaseArg}.zip`)
fs.rmSync(updateZip, { force: true })
zip(updateDir, updateZip, updateFiles)
console.log("update:", updateZip)

// install-full: обновление + корневые документы + рабочее состояние
const installExtras = new Set()
for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
  if (entry.isFile() && /\.md$/.test(entry.name)) installExtras.add(entry.name)
}
for (const extraDir of [".mcp-hub", ".patches", ".serena", "restored-projects"]) {
  const base = path.join(root, extraDir)
  if (!fs.existsSync(base)) continue
  const visit = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).split(path.sep).join("/")
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) installExtras.add(rel)
    }
  }
  visit(base)
}
for (const extra of ["mcp-servers.json", "llm-providers.json"]) if (fs.existsSync(path.join(root, extra))) installExtras.add(extra)

const installDir = path.join(stage, "install")
const installFiles = [...new Set([...updateFiles, ...installExtras])].sort()
for (const rel of installFiles) {
  const target = path.join(installDir, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(path.join(root, rel), target)
}
const installZip = path.join(outDir, `mcp-hub-install-full-${releaseArg}.zip`)
fs.rmSync(installZip, { force: true })
zip(installDir, installZip, installFiles)
console.log("install-full:", installZip, `(${installFiles.length} файлов)`)

fs.rmSync(stage, { recursive: true, force: true })
