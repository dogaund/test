/**
 * Д52: качество моделей-воркеров ЧЕРЕЗ hub__delegate (а не прямым fetch к провайдеру).
 *
 * Почему через MCP: прямой fetch проверяет только сырое API провайдера и не
 * затрагивает то, ради чего хаб существует — tool-loop воркера, верификацию
 * этапов, ротацию, учёт токенов. Такие задачи ещё и не попадают в пул задач
 * дашборда, то есть прогон невозможно посмотреть глазами. Здесь каждая задача
 * идёт нормальным путём делегирования и видна в UI.
 *
 * Модель пинится параметром delegate.model (provider обязателен) — иначе ротатор
 * сам выбирает эндпоинт и результат нельзя приписать конкретной модели.
 *
 * Запуск:
 *   node scripts/bench-delegate-quality.mjs                 # пилот (PILOT)
 *   node scripts/bench-delegate-quality.mjs --all           # все модели из конфига
 *   node scripts/bench-delegate-quality.mjs --pairs groq:openai/gpt-oss-120b,...
 *   node scripts/bench-delegate-quality.mjs --r ...       # + ось R «рассуждение» (Д79, сито 2)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"

import { resolve } from "node:path"

import { FIXTURE_MARK, TASKS } from "./bench-tasks.mjs"

import { R_TASKS } from "./bench-r-tasks.mjs"

/**
 * Д79 (шаг 1): ось R подключается флагом --r, а не всегда. Причины:
 * 1) без флага прогон байт-в-байт совместим с прежними отчётами (score из 3);
 * 2) по каскаду ТЗ §3 сито 2 положено только выжившим в сите 1 — до появления
 *    раннера (§10 шаг 4) отбор пар делает человек, флагом.
 */
const INCLUDE_R = process.argv.includes("--r")

/** Абсолютный каталог фикстуры для задачи «инструмент» (grep_files иначе её не примет). */
const FIXTURE_DIR = resolve("scripts/bench-fixture")

const MCP_URL = process.env.MCP_URL ?? "http://localhost:3000/api/mcp"
/**
 * Д76 (Задача 1): стенд обязан ходить тем же путём, что заказчик — через
 * /api/mcp с авторизацией, а не в обход. Токен берём из окружения (MCP_BEARER);
 * заголовок ставится ТОЛЬКО когда он задан, иначе прогон против выключенной
 * авторизации не сломался бы лишним Bearer. При включённой авторизации без
 * токена эндпоинт вернёт 401/-32001 — mcp() это распознаёт и обрывает прогон
 * внятной ошибкой, а не «неразбираемым отчётом» на каждой из 38 моделей.
 */
const MCP_BEARER = process.env.MCP_BEARER ?? ""
function mcpHeaders() {
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream" }
  if (MCP_BEARER) h.authorization = `Bearer ${MCP_BEARER}`
  return h
}
const POLL_INTERVAL_MS = 4000
const POLL_TIMEOUT_MS = 180_000
/** Сколько таймаутов подряд считать доказательством, что модель не отвечает. */
const ABANDON_AFTER_TIMEOUTS = 2
const OUT_PATH = "reports/bench-delegate.json"

/**
 * Пилотная выборка: разные размеры и семейства.
 *
 * Только nvidia — не потому, что groq хуже, а из-за суточного бюджета: у Groq на
 * бесплатном тарифе TPD=200000, и полный прогон 9 моделей его исчерпывает
 * (429 «Used 166380»). Держим пилот на провайдере без суточного потолка, чтобы
 * стенд был воспроизводим в любой момент; groq прогоняется точечно через
 * `--provider groq`, когда квота свободна.
 */
const PILOT = [
  ["nvidia", "meta/llama-3.1-8b-instruct"],
  ["nvidia", "nvidia/nvidia-nemotron-nano-9b-v2"],
  ["nvidia", "meta/llama-3.3-70b-instruct"],
  ["nvidia", "nvidia/llama-3.3-nemotron-super-49b-v1.5"],
]


const CACHE_PATH = ".mcp-hub-cache/delegate-tasks.json"

/**
 * Д58: собственный вывод воркера по task_id — для метрики knowledge.
 *
 * Через MCP он недоступен: `toResponse` отдаёт `lastAttemptLog` ТОЛЬКО для
 * failed/escalated, а у успешной задачи сырого текста в отчёте нет вовсе.
 * Поэтому читаем локальный кэш задач — это допустимо для стенда, но означает,
 * что knowledge измерим лишь пока запись не вытеснена из кэша.
 *
 * Берём РОВНО роль assistant:
 *   - system/user содержат сам текст задачи — засчитались бы как «ответ»;
 *   - reasoning — черновик рассуждений, где модель перебирает варианты
 *     («арог? раог?»), и верный вариант мелькает даже когда итог неверен.
 */
function workerTextFor(taskId) {
  if (!taskId || !existsSync(CACHE_PATH)) return ""
  try {
    const tasks = JSON.parse(readFileSync(CACHE_PATH, "utf8")).tasks ?? []
    const rec = tasks.find((t) => t?.id === taskId)
    return (rec?.log ?? [])
      .filter((e) => e?.role === "assistant")
      .map((e) => String(e.text ?? ""))
      .join("\n")
  } catch {
    return ""
  }
}

/**
 * Инфраструктурный отказ хаба/провайдера — не ошибка качества модели.
 *
 * Д72: добавлены 413 / "request too large". Groq отдаёт 413 когда запрос не
 * влезает в ОСТАТОК лимита токенов в минуту у организации — модель ответа даже
 * не увидела, засчитывать это как провал качества нельзя. Отдельно от 429:
 * там лимит по числу запросов, здесь по объёму.
 *
 * Д75: добавлены литерал "5xx", provider_error и quota_exhausted. Приложение
 * печатает «5xx исчерпаны» БУКВАМИ, а шаблон 5\d\d ждёт числовой статус и не
 * срабатывает — сбой провайдера засчитывался модели как провал качества.
 * quota_exhausted означает исчерпание лимита у всего пула: модель ответа не
 * увидела, оценивать её по этому нечем.
 */
function isInfra(text) {
  return /no_provider|нет доступн|429|413|5\d\d|5xx|provider_error|quota_exhausted|rate.?limit|too large|таймаут|timeout|перегруз|hold_wait|circuit|сеть:|ECONNRESET|EPIPE|fetch failed/i.test(
    String(text ?? ""),
  )
}

/**
 * Один запрос к хабу с повтором на сетевых сбоях.
 *
 * Прогон 22 моделей ранее падал целиком на 7-й: ECONNRESET внутри fetch()
 * вылетал необработанным и убивал node — 16 моделей остались неизмеренными
 * из-за одной секундной помехи. Сетевой сбой относится к инфраструктуре
 * (как 5xx и таймаут), поэтому возвращаем { error }, а не бросаем: задача
 * пометится «не измерена», а прогон продолжится.
 */
async function mcpFetch(name, args) {
  const ATTEMPTS = 3
  let lastErr = ""
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      return await fetch(MCP_URL, {
        method: "POST",
        headers: mcpHeaders(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name, arguments: args },
        }),
      })
    } catch (e) {
      // ECONNRESET/EPIPE на длинных прогонах — обычное дело, стоит повторить.
      lastErr = e?.cause?.code ? `${e.message} (${e.cause.code})` : String(e?.message ?? e)
      if (i < ATTEMPTS) await new Promise((r) => setTimeout(r, 2000 * i))
    }
  }
  return { __netError: `сеть: ${lastErr}` }
}

async function mcp(name, args) {
  const res = await mcpFetch(name, args)
  // Сеть не ответила после повторов: это инфраструктура, а не плохой ответ модели.
  if (res.__netError) return { error: res.__netError }
  // Задача 1: авторизация эндпоинта. Это не свойство модели и не сетевая помеха —
  // без верного токена НИ одна задача не пройдёт, поэтому обрываем весь прогон
  // сразу, а не пишем 38 строк «неразбираемый отчёт».
  if (res.status === 401) {
    throw new Error(
      MCP_BEARER
        ? "401 Unauthorized: MCP_BEARER не подошёл к авторизации эндпоинта"
        : "401 Unauthorized: на эндпоинте включена авторизация — задайте MCP_BEARER=<token> и повторите",
    )
  }
  let raw
  try {
    raw = await res.text()
  } catch (e) {
    // Обрыв уже на чтении тела — тот же класс сбоя, что и обрыв на запросе.
    return { error: `сеть: обрыв при чтении ответа (${String(e?.message ?? e)})` }
  }
  // Ответ может прийти как SSE (data: {...}) — берём последний непустой кадр.
  const line = raw.trim().split("\n").filter(Boolean).pop() ?? ""
  const json = JSON.parse(line.replace(/^data:\s*/, ""))
  if (json.error) return { error: json.error.message ?? JSON.stringify(json.error) }
  const text = json.result?.content?.[0]?.text ?? ""
  // Д58: провалившаяся задача приходит как isError, но в теле лежит ПОЛНЫЙ отчёт
  // (status/reason/summary). Раньше такой ответ уходил в ветку `error`, и в note
  // валился сырой JSON, а классификация «инфраструктура или качество» терялась —
  // отчёт выглядел как загадочный дамп. Пытаемся разобрать тело в обоих случаях.
  try {
    return { report: JSON.parse(text) }
  } catch {
    return { error: json.result?.isError ? text : `неразбираемый отчёт: ${text.slice(0, 200)}` }
  }
}

/** Ставит задачу async и опрашивает hub__task_status до финального статуса. */
async function runTask(provider, model, task, tools) {
  const started = Date.now()
  // tools передаём только когда задача их требует: пустой список = чисто текстовая
  // задача, и лишние определения инструментов зря съедали бы контекст и токены.
  const args = { task, provider, model, async: true }
  if (tools?.length) args.tools = tools
  const first = await mcp("delegate", args)
  if (first.error) return { ok: false, note: first.error, ms: Date.now() - started }

  let report = first.report
  const deadline = started + POLL_TIMEOUT_MS
  while (["queued", "running", "verifying"].includes(report.status)) {
    if (Date.now() > deadline) return { ok: false, note: `опрос превысил ${POLL_TIMEOUT_MS / 1000}с`, ms: Date.now() - started, infra: true }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
    const next = await mcp("task_status", { task_id: report.task_id })
    if (next.error) return { ok: false, note: next.error, ms: Date.now() - started }
    report = next.report
  }
  return { report, ms: Date.now() - started }
}

async function benchPair(provider, model, results, taskPauseMs = 0) {
  const label = `${provider}/${model}`
  const row = { provider, model, ru: {}, en: {}, ms: 0 }
  // Д72: пауза нужна и ВНУТРИ пары, не только между моделями. EN идёт вторым
  // после RU, и на моделях с малым лимитом токенов в минуту (llama-3.1-8b,
  // gpt-oss-120b) к английской половине лимит был уже выеден: EN приходил как
  // 0/0 при полностью измеренном RU. Языковой перекос был артефактом стенда,
  // а не свойством моделей.
  let firstTask = true
  // Подряд идущие таймауты опроса и признак «модель брошена».
  let timeoutStreak = 0
  let abandoned = false
  for (const lang of ["ru", "en"]) {
    for (const t of INCLUDE_R ? [...TASKS[lang], ...R_TASKS[lang]] : TASKS[lang]) {
      // Модель уже доказала, что не отвечает: остаток задач не опрашиваем, но и
      // молча не теряем — пишем строку с infra, чтобы в отчёте было видно, что
      // это ПРОПУСК, а не измеренный провал.
      if (abandoned) {
        row[lang][t.id] = {
          ok: false,
          okKnowledge: false,
          infra: true,
          note: `пропущено: модель не ответила ${ABANDON_AFTER_TIMEOUTS} раза подряд (таймаут ${POLL_TIMEOUT_MS / 1000}с)`,
        }
        process.stderr.write(`   ${label} ${lang}/${t.id}: ПРОПУСК — модель не отвечает\n`)
        continue
      }
      if (!firstTask && taskPauseMs) await new Promise((r) => setTimeout(r, taskPauseMs))
      firstTask = false
      const out = await runTask(provider, model, t.task.replaceAll(FIXTURE_MARK, FIXTURE_DIR), t.tools)
      row.ms += out.ms ?? 0
      if (!out.report) {
        // Д58: okKnowledge задаём ЯВНО. Отчёта нет — судить о знаниях нечем, но
        // оставлять поле undefined нельзя: в JSON-отчёте это выглядит как «метрика
        // не считалась», хотя строка учитывается в знаменателе балла.
        row[lang][t.id] = {
          ok: false,
          okKnowledge: false,
          infra: out.infra || isInfra(out.note),
          note: String(out.note).slice(0, 160),
        }
      } else {
        const rep = out.report
        // Отчёт хаба — {task_id,status,provider,model,steps[],summary,usage}: поля
        // artifacts у него нет (раньше грепали его и всегда получали "{}"). Ответ
        // лежит в summary, а обоснование — в steps[].evidence, поэтому берём оба.
        const evidence = (rep.steps ?? []).map((s) => `${s.evidence ?? ""} ${s.note ?? ""}`).join(" ")
        const body = `${rep.summary ?? ""} ${evidence}`
        const failed = rep.status !== "done"
        const infra = failed && isInfra(`${rep.reason ?? ""} ${rep.summary ?? ""}`)
        // Д58: ДВЕ РАЗНЫЕ метрики вместо одной смешанной.
        //   protocol — ответ виден в отчёте хаба (summary/steps). Это то, что реально
        //     получает вызывающий: модель, не пишущая ответ в отчёт, для хаба бесполезна.
        //   knowledge — ответ есть в собственном выводе воркера. Показывает способности
        //     модели независимо от того, донесла ли она их до отчёта.
        // Прежде считался только protocol, и два несвязанных дефекта («не знает» и
        // «знает, но написала в summary мета-сводку вроде „Computed sum and reversed
        // word“») давали одинаковый ПРОВАЛ — по такому баллу нельзя решить, чинить
        // модель или формат отчёта.
        const okProtocol = !failed && t.check(body)
        const okKnowledge = !failed && (okProtocol || t.check(workerTextFor(rep.task_id)))
        row[lang][t.id] = {
          ok: okProtocol,
          okKnowledge,
          infra,
          model: rep.model ?? null,
          status: rep.status,
          // Д72: у отказа заметку НЕ режем до 120 знаков. Текст 413 от groq
          // выглядит так: «Request too large for model `X` in organization `org_…`
          // service tier `on_demand` on tokens per minute (TPM): Limit 8000,
          // Requested 8159». Решающие цифры стоят В КОНЦЕ, и обрезка выбрасывала
          // именно их — по отчёту нельзя было отличить «лимит выеден прогоном,
          // поможет пауза» от «один запрос не влезает в весь лимит, пауза
          // бесполезна». Хаб и UI задачи текст отдают полностью, терял его стенд.
          note: failed
            ? `${rep.status}/${rep.reason ?? "—"}: ${String(rep.summary).slice(0, 400)}`
            : okProtocol
              ? String(body).slice(0, 120)
              : `[в отчёт не попало${okKnowledge ? ", но ответ ВЕРЕН в выводе воркера" : "; ответ неверен и в выводе"}] ${String(body).slice(0, 90)}`,
        }
        // Страховка от подмены: пин обязан удержать модель. Если хаб всё равно
        // ушёл на другую — результат не про запрошенную модель, помечаем.
        if (rep.model && rep.model !== model) {
          row[lang][t.id].ok = false
          // Д58: снимаем и knowledge — иначе чужой верный ответ зачлётся
          // запрошенной модели как её собственное знание.
          row[lang][t.id].okKnowledge = false
          row[lang][t.id].infra = true
          row[lang][t.id].note = `подмена модели: запрошена ${model}, выполнила ${rep.model}`
        }
      }
      const c = row[lang][t.id]
      // Д58: «ТОЛЬКО ОТЧЁТ» — модель ответила верно, но не донесла ответ до отчёта;
      // это дефект формата, а не знаний, и чинится иначе, чем настоящий ПРОВАЛ.
      const mark = c.ok ? "OK" : c.infra ? "ИНФРА" : c.okKnowledge ? "ТОЛЬКО ОТЧЁТ" : "ПРОВАЛ"
      process.stderr.write(`   ${label} ${lang}/${t.id}: ${mark}${c.ok ? "" : ` — ${c.note}`}\n`)
      // Считаем ТОЛЬКО таймауты опроса, а не любую инфраструктурную помеху:
      // 413/429 означают «лимит», модель при этом жива и следующая задача
      // (короче или после паузы) может пройти. Таймаут же означает, что ответа
      // нет вообще, и повторять его пять раз — трата часов без новых сведений.
      timeoutStreak = c.infra && /превысил/.test(String(c.note)) ? timeoutStreak + 1 : 0
      if (timeoutStreak >= ABANDON_AFTER_TIMEOUTS) {
        abandoned = true
        process.stderr.write(`   ${label}: брошена — ${timeoutStreak} таймаута подряд, остаток задач пропущен\n`)
      }
    }
  }
  // Оси считаем РАЗДЕЛЬНО: P/K — прежние 3 задачи, R — задачи с id r1..r4.
  // Смешение сломало бы сравнимость с прежними отчётами (балл стал бы из 7)
  // и пороги бейджей ТЗ §4, которые заданы в разных знаменателях (6 и 8).
  const axis = (l, isR) =>
    Object.entries(row[l])
      .filter(([id]) => id.startsWith("r") === isR)
      .map(([, x]) => x)
  const graded = (l) => axis(l, false).filter((x) => !x.infra)
  const score = (l, field) => `${graded(l).filter((x) => x[field]).length}/${graded(l).length}`
  // scoreRu/scoreEn — протокольный балл (как и раньше, поле ok), чтобы не сломать
  // чтение прежних отчётов; knowRu/knowEn — новый балл знания (Д58).
  row.scoreRu = score("ru", "ok")
  row.scoreEn = score("en", "ok")
  row.knowRu = score("ru", "okKnowledge")
  row.knowEn = score("en", "okKnowledge")
  if (INCLUDE_R) {
    // Балл R по ТЗ — ЕДИНЫЙ из 8 (4 задачи × 2 языка), а не пер-языковой:
    // пороги бейджей §4 (R ≥ 6/8 и т.д.) заданы именно в этой шкале.
    const rG = [...axis("ru", true), ...axis("en", true)].filter((x) => !x.infra)
    row.scoreR = `${rG.filter((x) => x.ok).length}/${rG.length}`
    row.knowR = `${rG.filter((x) => x.okKnowledge).length}/${rG.length}`
  }
  process.stderr.write(
    `>> ${label}: протокол RU ${row.scoreRu} EN ${row.scoreEn} | знание RU ${row.knowRu} EN ${row.knowEn}${row.scoreR ? ` | R ${row.scoreR} (в выводе ${row.knowR})` : ""}, ${Math.round(row.ms / 1000)}с\n\n`,
  )
  results.push(row)
  // Пишем инкрементально: длинный прогон нельзя терять из-за обрыва.
  mkdirSync("reports", { recursive: true })
  writeFileSync(OUT_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), rows: mergedRows(results) }, null, 2))
}

/**
 * Строки прошлых прогонов + строки текущего (текущий главнее).
 *
 * Д67: без этого партионный прогон ТЕРЯЛ данные. 26 пар nvidia за один процесс не
 * проходят (медленные модели дают минуты на задачу), а каждый следующий запуск
 * перезаписывал reports/bench-delegate.json результатами только своей партии —
 * предыдущие партии исчезали молча, и отчёт выглядел полным. Тот же класс дефекта,
 * что «тихий фолбэк»: потеря без сообщения.
 */
function mergedRows(fresh) {
  const key = (r) => `${r.provider}/${r.model}`
  const now = new Map(fresh.map((r) => [key(r), r]))
  let old = []
  if (existsSync(OUT_PATH)) {
    try {
      old = JSON.parse(readFileSync(OUT_PATH, "utf8")).rows ?? []
    } catch {
      // Битый отчёт не должен ронять прогон, но и молчать нельзя.
      process.stderr.write(`! прошлый ${OUT_PATH} не разобран, старые строки потеряны\n`)
    }
  }
  const kept = old.filter((r) => !now.has(key(r)))
  return [...kept, ...fresh]
}

/** Все пары «провайдер×модель», пригодные как воркер, из живого конфига. */
function allPairs() {
  const cfg = JSON.parse(readFileSync("llm-providers.json", "utf8"))
  const out = []
  for (const p of cfg.providers) {
    if (!p.enabled) continue
    for (const m of p.models) {
      if (m.enabled === false || m.supportsTools === false) continue
      out.push([p.id, m.id])
    }
  }
  return out
}

const FLAGS = ["--pairs", "--all", "--provider", "--pause", "--r"]

/**
 * Пауза между моделями, секунды (Д72).
 *
 * Живая грабля: 8 пар groq подряд без паузы выели лимит токенов В МИНУТУ у
 * организации. Пары в конце очереди получали 413/429 ещё до попытки — в отчёте
 * они выглядели как 0/0, то есть НЕ ИЗМЕРЕНЫ, хотя суточная квота была
 * потрачена лишь на четверть. Дефолт 45с: TPM у groq восстанавливается за
 * минуту. Ставить 0 осмысленно только для одиночной пары.
 */
function resolvePause() {
  const argv = process.argv.slice(2)
  const i = argv.indexOf("--pause")
  if (i === -1) return 45_000
  const sec = Number(argv[i + 1])
  if (!Number.isFinite(sec) || sec < 0) throw new Error(`--pause требует неотрицательное число секунд`)
  return sec * 1000
}

function resolvePairs() {
  const argv = process.argv.slice(2)
  // Д58: неизвестный флаг — ОШИБКА, а не тихий откат на PILOT. Живая грабля:
  // `--provider groq` (флага тогда не было) молча прогнал 4 пилотные пары nvidia,
  // и прогон выглядел успешным, хотя запрошенного провайдера не касался вовсе.
  // Тот же класс, что «тихий фолбэк» в самом хабе: молчащая подмена намерения.
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith("--")) continue
    if (!FLAGS.includes(a)) {
      throw new Error(`неизвестный флаг ${a}; допустимы: ${FLAGS.join(", ")}`)
    }
    if (a !== "--all" && a !== "--r" && !argv[i + 1]) throw new Error(`флаг ${a} требует значение`)
  }

  const pairsArg = argv.indexOf("--pairs")
  if (pairsArg !== -1) {
    return argv[pairsArg + 1].split(",").map((s) => {
      const i = s.indexOf(":")
      if (i <= 0) throw new Error(`пара должна быть в виде provider:model, получено «${s}»`)
      return [s.slice(0, i), s.slice(i + 1)]
    })
  }

  const provArg = argv.indexOf("--provider")
  if (provArg !== -1) {
    const want = argv[provArg + 1]
    const out = allPairs().filter(([p]) => p === want)
    // Пустая выборка — тоже ошибка: иначе прогон «успешно» проверит ноль пар.
    if (!out.length) throw new Error(`у провайдера «${want}» нет пригодных как воркер моделей`)
    return out
  }

  if (!argv.includes("--all")) return PILOT
  return allPairs()
}

const pairs = resolvePairs()
const pauseMs = resolvePause()
process.stderr.write(
  `Прогон через hub__delegate: ${pairs.length} пар, ${MCP_URL}, пауза между моделями ${pauseMs / 1000}с\n\n`,
)
const results = []
// Между задачами ждём треть паузы: их в паре шесть (с --r — четырнадцать), полная пауза растянула бы
// прогон впустую — лимит успевает восстановиться и за меньшее время.
const taskPauseMs = Math.round(pauseMs / 3)
for (const [i, [provider, model]] of pairs.entries()) {
  await benchPair(provider, model, results, taskPauseMs)
  // После последней пары ждать нечего.
  if (pauseMs && i < pairs.length - 1) {
    process.stderr.write(`… пауза ${pauseMs / 1000}с, чтобы лимит токенов в минуту восстановился\n\n`)
    await new Promise((r) => setTimeout(r, pauseMs))
  }
}

process.stdout.write("\n| провайдер | модель | RU | EN | R | сек |\n|---|---|---|---|---|---|\n")
for (const r of results) {
  process.stdout.write(`| ${r.provider} | ${r.model} | ${r.scoreRu} | ${r.scoreEn} | ${r.scoreR ?? "—"} | ${Math.round(r.ms / 1000)} |\n`)
}
process.stdout.write(`\nОтчёт: ${OUT_PATH}\n`)
