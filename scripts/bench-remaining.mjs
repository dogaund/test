// Отбор моделей к перемеру. Отделяет «финально не измерена по устойчивой
// причине» (перемер бесполезен) от «случайная инфраструктура» (перемер нужен).
//
// Дефект прежнего инлайн-фильтра: он считал НЕизмеренной любую модель, у которой
// все задачи infra. Из-за этого guard-модели (supportsTools:false) и модели,
// брошенные предохранителем, попадали в каждую партию заново — прогон не мог
// завершиться. Теперь устойчивые причины признаются финальным результатом.
import { readFileSync } from "node:fs"

const provider = process.argv[2] || "nvidia"
const limit = Number(process.argv[3] || 0) // 0 = все

const cfg = JSON.parse(readFileSync("llm-providers.json", "utf8"))
const models = cfg.providers.find((p) => p.id === provider).models.filter((m) => m.enabled !== false)
const rows = JSON.parse(readFileSync("reports/bench-delegate.json", "utf8")).rows.filter((r) => r.provider === provider)
const byModel = new Map(rows.map((r) => [r.model, r]))

/** Устойчивая причина: перемер ничего не изменит.
 *  Тексты сверены с фактическим отчётом, а не угаданы: предохранитель пишет
 *  «пропущено: модель не ответила N раза подряд», непригодность воркера —
 *  «supportsTools:false ... как воркер непригодна», а переполнение окна —
 *  «контекст не вмещается / окно N исчерпано». Последнее устойчиво, пока в
 *  llm-providers.json не исправлено окно модели (заявлено больше реального). */
const STABLE =
  /supportsTools:false|как воркер непригодна|пропущено: модель не ответил|раза подряд|контекст не вмещается|окно \d+ исчерпано/i
/** Случайная инфраструктура: стоит перемерять. */
const FLAKY = /5xx|request-timeout|таймаут|timeout|сеть:|ECONNRE|EPIPE|fetch failed|перегруз|no_provider: нет/i

function classify(model) {
  const row = byModel.get(model.id)
  if (!row) return "перемерять" // ещё не трогали
  const tasks = [...Object.values(row.ru || {}), ...Object.values(row.en || {})]
  if (!tasks.length) return "перемерять"
  if (tasks.some((t) => t && t.infra !== true)) return "измерена" // есть реальный результат
  // все задачи infra — смотрим причину
  const notes = tasks.map((t) => String(t?.note || ""))
  if (notes.some((n) => STABLE.test(n))) return "финал-устойчивая"
  if (notes.some((n) => FLAKY.test(n))) return "перемерять"
  return "перемерять" // причина неясна — безопаснее перемерять
}

const buckets = { измерена: [], "финал-устойчивая": [], перемерять: [] }
for (const m of models) buckets[classify(m)].push(m.id)

if (process.argv.includes("--summary")) {
  console.error(`измерено: ${buckets["измерена"].length}`)
  console.error(`финально не измеримы (устойчивая причина): ${buckets["финал-устойчивая"].length}`)
  for (const id of buckets["финал-устойчивая"]) console.error("    " + id)
  console.error(`к перемеру: ${buckets["перемерять"].length}`)
  for (const id of buckets["перемерять"]) console.error("    " + id)
} else {
  const pick = limit > 0 ? buckets["перемерять"].slice(0, limit) : buckets["перемерять"]
  process.stdout.write(pick.map((id) => provider + ":" + id).join(","))
}
