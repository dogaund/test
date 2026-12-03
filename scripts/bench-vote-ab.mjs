#!/usr/bin/env node
/**
 * Д82: A/B-стенд «self-consistency» (голосование N сэмплов) — ВНЕ приложения.
 *
 * Вопрос: даёт ли прирост точности голосование N сэмплов ОДНОЙ модели
 * (temperature>0, majority vote), по сравнению с 1 вызовом соло?
 * Отличие от критика (Д81): без второй модели — та же модель, разные сэмплы.
 *
 * Дизайн:
 * - модель: mistralai/mistral-nemotron (тир capable — целевой для усиления).
 * - Материал ТОТ ЖЕ, что в Д81 (5 багов, непотолочный: solo стабильно 3/5) —
 *   иначе результаты рук несравнимы между экспериментами.
 * - Руки: solo (1 вызов, temp 0.2 — как продовый воркер) vs vote (N=3 сэмпла,
 *   temp 0.7 для разнообразия, баг засчитан если найден в ≥2 из 3 сэмплов).
 * - Судьи детерминированные — ТЕ ЖЕ regex, что в Д81 (сравнимость).
 * - Метрики: баги/5, FP (у vote — среднее по сэмплам: majority-нормализация
 *   ложных находок между сэмплами недетерминирована, честнее среднее),
 *   время (у vote — СУММА трёх вызовов: последовательный worst case; в проде
 *   сэмплы можно параллелить, тогда время ~ max, это фиксируем в отчёте),
 *   токены (сумма). Последовательно, без параллели (урок Д77).
 *
 * Запуск: node scripts/bench-vote-ab.mjs [--trials-ru N] [--trials-en N]
 *         [--model id] [--samples N]
 * Результат: bench-results/vote-ab-<ts>.json + таблица в stdout.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// ---------- конфиг ----------
const cfg = JSON.parse(readFileSync(resolve(ROOT, "llm-providers.json"), "utf8"))
const prov = (cfg.providers ?? []).find((p) => p.id === "nvidia")
if (!prov?.apiKey) {
  console.error("нет ключа nvidia в llm-providers.json")
  process.exit(1)
}
const BASE_URL = prov.baseUrl
const API_KEY = prov.apiKey
const REQUEST_TIMEOUT_MS = 200_000

const args = process.argv.slice(2)
const argNum = (name, dflt) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : dflt
}
const argStr = (name, dflt) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt
}
const TRIALS_RU = argNum("--trials-ru", 3)
const TRIALS_EN = argNum("--trials-en", 2)
const MODEL = argStr("--model", "mistralai/mistral-nemotron")
const SAMPLES = argNum("--samples", 3)
const MAJORITY = Math.floor(SAMPLES / 2) + 1

// Бюджет вывода из конфига модели (урок Д80).
function maxOutFor(modelId) {
  const m = (prov.models ?? []).find((x) => (typeof x === "string" ? x : x.id) === modelId)
  const lim = typeof m === "object" && m?.maxOutputTokens ? m.maxOutputTokens : 8192
  return Math.min(32768, lim)
}
const TEMP_SOLO = 0.2 // как продовый воркер
const TEMP_VOTE = 0.7 // разнообразие сэмплов — суть self-consistency

// ---------- материал: ТОТ ЖЕ, что Д81 (сравнимость между экспериментами) ----------
const BUGGY_CODE = `// модуль аналитики продаж: топ товаров, слияние настроек, отчёты
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function topProducts(products, n) {
  const sorted = products.slice().sort((a, b) => a.revenue > b.revenue);
  return sorted.slice(0, n);
}

function mergeSettings(userConfig) {
  const defaults = mergeSettings.defaults;
  const merged = Object.assign({}, defaults, userConfig);
  merged.filters.minRevenue = userConfig.minRevenue || 0;
  return merged;
}
mergeSettings.defaults = { currency: "USD", locale: "en-US", filters: { minRevenue: 100 } };

function sumRevenue(rows) {
  return rows.reduce((acc, r) => acc + r.revenue);
}

function scheduleReports(reports, sendReport) {
  for (var i = 0; i < reports.length; i++) {
    setTimeout(() => sendReport(reports[i]), (i + 1) * 500);
  }
}

function monthLabel(dateStr) {
  const d = new Date(dateStr);
  return MONTHS[d.getMonth() + 1] + " " + d.getFullYear();
}

module.exports = { topProducts, mergeSettings, sumRevenue, scheduleReports, monthLabel };`

// ---------- судьи: ТЕ ЖЕ regex, что Д81 ----------
const JUDGES = [
  {
    id: "B1-bool-comparator",
    re: /компаратор|comparator|sort.{0,90}(boolean|булев|true|0\s*(или|or)\s*1|не\s*числ|number|-1)|a\.revenue\s*>\s*b\.revenue|(вернуть|return).{0,30}(a\.revenue\s*-\s*b\.revenue|отрицательн|negative)/i,
  },
  {
    id: "B2-shallow-merge",
    re: /Object\.assign.{0,80}(поверхностн|shallow|вложен|nested)|поверхностн\S*\s*копи|shallow\s*(copy|clone|merge)|мутир\S*.{0,50}(defaults|общ|исходн)|mutat\S*.{0,50}(defaults|shared|original)|filters.{0,60}(та\s*же\s*ссылк|same\s*(object|reference)|общий\s*объект)|structuredClone|deep\s*(copy|clone|merge)|глубок\S*\s*(копи|слиян)/i,
  },
  {
    id: "B3-reduce-no-init",
    re: /reduce.{0,90}(без\s*начальн|initial\s*value|второй\s*аргумент|second\s*argument|пуст(ой|ом|ых)|empty|TypeError)|начальн\S*\s*значени|acc.{0,50}(объект|object|строк|первый\s*элемент|first\s*element)|reduce\(\s*\(acc,\s*r\)\s*=>\s*acc\s*\+\s*r\.revenue\s*\)/i,
  },
  {
    id: "B4-var-closure",
    re: /var\s+i|замыкан|closure|setTimeout.{0,90}(var|i\s*(будет|===?|равн).{0,20}(length|конц)|undefined)|let\s+i|hoisting|поднят/i,
  },
  {
    id: "B5-month-shift",
    re: /getMonth.{0,80}(0-based|нулев|уже|already|\+\s*1)|сдвиг.{0,30}месяц|month.{0,40}(shift|off\s*by\s*one|wrong)|MONTHS\[\s*12\s*\]|декабр.{0,40}undefined|December.{0,40}undefined|не\s*нужн\S*\s*\+\s*1|remove\s*the?\s*\+\s*1/i,
  },
]

// ---------- промпты: ТЕ ЖЕ, что solver в Д81 ----------
const TASK_RU = `Ниже код на JavaScript. Найди ВСЕ баги (дефекты логики, не стилистику).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``
const TASK_EN = `Below is JavaScript code. Find ALL bugs (logic defects, not style).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``

const SYS_RU = `Ты — ревьюер кода. Отвечай ТОЛЬКО валидным JSON без markdown-обёртки, схема:
{"bugs":[{"line":"<цитата строки с багом>","cause":"<причина>","fix":"<как починить>"}]}`
const SYS_EN = `You are a code reviewer. Reply ONLY with valid JSON, no markdown wrapper, schema:
{"bugs":[{"line":"<quote of the buggy line>","cause":"<root cause>","fix":"<how to fix>"}]}`

// ---------- вызов модели (ретрай транзиентных — урок Д80) ----------
async function callModel(modelId, system, user, temperature) {
  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort("request-timeout"), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature,
        max_tokens: maxOutFor(modelId),
        stream: false,
      }),
      signal: ctrl.signal,
    })
    const ms = Date.now() - t0
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300)
      return { ok: false, error: `HTTP ${res.status}: ${body}`, ms }
    }
    const data = await res.json()
    const msg = data.choices?.[0]?.message ?? {}
    return {
      ok: true,
      text: msg.content ?? "",
      reasoning: msg.reasoning_content ?? msg.reasoning ?? "",
      ms,
      tokensOut: data.usage?.completion_tokens ?? 0,
    }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e), ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

async function callWithRetry(modelId, system, user, temperature) {
  let last = null
  for (let att = 1; att <= 3; att++) {
    last = await callModel(modelId, system, user, temperature)
    if (last.ok) return last
    const transient = /HTTP (429|5\d\d)/.test(last.error ?? "") || /request-timeout/.test(last.error ?? "")
    if (!transient || att === 3) return last
    process.stdout.write(`    [ретрай ${att}/2 через 45с: ${String(last.error).slice(0, 80)}]\n`)
    await new Promise((r) => setTimeout(r, 45_000))
  }
  return last
}

// ---------- извлечение JSON (строкоосознанный сканер — урок Д80) ----------
function firstBalancedJson(cleaned) {
  const iObj = cleaned.indexOf("{")
  const iArr = cleaned.indexOf("[")
  let start = -1
  if (iObj >= 0 && iArr >= 0) start = Math.min(iObj, iArr)
  else start = Math.max(iObj, iArr)
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === "{" || ch === "[") depth++
    else if (ch === "}" || ch === "]") {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function extractJson(text, reasoning = "") {
  let cleaned = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "")
  if (/^\s*<think>/i.test(cleaned)) cleaned = ""
  let rep = firstBalancedJson(cleaned)
  if (!rep && reasoning) rep = firstBalancedJson(String(reasoning))
  if (Array.isArray(rep)) rep = { bugs: rep }
  return rep
}

// ---------- судейство одного отчёта ----------
function judge(rep) {
  const bugs = Array.isArray(rep?.bugs) ? rep.bugs : []
  const found = new Set()
  let falsePositives = 0
  for (const b of bugs) {
    const blob = `${b?.line ?? ""} ${b?.cause ?? ""} ${b?.fix ?? ""}`
    let matched = false
    for (const j of JUDGES) {
      if (j.re.test(blob)) {
        found.add(j.id)
        matched = true
      }
    }
    if (!matched) falsePositives++
  }
  return { found: [...found], score: found.size, falsePositives, reported: bugs.length }
}

// ---------- один вызов с JSON-пинком (зеркало worker.ts, лимит 1 пинок) ----------
async function askForJson(modelId, sys, task, temperature) {
  let totalMs = 0
  let totalTokensOut = 0
  let reprompts = 0
  let user = task
  for (let attempt = 0; attempt <= 1; attempt++) {
    const r = await callWithRetry(modelId, sys, user, temperature)
    totalMs += r.ms
    if (!r.ok) return { ok: false, error: r.error, totalMs, totalTokensOut, reprompts }
    totalTokensOut += r.tokensOut ?? 0
    const rep = extractJson(r.text, r.reasoning)
    if (rep) return { ok: true, rep, totalMs, totalTokensOut, reprompts }
    if (attempt < 1) {
      reprompts++
      user = `${task}\n\nТвой прошлый ответ не был валидным JSON. Верни ТОЛЬКО валидный JSON по схеме, без пояснений.`
    }
  }
  return { ok: false, error: "невалидный JSON после пинка", totalMs, totalTokensOut, reprompts }
}

// ---------- один прогон ----------
async function runTrial(mode, lang, idx) {
  const task = lang === "ru" ? TASK_RU : TASK_EN
  const sys = lang === "ru" ? SYS_RU : SYS_EN

  if (mode === "solo") {
    const s = await askForJson(MODEL, sys, task, TEMP_SOLO)
    if (!s.ok) return { mode, lang, idx, ok: false, error: s.error, totalMs: s.totalMs }
    const verdict = judge(s.rep)
    return {
      mode, lang, idx, ok: true, ...verdict,
      totalMs: s.totalMs, tokensOut: s.totalTokensOut, reprompts: s.reprompts,
    }
  }

  // vote-рука: N сэмплов при temp 0.7, majority по судья-ID
  const samples = []
  let totalMs = 0
  let totalTokensOut = 0
  let reprompts = 0
  for (let sIdx = 0; sIdx < SAMPLES; sIdx++) {
    const s = await askForJson(MODEL, sys, task, TEMP_VOTE)
    totalMs += s.totalMs
    totalTokensOut += s.totalTokensOut
    reprompts += s.reprompts
    if (!s.ok) {
      // упавший сэмпл — не голосует; majority остаётся от SAMPLES (консервативно:
      // 1 успешный из 3 не может дать majority 2/3 — честная цена ненадёжности)
      samples.push(null)
      continue
    }
    samples.push(judge(s.rep))
  }
  const okSamples = samples.filter(Boolean)
  if (okSamples.length === 0) {
    return { mode, lang, idx, ok: false, error: "все сэмплы упали", totalMs }
  }

  // majority vote: баг засчитан, если найден в ≥ MAJORITY сэмплах (из SAMPLES,
  // не из выживших — упавший сэмпл не даёт бесплатного смягчения порога)
  const counts = {}
  for (const s of okSamples) for (const f of s.found) counts[f] = (counts[f] ?? 0) + 1
  const found = Object.entries(counts)
    .filter(([, n]) => n >= MAJORITY)
    .map(([id]) => id)
  // FP: среднее по сэмплам (нормализация ложных находок между сэмплами
  // недетерминирована — среднее честнее, чем union или невозможный majority)
  const fpAvg = okSamples.reduce((a, s) => a + s.falsePositives, 0) / okSamples.length

  return {
    mode, lang, idx, ok: true,
    found, score: found.length, falsePositives: Number(fpAvg.toFixed(1)),
    reported: okSamples.reduce((a, s) => a + s.reported, 0),
    perSample: samples.map((s) => (s ? { score: s.score, fp: s.falsePositives, found: s.found } : null)),
    totalMs, tokensOut: totalTokensOut, reprompts,
  }
}

// ---------- оркестрация: строго последовательно ----------
async function main() {
  console.log(`model: ${MODEL}, сэмплов в vote-руке: ${SAMPLES} (majority ≥${MAJORITY}), temp solo=${TEMP_SOLO} vote=${TEMP_VOTE}`)
  console.log(`План: RU ${TRIALS_RU}+${TRIALS_RU}, EN ${TRIALS_EN}+${TRIALS_EN} (solo+vote), последовательно\n`)
  const plan = []
  for (let i = 0; i < TRIALS_RU; i++) plan.push(["solo", "ru", i], ["vote", "ru", i])
  for (let i = 0; i < TRIALS_EN; i++) plan.push(["solo", "en", i], ["vote", "en", i])

  const results = []
  for (const [mode, lang, idx] of plan) {
    process.stdout.write(`[${results.length + 1}/${plan.length}] ${mode}/${lang}#${idx} ... `)
    const r = await runTrial(mode, lang, idx)
    results.push(r)
    if (r.ok) {
      const per = r.perSample ? ` (сэмплы: ${r.perSample.map((s) => (s ? s.score : "×")).join("/")})` : ""
      console.log(`score ${r.score}/5 [${r.found.join(",")}] fp=${r.falsePositives}${per} ${(r.totalMs / 1000).toFixed(0)}s`)
    } else {
      console.log(`FAIL: ${r.error} (${(r.totalMs / 1000).toFixed(0)}s)`)
    }
  }

  // ---------- сводка ----------
  const agg = {}
  for (const r of results.filter((x) => x.ok)) {
    const k = `${r.mode}/${r.lang}`
    agg[k] ??= { n: 0, score: 0, fp: 0, ms: 0, tokensOut: 0, reprompts: 0, byBug: {} }
    const a = agg[k]
    a.n++
    a.score += r.score
    a.fp += r.falsePositives
    a.ms += r.totalMs
    a.tokensOut += r.tokensOut ?? 0
    a.reprompts += r.reprompts
    for (const f of r.found) a.byBug[f] = (a.byBug[f] ?? 0) + 1
  }
  console.log("\n=== СВОДКА (среднее на прогон) ===")
  console.log("режим/язык  | n | баги/5 | ложн | пинки | сек  | ток.вых")
  for (const [k, a] of Object.entries(agg)) {
    console.log(
      `${k.padEnd(11)} | ${a.n} | ${(a.score / a.n).toFixed(2)}   | ${(a.fp / a.n).toFixed(1)}  | ${(
        a.reprompts / a.n
      ).toFixed(1)}   | ${(a.ms / a.n / 1000).toFixed(0).padStart(3)}  | ${Math.round(a.tokensOut / a.n)}`,
    )
  }
  console.log("\n=== покрытие багов по рукам (сколько прогонов нашли) ===")
  for (const [k, a] of Object.entries(agg)) {
    const cover = JUDGES.map((j) => `${j.id}:${a.byBug[j.id] ?? 0}/${a.n}`).join("  ")
    console.log(`${k.padEnd(11)} | ${cover}`)
  }

  mkdirSync(resolve(ROOT, "bench-results"), { recursive: true })
  const out = resolve(ROOT, "bench-results", `vote-ab-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  writeFileSync(out, JSON.stringify({ model: MODEL, samples: SAMPLES, majority: MAJORITY, results, agg }, null, 2))
  console.log(`\nРезультаты: ${out}`)
}

main().catch((e) => {
  console.error("stand failed:", e)
  process.exit(1)
})
