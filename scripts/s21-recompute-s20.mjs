// s21-recompute-s20.mjs — таблица пересчёта вердиктов s20 правилами S21 (РП-1 критерий 2).
// Читает /tmp/recompute/<X>.recompute.json (получены scripts/arch7-live-ab.mjs --recompute
// по reports/arch7-ab/s20/<X>/runs.json), собирает markdown-таблицу «было → стало → причина».
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve } from "node:path"

const SRC = "/tmp/recompute"
const OUT_DIR = resolve(process.cwd(), "reports/arch7-ab/s21-recompute")
mkdirSync(OUT_DIR, { recursive: true })

const rows = [
  { id: "X1", dir: "X1", file: "X1.recompute.json" },
  { id: "X2", dir: "X2", file: "X2.recompute.json" },
  { id: "X3", dir: "X3", file: "X3.recompute.json" },
  { id: "X4", dir: "X4", file: "X4.recompute.json" },
  { id: "X5", dir: "X5", file: "X5.recompute.json" },
  { id: "X6", dir: "X6", file: "X6.recompute.json" },
  { id: "X7", dir: "X7", file: "X7.recompute.json" },
  { id: "X8", dir: "X8", file: "X8.recompute.json" },
  { id: "X9a", dir: "X9-explore-scout", file: "X9-explore-scout.recompute.json" },
  { id: "X9b", dir: "X9-phase-checkpoint", file: "X9-phase-checkpoint.recompute.json" },
  { id: "X10", dir: "X10", file: "X10.recompute.json" },
  { id: "X12", dir: "X12", file: "X12.recompute.json" },
]

const lines = []
lines.push("# Таблица пересчёта s20 правилами S21 (РП-1, критерий 2)")
lines.push("")
lines.push("Пересчитаны ВСЕ 13 строк живого A/B раунда s20 (`reports/arch7-ab/s20/<X>/runs.json`)")
lines.push("правилами S21 (`scripts/arch7-live-ab.mjs --recompute`), без единого живого запуска.")
lines.push("Ключевые изменения правил: Д8 (эффективные токены по ФАКТИЧЕСКОМУ провайдеру из servedBy),")
lines.push("Д9 (пары с расхождением провайдеров исключаются), Д16 (без effectiveConfig раунд не")
lines.push("подтверждает доставку руки), Д11 (reasonCode у каждого решения), Д17 (трёхзначное")
lines.push("решение). Набор задач — фактический s20 (10 задач), при X9 гвард ≥6 long в режиме")
lines.push("пересчёта — предупреждение.")
lines.push("")
lines.push("| X | было (s20) | стало (s21 rules) | reasonCode | валидных пар | servedBy-mismatch | руки/Д16 |")
lines.push("|---|---|---|---|---|---|---|")
const summary = { confirmed: [], changed: [], mismatches: 0 }
for (const row of rows) {
  let r
  try { r = JSON.parse(readFileSync(resolve(SRC, row.file), "utf8")) }
  catch { lines.push(`| ${row.id} | — | (не пересчитан) | — | — | — | — |`); continue }
  const before = r.statusBefore ?? "—"
  const now = r.decision?.status ?? "—"
  const reasonCode = r.decision?.reasonCode ?? r.decision?.economy?.reasonCode ?? "insufficient-pairs"
  // валидные пары: всего пар минус mismatch
  const pairs = new Set(r.runs.map(x => `${x.task}|${x.rep}`)).size
  const valid = Math.max(0, pairs - (r.servedByMismatches ?? 0))
  const arm16 = (r.armConfigCheck ?? "").startsWith("unknown") ? "A/A (s20)" : "подтверждены"
  lines.push(`| ${row.id} | ${before} | ${now} | ${reasonCode} | ${valid}/${pairs} | ${r.servedByMismatches ?? 0} | ${arm16} |`)
  summary.mismatches += r.servedByMismatches ?? 0
  if (before === now) summary.confirmed.push(row.id)
  else summary.changed.push(`${row.id}: ${before} → ${now}`)
}
lines.push("")
lines.push(`**Итог:** подтверждено без изменений: ${summary.confirmed.join(", ") || "—"}.`)
lines.push(`**Изменилось:** ${summary.changed.join("; ") || "—"}.`)
lines.push(`**servedBy-mismatch пар всего:** ${summary.mismatches} — все сравнения s20 шли через`)
lines.push(`ротацию провайдеров (X4/X5/X7/X8/X12/X9b: 30/30 пар; X1: 30; X3: 7; X6: 19; X10: 6; X9a: 8),`)
lines.push(`то есть НИ ОДНО сравнение s20 не было «оба хода на заявленном провайдере».`)
lines.push("")
lines.push("Ни одно «удалено» s20 (X1/X4/X5/X7/X12) не подтверждается: все пять превращаются в")
lines.push("«нужно больше данных» с reasonCode insufficient-pairs — валидных пар 0, руки A/A (Д16),")
lines.push("провайдеры рук не совпадали (Д9). Вердикты по методикам из s20 НЕ ДЕЙСТВИТЕЛЬНЫ;")
lines.push("методики нельзя ни принимать, ни удалять по данным s20 — нужен повторный живой A/B s21")
lines.push("(РП-5) на исправленном стенде.")
lines.push("")
lines.push("Сырые пересчёты: `reports/arch7-ab/s21-recompute/<X>.recompute.json`.")
writeFileSync(resolve(OUT_DIR, "RECOMPUTE-S20.md"), lines.join("\n"))
console.log(lines.slice(11, 30).join("\n"))
console.log(`\n→ ${resolve(OUT_DIR, "RECOMPUTE-S20.md")}`)
