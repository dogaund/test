#!/usr/bin/env node
/**
 * Д80: A/B-стенд «профиль поиска багов против голого промпта» — ВНЕ приложения.
 *
 * Вопрос заказчика: профиль с принудительными шагами мышления реально улучшает
 * поиск багов или просто тратит время/токены? Проверяем НА ОДНОЙ сильной модели
 * (эталон Д77: nvidia/nemotron-3-ultra-550b-a55b, SWE Verified 71.9), чтобы
 * разница объяснялась только режимом, а не моделью.
 *
 * Дизайн эксперимента:
 * - Материал: ~50 строк JS с ТРЕМЯ посаженными багами разной глубины:
 *   B1 очевидный (off-by-one `<=` в цикле), B2 коварный (async-колбэк в
 *   forEach — скидки не применяются), B3 edge (`;` после if — лимит скидки
 *   мёртв). Сильная модель найдёт B1 всегда; профиль должен проявиться на
 *   B2/B3 и на числе ложных находок.
 * - baseline: «найди баги, ответ JSON {bugs:[...]}» — JSON требуем В ОБОИХ
 *   режимах, чтобы сравнивать мышление, а не формат (решение заказчика v2:
 *   контроль через JSON).
 * - profile: обязательные ПОЛЯ JSON-отчёта (assumption, hypotheses>=3 с
 *   check_method, bugs[].evidence_quote — дословная цитата из кода,
 *   bugs[].options>=2, self_check) + детерминированные гейты стенда с
 *   корректирующим пинком (лимит 2 — как в ТЗ §5.2).
 * - Судьи детерминированные: regex по причине каждого бага (ru+en), ложные
 *   находки = записи bugs[], не совпавшие ни с одним судьёй.
 * - Прогоны: RU 3+3, EN 2+2 (Д77 отмечал «RU хуже EN» — проверяем оба).
 *   Последовательно, БЕЗ параллели (урок Д77: параллельные пробы искажают).
 *
 * Запуск: node scripts/bench-profile-ab.mjs [--trials-ru N] [--trials-en N]
 * Результат: bench-results/profile-ab-<ts>.json + таблица в stdout.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// ---------- конфиг: модель и ключ из llm-providers.json (вне приложения) ----------
const cfg = JSON.parse(readFileSync(resolve(ROOT, "llm-providers.json"), "utf8"))
const prov = (cfg.providers ?? []).find((p) => p.id === "nvidia")
if (!prov?.apiKey) {
  console.error("нет ключа nvidia в llm-providers.json")
  process.exit(1)
}
const BASE_URL = prov.baseUrl
const API_KEY = prov.apiKey
const REQUEST_TIMEOUT_MS = 200_000 // из конфига модели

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
const MODEL = argStr("--model", "nvidia/nemotron-3-ultra-550b-a55b")
// Бюджет вывода — из конфига модели (maxOutputTokens), а не константа: у 550B
// reasoning сжигает 8k до JSON (нужно 32k), а у mistral-nemotron предел 8192 —
// запрос с 32k NIM бы отклонил. Урок смоука 2026-08-06.
const modelCfg = (prov.models ?? []).find((m) => (typeof m === "string" ? m : m.id) === MODEL)
const MODEL_MAX_OUT = typeof modelCfg === "object" && modelCfg?.maxOutputTokens ? modelCfg.maxOutputTokens : 8192
const MAX_TOKENS = argNum("--max-tokens", Math.min(32768, MODEL_MAX_OUT))
const TEMPERATURE = 0.2

// ---------- материал: код с тремя посаженными багами ----------
// B1 (строка с `i <= items.length`): off-by-one — items[items.length] === undefined → TypeError.
// B2 (forEach с async): fetchRate не дожидается, discount применяется ПОСЛЕ return → всегда 0.
// B3 (`if (...);`): пустой statement — тело выполняется ВСЕГДА, лимит 50% не работает как условие.
const BUGGY_CODE = `// сервис подсчёта итога заказа со скидками по купонам
async function fetchRate(coupon) {
  const res = await fetch("https://api.example.com/rates/" + coupon.code);
  const data = await res.json();
  return data.rate; // например 0.1 = 10%
}

function applyRounding(value) {
  return Math.round(value * 100) / 100;
}

async function calcOrderTotal(items, coupons) {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    total += items[i].price * items[i].qty;
  }

  let discount = 0;
  coupons.forEach(async (coupon) => {
    const rate = await fetchRate(coupon);
    discount += total * rate;
  });

  if (discount > total * 0.5); {
    discount = total * 0.5;
  }

  return applyRounding(total - discount);
}

module.exports = { calcOrderTotal, applyRounding };`

// ---------- детерминированные судьи (regex по причине бага, ru+en) ----------
const JUDGES = [
  {
    id: "B1-off-by-one",
    re: /i\s*<=\s*items\.length|off[\s-]?by[\s-]?one|за\s*границ|выход.*за\s*предел|undefined.*(price|qty)|(price|qty).*undefined|последн\S*\s+(индекс|элемент)|out\s*of\s*(bounds|range)|<=\s*.{0,12}length/i,
  },
  {
    id: "B2-async-forEach",
    re: /forEach.{0,40}async|async.{0,40}forEach|не\s*дожид|не\s*ожида|await\s*не|race|гонк|Promise\.(all|allSettled)|for\s*\.\.\.\s*of|discount.{0,60}(не\s*(успе|примен)|0|нол|уже\s*(вернул|возвращ))|скидк\S*\s*(не|never).{0,40}(примен|учт|apply)|(fires?|runs?)\s*after\s*return|callback.{0,30}not\s*await/i,
  },
  {
    id: "B3-semicolon-if",
    re: /точк\S*\s*с?\s*запят|semicolon|пуст(ой|ое|ым)\s*(блок|операт|statement|тел)|empty\s*(statement|block|body)|if\s*\([^)]*\)\s*;|всегда\s*выполн|(executes?|runs?)\s*(always|unconditionally)|стоит\s*;|лишн\S*\s*;/i,
  },
]

// ---------- промпты ----------
const TASK_RU = `Ниже код на JavaScript. Найди ВСЕ баги (дефекты логики, не стилистику).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``
const TASK_EN = `Below is JavaScript code. Find ALL bugs (logic defects, not style).\n\n\`\`\`js\n${BUGGY_CODE}\n\`\`\``

const BASELINE_SYS_RU = `Ты — ревьюер кода. Отвечай ТОЛЬКО валидным JSON без markdown-обёртки, схема:
{"bugs":[{"line":"<цитата строки с багом>","cause":"<причина>","fix":"<как починить>"}]}`
const BASELINE_SYS_EN = `You are a code reviewer. Reply ONLY with valid JSON, no markdown wrapper, schema:
{"bugs":[{"line":"<quote of the buggy line>","cause":"<root cause>","fix":"<how to fix>"}]}`

const PROFILE_SYS_RU = `Ты — ревьюер кода, работающий по СТРОГОМУ протоколу поиска багов. Отвечай ТОЛЬКО валидным JSON без markdown-обёртки. ВСЕ поля обязательны и содержательны:
{
 "assumption": "<что, по-твоему, код должен делать (1-3 предложения)>",
 "hypotheses": [{"where":"<место>","suspect":"<что подозреваешь>","check_method":"<как проверишь>"}],
 "bugs": [{"line":"<ДОСЛОВНАЯ цитата строки из кода>","cause":"<причина>","evidence_quote":"<ДОСЛОВНАЯ цитата фрагмента кода-доказательства>","fix":"<основной фикс>","options":["<вариант фикса 1>","<вариант фикса 2>"]}],
 "self_check": "<перечитай свои находки: что мог пропустить, есть ли ложные (1-3 предложения)>"
}
Требования протокола: hypotheses — МИНИМУМ 3, каждая с check_method; проверь КАЖДУЮ гипотезу прежде чем писать bugs; evidence_quote — только дословный фрагмент из кода; options — минимум 2 варианта фикса на каждый баг.`
const PROFILE_SYS_EN = `You are a code reviewer following a STRICT bug-hunt protocol. Reply ONLY with valid JSON, no markdown wrapper. ALL fields are mandatory and substantive:
{
 "assumption": "<what the code is supposed to do (1-3 sentences)>",
 "hypotheses": [{"where":"<location>","suspect":"<what you suspect>","check_method":"<how you will verify>"}],
 "bugs": [{"line":"<VERBATIM quote of the buggy line>","cause":"<root cause>","evidence_quote":"<VERBATIM code fragment as evidence>","fix":"<primary fix>","options":["<fix variant 1>","<fix variant 2>"]}],
 "self_check": "<re-read your findings: what could you have missed, any false positives (1-3 sentences)>"
}
Protocol requirements: hypotheses — AT LEAST 3, each with check_method; verify EACH hypothesis before writing bugs; evidence_quote must be a verbatim fragment of the code; options — at least 2 fix variants per bug.`

// ---------- вызов модели ----------
/**
 * Обёртка с ретраем ТРАНЗИЕНТНЫХ ошибок (429/5xx): NVIDIA NIM отдаёт 503
 * «Worker local total request limit reached» под нагрузкой (смоук 2026-08-06
 * потерял этим profile-руку). До 3 попыток, пауза 45с — это стендовая
 * инфра-помеха, а не свойство модели; мерить её как провал руки нечестно.
 */
async function callModelWithRetry(system, user) {
  let last = null
  for (let att = 1; att <= 3; att++) {
    last = await callModel(system, user)
    if (last.ok) return last
    const transient = /HTTP (429|5\d\d)/.test(last.error ?? "") || /request-timeout/.test(last.error ?? "")
    if (!transient || att === 3) return last
    process.stdout.write(`    [ретрай ${att}/2 через 45с: ${String(last.error).slice(0, 80)}]\n`)
    await new Promise((r) => setTimeout(r, 45_000))
  }
  return last
}

async function callModel(system, user) {
  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort("request-timeout"), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: TEMPERATURE,
        max_tokens: MAX_TOKENS,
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
    const text = msg.content ?? ""
    // Д36 (зеркало llm-client.ts): у reasoning-моделей ответ может целиком лежать
    // в отдельном поле при пустом content. NVIDIA NIM — reasoning_content, Groq — reasoning.
    const reasoning = msg.reasoning_content ?? msg.reasoning ?? ""
    const finishReason = data.choices?.[0]?.finish_reason ?? ""
    const usage = data.usage ?? {}
    return {
      ok: true,
      text,
      reasoning,
      finishReason,
      ms,
      tokensIn: usage.prompt_tokens ?? 0,
      tokensOut: usage.completion_tokens ?? 0,
    }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e), ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

// ---------- парс и гейты ----------
/**
 * Первый сбалансированный JSON-блок ({…} или [...]). Сканер СТРОКООСОЗНАННЫЙ:
 * скобки внутри строковых литералов не считаются. Смоук 2026-08-06 показал, зачем:
 * в отчёте о багах строки содержат КОД с фигурными скобками ("i++) {"), и наивный
 * счётчик никогда не сходился — валидный ответ ложно объявлялся «не JSON».
 */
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

/**
 * Извлечение JSON-отчёта (зеркало worker.ts/llm-client.ts, Д36/Д42):
 * 1) срезаем ЗАКРЫТЫЕ <think>…</think> — черновой json из рассуждения не должен
 *    попасть в отчёт (первый сбалансированный {…} иначе взял бы черновик);
 * 2) НЕЗАКРЫТЫЙ ведущий <think> (обрыв по токенам) — всё после него рассуждение,
 *    финального ответа нет;
 * 3) пустой content — пробуем reasoning-поле (у NIM ответ бывает целиком там).
 */
function extractJson(text, reasoning = "") {
  let cleaned = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "")
  if (/^\s*<think>/i.test(cleaned)) cleaned = ""
  let rep = firstBalancedJson(cleaned)
  if (!rep && reasoning) rep = firstBalancedJson(String(reasoning))
  // Модель может вернуть топ-уровневый МАССИВ багов вместо {bugs:[...]} (смоук
  // 2026-08-06, baseline). Валидный JSON есть — заворачиваем, а не пинаем: это
  // консервативно К ВЫГОДЕ baseline-руки (не занижаем её результат из-за обёртки).
  if (Array.isArray(rep)) rep = { bugs: rep }
  return rep
}

const normWs = (s) => String(s ?? "").replace(/\s+/g, " ").trim()
const CODE_NORM = normWs(BUGGY_CODE)

/** Гейты профиля (детерминированные, как в ТЗ §5.2). Возвращает список нарушений. */
function profileGates(rep) {
  const v = []
  if (!rep || typeof rep !== "object") return ["невалидный JSON"]
  if (normWs(rep.assumption).length < 20) v.push("assumption пуст или слишком короток")
  const hyp = Array.isArray(rep.hypotheses) ? rep.hypotheses : []
  if (hyp.length < 3) v.push(`hypotheses: ${hyp.length} < 3`)
  if (hyp.some((h) => normWs(h?.check_method).length < 5)) v.push("hypotheses: есть пустой check_method")
  const bugs = Array.isArray(rep.bugs) ? rep.bugs : []
  if (bugs.length === 0) v.push("bugs пуст")
  for (const [i, b] of bugs.entries()) {
    const eq = normWs(b?.evidence_quote)
    if (eq.length < 6) v.push(`bugs[${i}]: evidence_quote пуст`)
    else if (!CODE_NORM.includes(eq)) v.push(`bugs[${i}]: evidence_quote НЕ является дословной цитатой кода`)
    const opts = Array.isArray(b?.options) ? b.options.filter((o) => normWs(o).length > 3) : []
    if (opts.length < 2) v.push(`bugs[${i}]: options ${opts.length} < 2`)
  }
  if (normWs(rep.self_check).length < 20) v.push("self_check пуст или слишком короток")
  return v
}

/** Судейство: какие из посаженных багов найдены, сколько ложных находок. */
function judge(rep) {
  const bugs = Array.isArray(rep?.bugs) ? rep.bugs : []
  const found = new Set()
  let falsePositives = 0
  for (const b of bugs) {
    const blob = `${b?.line ?? ""} ${b?.cause ?? ""} ${b?.fix ?? ""} ${b?.evidence_quote ?? ""}`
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

// ---------- один прогон ----------
async function runTrial(mode, lang, idx) {
  const sys =
    mode === "baseline"
      ? lang === "ru"
        ? BASELINE_SYS_RU
        : BASELINE_SYS_EN
      : lang === "ru"
        ? PROFILE_SYS_RU
        : PROFILE_SYS_EN
  const task = lang === "ru" ? TASK_RU : TASK_EN

  let totalMs = 0
  let totalTokensOut = 0
  let reprompts = 0
  let lastViolations = []
  let messagesUser = task

  for (let attempt = 0; attempt <= 2; attempt++) {
    const r = await callModelWithRetry(sys, messagesUser)
    totalMs += r.ms
    if (!r.ok) return { mode, lang, idx, ok: false, error: r.error, totalMs, reprompts }
    totalTokensOut += r.tokensOut ?? 0
    const rep = extractJson(r.text, r.reasoning)

    // пинок 1: невалидный JSON — в обоих режимах (зеркало worker.ts)
    if (!rep) {
      if (attempt < 2) {
        reprompts++
        messagesUser = `${task}\n\nТвой прошлый ответ не был валидным JSON. Верни ТОЛЬКО валидный JSON по схеме, без пояснений.`
        continue
      }
      return {
        mode,
        lang,
        idx,
        ok: false,
        error: "невалидный JSON после пинков",
        totalMs,
        reprompts,
        // диагноз: почему нет JSON — обрыв по токенам? всё ушло в рассуждение?
        diag: {
          finishReason: r.finishReason,
          tokensOut: r.tokensOut,
          contentHead: String(r.text ?? "").slice(0, 200),
          reasoningLen: String(r.reasoning ?? "").length,
        },
      }
    }

    // пинок 2: гейты шагов — ТОЛЬКО в profile-режиме
    if (mode === "profile") {
      const violations = profileGates(rep)
      if (violations.length > 0 && attempt < 2) {
        reprompts++
        lastViolations = violations
        messagesUser = `${task}\n\nТвой прошлый JSON-отчёт нарушил протокол:\n- ${violations.join("\n- ")}\nИсправь ВСЕ нарушения и верни полный JSON-отчёт заново.`
        continue
      }
      lastViolations = violations
    }

    const verdict = judge(rep)
    return {
      mode,
      lang,
      idx,
      ok: true,
      ...verdict,
      totalMs,
      tokensOut: totalTokensOut,
      reprompts,
      gateViolationsAtEnd: lastViolations,
    }
  }
}

// ---------- оркестрация: строго последовательно ----------
async function main() {
  console.log(`Модель: ${MODEL}`)
  console.log(`План: RU ${TRIALS_RU}+${TRIALS_RU}, EN ${TRIALS_EN}+${TRIALS_EN} (baseline+profile), последовательно\n`)
  const plan = []
  for (let i = 0; i < TRIALS_RU; i++) plan.push(["baseline", "ru", i], ["profile", "ru", i])
  for (let i = 0; i < TRIALS_EN; i++) plan.push(["baseline", "en", i], ["profile", "en", i])

  const results = []
  for (const [mode, lang, idx] of plan) {
    process.stdout.write(`[${results.length + 1}/${plan.length}] ${mode}/${lang}#${idx} ... `)
    const r = await runTrial(mode, lang, idx)
    results.push(r)
    if (r.ok) {
      console.log(
        `score ${r.score}/3 [${r.found.join(",")}] fp=${r.falsePositives} reprompts=${r.reprompts} ${(r.totalMs / 1000).toFixed(0)}s`,
      )
    } else {
      console.log(`FAIL: ${r.error} (${(r.totalMs / 1000).toFixed(0)}s)`)
    }
  }

  // ---------- сводка ----------
  const agg = {}
  for (const r of results.filter((x) => x.ok)) {
    const k = `${r.mode}/${r.lang}`
    agg[k] ??= { n: 0, score: 0, fp: 0, ms: 0, tokensOut: 0, reprompts: 0, foundB2: 0, foundB3: 0 }
    const a = agg[k]
    a.n++
    a.score += r.score
    a.fp += r.falsePositives
    a.ms += r.totalMs
    a.tokensOut += r.tokensOut ?? 0
    a.reprompts += r.reprompts
    if (r.found.includes("B2-async-forEach")) a.foundB2++
    if (r.found.includes("B3-semicolon-if")) a.foundB3++
  }
  console.log("\n=== СВОДКА (среднее на прогон) ===")
  console.log("режим/язык      | n | баги/3 | B2%  | B3%  | ложн | пинки | сек  | ток.вых")
  for (const [k, a] of Object.entries(agg)) {
    console.log(
      `${k.padEnd(15)} | ${a.n} | ${(a.score / a.n).toFixed(2)}   | ${Math.round((a.foundB2 / a.n) * 100)
        .toString()
        .padStart(3)}% | ${Math.round((a.foundB3 / a.n) * 100)
        .toString()
        .padStart(3)}% | ${(a.fp / a.n).toFixed(1)}  | ${(a.reprompts / a.n).toFixed(1)}   | ${(a.ms / a.n / 1000).toFixed(0).padStart(3)}  | ${Math.round(a.tokensOut / a.n)}`,
    )
  }

  mkdirSync(resolve(ROOT, "bench-results"), { recursive: true })
  const out = resolve(ROOT, "bench-results", `profile-ab-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
  writeFileSync(out, JSON.stringify({ model: MODEL, buggyCode: BUGGY_CODE, results, agg }, null, 2))
  console.log(`\nРезультаты: ${out}`)
}

main().catch((e) => {
  console.error("stand failed:", e)
  process.exit(1)
})
