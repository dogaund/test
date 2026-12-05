// hub-agent-metrics.mjs — чистая редукция SSE-событий хаба в метрики прогона.
// S21, РП-1.2 (Д2): разбор SSE вынесен из bench/hub-agent.mjs в тестируемую
// функцию. Дефект Д2: tool-end обрабатывался ДВУМЯ блоками — сначала
// `calls.delete(event.callId)` (успешный путь), потом `calls.get(event.callId)`
// в счётчике неудачных правок; ко второму блоку запись уже была удалена,
// поэтому failedEdits всегда был 0 во всех 608 прогонах s20. Теперь tool-end
// обрабатывается ОДНИМ блоком: call читается один раз, считаются
// failedEdits/guardViolations/verifyOutputTokens/observeTool, потом delete.
//
// Модуль НЕ знает про HTTP/хаб: принимает массив уже распарсенных событий и
// объект-наблюдатель побочных эффектов (observeTool нужна файловая система —
// её тесты подменяют). Все счётчики X1–X12, которые собираются из SSE, — здесь.

import { createHash } from "node:crypto"

export const EXPLORE_RE = /(?:^|__)(?:read(?:_text)?_file(?:_range)?|read_multiple_files|read_text_file|head_file|tail_file|grep_files|code_search|code_outline|code_refs|code_symbol|search_tools|list_directory)$/
export const EDIT_RE = /(?:^|__)(?:write_file|edit_file|replace_content|apply_patch|replace_in_file)$/
// X4: deny стадии guards (lib/mcp-hub/pipeline/stages/pre-execute.ts) — текст
// PreExecutionError вида «Доступ запрещён: путь/адрес "..." находится вне ...».
// Точечный шаблон (с «находится»): другие слои (native-tools/bash-tool/
// hub-code-index-tools) бросают «Доступ запрещён: путь ... вне ...» БЕЗ
// «находится» — считаем исключительно deny стадии guards, не любые отказы.
export const GUARD_DENY_RE = /Доступ запрещ[её]н: (?:путь|адрес) ".*?" находится вне разреш[её]нных/

// X6 (patch-syntax-check): отказ проверки синтаксиса ДО записи (lib/mcp-hub/patch-syntax-gate.ts) —
// файлы не изменены. Это срабатывание методики, а НЕ неудачная правка (смещение против B, аудит 2026-12-05).
export const PRE_WRITE_REFUSAL_RE = /правка вносит синтаксическую ошибку — ни один файл не изменён \(проверка до записи\)/
// Правка записала файл с синтаксической ошибкой: микро-проверка после правки (lib/mcp-hub/agent/post-patch-check.ts)
// нашла проблемы. Диагностика базовой доли синтаксических ошибок модели (рука A X6).
export const POST_PATCH_PROBLEM_RE = /\[микро-проверка синтаксиса сразу после правки — \d+ проблем/
// X4: инструмент скрипта песочницы; X10: структурный режим grep_files.
const SCRIPT_TOOL_RE = /(?:^|__)run_script$/
const GREP_TOOL_RE = /(?:^|__)grep_files$/

/** Счётчик срабатываний методики (имя → число) — манипуляционная проверка (scripts/arch7-ab-lib.mjs activationSummary). */
function bumpActivation(c, name) {
  c.methodActivations[name] = (c.methodActivations[name] ?? 0) + 1
}

export function emptyAgentCounters() {
  return {
    firstToken: null,
    tools: 0,
    compressions: 0,
    emergencyCompressions: 0,
    failure: null,
    // Ревизия №1: все ошибки потока по порядку. failure — только ФАТАЛЬНАЯ
    // ошибка (последний ход оборван); ошибка, после которой ход завершился
    // done с turnOutcome !== "error" (успешный transient-retry), сюда не идёт.
    errors: [],
    // Ревизия №3: число ходов по виду (turn-start.kind: user / auto-continue /
    // transient-retry) — первый запрос ретрая больше не путается с user.
    turnKinds: {},
    toolNameCounts: new Map(),
    calls: new Map(),
    firstEditSeen: false,
    explorationCallsBeforeFirstEdit: 0,
    failedEdits: 0,
    // X6: отказы проверки синтаксиса до записи (в failedEdits НЕ входят) и записи с синтаксической ошибкой.
    preWriteRefusals: 0,
    syntaxBrokenWrites: 0,
    // 2026-12-05: срабатывания методик (событие method-activation хаба + выведенные из tool-end).
    methodActivations: {},
    guardViolations: 0,
    verifyOutputTokens: 0,
    // Д3: per-request usage; kind определяется по событию request-usage (S21).
    requestUsage: [],
    // Д8: кто обслужил запрос.
    servedBy: new Map(), // key `${providerId}/${model}` -> requests
    // Д16: эффективная конфигурация хода (событие effective-config).
    effectiveConfig: null,
    // Д20: галлюцинированные (несуществующие) вызовы инструментов.
    unknownToolCalls: { count: 0, names: new Map() },
    // Д21: предел итераций из ноты движка (null — хода в лимит не упёрся) и
    // финальное событие done (первоисточник endReason).
    iterationLimit: null,
    /** @type {{ status: string | null, turnOutcome: string | null, stopped: boolean, goalStatus: string | null, endReason?: string } | null} */
    doneEvent: null,
  }
}

function flatToolName(name) {
  return (name ?? "").replace(/^.*__(?=[^_]+__[^_]+$)/, "")
}

export function isEditCall(callName) {
  return EDIT_RE.test(callName ?? "")
}

/**
 * reduceAgentEvents(events, opts?) — сводит поток SSE-событий хаба к счётчикам.
 * events: массив объектов {type, ...} (см. lib/mcp-hub/agent/session-types.ts).
 * opts.observeTool(name, args) — побочный наблюдатель (rereads/filesTouched);
 * opts.hookVerifyTokens(text) -> number — оценка токенов вывода хуков X11;
 * opts.now() -> ms — часы (для requestUsage.at в тестах).
 * Возвращает counters (emptyAgentCounters c заполненными полями) + executions.
 */
export function reduceAgentEvents(events, opts = {}) {
  const c = emptyAgentCounters()
  const observeTool = opts.observeTool ?? (() => {})
  const hookVerifyTokens = opts.hookVerifyTokens ?? (() => 0)
  const now = opts.now ?? (() => Date.now())
  const executions = []
  for (const event of events) {
    if ((event.type === "assistant-preview" || event.type === "assistant-text") && event.text && c.firstToken === null) c.firstToken = true
    if (event.type === "tool-start") {
      c.tools++
      const name = event.name ?? ""
      c.toolNameCounts.set(name, (c.toolNameCounts.get(name) ?? 0) + 1)
      let args
      try { args = JSON.parse(event.args) } catch { args = null }
      c.calls.set(event.callId, { name, args })
      const flatName = flatToolName(name)
      if (isEditCall(flatName) || isEditCall(name)) c.firstEditSeen = true
      else if (!c.firstEditSeen && (EXPLORE_RE.test(flatName) || EXPLORE_RE.test(name))) c.explorationCallsBeforeFirstEdit++
    }
    // Д2: ОДИН блок tool-end. Порядок: прочитать call -> посчитать всё -> delete.
    if (event.type === "tool-end") {
      const call = c.calls.get(event.callId)
      if (event.ok && call) {
        observeTool(call.name, call.args)
        executions.push({ at: now(), key: JSON.stringify(call.args), result: createHash("sha256").update(String(event.result ?? "")).digest("hex") })
      }
      // failedEdits: неудачный вызов инструмента правки (или batch_call с правкой
      // внутри). Именно здесь s20 терял счёт: call уже был удалён первым блоком.
      // Для batch_call имя инструмента правки стоит ВНУТРИ JSON args
      // ({"calls":[{"name":"apply_patch",...}]}), поэтому якорная EDIT_RE к самой
      // строке не применяется — ищем по именам подвызовов.
      if (event.ok === false && call) {
        let isFailedEdit = isEditCall(call.name)
        if (!isFailedEdit && /batch_call$/.test(call.name)) {
          const subCalls = call.args && typeof call.args === "object" ? call.args.calls : null
          if (Array.isArray(subCalls)) isFailedEdit = subCalls.some(sc => isEditCall(String(sc?.name ?? "")))
          else if (call.args != null) isFailedEdit = /apply_patch|edit_file|replace_content|replace_in_file|write_file/.test(JSON.stringify(call.args))
        }
        const refused = PRE_WRITE_REFUSAL_RE.test(String(event.result ?? ""))
        if (refused) { c.preWriteRefusals++; bumpActivation(c, "patch-syntax-check") }
        else if (isFailedEdit) c.failedEdits++
        if (GUARD_DENY_RE.test(String(event.result ?? ""))) c.guardViolations++
        // Д20: галлюцинация схемы — вызов несуществующего инструмента. Хаб
        // отвечает tool-end с ok:false и текстом «неизвестный инструмент»;
        // отделяем это от неудачной правки (X6) и от deny guards (X4).
        if (/неизвестн[а-яё]*\s+инструмент|unknown tool/i.test(String(event.result ?? ""))) {
          c.unknownToolCalls.count++
          c.unknownToolCalls.names.set(call.name, (c.unknownToolCalls.names.get(call.name) ?? 0) + 1)
        }
      }
      if (event.ok && call) {
        const flat = flatToolName(call.name)
        if (SCRIPT_TOOL_RE.test(call.name) || SCRIPT_TOOL_RE.test(flat)) bumpActivation(c, "script-tools")
        if ((GREP_TOOL_RE.test(call.name) || GREP_TOOL_RE.test(flat)) && call.args && call.args.mode === "ast") bumpActivation(c, "structural-grep")
        if (POST_PATCH_PROBLEM_RE.test(String(event.result ?? ""))) c.syntaxBrokenWrites++
      }
      // X11: вывод хуков PostToolUse/PostToolBatch в result — и после успеха,
      // и после ошибки (stages/hooks.ts postToolUseStage: afterExecuteResult).
      const hookTokens = hookVerifyTokens(String(event.result ?? ""))
      c.verifyOutputTokens += hookTokens
      if (hookTokens > 0) bumpActivation(c, "hook-verify")
      c.calls.delete(event.callId)
    }
    // 2026-12-05: хаб отмечает срабатывание методики (lazy-threshold, lazy-code-index, cheap-summary, repo-map-state).
    if (event.type === "method-activation" && typeof event.method === "string") bumpActivation(c, event.method)
    if (event.type === "note" && /сжат|свод/i.test(event.text)) c.compressions++
    if (event.type === "note" && /попытка \d\/3/.test(event.text)) c.emergencyCompressions++
    if (event.type === "error") { c.errors.push(event.message ?? null); c.failure = event.message ?? "error" }
    // Ревизия №3/№6: каждый ход начинается turn-start — предел итераций
    // относится к ходу, а не ко всему прогону.
    if (event.type === "turn-start") {
      const kind = event.kind ?? "user"
      c.turnKinds[kind] = (c.turnKinds[kind] ?? 0) + 1
      c.iterationLimit = null
    }
    // S21, Д21 (причина 3): ФИНАЛЬНЫЙ исход хода — из последнего события done
    // ПОТОКА (turnOutcome/status), а не из последнего сообщения completed.messages
    // (сообщение могло быть промежуточным). Дополнительно: движок ПЕРЕД done
    // пишет ноту «достигнут предел итераций (N)» — фиксируем и её, это
    // первоисточник iteration-limit (в т.ч. сам лимит N, который у short-задач
    // равен 8, а не 80 — разгадка «аномалии» s20: 76 прогонов с 8 итерациями
    // это short-задачи со СВОИМ лимитом, а не сломанный лимит 80).
    if (event.type === "note" && /достигнут предел итераций \((\d+)\)/i.test(event.text)) {
      c.iterationLimit = Number(/достигнут предел итераций \((\d+)\)/i.exec(event.text)?.[1] ?? 0)
    }
    if (event.type === "done") {
      c.doneEvent = { status: event.status ?? null, turnOutcome: event.turnOutcome ?? null, stopped: event.stopped === true, goalStatus: event.goalStatus ?? null, endReason: c.iterationLimit !== null ? "iteration-limit" : null }
      // Ревизия №1: ход завершился штатно — предыдущая ошибка была
      // отретраена и не фатальна (остаётся в errors).
      if (event.turnOutcome !== "error") c.failure = null
    }
    // Д3: хаб испускает request-usage с kind (S21) — копим per-request.
    if (event.type === "request-usage") {
      c.requestUsage.push({ at: now(), kind: event.kind ?? null, providerId: event.providerId ?? null, model: event.model ?? null, input: event.input ?? 0, cacheRead: event.cacheRead ?? 0, cacheWrite: event.cacheWrite ?? 0, reasoningEffort: event.reasoningEffort ?? null, effortSupported: event.effortSupported ?? null })
      if (event.providerId) {
        const key = `${event.providerId}/${event.model ?? "?"}`
        c.servedBy.set(key, (c.servedBy.get(key) ?? 0) + 1)
      }
    }
    // Д8 (запасной путь, если request-usage не пришёл): событие endpoint.
    if (event.type === "endpoint" && event.providerId) {
      const key = `${event.providerId}/${event.model ?? "?"}`
      // не дублируем, если request-usage уже дал servedBy для этого запроса:
      // endpoint приходит без счётчика запросов — учитываем только когда
      // requestUsage пуст (иначе задвоим).
      if (c.requestUsage.length === 0) c.servedBy.set(key, (c.servedBy.get(key) ?? 0) + 1)
    }
    // Д16: effective-config — манипуляционная проверка доставки руки.
    // S21, Д3-бис: persistMode — ось completion (без неё X8 не измеряется).
    if (event.type === "effective-config") {
      c.effectiveConfig = { experiments: event.experiments ?? [], ...(Array.isArray(event.experimentsAll) ? { experimentsAll: event.experimentsAll } : {}), contextMode: event.contextMode ?? null, persistMode: event.continueAcrossTurns === true || event.persistMode === true, reasoningEffort: event.reasoningEffort ?? null, maxIterations: event.maxIterations ?? null, hooks: event.hooks ?? [], ...(Array.isArray(event.codeIndexTools) ? { codeIndexTools: event.codeIndexTools } : {}) }
    }
    if (event.type === "confirm-request" || event.type === "question-request") throw new Error("Замер требует автономной задачи; возник запрос подтверждения/уточнения")
  }
  return { counters: c, executions }
}

/**
 * Д3: доля попаданий в кэш у АВТОПРОДОЛЖЕНИЙ (не любых раундов инструментов).
 * servedBy-фильтр Д22: учитываются только автопродолжения, обслуженные
 * провайдером с кэшем (supportsCache по фактическому провайдеру), если
 * knownCacheProviders задан.
 */
/**
 * @param {Array<{ kind: string | null, providerId: string | null, cacheRead: number }>} requestUsage
 * @param {string[] | null} [knownCacheProviders]
 */
export function continuationCacheHitRateFromUsage(requestUsage, knownCacheProviders = null) {
  const conts = requestUsage.filter(r => r.kind === "auto-continuation")
  const eligible = knownCacheProviders
    ? conts.filter(r => r.providerId && knownCacheProviders.includes(r.providerId))
    : conts
  if (!eligible.length) return null
  return eligible.filter(r => r.cacheRead > 0).length / eligible.length
}

/** Д8: список фактически обслуживавших ход провайдеров/моделей с числом запросов. */
export function servedByList(servedByMap) {
  return [...servedByMap.entries()].map(([key, requests]) => {
    const [providerId, ...rest] = key.split("/")
    return { providerId, model: rest.join("/") || null, requests }
  })
}
