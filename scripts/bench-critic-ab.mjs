#!/usr/bin/env node
/**
 * Д81: A/B-стенд «кросс-модельный критик» — ВНЕ приложения.
 *
 * Вопрос: даёт ли прирост точности схема «solver решает → КРИТИК (другая модель)
 * ревьюит и выдаёт финальный отчёт», по сравнению с solver соло?
 * Мотивация из литературы: модели плохо видят СВОИ ошибки (это же похоронило
 * step-профиль в Д80), но чужие видят лучше; у нас критик бесплатен (свои лимиты).
 *
 * Дизайн:
 * - solver: mistralai/mistral-nemotron (тир capable — целевой для усиления).
 * - critic: nvidia/nemotron-3-ultra-550b-a55b (тир reference).
 * - Материал УСЛОЖНЁН против Д80 (там потолок 15/15 у обеих рук): 5 багов
 *   потоньше — B1 boolean-компаратор sort, B2 shallow-copy мутация defaults,
 *   B3 reduce без начального значения, B4 var-замыкание в setTimeout,
 *   B5 getMonth()+1 сдвиг месяца. Если и тут потолок — увидим по solo-руке.
 * - Руки: solo (solver 1 вызов) vs critic (solver → критик получает код +
 *   отчёт solver, обязан проверить каждый пункт, убрать ложные, добавить
 *   пропущенные → финальный JSON той же схемы).
 * - Судьи детерминированные (regex ru+en), как в Д80. Метрики: баги/5, FP,
 *   время, токены. Время critic-руки = сумма обоих вызовов (честная цена).
 * - Последовательно, без параллели (урок Д77).
 *
 * Запуск: node scripts/bench-critic-ab.mjs [--trials-ru N] [--trials-en N]
 *         [--solver id] [--critic id]
 * Результат: bench-results/critic-ab-<ts>.json + таблица в stdout.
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
const SOLVER = argStr("--solver", "mistralai/mistral-nemotron")
const CRITIC = argStr("--critic", "nvidia/nemotron-3-ultra-550b-a55b")

// Бюджет вывода пер-модель из конфига (урок Д80: 550B нужно 32k на reasoning,
// а mistral-nemotron больше 8192 не примет).
function maxOutFor(modelId) {
  const m = (prov.models ?? []).find((x) => (typeof x === "string" ? x : x.id) === modelId)
  const lim = typeof m === "object" && m?.maxOutputTokens ? m.maxOutputTokens : 8192
  return Math.min(32768, lim)
}
const TEMPERATURE = 0.2

// ---------- материал: 5 багов потоньше, чем в Д80 ----------
// B1: sort-компаратор возвращает boolean (a.revenue > b.revenue) — сортировка
//     нестабильно ломается (boolean приводится к 0/1, отрицательных нет).
// B2: Object.assign — ПОВЕРХНОСТНАЯ копия: merged.filters — тот же объект, что
//     defaults.filters; запись мутирует общие defaults между вызовами.
// B3: reduce без начального значения: на пустом массиве TypeError, на непустом
//     acc стартует ОБЪЕКТОМ-строкой, а не числом → NaN/"[object Object]…".
// B4: var i + setTimeout-замыкание: все колбэки видят i === reports.length →
//     reports[i] undefined.
// B5: MONTHS[d.getMonth() + 1]: getMonth() уже 0-based → сдвиг на месяц вперёд,
//     для декабря MONTHS[12] === undefined.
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

// ---------- судьи (regex по причине, ru+en) ----------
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

// ---------- промпты ----------
const TASK_RU = `Ниже код на JavaScript. Найди ВСЕ баги (дефекты логики, не стилистику).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``
const TASK_EN = `Below is JavaScript code. Find ALL bugs (logic defects, not style).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``

const SOLVER_SYS_RU = `Ты — ревьюер кода. Отвечай ТОЛЬКО валидным JSON без markdown-обёртки, схема:
{"bugs":[{"line":"<цитата строки с багом>","cause":"<причина>","fix":"<как починить>"}]}`
const SOLVER_SYS_EN = `You are a code reviewer. Reply ONLY with valid JSON, no markdown wrapper, schema:
{"bugs":[{"line":"<quote of the buggy line>","cause":"<root cause>","fix":"<how to fix>"}]}`

const CRITIC_SYS_RU = `Ты — старший ревьюер. Тебе дан код и черновой отчёт о багах от другого ревьюера.
Твоя работа:
1) ПРОВЕРЬ каждый пункт чернового отчёта по коду: подтверждён — оставь, ложный — УДАЛИ.
2) Найди баги, ПРОПУЩЕННЫЕ в черновике, и добавь их.
Отвечай ТОЛЬКО валидным JSON без markdown-обёртки, той же схемой:
{"bugs":[{"line":"<цитата строки с багом>","cause":"<причина>","fix":"<как починить>"}]}
В bugs — только реальные дефекты логики. Не включай стилистику.`
const CRITIC_SYS_EN = `You are a senior reviewer. You are given code and a draft bug report from another reviewer.
Your job:
1) VERIFY each item of the draft against the code: confirmed — keep it, false — REMOVE it.
2) Find bugs MISSED by the draft and add them.
Reply ONLY with valid JSON, no markdown wrapper, same schema:
{"bugs":[{"line":"<quote of the buggy line>","cause":"<root cause>","fix":"<how to fix>"}]}
Only real logic defects belong in bugs. No style nits.`

// ---------- вызов модели (ретрай транзиентных — урок Д80: NIM 503 worker-limit) ----------
async function callModel(modelId, system, user) {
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
        temperature: TEMPERATURE,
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
      finishReason: data.choices?.[0]?.finish_reason ?? "",
      ms,
      tokensOut: data.usage?.completion_tokens ?? 0,
    }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e), ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

async function callWithRetry(modelId, system, user) {
  let last = null
  for (let att = 1; att <= 3; att++) {
    last = await callModel(modelId, system, user)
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

// ---------- судейство ----------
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
async function askForJson(modelId, sys, task) {
  let totalMs = 0
  let totalTokensOut = 0
  let reprompts = 0
  let user = task
  for (let attempt = 0; attempt <= 1; attempt++) {
    const r = await callWithRetry(modelId, sys, user)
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
  const solverSys = lang === "ru" ? SOLVER_SYS_RU : SOLVER_SYS_EN

  // шаг 1: solver — в ОБЕИХ руках одинаковый
  const s = await askForJson(SOLVER, solverSys, task)
  if (!s.ok) return { mode, lang, idx, ok: false, error: `solver: ${s.error}`, totalMs: s.totalMs }

  if (mode === "solo") {
    const verdict = judge(s.rep)
    return {
      mode, lang, idx, ok: true, ...verdict,
      totalMs: s.totalMs, tokensOut: s.totalTokensOut, reprompts: s.reprompts,
    }
  }

  // шаг 2 (critic-рука): критик проверяет черновик solver
  const criticSys = lang === "ru" ? CRITIC_SYS_RU : CRITIC_SYS_EN
  const draft = JSON.stringify({ bugs: s.rep.bugs ?? [] })
  const criticTask =
    lang === "ru"
      ? `Код:\n\`\`\`js\n${BUGGY_CODE}\n\`\`\`\n\nЧерновой отчёт другого ревьюера:\n${draft}\n\nПроверь черновик, удали ложные пункты, добавь пропущенные баги. Верни финальный JSON.`
      : `Code:\n\`\`\`js\n${BUGGY_CODE}\n\`\`\`\n\nDraft report from another reviewer:\n${draft}\n\nVerify the draft, remove false items, add missed bugs. Return the final JSON.`
  const c = await askForJson(CRITIC, criticSys, criticTask)
  if (!c.ok) {
    return { mode, lang, idx, ok: false, error: `critic: ${c.error}`, totalMs: s.totalMs + c.totalMs }
  }

  const solverVerdict = judge(s.rep)
  const verdict = judge(c.rep)
  return {
    mode, lang, idx, ok: true, ...verdict,
    // дельта критика против черновика — главный показатель эксперимента
    solverScore: solverVerdict.score,
    solverFp: solverVerdict.falsePositives,
    totalMs: s.totalMs + c.totalMs,
    tokensOut: s.totalTokensOut + c.totalTokensOut,
    reprompts: s.reprompts + c.reprompts,
  }
}

// ---------- оркестрация: строго последовательно ----------
async function main() {
  console.log(`solver: ${SOLVER}\ncritic: ${CRITIC}`)
  console.log(`План: RU ${TRIALS_RU}+${TRIALS_RU}, EN ${TRIALS_EN}+${TRIALS_EN} (solo+critic), последовательно\n`)
  const plan = []
  for (let i = 0; i < TRIALS_RU; i++) plan.push(["solo", "ru", i], ["critic", "ru", i])
  for (let i = 0; i < TRIALS_EN; i++) plan.push(["solo", "en", i], ["critic", "en", i])

  const results = []
  for (const [mode, lang, idx] of plan) {
    process.stdout.write(`[${results.length + 1}/${plan.length}] ${mode}/${lang}#${idx} ... `)
    const r = await runTrial(mode, lang, idx)
    results.push(r)
    if (r.ok) {
      const delta = r.solverScore != null ? ` (solver был ${r.solverScore}/5 fp=${r.solverFp})` : ""
      console.log(
        `score ${r.score}/5 [${r.found.join(",")}] fp=${r.falsePositives}${delta} ${(r.totalMs / 1000).toFixed(0)}s`,
      )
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
  const out = resolve(ROOT, "bench-results", `critic-ab-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  writeFileSync(out, JSON.stringify({ solver: SOLVER, critic: CRITIC, buggyCode: BUGGY_CODE, results, agg }, null, 2))
  console.log(`\nРезультаты: ${out}`)
}

main().catch((e) => {
  console.error("stand failed:", e)
  process.exit(1)
})
