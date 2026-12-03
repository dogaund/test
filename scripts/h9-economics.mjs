/**
 * ТЗ(13) H9: экономика методов сжатия контекста — финальный расчёт.
 * Вход: reports/h9-methods.json (4 метода × 10 ходов).
 * Выход: reports/h9-economics.json + человекочитаемая сводка в stdout.
 *
 * ТЗ-3 (C2, дефект D-10): разделение метрик сохранности, чтобы отчёты не
 * путали «архив цел» с «агент сам вспомнил»:
 *   - visibleWithoutRecall — факт виден прямо в сжатом контексте (без инструментов);
 *   - archiveIntegrity     — оригинал цел в архиве при прямом чтении скриптом
 *                            (НЕ означает, что модель сама его достанет);
 *   - agentSelfRecalled    — агент сам вызвал context__recall в цикле с
 *                            инструментами и дал верный ответ (живой стенд
 *                            recall-e2e-1, bench/recall-e2e.mjs).
 *
 * Методика:
 *  - mainInput  = Σ tokensAfter по 10 ходам (реальный вход основной модели);
 *  - summIn/Out = стоимость сводок (вход/выход суммаризатора, summaryUsage);
 *  - total      = mainInput + summIn + summOut;
 *  - baseline   = вход без сжатия: Σ 11115×r, r=1..10 (линейный рост
 *                 контекста, подтверждается tokensBefore неуплотнённых ходов).
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const d = JSON.parse(readFileSync('reports/h9-methods.json', 'utf8'))
const STEP = d.config?.tokensPerStep ?? 11115
const ROUNDS = 10
const baselineNoComp = STEP * (ROUNDS * (ROUNDS + 1) / 2) // 11115×55
const baselineTop = d.baseline?.totalTokens ?? d.baseline ?? null

const rows = []
// ТЗ-3 (C2): результат живого стенда recall-e2e-1 (агент сам вызвал
// context__recall) — отдельно от сохранности архива.
let agentSelfRecalled = null
try {
  if (existsSync('reports/c6-recall-e2e.json')) {
    const e2e = JSON.parse(readFileSync('reports/c6-recall-e2e.json', 'utf8'))
    agentSelfRecalled = e2e.agentSelfRecalled === true
  }
} catch { /* стенд ещё не прогонялся */ }
for (const m of d.methods) {
  const rs = m.rows ?? []
  const mainInput = rs.reduce((s, r) => s + (r.tokensAfter ?? 0), 0)
  const su = m.summaryUsage ?? {}
  const summIn = su.inputTokens ?? 0
  const summOut = su.outputTokens ?? 0
  const noLlm = summIn + summOut === 0 && m.method === 'phase1'
  const total = mainInput + summIn + summOut
  const checks = rs.flatMap(r => (r.check ? [r.check] : []))
  // ТЗ-3 (C2): честная разметка — «видно сразу» ≠ «восстановлено моделью».
  const visibleWithoutRecall = checks.filter(c => c.correct).length
  const archiveIntegrity = checks.filter(c => !c.correct && c.recallRecovered).length
  const lost = checks.length - visibleWithoutRecall - archiveIntegrity
  const maxCtx = Math.max(...rs.map(r => r.tokensAfter ?? 0))
  rows.push({
    method: m.method,
    summarizer: m.summarizer,
    noLlm,
    mainInput, summIn, summOut, total,
    savingVsNoComp: +(100 * (1 - total / baselineNoComp)).toFixed(1),
    savingVsBaselineTop: baselineTop ? +(100 * (1 - total / baselineTop)).toFixed(1) : null,
    checks: checks.length,
    visibleWithoutRecall,
    archiveIntegrity,
    // Самостоятельный вызов context__recall моделью измеряется ОТДЕЛЬНЫМ
    // стендом (recall-e2e-1); здесь — итог стенда для текущего метода, если задан.
    agentSelfRecalled: m.agentSelfRecalled ?? agentSelfRecalled,
    lost,
    infoLossPct: checks.length ? +(100 * lost / checks.length).toFixed(1) : 0,
    maxContextAfter: maxCtx,
    finalTokens: m.finalTokens ?? rs[rs.length - 1]?.tokensAfter ?? null,
    compactedCount: rs.filter(r => r.compacted).length,
  })
}

const out = {
  generatedAt: new Date().toISOString(),
  baselineNoCompression: baselineNoComp,
  baselineStep: STEP,
  baselineFromConfig: baselineTop,
  note: 'total = вход основной модели за 10 ходов + токены сводок суммаризатора; visibleWithoutRecall ≠ archiveIntegrity ≠ agentSelfRecalled (ТЗ-3 C2)',
  metricsLegend: {
    visibleWithoutRecall: 'факт виден прямо в сжатом контексте без вызова инструментов',
    archiveIntegrity: 'оригинал сохранён в архиве (прямое чтение скриптом; НЕ самостоятельный вызов модели)',
    agentSelfRecalled: 'агент сам вызвал context__recall в цикле с инструментами и дал верный ответ (стенд recall-e2e-1)',
  },
  methods: rows,
}
writeFileSync('reports/h9-economics.json', JSON.stringify(out, null, 2))

const fmt = n => n.toLocaleString('ru-RU')
console.log(`Базовая линия без сжатия: Σ входа за 10 ходов = ${fmt(baselineNoComp)} ток. (шаг ${fmt(STEP)} × 55); финальный контекст без сжатия = ${fmt(baselineTop?.tokens ?? 0)} ток.`)
console.log('')
for (const r of rows) {
  const noLlm = r.noLlm
  console.log(`${r.method.padEnd(8)} вход=${fmt(r.mainInput).padStart(7)}  сводки=${fmt(r.summIn + r.summOut).padStart(6)} (in ${fmt(r.summIn)}/out ${fmt(r.summOut)})${noLlm ? ' [без LLM]' : ''}  итого=${fmt(r.total).padStart(7)}  экономия=${r.savingVsNoComp}%`)
  console.log(`           информация: проверок ${r.checks}, видно сразу ${r.visibleWithoutRecall}, архив цел ${r.archiveIntegrity} (прямое чтение скриптом), ПОТЕРЯНО ${r.lost} (${r.infoLossPct}%)  пик контекста=${fmt(r.maxContextAfter)}  уплотнений=${r.compactedCount}`)
}
console.log(`Самостоятельный вызов context__recall моделью (стенд recall-e2e-1): ${agentSelfRecalled === null ? 'НЕ ИЗМЕРЕН (запустите node bench/recall-e2e.mjs)' : agentSelfRecalled ? 'подтверждён' : 'НЕ подтверждён'}`)
// рейтинг: сначала без потери информации, потом по total
const rank = rows.slice().sort((a, b) => (a.lost - b.lost) || (a.total - b.total))
console.log('')
console.log('Рейтинг (без потерь → дешевле):')
rank.forEach((r, i) => console.log(`  ${i + 1}. ${r.method}: потеряно ${r.lost}/${r.checks}, итого ${fmt(r.total)} ток., экономия ${r.savingVsNoComp}%`))
