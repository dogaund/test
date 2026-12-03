#!/usr/bin/env node
/**
 * verify-scripts/file-exists.mjs (§7, §G)
 *
 * Проверяет существование пути из `context.args.path`. Путь обязан лежать
 * внутри корня проекта (родитель verify-scripts/) — иначе отказ без обращения
 * к ФС за пределами разрешённого корня.
 *
 * Вход: JSON-контекст в stdin. Выход: {"ok":boolean,"evidence":string}.
 */

import fs from "node:fs"
import path from "node:path"

function readStdin() {
  return new Promise((resolve) => {
    const chunks = []
    process.stdin.on("data", (c) => chunks.push(c))
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    process.stdin.on("error", () => resolve(""))
  })
}

function emit(ok, evidence) {
  process.stdout.write(JSON.stringify({ ok, evidence }))
  process.exit(0)
}

const raw = await readStdin()
let ctx = {}
try {
  ctx = JSON.parse(raw || "{}")
} catch {
  emit(false, "не удалось разобрать входной контекст")
}

const target = ctx?.args?.path
if (typeof target !== "string" || !target.trim()) {
  emit(false, "args.path не задан")
}

// Разрешённый корень — родитель каталога verify-scripts (корень проекта).
const root = path.resolve(process.cwd(), "..")
const resolved = path.resolve(root, target)
if (resolved !== root && !resolved.startsWith(root + path.sep)) {
  emit(false, `путь "${target}" вне разрешённого корня`)
}

const exists = fs.existsSync(resolved)
emit(exists, exists ? `путь существует: ${target}` : `путь отсутствует: ${target}`)
