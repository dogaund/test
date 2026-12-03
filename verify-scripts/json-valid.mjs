#!/usr/bin/env node
/**
 * verify-scripts/json-valid.mjs (§7, §G)
 *
 * Валидирует, что артефакт/значение задачи парсится как JSON.
 *  - если задан `args.json` (строка) — проверяется, что она валидный JSON;
 *  - иначе проверяется, что `report` — непустой JSON-объект воркера.
 *
 * Вход: JSON-контекст в stdin. Выход: {"ok":boolean,"evidence":string}.
 */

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

const candidate = ctx?.args?.json
if (typeof candidate === "string") {
  try {
    JSON.parse(candidate)
    emit(true, "args.json — валидный JSON")
  } catch (err) {
    emit(false, `args.json не является JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
}

const report = ctx?.report
const ok = report !== null && typeof report === "object" && Object.keys(report).length > 0
emit(ok, ok ? "report — непустой JSON-объект" : "report отсутствует или пуст")
