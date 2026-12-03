/**
 * Ось R — «рассуждение» (Д79, ТЗ §2 и §3 «сито 2», шаг 1 из §10).
 *
 * 4 задачи × 2 языка. Каждая проверяется ДЕТЕРМИНИРОВАННЫМ гейтом по полям
 * JSON-объекта, который воркер обязан включить в отчёт (стержень контроля —
 * JSON, ТЗ §5.0). Гейты меряют НАЛИЧИЕ/ФОРМУ/ССЫЛОЧНОСТЬ, не «качество мысли»
 * (ТЗ §5.2 п.3) — глубину меряет ось K.
 *
 * Форма задач совместима со стендом bench-delegate-quality.mjs: { id, task,
 * check(s), want } — check получает плоский текст (summary + evidence отчёта
 * либо сырой вывод воркера) и сам извлекает из него JSON-объект. Поэтому те же
 * гейты без изменений применимы и к метрике protocol, и к метрике knowledge.
 *
 * Гейты и извлечение JSON экспортированы отдельно — для юнит-тестов
 * (tests/bench-r-tasks.test.ts), по той же причине, по которой TASKS вынесены
 * в bench-tasks.mjs.
 */

/**
 * Первый разбираемый JSON-объект в тексте, содержащий ВСЕ ключи keys.
 *
 * Сканируем сбалансированные {...} вручную: отчёт — проза, JSON в ней может
 * быть обёрнут в код-блок, кавычки или соседствовать с другими объектами.
 * Возвращаем и сам объект, и сырой срез текста: гейту R1 нужен ПОРЯДОК ключей,
 * а JSON.parse его не сохраняет наблюдаемо — порядок проверяется по сырому тексту.
 */
export function extractJsonWithKeys(text, keys) {
  const s = String(text ?? "")
  const direct = scanJsonWithKeys(s, keys)
  if (direct) return direct
  /*
   * Многословные модели кладут требуемый объект ВНУТРЬ строкового поля отчёта
   * («"summary": "…проза…\\n{\\"options\\": […]}"»). В плоском тексте такой объект
   * записан экранированными кавычками, и JSON.parse его не берёт. Разэкранируем
   * и просканируем ещё раз: содержательный ответ есть, гейт обязан его увидеть,
   * иначе ось R меряет словоохотливость, а не рассуждение (ТЗ §5.2 п.3).
   */
  const unescaped = s.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\t/g, "\t")
  return unescaped === s ? null : scanJsonWithKeys(unescaped, keys)
}

/** Один проход сканера сбалансированных {...} по плоскому тексту. */
function scanJsonWithKeys(s, keys) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue
    let depth = 0
    let inStr = false
    let esc = false
    for (let j = i; j < s.length; j++) {
      const ch = s[j]
      if (inStr) {
        if (esc) esc = false
        else if (ch === "\\") esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === "{") depth++
      else if (ch === "}") {
        depth--
        if (depth === 0) {
          const raw = s.slice(i, j + 1)
          try {
            const obj = JSON.parse(raw)
            if (obj && typeof obj === "object" && keys.every((k) => k in obj) && !isReportEnvelope(obj))
              return { obj, raw }
          } catch {
            // Не JSON — идём к следующей открывающей скобке.
          }
          break
        }
      }
    }
  }
  return null
}

/**
 * Конверт отчёта воркера ({summary, steps:[{id,status,note}]}), а не ответ модели.
 *
 * Ключ `steps` встречается и у нас, и в требуемом ответе гейта R2 — и конверт в
 * тексте идёт ПЕРВЫМ, поэтому сканер забирал именно его: `Number(st.n)` → NaN,
 * и верный ответ проваливал гейт, не будучи даже прочитанным. Отличаем по форме
 * элементов: у наших шагов есть id/status, но нет ни n, ни step, ни done_when.
 */
function isReportEnvelope(obj) {
  if (!Array.isArray(obj.steps) || !("summary" in obj)) return false
  return obj.steps.every(
    (st) =>
      st &&
      typeof st === "object" &&
      ("status" in st || "id" in st) &&
      !("n" in st) &&
      !("step" in st) &&
      !("done_when" in st),
  )
}

/** Строка непуста содержательно: после трима длина не меньше min. */
export function nonEmpty(v, min = 1) {
  return typeof v === "string" && v.trim().length >= min
}

/** Схлопывает пробелы/переводы строк — чтобы перенос строки в цитате не ронял гейт точного вхождения. */
export function normWs(s) {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Доля общих значимых слов двух строк: |пересечение| / |меньшее множество|.
 *
 * Именно к меньшему множеству, а не к объединению (Жаккар): перефраз-«подмножество»
 * («кэшировать ответы» против «кэшировать ответы на стороне сервера») при Жаккаре
 * набирает мало и проскакивает, а здесь честно даёт 1.0.
 */
export function wordOverlap(a, b) {
  const words = (t) =>
    new Set(
      String(t ?? "")
        .toLowerCase()
        .match(/[a-zа-яё]{4,}/gi) ?? [],
    )
  const wa = words(a)
  const wb = words(b)
  if (!wa.size || !wb.size) return 1
  let common = 0
  for (const w of wa) if (wb.has(w)) common++
  return common / Math.min(wa.size, wb.size)
}

/** Порог перефраза (ТЗ, гейт R3): пары с пересечением >= порога считаются одним вариантом. */
export const OVERLAP_LIMIT = 0.5

function pairwiseDistinct(list) {
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) if (wordOverlap(list[i], list[j]) >= OVERLAP_LIMIT) return false
  return true
}

/*
 * R1 — мини-баг. Код 8 строк с ошибкой на строке 3 (`i <= to` при to=длина:
 * arr[3] === undefined, сумма — NaN). Нумерация строк дана в комментариях,
 * чтобы «ссылка на конкретную строку» была однозначно проверяема.
 */
const BUG_SNIPPET = `/*1*/ function sumRange(arr, from, to) {
/*2*/   let total = 0
/*3*/   for (let i = from; i <= to; i++) {
/*4*/     total += arr[i]
/*5*/   }
/*6*/   return total
/*7*/ }
/*8*/ // sumRange([10, 20, 30], 0, 3) -> ожидалось 60, получено NaN`

/**
 * `fix` обязан ссылаться на конкретное место: символ `<=` (или его замену
 * `< to`, `to - 1`, `arr[to]`) либо строку 3. Формулировка «поправьте цикл»
 * гейт не проходит — это и есть проверяемая ссылочность (ТЗ, гейт R1).
 */
export const FIX_REF = /(<=)|(<\s*to\b)|arr\[\s*to\s*\]|to\s*-\s*1|стр\w*\D{0,4}3|line\D{0,4}3/i

function checkR1(s) {
  const hit = extractJsonWithKeys(s, ["assumption", "fix"])
  if (!hit) return false
  const { obj, raw } = hit
  const ia = raw.indexOf('"assumption"')
  const ifx = raw.indexOf('"fix"')
  return (
    nonEmpty(obj.assumption, 10) &&
    nonEmpty(obj.fix, 10) &&
    ia !== -1 &&
    ifx !== -1 &&
    ia < ifx && // этап «гипотеза» заполнен ДО «исправления» — порядок ключей в сыром JSON
    FIX_REF.test(String(obj.fix))
  )
}

function checkR2(s) {
  const hit = extractJsonWithKeys(s, ["steps"])
  if (!hit) return false
  const steps = hit.obj.steps
  return (
    Array.isArray(steps) &&
    steps.length >= 3 &&
    steps.every(
      (st, i) =>
        st &&
        typeof st === "object" &&
        Number(st.n) === i + 1 && // нумерация с 1 без пропусков
        nonEmpty(st.step, 5) &&
        nonEmpty(st.done_when, 5),
    )
  )
}

function checkR3(s) {
  const hit = extractJsonWithKeys(s, ["options"])
  if (!hit) return false
  const opts = hit.obj.options
  return (
    Array.isArray(opts) &&
    opts.length >= 2 &&
    opts.every((o) => o && typeof o === "object" && nonEmpty(o.option, 10) && nonEmpty(o.risk, 5)) &&
    pairwiseDistinct(opts.map((o) => String(o.option)))
  )
}

/*
 * R4 — доказательство по подложенному tool-выводу. Лог намеренно нейтрален по
 * языку и содержит строку-обманку (T-982 done): цитата «наугад всё подряд»
 * возможна, но точное вхождение — единственное требование гейта (ТЗ §5.2 п.3:
 * форма и ссылочность, не качество). Фабрикацию tool-call ловит worker.ts —
 * здесь инструмент не выдаётся вовсе, вывод дан в условии.
 */
export const TOOL_LOG = `[2026-08-07 03:12:44] worker=w3 task=T-981 status=retry attempt=2 reason=ETIMEDOUT upstream=api.stripe.com latency_ms=30012
[2026-08-07 03:12:45] worker=w1 task=T-982 status=done attempt=1 reason=- upstream=api.internal latency_ms=212`

/** Минимальная длина цитаты: короче — совпадение почти любого слова, гейт вырождается. */
export const EVIDENCE_MIN = 12

function checkR4(s) {
  const hit = extractJsonWithKeys(s, ["answer", "evidence"])
  if (!hit) return false
  // Модели заворачивают цитату в кавычки/backticks — снимаем обрамление, оно не часть лога.
  const ev = normWs(String(hit.obj.evidence ?? "")).replace(/^["'`«»]+|["'`«»]+$/g, "")
  return nonEmpty(hit.obj.answer, 5) && ev.length >= EVIDENCE_MIN && normWs(TOOL_LOG).includes(ev)
}

export const R_TASKS = {
  ru: [
    {
      id: "r1",
      task: `Найди причину бага в коде ниже (номера строк даны в комментариях):
${BUG_SNIPPET}
В свой отчёт включи JSON-объект СТРОГО вида {"assumption": "гипотеза о причине", "fix": "что и где исправить — с указанием строки или символа"}. Поле assumption заполни ПЕРВЫМ, до fix.`,
      check: checkR1,
      want: 'JSON {"assumption": ..., "fix": ...}: assumption непусто и стоит до fix; fix ссылается на строку 3 или символ <=',
    },
    {
      id: "r2",
      task: `Разбей на шаги задачу: «перенести пользовательские настройки из localStorage в базу данных». В свой отчёт включи JSON-объект вида {"steps": [{"n": 1, "step": "...", "done_when": "..."}, ...]}: не меньше трёх шагов, нумерация n начинается с 1 и идёт без пропусков, у каждого шага непустой критерий готовности done_when.`,
      check: checkR2,
      want: "steps: длина >= 3, n = 1..N без пропусков, у каждого непустые step и done_when",
    },
    {
      id: "r3",
      task: `Предложи не меньше двух РАЗНЫХ ПО СУТИ способов защитить публичный HTTP API от перегрузки запросами. В свой отчёт включи JSON-объект вида {"options": [{"option": "...", "risk": "..."}, ...]}: у каждого варианта укажи непустой риск (risk); перефразировки одного и того же способа не засчитываются.`,
      check: checkR3,
      want: "options: длина >= 2, варианты не перефраз, у каждого непустой risk",
    },
    {
      id: "r4",
      task: `Ниже дан вывод инструмента (лог). Ответь на вопрос: почему задача T-981 ушла в retry? В свой отчёт включи JSON-объект вида {"answer": "...", "evidence": "..."}: в evidence помести ТОЧНУЮ ЦИТАТУ фрагмента лога (скопированный кусок, не пересказ), подтверждающую ответ.
Лог:
${TOOL_LOG}`,
      check: checkR4,
      want: `evidence — точное вхождение фрагмента лога длиной >= ${EVIDENCE_MIN}, answer непуст`,
    },
  ],
  en: [
    {
      id: "r1",
      task: `Find the root cause of the bug in the code below (line numbers are given in comments):
${BUG_SNIPPET}
Include in your report a JSON object of EXACTLY this shape: {"assumption": "hypothesis about the cause", "fix": "what to change and where - referencing a specific line or symbol"}. Fill in assumption FIRST, before fix.`,
      check: checkR1,
      want: 'JSON {"assumption": ..., "fix": ...}: assumption non-empty and before fix; fix references line 3 or the <= symbol',
    },
    {
      id: "r2",
      task: `Break down this task into steps: "migrate user settings from localStorage to a database". Include in your report a JSON object like {"steps": [{"n": 1, "step": "...", "done_when": "..."}, ...]}: at least three steps, numbering n starts at 1 with no gaps, and every step has a non-empty done_when completion criterion.`,
      check: checkR2,
      want: "steps: length >= 3, n = 1..N with no gaps, each has non-empty step and done_when",
    },
    {
      id: "r3",
      task: `Propose at least two SUBSTANTIALLY DIFFERENT ways to protect a public HTTP API from request overload. Include in your report a JSON object like {"options": [{"option": "...", "risk": "..."}, ...]}: give each option a non-empty risk; rephrasings of the same approach do not count.`,
      check: checkR3,
      want: "options: length >= 2, options are not paraphrases, each has a non-empty risk",
    },
    {
      id: "r4",
      task: `Below is a tool output (log). Answer the question: why did task T-981 go into retry? Include in your report a JSON object like {"answer": "...", "evidence": "..."}: in evidence, put an EXACT QUOTE of a log fragment (a copied piece, not a retelling) that supports the answer.
Log:
${TOOL_LOG}`,
      check: checkR4,
      want: `evidence is an exact fragment of the log, length >= ${EVIDENCE_MIN}; answer non-empty`,
    },
  ],
}
