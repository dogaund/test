#!/usr/bin/env node
/**
 * Д83: A/B-стенд «Tree of Thoughts» (ToT) — ВНЕ приложения.
 *
 * Вопрос: даёт ли прирост точности ToT-схема (ветвление рассуждений +
 * самооценка веток) у ОДНОЙ модели, по сравнению с 1 вызовом соло?
 * Контекст: части 1-5 (STATUS.md) уже показали — step-профили 0%, vote 0%
 * (ошибки систематические), критик +44% (но лишь протечка ума 550B),
 * 550B соло 5/5. ToT — последняя непроверенная техника из обсуждения.
 *
 * Дизайн (propose → expand → evaluate, 5 вызовов):
 * - модель: mistralai/mistral-nemotron (тир capable — целевой для усиления).
 * - Материал ТОТ ЖЕ, что Д81/Д82 (5 багов, непотолочный: solo стабильно 3/5).
 * - ЧЕСТНОСТЬ: ветки порождает САМА модель (фаза propose). Если бы категории
 *   веток задавали мы («проверь мутации объектов», «проверь замыкания») —
 *   это была бы утечка подсказки, и мерился бы наш промпт, а не ToT.
 * - Фазы ToT-руки:
 *   1. propose (T=0.7): модель называет K=3 РАЗНЫХ угла исследования кода.
 *   2. expand (T=0.7, K вызовов): по вызову на угол — глубокое расследование
 *      ТОЛЬКО этого угла, кандидаты-находки.
 *   3. evaluate (T=0.2): модель получает ВСЕ кандидаты без атрибуции веток
 *      и код; выносит вердикт по каждому: confirmed | rejected. Итог =
 *      confirmed. Это внутридревесная обрезка — сердце ToT.
 * - Судьи детерминированные — ТЕ ЖЕ regex, что Д81/Д82 (сравнимость).
 * - Метрики: баги/5, FP итогового отчёта, время (сумма фаз: worst case
 *   последовательного исполнения; expand можно параллелить — фиксируем),
 *   токены (сумма). Последовательно, без параллели (урок Д77).
 *
 * Запуск: node scripts/bench-tot-ab.mjs [--trials-ru N] [--trials-en N]
 *         [--model id] [--branches K]
 * Результат: bench-results/tot-ab-<ts>.json + таблица в stdout.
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
const BRANCHES = argNum("--branches", 3)

// Бюджет вывода из конфига модели (урок Д80).
function maxOutFor(modelId) {
  const m = (prov.models ?? []).find((x) => (typeof x === "string" ? x : x.id) === modelId)
  const lim = typeof m === "object" && m?.maxOutputTokens ? m.maxOutputTokens : 8192
  return Math.min(32768, lim)
}
const TEMP_SOLO = 0.2 // как продовый воркер
const TEMP_EXPLORE = 0.7 // propose/expand — разнообразие веток, суть ToT
const TEMP_EVAL = 0.2 // evaluate — детерминированность вердикта

// ---------- материал: ТОТ ЖЕ, что Д81/Д82 (сравнимость) ----------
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

// ---------- судьи: ТЕ ЖЕ regex, что Д81/Д82 ----------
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

const SYS_RU = `Ты — ревьюер кода. Отвечай ТОЛЬКО валидным JSON без markdown-обёртки, схема:
{"bugs":[{"line":"<цитата строки с багом>","cause":"<причина>","fix":"<как починить>"}]}`
const SYS_EN = `You are a code reviewer. Reply ONLY with valid JSON, no markdown wrapper, schema:
{"bugs":[{"line":"<quote of the buggy line>","cause":"<root cause>","fix":"<how to fix>"}]}`

// Фаза 1: propose — модель сама называет углы исследования (без наших подсказок!)
const PROPOSE_SYS_RU = `Ты — ведущий ревьюер, планирующий глубокое ревью кода. Отвечай ТОЛЬКО валидным JSON, схема:
{"angles":["<угол 1>","<угол 2>",...]}`
const PROPOSE_RU = (
  k,
) => `Ниже код на JavaScript. НЕ ищи баги сейчас. Назови ${k} МАКСИМАЛЬНО РАЗНЫХ угла глубокого расследования этого кода (какие аспекты кода исследовать на дефекты). Углы не должны пересекаться.\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``
const PROPOSE_SYS_EN = `You are a lead reviewer planning a deep code review. Reply ONLY with valid JSON, schema:
{"angles":["<angle 1>","<angle 2>",...]}`
const PROPOSE_EN = (
  k,
) => `Below is JavaScript code. Do NOT hunt bugs yet. Name ${k} MAXIMALLY DIFFERENT angles for a deep investigation of this code (which aspects to examine for defects). Angles must not overlap.\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``

// Фаза 2: expand — глубокое расследование одного угла
const EXPAND_RU = (angle) =>
  `Ниже код на JavaScript. Проведи ГЛУБОКОЕ расследование ТОЛЬКО под этим углом: «${angle}». Перечисли все дефекты логики, которые видны под этим углом. Если под этим углом дефектов нет — верни пустой список bugs.\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``
const EXPAND_EN = (angle) =>
  `Below is JavaScript code. Perform a DEEP investigation ONLY from this angle: "${angle}". List all logic defects visible from this angle. If none — return an empty bugs list.\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``

// Фаза 3: evaluate — самооценка кандидатов (обрезка дерева)
const EVAL_SYS_RU = `Ты — строгий арбитр кода. Отвечай ТОЛЬКО валидным JSON, схема:
{"verdicts":[{"index":<номер кандидата>,"verdict":"confirmed"|"rejected","reason":"<почему>"}]}`
const EVAL_RU = (candidatesJson) =>
  `Ниже код на JavaScript и список КАНДИДАТОВ в баги, собранных разными ревьюерами. Для КАЖДОГО кандидата вынеси вердикт: confirmed (реальный дефект логики в ЭТОМ коде) или rejected (не дефект, стилистика, дубликат уже подтверждённого или выдумка).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\`\n\nКандидаты:\n${candidatesJson}`
const EVAL_SYS_EN = `You are a strict code arbiter. Reply ONLY with valid JSON, schema:
{"verdicts":[{"index":<candidate number>,"verdict":"confirmed"|"rejected","reason":"<why>"}]}`
const EVAL_EN = (candidatesJson) =>
  `Below is JavaScript code and a list of bug CANDIDATES collected by different reviewers. For EACH candidate, give a verdict: confirmed (a real logic defect in THIS code) or rejected (not a defect, style-only, a duplicate of an already confirmed one, or fabricated).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\`\n\nCandidates:\n${candidatesJson}`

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
  return rep
}

// ---------- судейство одного отчёта ----------
function judge(bugs) {
  const list = Array.isArray(bugs) ? bugs : []
  const found = new Set()
  let falsePositives = 0
  for (const b of list) {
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
  return { found: [...found], score: found.size, falsePositives, reported: list.length }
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

// нормализация: {"bugs":[...]} или голый массив
function bugsOf(rep) {
  if (Array.isArray(rep)) return rep
  return Array.isArray(rep?.bugs) ? rep.bugs : []
}

// ---------- один прогон ----------
async function runTrial(mode, lang, idx) {
  const task = lang === "ru" ? TASK_RU : TASK_EN
  const sys = lang === "ru" ? SYS_RU : SYS_EN

  if (mode === "solo") {
    const s = await askForJson(MODEL, sys, task, TEMP_SOLO)
    if (!s.ok) return { mode, lang, idx, ok: false, error: s.error, totalMs: s.totalMs }
    const verdict = judge(bugsOf(s.rep))
    return {
      mode, lang, idx, ok: true, ...verdict,
      totalMs: s.totalMs, tokensOut: s.totalTokensOut, reprompts: s.reprompts,
    }
  }

  // ===== ToT-рука: propose → expand → evaluate =====
  let totalMs = 0
  let totalTokensOut = 0
  let reprompts = 0

  // Фаза 1: propose — модель сама называет углы
  const pSys = lang === "ru" ? PROPOSE_SYS_RU : PROPOSE_SYS_EN
  const pTask = lang === "ru" ? PROPOSE_RU(BRANCHES) : PROPOSE_EN(BRANCHES)
  const p = await askForJson(MODEL, pSys, pTask, TEMP_EXPLORE)
  totalMs += p.totalMs
  totalTokensOut += p.totalTokensOut
  reprompts += p.reprompts
  if (!p.ok) return { mode, lang, idx, ok: false, error: `propose: ${p.error}`, totalMs }
  const rawAngles = Array.isArray(p.rep?.angles) ? p.rep.angles : Array.isArray(p.rep) ? p.rep : []
  const angles = rawAngles.map((a) => String(a)).filter(Boolean).slice(0, BRANCHES)
  if (angles.length === 0) return { mode, lang, idx, ok: false, error: "propose: пустые углы", totalMs }

  // Фаза 2: expand — по вызову на угол
  const candidates = []
  const branchScores = []
  for (const angle of angles) {
    const eTask = lang === "ru" ? EXPAND_RU(angle) : EXPAND_EN(angle)
    const e = await askForJson(MODEL, sys, eTask, TEMP_EXPLORE)
    totalMs += e.totalMs
    totalTokensOut += e.totalTokensOut
    reprompts += e.reprompts
    if (!e.ok) {
      branchScores.push(null) // упавшая ветка — кандидатов не даёт
      continue
    }
    const bugs = bugsOf(e.rep)
    branchScores.push(judge(bugs).score)
    for (const b of bugs) candidates.push(b)
  }
  if (candidates.length === 0) {
    return { mode, lang, idx, ok: false, error: "expand: ни одного кандидата", totalMs, angles }
  }

  // Фаза 3: evaluate — обрезка кандидатов (без атрибуции веток)
  const candJson = JSON.stringify(
    candidates.map((c, i) => ({ index: i, line: c?.line ?? "", cause: c?.cause ?? "", fix: c?.fix ?? "" })),
    null,
    1,
  )
  const vSys = lang === "ru" ? EVAL_SYS_RU : EVAL_SYS_EN
  const vTask = lang === "ru" ? EVAL_RU(candJson) : EVAL_EN(candJson)
  const v = await askForJson(MODEL, vSys, vTask, TEMP_EVAL)
  totalMs += v.totalMs
  totalTokensOut += v.totalTokensOut
  reprompts += v.reprompts

  let finalBugs
  let evalFailed = false
  if (v.ok && Array.isArray(v.rep?.verdicts)) {
    const confirmedIdx = new Set(
      v.rep.verdicts.filter((x) => x?.verdict === "confirmed").map((x) => Number(x?.index)),
    )
    finalBugs = candidates.filter((_, i) => confirmedIdx.has(i))
  } else {
    // evaluate упал — консервативно берём все кандидаты (дерево без обрезки);
    // это К ВЫГОДЕ ToT по score (но честно портит FP) — фиксируем флагом
    finalBugs = candidates
    evalFailed = true
  }

  const verdict = judge(finalBugs)
  return {
    mode, lang, idx, ok: true, ...verdict,
    angles, branchScores, candidates: candidates.length, evalFailed,
    totalMs, tokensOut: totalTokensOut, reprompts,
  }
}

// ---------- оркестрация: строго последовательно ----------
async function main() {
  console.log(`model: ${MODEL}, веток: ${BRANCHES}, temp solo=${TEMP_SOLO} explore=${TEMP_EXPLORE} eval=${TEMP_EVAL}`)
  console.log(`План: RU ${TRIALS_RU}+${TRIALS_RU}, EN ${TRIALS_EN}+${TRIALS_EN} (solo+tot), последовательно\n`)
  const plan = []
  for (let i = 0; i < TRIALS_RU; i++) plan.push(["solo", "ru", i], ["tot", "ru", i])
  for (let i = 0; i < TRIALS_EN; i++) plan.push(["solo", "en", i], ["tot", "en", i])

  const results = []
  for (const [mode, lang, idx] of plan) {
    process.stdout.write(`[${results.length + 1}/${plan.length}] ${mode}/${lang}#${idx} ... `)
    const r = await runTrial(mode, lang, idx)
    results.push(r)
    if (r.ok) {
      const extra = r.branchScores
        ? ` (ветки: ${r.branchScores.map((s) => (s == null ? "×" : s)).join("/")}, канд: ${r.candidates}${r.evalFailed ? ", eval-FAIL" : ""})`
        : ""
      console.log(`score ${r.score}/5 [${r.found.join(",")}] fp=${r.falsePositives}${extra} ${(r.totalMs / 1000).toFixed(0)}s`)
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
  const out = resolve(ROOT, "bench-results", `tot-ab-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  writeFileSync(out, JSON.stringify({ model: MODEL, branches: BRANCHES, results, agg }, null, 2))
  console.log(`\nРезультаты: ${out}`)
}

main().catch((e) => {
  console.error("stand failed:", e)
  process.exit(1)
})
