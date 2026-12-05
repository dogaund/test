/**
 * X17 «drex-context-controller» (живой A/B, рука B): контекст до старта агента
 * собирает внешний контроллер на Drex (Nace systemone, вероятностные да/нет
 * вопросы «noul»), пакет уходит агенту в ПЕРВОМ сообщении пользователя — после
 * стабильного префикса (system/tools), так что кэш промпта не ломается; дальше
 * агент работает как обычно и добирает файлы сам (только дописыванием в конец).
 *
 * Каталог НЕ строится заново — это кодовый индекс хаба (read-only маршрут
 * POST /api/agent/projects/:id/context-catalog → lib/mcp-hub/code-index/context-catalog-op.ts):
 *   1. candidates: top-N файлов (repo-rank PageRank по импортам + фокус по путям
 *      и символам задачи из query-view.search), описание файла = outline индекса;
 *      один Drex-вызов: по noul-вопросу на файл «нужен ли файл для задачи?»;
 *      отбор по рангу (вероятности сжимаются при 50+ вопросах): N < 20 — все
 *      с p ≥ 0.2, иначе top-K, K ≈ 25 % кандидатов (3…30);
 *   2. neighbors: соседи выбранных по рёбрам импорта/ссылок — второй Drex-вызов
 *      только по ним («есть ли здесь недостающее?»), добор p ≥ 0.5, не больше 5;
 *   3. пакет (срезы символов, ≤ 2K токенов, excerpt индекса) → sufficiency
 *      «хватит ли этого пакета?» — третий вызов, по тексту пакета;
 *   4. маршрут: packet | hint (только ранжированный список путей: задачи
 *      cmd/stress — без 3-го вызова, или sufficiency < 0.5) | none (Drex/индекс
 *      недоступны → drexFallback).
 *
 * Ключ — только из окружения (HUB_KEY_NACE_1); в метрики, логи и ошибки не
 * попадает (sanitize). Стоимость Drex учитывается отдельно от токенов LLM.
 */
const DREX_URL_DEFAULT = "https://console.nace.ai/v1/systemone"
export const DREX_MODEL = "drex-max-v1.2"
export const PACKET_TOKEN_LIMIT = 2000
export const CANDIDATE_LIMIT = 70
const HINT_GROUPS = new Set(["cmd", "stress"])

/** Порт estimateTextTokens хаба (lib/mcp-hub/agent/token-estimate.ts), как в hub-agent.mjs. */
export function estimateTextTokens(text) {
  if (!text) return 0
  let total = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) { total += (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) ? 0.19 : 0.7; continue }
    if (code >= 0xd800 && code <= 0xdbff) { total += 4.5; continue }
    if (code >= 0xdc00 && code <= 0xdfff) continue
    if (code <= 0x052f) { total += 0.4; continue }
    if (code >= 0x0530 && code <= 0x1fff) { total += (code >= 0x0e00 && code <= 0x0fff) ? 1 : 0.4; continue }
    if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xff00 && code <= 0xffef)) { total += 1; continue }
    total += 2
  }
  return Math.ceil(total)
}

/** Убирает значение ключа (и Bearer-строки) из любого текста. */
export function sanitize(text, key) {
  let s = String(text ?? "")
  if (key && key.length >= 4) s = s.split(key).join("***")
  return s.replace(/Bearer\s+[^\s"']+/gi, "Bearer ***").slice(0, 300)
}

const num = v => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null)

/** Вероятность «да» из одного ответа noul — устойчиво к вариантам формы. */
export function probabilityOf(answer) {
  if (answer == null) return null
  const direct = num(answer)
  if (direct !== null) return direct
  if (typeof answer !== "object") {
    if (/^(yes|true|да)$/i.test(String(answer))) return 1
    if (/^(no|false|нет)$/i.test(String(answer))) return 0
    return null
  }
  for (const k of ["noul", "probability", "p", "yes", "prob", "score", "value"]) {
    const v = num(answer[k])
    if (v !== null) return v
  }
  if (typeof answer.answer === "string") {
    const c = num(answer.confidence)
    if (/^(yes|true)$/i.test(answer.answer)) return c ?? 1
    if (/^(no|false)$/i.test(answer.answer)) return c !== null ? 1 - c : 0
  }
  return null
}

/**
 * Разбор ответа Drex. Живой формат (2026-12-05):
 * {"model","answers":{"<id>":{"type":"noul","noul":0.998,"confidence":0.998}},
 *  "usage":{"input_tokens","output_tokens"},"evaluation_time_ms","request_id"} — стоимости нет.
 * Запасные формы: answers/results/questions/data как объект или массив {id,...}.
 */
export function parseDrexResponse(json) {
  const probs = new Map()
  const root = json && typeof json === "object" ? json : {}
  const container = root.answers ?? root.results ?? root.questions ?? root.data?.answers ?? root.data ?? null
  if (Array.isArray(container)) {
    for (const item of container) {
      const id = item?.id ?? item?.question_id ?? item?.key
      const p = probabilityOf(item)
      if (id != null && p !== null) probs.set(String(id), Math.min(1, Math.max(0, p)))
    }
  } else if (container && typeof container === "object") {
    for (const [id, item] of Object.entries(container)) {
      const p = probabilityOf(item)
      if (p !== null) probs.set(id, Math.min(1, Math.max(0, p)))
    }
  }
  const usage = root.usage ?? {}
  const costUsd = num(root.cost_usd) ?? num(root.costUsd) ?? num(root.cost) ?? num(usage.cost_usd) ?? num(usage.cost) ?? num(root.billing?.cost_usd) ?? null
  return {
    probs,
    inputTokens: num(usage.input_tokens) ?? num(usage.prompt_tokens) ?? null,
    outputTokens: num(usage.output_tokens) ?? num(usage.completion_tokens) ?? null,
    costUsd,
    evaluationMs: num(root.evaluation_time_ms),
    requestId: typeof root.request_id === "string" ? root.request_id : null,
  }
}

/**
 * @typedef {(url: string, init: any) => Promise<any>} FetchLike
 * @typedef {(op: string, body?: Record<string, unknown>) => Promise<any>} HubCatalog
 */
/**
 * Один вызов Drex с таймаутом и ретраями (429/5xx/сеть; Retry-After до 15 с).
 * @param {{ state: string, questions: Record<string, { type: string, instructions: string }>, key?: string | null, fetchImpl?: FetchLike, url?: string, client?: string, timeoutMs?: number, retries?: number, sleep?: (ms: number) => Promise<void> }} args
 */
export async function drexAsk({ state, questions, key, fetchImpl = fetch, url = DREX_URL_DEFAULT, client = "mcp-hub-ab/1", timeoutMs = 25_000, retries = 2, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  if (!key) throw Object.assign(new Error("нет ключа Drex (HUB_KEY_NACE_1)"), { code: "no-key" })
  const body = JSON.stringify({ model: DREX_MODEL, state, questions })
  let lastError = null
  const started = Date.now()
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-nace-client": client, "content-type": "application/json" }, body, signal: AbortSignal.timeout(timeoutMs) })
      if (res.status === 429 || res.status >= 500) {
        const ra = num(res.headers?.get?.("retry-after"))
        lastError = Object.assign(new Error(`Drex HTTP ${res.status}`), { code: res.status === 429 ? "rate-limit" : "server" })
        if (attempt < retries) { await sleep(Math.min(15_000, ra !== null ? ra * 1000 : 1500 * 2 ** attempt)); continue }
        break
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw Object.assign(new Error(`Drex HTTP ${res.status}: ${sanitize(text, key)}`), { code: "http", fatal: true })
      }
      const parsed = parseDrexResponse(await res.json())
      if (!parsed.probs.size) throw Object.assign(new Error("Drex: в ответе нет вероятностей"), { code: "parse", fatal: true })
      return { ...parsed, latencyMs: Date.now() - started, attempts: attempt + 1 }
    } catch (e) {
      if (e?.fatal) throw e
      lastError = Object.assign(new Error(sanitize(e?.message ?? e, key)), { code: e?.code ?? (e?.name === "TimeoutError" ? "timeout" : "network") })
      if (attempt < retries) await sleep(1500 * 2 ** attempt)
    }
  }
  throw lastError ?? new Error("Drex: неизвестная ошибка")
}

/**
 * Отбор по рангу: N < 20 — все с p ≥ 0.2 (минимум 1); иначе top-K, K ≈ 25 % (3…30).
 * @template {{ p: number | null, index: number }} T
 * @param {T[]} items
 * @param {{ minProb?: number, share?: number, minK?: number, maxK?: number }} [opts]
 * @returns {T[]}
 */
export function selectByRank(items, { minProb = 0.2, share = 0.25, minK = 3, maxK = 30 } = {}) {
  const sorted = items.filter(x => x.p !== null).sort((a, b) => b.p - a.p || a.index - b.index)
  if (!sorted.length) return []
  if (sorted.length < 20) {
    const picked = sorted.filter(x => x.p >= minProb)
    return picked.length ? picked : sorted.slice(0, 1)
  }
  const k = Math.min(maxK, Math.max(minK, Math.round(sorted.length * share)))
  return sorted.slice(0, k)
}

function fileQuestions(files, instruction) {
  const questions = {}
  files.forEach((f, i) => { questions[`f${i + 1}`] = { type: "noul", instructions: instruction(f, i + 1) } })
  return questions
}
function catalogState(task, files, header = "Candidate files (path + outline from the code index)") {
  return `Task:\n${task}\n\n${header}:\n` + files.map((f, i) => `[${i + 1}] ${f.path}\n${(f.outline || "(no outline)").trim()}`).join("\n\n")
}

/**
 * Пакет: срезы символов (excerpt индекса) в жёстком лимите токенов.
 * @param {Array<{ path: string, text: string }>} parts
 * @param {number} [limit]
 */
export function renderPacket(parts, limit = PACKET_TOKEN_LIMIT) {
  const headerText = "<context-packet source=\"drex\">\nПредварительно собранный контекст: сигнатуры и срезы символов из кодового индекса проекта (не полные файлы). Это подсказка — при необходимости читай файлы сами.\n"
  const footer = "</context-packet>\n\n"
  let text = headerText
  let included = 0
  for (const part of parts) {
    const block = `### ${part.path}\n${String(part.text).trimEnd()}\n`
    if (estimateTextTokens(text + block + footer) > limit) continue
    text += block
    included++
  }
  return included ? { text: text + footer, files: included, tokens: estimateTextTokens(text + footer) } : { text: "", files: 0, tokens: 0 }
}
/** @param {Array<{ path: string }>} files */
export function renderHint(files) {
  if (!files.length) return { text: "", files: 0, tokens: 0 }
  const text = "<context-hint source=\"drex\">\nФайлы, вероятно нужные для задачи (по убыванию релевантности) — прочитай их сам:\n" + files.map((f, i) => `${i + 1}. ${f.path}`).join("\n") + "\n</context-hint>\n\n"
  return { text, files: files.length, tokens: estimateTextTokens(text) }
}

/**
 * Полный цикл контроллера. hubCatalog(op, body) — вызов маршрута индекса хаба.
 * Возвращает { text: prefix для первого сообщения ("" при fallback), metrics }.
 * @param {{ task: string, group?: string | null, key?: string | null, hubCatalog: HubCatalog, fetchImpl?: FetchLike, url?: string, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void, packetLimit?: number, candidateLimit?: number }} args
 * @returns {Promise<{ text: string, metrics: any }>}
 */
export async function buildDrexContext({ task, group = null, key = process.env.HUB_KEY_NACE_1, hubCatalog, fetchImpl = fetch, url, sleep, log = () => {}, packetLimit = PACKET_TOKEN_LIMIT, candidateLimit = CANDIDATE_LIMIT }) {
  const started = Date.now()
  const m = { enabled: true, route: "none", fallback: false, fallbackReason: null, error: null, calls: 0, latencyMs: 0, costUsd: null, inputTokens: 0, outputTokens: 0, candidates: 0, indexedFiles: null, indexCoverage: null, filesSelected: 0, selected: [], supplemented: [], neighborsAsked: 0, sufficiency: null, packetTokens: 0, packetFiles: 0, totalMs: 0 }
  const ask = async (state, questions) => {
    const r = await drexAsk({ state, questions, key, fetchImpl, url, sleep })
    m.calls++
    m.latencyMs += r.latencyMs
    if (r.inputTokens !== null) m.inputTokens += r.inputTokens
    if (r.outputTokens !== null) m.outputTokens += r.outputTokens
    if (r.costUsd !== null) m.costUsd = (m.costUsd ?? 0) + r.costUsd
    return r.probs
  }
  try {
    if (!key) throw Object.assign(new Error("нет ключа Drex (HUB_KEY_NACE_1)"), { code: "no-key" })
    const cand = await hubCatalog("candidates", { task, limit: candidateLimit, outlineChars: 400 })
    m.indexCoverage = cand.coverage ?? null
    m.indexedFiles = cand.indexedFiles ?? null
    const files = Array.isArray(cand.files) ? cand.files : []
    m.candidates = files.length
    if (!files.length) throw Object.assign(new Error("кодовый индекс не дал кандидатов"), { code: "empty-catalog" })
    // шаг 1: нужен ли файл
    const p1 = await ask(catalogState(task, files), fileQuestions(files, (f, i) => `Is file [${i}] (${f.path}) needed — to read or to modify — to complete the task?`))
    const scored = files.map((f, i) => ({ ...f, index: i, p: p1.get(`f${i + 1}`) ?? null }))
    let selected = selectByRank(scored)
    // шаг 2: соседи выбранных по рёбрам импорта/ссылок
    const nb = await hubCatalog("neighbors", { paths: selected.map(f => f.path), limit: 40, outlineChars: 400 }).catch(() => ({ files: [] }))
    const chosen = new Set(selected.map(f => f.path))
    const neighbors = (Array.isArray(nb.files) ? nb.files : []).filter(f => !chosen.has(f.path))
    m.neighborsAsked = neighbors.length
    if (neighbors.length) {
      const state = catalogState(task, selected, "Already selected files") + "\n\n" + catalogState("(same task)", neighbors, "Neighbour files (import/reference edges), not opened yet").replace(/^Task:\n\(same task\)\n\n/, "")
      const p2 = await ask(state, fileQuestions(neighbors, (f, i) => `Does neighbour file [${i}] (${f.path}) contain something still missing for the task (a variant, a caller, a dependency or a definition not yet seen)?`))
      const extra = neighbors.map((f, i) => ({ ...f, index: i, p: p2.get(`f${i + 1}`) ?? null })).filter(f => f.p !== null && f.p >= 0.5).sort((a, b) => b.p - a.p).slice(0, 5)
      m.supplemented = extra.map(f => f.path)
      selected = [...selected, ...extra]
    }
    m.selected = selected.map(f => ({ path: f.path, p: Math.round(f.p * 1000) / 1000 }))
    m.filesSelected = selected.length
    // шаг 3: достаточность — по ТОМУ, что агент реально получит (срезы символов пакета),
    // а не по outline: по одним сигнатурам Drex почти всегда отвечает «мало» (живой прогон
    // 2026-12-05: 0.06–0.27 на outline). Задачи cmd/stress — сразу подсказка путей.
    let rendered
    if (HINT_GROUPS.has(String(group))) {
      rendered = renderHint(selected)
      m.route = "hint"
    } else {
      const ex = await hubCatalog("excerpt", { paths: selected.map(f => f.path), task, tokens: packetLimit - 120 })
      rendered = renderPacket(Array.isArray(ex.parts) ? ex.parts : [], packetLimit)
      const p3 = await ask(`Task:\n${task}\n\nContext packet prepared for the agent (signatures and symbol slices from the code index):\n${rendered.text || "(empty)"}`, { sufficient: { type: "noul", instructions: "Is this context packet sufficient for the agent to start working on the task without discovering other files first?" } })
      m.sufficiency = p3.get("sufficient") ?? null
      m.route = "packet"
      if (!rendered.tokens || (m.sufficiency !== null && m.sufficiency < 0.5)) { rendered = renderHint(selected); m.route = "hint" }
    }
    m.packetTokens = rendered.tokens
    m.packetFiles = rendered.files
    if (!rendered.tokens) { m.route = "none"; throw Object.assign(new Error("пустой пакет"), { code: "empty-packet" }) }
    m.totalMs = Date.now() - started
    log(`[drex] route=${m.route} files=${m.filesSelected} packetTokens=${m.packetTokens} calls=${m.calls} latencyMs=${m.latencyMs} sufficiency=${m.sufficiency}`)
    return { text: rendered.text, metrics: m }
  } catch (e) {
    m.route = "none"
    m.fallback = true
    m.fallbackReason = e?.code ?? "error"
    m.error = sanitize(e?.message ?? e, key)
    m.packetTokens = 0
    m.packetFiles = 0
    m.totalMs = Date.now() - started
    log(`[drex] fallback (${m.fallbackReason}): ${m.error}`)
    return { text: "", metrics: m }
  }
}

/** Плоские поля метрик прогона (рядом с metrics.drex) — как у остальных методик. */
export function drexFlatMetrics(d) {
  return { drexCalls: d.calls ?? 0, drexLatencyMs: d.latencyMs ?? 0, drexCostUsd: d.costUsd ?? null, drexInputTokens: d.inputTokens ?? 0, drexOutputTokens: d.outputTokens ?? 0, packetTokens: d.packetTokens ?? 0, filesSelected: d.filesSelected ?? 0, sufficiency: d.sufficiency ?? null, drexFallback: d.fallback === true, drexRoute: d.route ?? "none" }
}
