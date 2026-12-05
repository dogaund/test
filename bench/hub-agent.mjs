import { writeFileSync,readFileSync,realpathSync } from "node:fs"
import path from 'node:path'
import {createHash} from 'node:crypto'
import {weightedInputCost,postCompactionRepeats,compactionEconomics} from './context-metrics.mjs'
// S21, РП-1.2 (Д2): разбор SSE-событий — в чистой тестируемой reduceAgentEvents
// (bench/hub-agent-metrics.mjs). Дефект Д2: tool-end обрабатывался двумя
// блоками и calls.delete выполнялся ДО чтения call счётчиком failedEdits —
// failedEdits всегда был 0 во всех 608 прогонах s20 (X6 и вторичный гард X11
// не измерялись). Экспорт observeTool оставлен здесь: ему нужна файловая
// система воркспейса, в чистый модуль она не входит.
import { reduceAgentEvents, continuationCacheHitRateFromUsage, servedByList } from './hub-agent-metrics.mjs'
import { validateMetrics, validateTrajectory } from './schemas.mjs'
import { buildDrexContext, drexFlatMetrics } from './drex-context.mjs'
const base = process.env.MCP_BENCH_HUB_URL ?? "http://127.0.0.1:3000"
const workspace = process.env.MCP_BENCH_WORKSPACE, prompt = process.env.MCP_BENCH_PROMPT, model = process.env.MCP_BENCH_MODEL
if (!workspace || !prompt || !model) throw new Error("Адаптер запускается через bench/run.mjs")
if (process.env.MCP_BENCH_TEMPERATURE) throw new Error("API хаба не поддерживает per-chat temperature; настройте одинаковую температуру у обоих провайдеров и уберите поле из конфигурации замера")
const headers = { "content-type": "application/json", ...(process.env.MCP_BENCH_HUB_TOKEN ? { authorization: `Bearer ${process.env.MCP_BENCH_HUB_TOKEN}` } : {}) }
const timeout = Math.max(1000, Number(process.env.MCP_BENCH_DEADLINE) - Date.now())
const signal = AbortSignal.timeout(timeout)
async function api(endpoint, body, method = body === undefined ? "GET" : "POST") {
  const res = await fetch(new URL(endpoint, base), { headers, method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  if (!res.ok) throw new Error(`Hub API ${endpoint}: HTTP ${res.status}`)
  return res.json()
}
let projectId, chatId, bigSchemaServer = null
const started = Date.now()
// X2 (lazy-threshold, ревизия 2026-12-05): MCP_BENCH_BIG_SCHEMA=1 (ОБЕ руки) — фикстурный
// сторонний MCP-сервер bench-erp со схемами > 10K токенов (bench/fixtures/big-schema-mcp.mjs).
// Прежний X2 видел только ~2,7K токенов сторонних схем CI — порог 10K не достигался, флаг не
// срабатывал. Сервер регистрируется глобально (POST /api/user-servers) на время прогона и
// удаляется в finally, чтобы не попасть в соседние методики общего хаба.
const BIG_SCHEMA_SERVER = "bench-erp"
async function ensureBigSchemaServer() {
  const { servers } = await api("/api/user-servers")
  if (servers?.[BIG_SCHEMA_SERVER]) return null
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "big-schema-mcp.mjs")
  await api("/api/user-servers", { name: BIG_SCHEMA_SERVER, config: { command: process.execPath, args: [script] } })
  return BIG_SCHEMA_SERVER
}
// X14 (cheap-summary, ревизия 2026-12-05): MCP_BENCH_ECONOMY_PATCH — JSON-правка ГЛОБАЛЬНОГО профиля
// экономии (PATCH /api/agent/token-economy, например ручной порог компакции) в ОБЕИХ руках.
// Прежний X14 шёл в quality-режиме: порог компакции — потолок качества окна (сотни тысяч
// токенов), компакций 0 во всех прогонах, cheap-summary не срабатывал. Прежние значения
// правленых ключей возвращаются в finally (профиль общий для всех методик хаба).
let economyRestore = null
async function applyEconomyPatch(raw) {
  const patch = JSON.parse(raw)
  const { profile } = await api("/api/agent/token-economy")
  const previous = Object.fromEntries(Object.keys(patch).map(key => [key, profile[key]]))
  // targetPercent < triggerPercent проверяется на слитом профиле: ручной порог пишем одним PATCH.
  await api("/api/agent/token-economy", { revision: profile.revision, patch }, "PATCH")
  return previous
}
async function restoreEconomy(previous) {
  // finally: сигнал прогона мог истечь — свой таймаут
  const call = async (method, body) => {
    const res = await fetch(new URL("/api/agent/token-economy", base), { headers, method, signal: AbortSignal.timeout(10_000), ...(body ? { body: JSON.stringify(body) } : {}) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
  const { profile } = await call("GET")
  await call("PATCH", { revision: profile.revision, patch: previous })
}
try {
  if (process.env.MCP_BENCH_BIG_SCHEMA === "1") bigSchemaServer = await ensureBigSchemaServer()
  if (process.env.MCP_BENCH_ECONOMY_PATCH) economyRestore = await applyEconomyPatch(process.env.MCP_BENCH_ECONOMY_PATCH)
  const { project } = await api("/api/agent/projects", { name: `bench-${process.env.MCP_BENCH_RUN_ID}`, dir: workspace }); projectId = project.id
  // ARCH7 live A/B X11 (bench/README.md, bench/ARCH7-LIVE-AB-SWITCHES.md): у PostToolBatch-хука
  // с линтером (methodology: null в scripts/arch7-ab-lib.mjs — это НЕ флаг lib/mcp-hub/defaults/
  // experiments.ts) нет готового MCP_HUB_EXPERIMENT_* переключателя. Механизм живёт в project.settings.hooks
  // (lib/mcp-hub/pipeline/hooks-format.ts, validateProjectHooks; lib/mcp-hub/agent/store.ts:159 уже
  // принимает его через PATCH /api/agent/projects/:id — правок lib/mcp-hub/** для этого не требуется).
  // Этого bench-харнесса не хватало только клиентского прокидывания — MCP_BENCH_HOOKS (JSON-строка
  // формата ProjectHooks) добавляет его по тому же образцу, что MCP_BENCH_REASONING/MCP_BENCH_TURN_BUDGET ниже.
  const hooksRaw = process.env.MCP_BENCH_HOOKS
  // S21, Д16 (ТЗ §2.16) — ГЛАВНЫЙ дефект s20: MCP_HUB_EXPERIMENT задавался
  // в окружении ЭТОГО клиента, а читался процессом ХАБА (lib/mcp-hub/agent/
  // experiments.ts, process.env) — переменная до хаба не доходила, обе руки
  // X1–X10 шли на DEFAULT_EXPERIMENTS (11 A/A-прогонов). Теперь методики
  // передаются НАСТРОЙКОЙ ПРОЕКТА (settings.experiments, приоритет
  // «проект → env → пользователь» в snapshotFromSettings) — тот же канал,
  // что hooks/maxIterations. Если переменная задана, а хаб PATCH не принял
  // (400 на неизвестное имя) — падаем ЗАМЕТНО, а не молча меряем A/A.
  const experimentsRaw = process.env.MCP_HUB_EXPERIMENT
  const experimentsExclusive = process.env.MCP_HUB_EXPERIMENT_EXCLUSIVE === "1"
  let experimentsPatch = null
  if (experimentsRaw !== undefined) {
    const list = String(experimentsRaw).split(",").map(s => s.trim()).filter(Boolean)
    experimentsPatch = { experiments: { list, exclusive: experimentsExclusive } }
  }
  const projectPatch = { settings: { confirmMode: "auto", poolMode: "worker", maxIterations: Number(process.env.MCP_BENCH_MAX_ITERATIONS) || 80, ...(Number(process.env.MCP_BENCH_TURN_BUDGET) > 0 ? { turnInputBudget: Number(process.env.MCP_BENCH_TURN_BUDGET) } : {}), ...(hooksRaw ? { hooks: JSON.parse(hooksRaw) } : {}), ...(experimentsPatch ?? {}) } }
  const patched = await api(`/api/agent/projects/${project.id}`, projectPatch, "PATCH")
  if (experimentsPatch) {
    const applied = patched?.project?.settings?.experiments
    if (!applied || JSON.stringify(applied.list ?? []) !== JSON.stringify(experimentsPatch.experiments.list) || !!applied.exclusive !== experimentsExclusive) {
      throw new Error(`хаб не принял settings.experiments (передано ${JSON.stringify(experimentsPatch.experiments)}, получено ${JSON.stringify(applied)}); живой A/B не может продолжать с недоставленной рукой`)
    }
  }
  // X17 drex-context-controller: MCP_BENCH_INDEX_WARM=1 (обе руки) — одинаковый
  // прогрев кодового индекса до хода; MCP_BENCH_DREX=1 (только рука B) — пакет/подсказка
  // контроллера Drex в НАЧАЛЕ первого сообщения пользователя (после стабильного
  // префикса system/tools — кэш промпта не ломается; ранние сообщения не перестраиваются).
  let drex = null, firstMessage = prompt
  if (process.env.MCP_BENCH_INDEX_WARM === "1" || process.env.MCP_BENCH_DREX === "1") {
    const hubCatalog = (op, body = {}) => api(`/api/agent/projects/${project.id}/context-catalog`, { op, ...body })
    const warmStarted = Date.now()
    const warm = await hubCatalog("warm").catch(e => ({ error: String(e?.message ?? e) }))
    const indexWarm = { ms: Date.now() - warmStarted, coverage: warm?.coverage ?? null, error: warm?.error ?? null }
    if (process.env.MCP_BENCH_DREX === "1") {
      const built = await buildDrexContext({ task: prompt, group: process.env.MCP_BENCH_TASK_GROUP || null, hubCatalog, ...(process.env.MCP_BENCH_DREX_URL ? { url: process.env.MCP_BENCH_DREX_URL } : {}), log: line => console.error(line) })
      drex = { ...built.metrics, indexWarm }
      if (built.text) firstMessage = built.text + prompt
    } else {
      drex = { enabled: false, indexWarm }
    }
  }
  const { chat } = await api("/api/agent/chats", { projectId: project.id }); chatId = chat.id
  const reasoningRaw = process.env.MCP_BENCH_REASONING
  // S21, Д3-бис (дефект перемера X8): ttl-continuation меряет долю попаданий
  // в кэш у АВТОПРОДОЛЖЕНИЙ (kind === "auto-continuation" в request-usage),
  // но автопродолжение существует только при persistMode чата — ось
  // completion ("single" | "persist") НЕВЗАВИСИМА от списка методик, и
  // MCP_HUB_EXPERIMENT=...,ttl-continuation сам её не включает. Без
  // persistMode=true ход завершается endReason="final" после первого ответа,
  // continuation-scheduler никогда не пинает чат, метрика всегда null
  // (повтор дефекта s20: 608/608 null). Обе руки X8 обязаны работать в
  // persist: B — с потолком паузы по остатку TTL кэша (методика), A — с
  // обычным backoff (контроль); метрика сравнивается с порогом.
  const persistRaw = process.env.MCP_BENCH_PERSIST_MODE
  await api(`/api/agent/chats/${chat.id}`, { model, tokenEconomy: process.env.MCP_BENCH_MODE!=='quality', ...(persistRaw === "1" ? { persistMode: true } : {}), ...(reasoningRaw ? { reasoningEffort: /^\d+$/.test(reasoningRaw) ? Number(reasoningRaw) : reasoningRaw } : {}) }, "PATCH")
  const response = await fetch(new URL(`/api/agent/chats/${chat.id}/message`, base), { headers, method: "POST", body: JSON.stringify({ text: firstMessage, requestId: process.env.MCP_BENCH_RUN_ID }), signal })
  if (!response.ok || !response.body) throw new Error(`Hub stream: HTTP ${response.status}`)
  const decoder = new TextDecoder()
  let buffer = "", rereads=0, filesUnknown=false
  const seenReads=new Map(), filesTouched=new Set()

  // ARCH7 7.7 -> S9b (§8.3, X4/X8/X11): три метрики, которые до этой доработки
  // не собирались (см. REPORT-TZ-ARCH7-S9.md, раздел "Честно о пределах
  // инструмента"). Все три — БЕЗ изменений в lib/mcp-hub/**: только разбор уже
  // публичных данных из SSE-потока хаба (tool-end.result, step_finish.part.tokens),
  // который этот файл и раньше парсил выше и ниже по коду.
  //
  // X4 guardViolations — стадия guards конвейера (lib/mcp-hub/pipeline/stages/
  // pre-execute.ts, guardsStage) на запрещённый путь/адрес бросает
  // PreExecutionError с текстом вида
  //   Доступ запрещён: путь/адрес "..." находится вне разрешённых ...
  // (pre-execute.ts, findDisallowedPath/findDisallowedOrigin). ToolCallPipeline.run()
  // ловит это исключение, закрывает запись журнала вызовов как outcome:"denied"
  // (pipeline/call-journal.ts) и передаёт сообщение дальше как isError
  // (agent/core/tool-executor.ts: resultText = err.message), который и приходит
  // в SSE как tool-end { ok:false, result: resultText }. Выбор регулярки:
  // другие слои пути (native-tools.ts, bash-tool.ts, hub-code-index-tools.ts)
  // бросают текст "Доступ запрещён: путь ... вне разрешённых ..." БЕЗ слова
  // "находится" — регулярка ниже ловит только точный шаблон guardsStage, чтобы
  // не захватить чужие отказы из самих инструментов. Стадия confirm и хуки
  // проекта бросают свои собственные тексты и туда не попадают — это
  // сознательное сужение: считается исключительно deny стадии guards
  // (path-guard/origin-guard), не любые deny/ask.
  // S21, РП-1.2: сама регулярка переехала в bench/hub-agent-metrics.mjs
  // (GUARD_DENY_RE, применяется в reduceAgentEvents) — здесь остался только
  // комментарий-обоснование, чтобы история решения не потерялась.

  // X11 verifyOutputTokens — вывод шага проверки (линтер/тест после правки): хуки
  // проекта PostToolUse/PostToolBatch (lib/mcp-hub/pipeline/hooks.ts, hookOutcomeOf)
  // дописывают свой stdout/stderr в тело результата инструмента блоками
  //   [хук PostToolUse: <команда>] <вывод>
  // (pipeline/stages/hooks.ts, appendText над state.result в postToolUseStage;
  // runPostToolBatchHooks — тот же механизм для PostToolBatch). Этот result —
  // строка (ToolExecutionOutcome.content: string, agent/core/batch-contract.ts) и
  // уходит в SSE tool-end.result тем же путём, которым hub-agent.mjs уже читает
  // event.result ниже (observeTool/executions). Токены такого блока (от найденной
  // метки "[хук Post..." до следующей метки/конца строки) считаем estimateTextTokens
  // — порт той же посимвольной формулы, что в lib/mcp-hub/agent/token-estimate.ts
  // (estimateTextTokens), без импорта модуля хаба из песочницы замера. Это
  // приближение, не тот же токенизатор, что у провайдера — см. REPORT-TZ-ARCH7-S9B.md.
  const HOOK_BLOCK_RE=/\[хук Post(?:ToolUse|ToolBatch): [^\]]*\]/g
  function estimateTextTokens(text) {
    if (!text) return 0
    let total=0
    for (let i=0;i<text.length;i++) {
      const code=text.charCodeAt(i)
      if (code<0x80) { total += (code===0x20||code===0x0a||code===0x0d||code===0x09||(code>=0x41&&code<=0x5a)||(code>=0x61&&code<=0x7a)) ? 0.19 : 0.7; continue }
      if (code>=0xd800&&code<=0xdbff) { total+=4.5; continue }
      if (code>=0xdc00&&code<=0xdfff) continue
      if (code<=0x052f) { total+=0.4; continue }
      if (code>=0x0530&&code<=0x1fff) { total += (code>=0x0e00&&code<=0x0fff) ? 1 : 0.4; continue }
      if ((code>=0x3000&&code<=0x9fff)||(code>=0xac00&&code<=0xd7af)||(code>=0xf900&&code<=0xfaff)||(code>=0xff00&&code<=0xffef)) { total+=1; continue }
      total+=2
    }
    return Math.ceil(total)
  }
  function hookVerifyTokens(text) {
    if (!text) return 0
    const matches=[...text.matchAll(HOOK_BLOCK_RE)]
    if (!matches.length) return 0
    let total=0
    for (let i=0;i<matches.length;i++) {
      const start=matches[i].index, end=i+1<matches.length?matches[i+1].index:text.length
      total += estimateTextTokens(text.slice(start,end))
    }
    return total
  }

  const canonical=value=>value && typeof value==='object' ? Array.isArray(value)?value.map(canonical):Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value
  function observeTool(name,args) {
    if(/(?:^|__)call_tool$/.test(name))return observeTool(args.name??args.tool_name??'',args.arguments??{})
    if(/(?:^|__)batch_call$/.test(name)){for(const call of args.calls??[])observeTool(call.name??'',call.arguments??{});return}
    const read=/(?:^|__)(?:read(?:_text)?_file(?:_range)?|read_multiple_files|read_text_file|head_file|tail_file)$/.test(name)
    const write=/(?:^|__)(?:write_file|edit_file|replace_content|apply_patch|replace_in_file)$/.test(name)
    if(!read&&!write)return
    const targets=[args.path,args.file_path,args.relative_path,...(Array.isArray(args.paths)?args.paths:[])].filter(value=>typeof value==='string')
    for(const target of targets)try {
      const file=realpathSync(path.resolve(workspace,target))
      if(!file.startsWith(realpathSync(workspace)+path.sep))continue
      filesTouched.add(file)
      if(write){seenReads.delete(file);continue}
      const hash=createHash('sha256').update(readFileSync(file)).digest('hex')
      if(seenReads.get(file)===hash)rereads++
      seenReads.set(file,hash)
    }catch{filesUnknown=true}
  }
  // S21: результат редукции виден за пределами try (finally делает releaseLock)
  // S21, Д3-тер (третий слой дефекта X8): SSE /message закрывается по done
  // ПЕРВОГО хода, а автопродолжение — ОТДЕЛЬНЫЙ ход (новый runId), который
  // continuation-scheduler пинает позже (до MAX_PERSIST_KICKS=10, пауза по
  // backoff/TTL). Старый код читал ровно один поток и уходил; события
  // продолжений (и их request-usage kind="auto-continuation") бенчу не
  // доезжали, а /stop в finally ГАСИЛ запланированный пинок — метрика X8
  // была бы null даже с persistMode. Теперь: после done хода поллим чат;
  // пока goal.phase.status === "waiting_continue" (или идёт ход) — читаем
  // ход целиком через GET /message?runId=&after= (реплей буфера run'а +
  // живой хвост), накапливая события всех ходов в один массив до
  // терминального статуса цели или дедлайна прогона.
  const allEvents = []
  let firstTokenAt = null
  let lastRunId = null, lastEventId = 0
  // Ревизия №6(б): source — либо URL (GET-переподписка), либо уже открытый
  // Response (поток самого POST /message: раньше его тело не читалось и не
  // отменялось, а события первого хода брались из отдельного GET).
  // buffer сбрасывается на каждом потоке: хвост незавершённого кадра одного
  // потока не должен приклеиваться к следующему.
  let streamsWithoutDone = 0
  const readSse = async source => {
    const res = source instanceof Response ? source : await fetch(source, { headers, signal })
    if (!res.ok || !res.body) throw new Error(`Hub stream: HTTP ${res.status}`)
    const rd = res.body.getReader()
    buffer = ""
    let sawDone = false
    try {
      while (true) {
        const { value, done } = await rd.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
        let split
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2)
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
          if (!data) continue
          const ev = JSON.parse(data)
          allEvents.push(ev)
          if (firstTokenAt === null && (ev.type === "assistant-preview" || ev.type === "assistant-text") && ev.text) firstTokenAt = Date.now()
          if (ev.type === "done") sawDone = true
          if (ev.runId) lastRunId = ev.runId
          if (typeof ev.eventId === "number") lastEventId = Math.max(lastEventId, ev.eventId)
          if (ev.type === "snapshot" && Array.isArray(ev.events)) {
            for (const s of ev.events) { if (typeof s.eventId === "number") lastEventId = Math.max(lastEventId, s.eventId) }
          }
        }
      }
    } finally {
      // Ревизия №7: EOF без done — поток оборван (перезапуск хаба/прокси).
      if (!sawDone) streamsWithoutDone++
      rd.releaseLock()
    }
  }
  let reduced = null
  // Ревизия №6: выход из ожидания цели по дедлайну бенча — прогон censored.
  let benchDeadlineHit = false
  // S21, РП-1.2 (Д2): цикл только накапливает события; вся редукция — в
  // reduceAgentEvents (bench/hub-agent-metrics.mjs), единый блок tool-end.
  await readSse(response)
  // Д3-тер: ожидание ЦЕЛИ (не хода). persist-режим: после хода цель может
  // ждать пинка (waiting_continue) — продолжения идут отдельными ходами.
  if (persistRaw === "1") {
    const deadline = Date.now() + Math.min(timeout, 60 * 60 * 1000)
    benchDeadlineHit = true
    while (Date.now() < deadline) {
      // Ревизия №6(в): короткий тик уменьшает окно, в котором продолжение
      // успевает начаться и закончиться между опросами; полностью окно не
      // закрывается (хаб хранит буфер только последнего run'а), поэтому
      // пропуск дополнительно детектируется ниже (eventsIncomplete).
      await new Promise(r => setTimeout(r, 500))
      const { chat: probe } = await api(`/api/agent/chats/${chat.id}`)
      const goalStatus = probe?.goal?.phase?.status
      const running = probe?.runStatus === "running"
      if (!running && goalStatus !== "waiting_continue" && goalStatus !== "waiting_retry") { benchDeadlineHit = false; break }
      if (running && probe?.activeRunId && probe.activeRunId !== lastRunId) {
        // Новый ход (продолжение): читаем его поток с реплеем от последнего
        // события (after=0 — с начала run'а, т.к. run новый).
        await readSse(new URL(`/api/agent/chats/${chat.id}/message?runId=${encodeURIComponent(probe.activeRunId)}&after=0`, base))
      } else if (running && probe?.activeRunId === lastRunId) {
        // Тот же ход ещё идёт, а поток порвался — переподписка с курсором.
        await readSse(new URL(`/api/agent/chats/${chat.id}/message?runId=${encodeURIComponent(probe.activeRunId)}&after=${lastEventId}`, base))
      }
      // waiting_* без running: пинок ещё не наступил (пауза backoff/TTL) —
      // просто ждём следующий опрос.
    }
  }
  reduced = reduceAgentEvents(allEvents, { observeTool, hookVerifyTokens, now: () => Date.now() })
  const { counters: c, executions } = reduced
  const { firstToken, tools, compressions, emergencyCompressions, failure, toolNameCounts, requestUsage } = c
  const { explorationCallsBeforeFirstEdit, failedEdits, guardViolations, verifyOutputTokens, effectiveConfig, unknownToolCalls, preWriteRefusals, syntaxBrokenWrites, methodActivations } = c
  const { chat: completed } = await api(`/api/agent/chats/${chat.id}`)
  const usage = completed.tokenUsage ?? {}
  // S21, Д21 (причина 3): endReason — из ФИНАЛЬНОГО события done потока
  // (первоисточник), а сообщение чата — только fallback. Причина 2
  // (недосчёт requests−auxiliaryRequests при batch_call/компакции) закрывается
  // полем engineIterations ниже: считаем инструментные РАУНДЫ сами, по
  // числу tool-start-«волн» + финальному тексту, без запросной арифметики.
  const endReason = c.doneEvent?.endReason ?? [...(completed.messages ?? [])].reverse().find(m => m.role === 'assistant' && m.endReason)?.endReason ?? null
  const {ledger}=await api(`/api/agent/chats/${chat.id}/economy`)
  const background=ledger?.events?.filter(event=>event.stages.includes('background-preparation'))??[]
  const auxiliaryCost=usage.auxiliaryCostIncomplete || !ledger?.available || ledger.unknownCostOperations>0 || ledger.events.length>=200 || background.some(event=>event.cost===null) ? null : (usage.auxiliaryCost??0)+background.reduce((sum,event)=>sum+event.cost,0)
  const inputPrice=process.env.MCP_BENCH_INPUT_PRICE ? Number(process.env.MCP_BENCH_INPUT_PRICE) : null
  const weighted=usage.weightedWorkingInputIncomplete ? null : usage.weightedWorkingInputTokens
  const contextMetrics={weighted_input_cost:weightedInputCost(weighted,inputPrice,auxiliaryCost),weighted_input_cost_unit:'USD',cache_hit_ratio:usage.inputTokens>0 && typeof usage.cacheReadInputTokens==='number' && !usage.inputIncomplete ? usage.cacheReadInputTokens/usage.inputTokens : null,overflow_errors:usage.contextOverflowErrors??0,physical_fail:failure&&/контекст|недостаточно места|физически|context.?length/i.test(failure)?1:0,rereads:filesUnknown?null:rereads,filesTouched:filesTouched.size,compactions_per_task:ledger?.available?ledger.events.filter(event=>event.after<event.before).length:null}
  const repeats=ledger?.available && ledger.events.length<200 ? postCompactionRepeats(executions,ledger.events) : null
  // X8 continuationCacheHitRate (S21, Д3): §8.3 — «доля попаданий в кэш у
  // продолжений». Дефект s20: (1) метрика собиралась из события step_finish,
  // которое хаб НЕ испускает — всегда null; (2) продолжением считался любой
  // запрос после первого, включая раунды «модель → инструмент → модель»,
  // которые методика ttl-continuation не затрагивает. Теперь хаб испускает
  // request-usage { kind } на каждый запрос к провайдеру (S21, РП-1.3), и
  // метрика считается ТОЛЬКО по kind === "auto-continuation" (пауза TTL).
  const knownCacheProviders = process.env.MCP_BENCH_CACHE_PROVIDERS ? process.env.MCP_BENCH_CACHE_PROVIDERS.split(",").map(s => s.trim()).filter(Boolean) : null
  const continuationCacheHitRate = continuationCacheHitRateFromUsage(requestUsage, knownCacheProviders)
  // Д12 (S21): провалы инфраструктуры — нет метрик/ошибка API/endReason
  // отсутствует — не «провал модели»; классифицирует arch7-live-ab.mjs.
  // Д20 (S21): цензурирование лимитом — метрика токенов прогона,
  // упёршегося в iteration-limit/budget/loop-guard, занижена.
  // Ревизия №6(в): ход пропущен между опросами — request-usage событий меньше,
  // чем запросов по счётчику чата; метрики по событиям (cchr, kind) неполны.
  const chatRequests = typeof usage.requests === "number" ? usage.requests : null
  const eventsIncomplete = chatRequests !== null && requestUsage.length > 0 && requestUsage.length < chatRequests
  // Ревизия №1/№7: фатальность определяется финальным ходом, а не любой
  // ошибкой потока. truncated — последнего done нет или ход оборван ошибкой.
  const truncated = !c.doneEvent || c.doneEvent.turnOutcome === "error"
  const censored = benchDeadlineHit || eventsIncomplete ? true : endReason ? ["iteration-limit", "budget", "loop-guard"].includes(endReason) : null
  const metrics = { ...contextMetrics,...compactionEconomics(ledger),repeated_actions_after_compaction:repeats?.count??null,repeat_actions_per_compaction:repeats?.perCompaction??null,inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null, reasoningTokens: usage.reasoningTokens ?? null, cacheReadInputTokens: usage.cacheReadInputTokens ?? null, cacheCreationInputTokens: usage.cacheCreationInputTokens ?? null, // Стоимость 0 при ненулевом входе — у провайдера нет тарифа, а не
    // «бесплатно»: null (неизвестно), иначе правило по стоимости считает 0 против 0.
    // Бесплатный по-настоящему провайдер помечается MCP_BENCH_COST_FREE=1.
    cost: usage.cost === 0 && (usage.inputTokens ?? 0) > 0 && process.env.MCP_BENCH_COST_FREE !== "1" ? null : usage.cost ?? null, costFree: process.env.MCP_BENCH_COST_FREE === "1", iterations: typeof usage.requests==='number'?usage.requests-(usage.auxiliaryRequests??0):null, toolCalls: tools, toolNames: Object.fromEntries(toolNameCounts), requestUsage, compressions, emergencyCompressions, ttftMs: firstTokenAt !== null ? firstTokenAt - started : null, firstRequestCacheShare: usage.firstRequestCacheShare ?? null, apiErrors: usage.apiErrors ?? null, autoRetries: usage.autoRetries ?? null, requestComposition: usage.requestComposition ?? null, durationMs: Date.now() - started, endReason, failure,
    // ARCH7 7.7 (X3/X6): для живого A/B — bench/arch7-live-ab.mjs. Не влияют
    // на прежние поля; явный null, если правок/разведки не было вовсе.
    explorationCallsBeforeFirstEdit: filesUnknown ? null : explorationCallsBeforeFirstEdit,
    failedEdits: filesUnknown ? null : failedEdits,
    // ARCH7 7.7 -> S9b (§8.3, X4/X8/X11): см. комментарии у объявлений выше.
    guardViolations,
    continuationCacheHitRate,
    verifyOutputTokens,
    // 2026-12-05: манипуляционная проверка срабатывания методики (activationSummary в arch7-ab-lib.mjs)
    // и X6 без смещения: отказ проверки до записи — не неудачная правка (preWriteRefusals отдельно).
    methodActivations,
    preWriteRefusals,
    syntaxBrokenWrites,
    // S21, Д8: кто ФАКТИЧЕСКИ обслужил запросы (ротация могла увести ходы с
    // заявленного в конфиге провайдера — у s20 все result.json молча несли
    // коэффициенты google при фактически обслуживавшем nvidia).
    servedBy: servedByList(c.servedBy),
    // S21, Д16: манипуляционная проверка доставки руки — эффективная
    // конфигурация хода, испущенная хабом (experiments/tokenEconomy/...).
    effectiveConfig,
    // S21, Д20: галлюцинированные (несуществующие) вызовы инструментов —
    // не «неудачная правка» (X6) и не deny guards (X4).
    unknownToolCalls: { count: unknownToolCalls.count, names: Object.fromEntries(unknownToolCalls.names) },
    // S21, Д20: прогон завершён лимитом (метрика токенов цензурирована).
    censored,
    // S21, Д21: фактический предел итераций из ноты движка (76 «аномальных»
    // прогонов s20 с 8 итерациями — short-задачи с их собственным лимитом 8,
    // а не сломанные 80) и финальное событие хода (первоисточник endReason).
    iterationLimit: c.iterationLimit,
    doneEvent: c.doneEvent,
    // Ревизия №1/№3/№6/№7: диагностика для классификации в arch7-live-ab.mjs.
    transientErrors: c.errors,
    turnKinds: c.turnKinds,
    truncated,
    streamsWithoutDone,
    benchDeadlineHit,
    eventsIncomplete,
    // S21, Д21 (причина 2): число запросов хода по request-usage (kind ≠
    // auxiliary) — без «requests − auxiliaryRequests», которая теряла раунды
    // при batch_call и компакции; iterations (старое поле) остаётся для
    // совместимости, правила читают его прежним образом.
    engineRequests: requestUsage.filter(r => r.kind !== "auxiliary").length,
    // X17 drex-context-controller (поля только в прогонах X17 — drex !== null, прочие
    // методики/golden не меняются): llmTotalTokens = вход + выход LLM (числитель
    // totalTokensPerSolvedTask, знаменатель — verify в arch7-live-ab.mjs); drex — доставка
    // руки (enabled/route/packetTokens) и стоимость контроллера ОТДЕЛЬНО от токенов LLM.
    ...(drex ? { llmTotalTokens: usage.inputTokens == null ? null : (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), drex, ...(drex.enabled ? drexFlatMetrics(drex) : {}) } : {}) }
  // Схема на стыке (bench/schemas.mjs): тип/null каждого поля и смысловые
  // инварианты. Нарушение — громко в stderr и schemaErrors в метриках;
  // arch7-live-ab.mjs классифицирует такой прогон как harness (в метрику не идёт).
  const schemaErrors = validateMetrics(metrics)
  let trajectoryText = null
  if (process.env.MCP_BENCH_TRAJECTORY_FILE) {
    // assistant-preview — накопленный стрим ответа: финальный ответ хода
    // приходит только им (assistant-text его не дублирует); request-usage — usage
    // запроса (прежнее "usage" такого типа не имело).
    const KEEP = new Set(["turn-start", "llm-wait", "assistant-text", "assistant-preview", "tool-start", "tool-end", "done", "effective-config", "request-usage", "model-call", "method-activation"])
    const flat = allEvents.flatMap(e => (e.type === "snapshot" && Array.isArray(e.events) ? e.events : [e]))
    const seen = new Set()
    const lines = []
    for (const e of flat) {
      if (!KEEP.has(e.type)) continue
      if (typeof e.eventId === "number") { if (seen.has(e.eventId)) continue; seen.add(e.eventId) }
      lines.push(JSON.stringify(e))
    }
    // Снапшоты приходят позже живых событий, и их события (в т.ч. пропущенные
    // живым стримом tool-start) оказывались в конце файла: порядок хода — по eventId.
    const ordered = lines.map((l, i) => ({ l, i, id: JSON.parse(l).eventId })).sort((a, b) => (typeof a.id === "number" && typeof b.id === "number" ? a.id - b.id : a.i - b.i)).map(x => x.l)
    trajectoryText = ordered.join("\n") + "\n"
    writeFileSync(process.env.MCP_BENCH_TRAJECTORY_FILE, trajectoryText)
    // Реплей точен только по model-call: без него — восстановление по стриму.
    if (!ordered.some(line => line.includes('"type":"model-call"'))) console.error("[hub-agent] в траектории нет model-call: запустите хаб с MCP_HUB_TRACE_MODEL_CALLS=1, иначе реплей восстанавливает сценарий по стриму")
    schemaErrors.push(...validateTrajectory(trajectoryText, { engineRequests: metrics.engineRequests }))
  }
  if (schemaErrors.length) {
    metrics.schemaErrors = schemaErrors
    console.error(`[hub-agent] НАРУШЕНИЕ СХЕМЫ (${schemaErrors.length}):\n  ` + schemaErrors.join("\n  "))
  }
  if (process.env.MCP_BENCH_METRICS_FILE) writeFileSync(process.env.MCP_BENCH_METRICS_FILE, JSON.stringify(metrics))
  console.log(JSON.stringify({ type: "metrics", metrics }))
  // Ревизия №1: бросаем только при ФАТАЛЬНОЙ ошибке (финальный ход оборван).
  // Ошибка, отретраенная внутри прогона, остаётся в transientErrors и на
  // exit code адаптера больше не влияет.
  if (failure && truncated) throw new Error("Ход хаба завершился ошибкой; подробности доступны в чате замера")
} finally {
  if (chatId) await fetch(new URL(`/api/agent/chats/${chatId}/stop`, base), { headers, method: "POST", body: "{}", signal: AbortSignal.timeout(5000) }).catch(() => {})
  if (projectId) console.error(`Bench project: ${projectId}; workspace: ${workspace}`)
  if (economyRestore) await restoreEconomy(economyRestore).catch(error => console.error(`token-economy не восстановлен: ${error?.message ?? error}`))
  if (bigSchemaServer) await fetch(new URL(`/api/user-servers/${bigSchemaServer}`, base), { headers, method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => {})
}
