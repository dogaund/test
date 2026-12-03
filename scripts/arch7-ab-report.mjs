/**
 * ARCH7 7.7 (ТЗ §8.2 строка "7.7 Живой A/B и решения"): идемпотентное
 * обновление REPORT-ARCH7-AB.md по итогам живого A/B. Трогает ТОЛЬКО
 * колонку «Живой A/B» строк с маркером `X<n> (7.7)` (методики X1–X10, где
 * у X9 — две строки, explore-scout и phase-checkpoint, отбираемые по имени
 * методики в первой колонке) — остальные колонки и форматирование таблиц
 * не меняются. Для X11 и X12 — у них нет готовой строки с колонкой «Живой
 * A/B» в REPORT-ARCH7-AB.md (это видно из самого отчёта: X11/X12 упомянуты
 * только в таблице "Этап 7.6: эксперименты без отдельной методики", у
 * которой нет такой колонки) — результат дописывается отдельным блоком в
 * конце файла, между HTML-метками `<!-- ARCH7-LIVE-AB:X11 -->` /
 * `<!-- /ARCH7-LIVE-AB:X11 -->`; повторный запуск заменяет блок по тем же
 * меткам, а не дублирует его.
 */

/** Строит дописываемый текст в ячейку «Живой A/B»: "X<n> (7.7) → статус (детали)". */
export function formatCellSuffix(id, status, detail) {
  // S14: id уже содержит префикс "X" (например "X4") — как и в маркерной регулярке
  // выше (фикс S13), не добавляем второй "X", иначе в отчёте появляется "XX4".
  return `${id} (7.7) → ${status}${detail ? ` (${detail})` : ""}`
}

/**
 * Обновляет строки главной таблицы методик. `decisions` — массив
 * { id, methodology (строка, конкретная — не массив), status, detail }.
 * Строка таблицы находится по двум условиям: содержит маркер `X<id> (7.7)`
 * (с необязательным уже дописанным `→ ...` от прошлого запуска — заменяется
 * целиком) И, если указано methodology, содержит `` `methodology` `` в
 * первой колонке (иначе могла задеть не ту из двух строк X9).
 */
export function updateMainTable(markdown, decisions) {
  const lines = markdown.split("\n")
  const touched = new Set()
  const next = lines.map(line => {
    if (!line.startsWith("|")) return line
    let out = line
    for (const d of decisions) {
      if (d.methodology && !out.includes("`" + d.methodology + "`")) continue
      // S13: d.id уже содержит префикс "X" (например "X4"), поэтому `X${d.id}` искал
      // несуществующее "XX4" и не находил строки X1–X10 в REPORT-ARCH7-AB.md.
      const marker = new RegExp(`${d.id}(?!\\d)\\s*\\(7\\.7\\)(\\s*→[^|\\n]*)?`)
      if (marker.test(out)) {
        out = out.replace(marker, formatCellSuffix(d.id, d.status, d.detail))
        touched.add(d.methodology ? `${d.id}:${d.methodology}` : d.id)
      }
    }
    return out
  })
  return { markdown: next.join("\n"), touched }
}

/** Заменяет (или добавляет, если нет) блок между HTML-метками тега. Идемпотентно. */
export function upsertBlock(markdown, tag, body) {
  const open = `<!-- ARCH7-LIVE-AB:${tag} -->`
  const close = `<!-- /ARCH7-LIVE-AB:${tag} -->`
  const block = `${open}\n${body}\n${close}`
  const re = new RegExp(`${open}[\\s\\S]*?${close}`)
  if (re.test(markdown)) return markdown.replace(re, block)
  const header = "\n## Живой A/B: результаты без отдельной строки в таблице методик (X11, X12)\n\n" +
    "Эти эксперименты не привязаны к одной методике-переключателю из основной таблицы (см. раздел «Этап 7.6: эксперименты без отдельной методики» выше), поэтому результат живого A/B — отдельным блоком, а не ячейкой таблицы.\n"
  const hasHeader = markdown.includes("## Живой A/B: результаты без отдельной строки")
  return markdown.trimEnd() + "\n" + (hasHeader ? "" : header) + "\n" + block + "\n"
}

/**
 * Полное идемпотентное обновление отчёта: сначала строки главной таблицы
 * (X1–X10), затем блоки X11/X12. decisions — результат decideExperiment()
 * для каждого прогнанного эксперимента, обогащённый `methodology` (строка)
 * и `detail` (короткая человекочитаемая сводка для ячейки/блока).
 */
export function applyDecisionsToReport(markdown, decisions) {
  const tableTargets = decisions.filter(d => !["X11", "X12"].includes(d.id))
  const blockTargets = decisions.filter(d => ["X11", "X12"].includes(d.id))
  let { markdown: updated, touched } = updateMainTable(markdown, tableTargets)
  const untouched = tableTargets.filter(d => !touched.has(d.methodology ? `${d.id}:${d.methodology}` : d.id))
  for (const d of blockTargets) {
    const body = `- Статус: **${d.status}**\n- Деталь: ${d.detail ?? "—"}\n- Обновлено: ${d.updatedAt ?? new Date().toISOString()}`
    updated = upsertBlock(updated, d.id, body)
  }
  return { markdown: updated, untouched }
}
