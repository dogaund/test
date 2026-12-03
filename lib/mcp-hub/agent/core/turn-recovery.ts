import type { ChatMessage, ToolDef } from "../../protocol"
import type { AgentChat, AgentProject } from "../types"
import type { ActiveRun, EndpointLease, AgentEvent } from "../session-types"
import { MAX_RATE_WAITS, MAX_RATE_WAIT_MS, MAX_ENDPOINT_SWITCHES, isRateLimitError, rateLimitWaitMs, abortableSleep, isTooLargeError, statedRequestedTokens } from "../session-utils"
import { TurnTranscript } from "./transcript"
import type { TurnState } from "./turn-state"
import { ContextBudget, budgetForProvider } from "../context-budget"
import { emergencyQualityPolicy } from "./context-engine"
import { emergencyPhysicalTrim } from "./context-helpers"
import { emergencyCompaction, canEmergencyCompact, emergencyTarget } from "../emergency-compaction"
import { contextFailure } from "../context-overflow"
import { archiveContextAsync } from "../context-archive"
import { ProviderError } from "../../delegate/llm-client"
import { LocalQuotaWaitError } from "../../delegate/request-accounting"

/**
 * ТЗ-АРХ-2 (§3.1/§3.2): единый движок восстановления после ошибки запроса
 * хода (ранее ~430-строчный catch-блок цикла session.ts). Классифицирует
 * сбой (429/окно/TPM/tools-unsupported/сеть), ждёт квотные окна, выполняет
 * реактивный каскад сжатия (phase-1 → аварийная выжимка) и ротацию
 * эндпоинтов; цикл хода применяет только возвращённое ДЕЙСТВИЕ:
 *   - "finish-aborted"   — ход снят по Стопу (finishRun(aborted));
 *   - "retry-iteration"  — повтор той же итерации (iter--, continue turnLoop);
 *   - "next-iteration"   — следующая итерация (после смены эндпоинта);
 *   - "throw"            — фатальная ошибка хода (проброс наружу цикла).
 */

export interface TurnRecoveryParams {
  error: unknown
  run: ActiveRun
  chat: AgentChat
  project: AgentProject
  transcript: TurnTranscript
  messages: ChatMessage[]
  tools: ToolDef[]
  /** ТЗ-АРХ-3 (P0-5): ЕДИНЫЙ владелец аренды/роли хода — все смены модели
   * пишут сюда (прежде leaseRef+poolRole позволяли откатить перехват). */
  turn: TurnState
  counters: { switches: number; rateWaits: number }
  modelRetryAt: Map<string, number>
  providerRetryAt: Map<string, number>
  quotaRejectedPairs: Set<string>
  emergency: { count: number; tokensAfter: number }
  contextBudgets: Map<string, ContextBudget>
  currentUserMessage?: ChatMessage
  forcedModel: string | null
  requireVision: boolean
  estimateTokens: () => number
  emit: (event: AgentEvent) => void
  acquire: (pool: "worker" | "router", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean; exclude?: string | string[]; excludePairs?: string[]; excludeProviders?: string[]; maxOutputTokens?: number }) => EndpointLease | null
  explainAcquire?: (pool: "worker" | "router", tokens: number, forced: string | null, opts?: { requireVision?: boolean; requireTools?: boolean }) => { toolCapable: number; total?: number; earliestReadyAt: number | null } | undefined
  markToolsUnsupported?: (providerId: string, model: string) => void
  logger: { info: (message: string) => void; warn: (message: string) => void }
  preview: () => string
}

export type TurnRecoveryAction =
  | { kind: "finish-aborted"; switches: number; rateWaits: number }
  | { kind: "retry-iteration"; switches: number; rateWaits: number }
  | { kind: "next-iteration"; switches: number; rateWaits: number }
  | { kind: "throw"; error: unknown; switches: number; rateWaits: number }

export async function recoverFromRequestError(params: TurnRecoveryParams): Promise<TurnRecoveryAction> {
  const counters = params.counters
  const modelRetryAt = params.modelRetryAt
  const providerRetryAt = params.providerRetryAt
  const quotaRejectedPairs = params.quotaRejectedPairs
        // Запрос завершился ошибкой — начинается обработка ошибки/ротация.
        // Тоже фаза «process» со сторожевым сроком: паузы ротации перекроют
        // его своими «wait»-дедлайнами, а следующий запрос — своим.
        params.emit({
          type: "llm-wait",
          deadlineAt: Date.now() + params.turn.lease.requestTimeoutMs,
          phase: "process",
        })
        if (params.run.abort.signal.aborted) return { kind: "finish-aborted" as const, switches: counters.switches, rateWaits: counters.rateWaits }
        const localQuotaWait = params.error instanceof LocalQuotaWaitError
        params.run.nextRequestReason = localQuotaWait ? "Повтор после локального ожидания квоты" : params.error instanceof ProviderError ? `Повтор после HTTP ${(params.error as ProviderError).status}` : "Повтор после ошибки соединения"
        params.emit({ type: "assistant-preview", text: "" })
        if (params.preview()) params.emit({ type: "note", text: "Поток ответа прерван. Незавершённый вариант сброшен перед повтором." })
        // ТЗ-3 (B8, дефект D-08): разбор ошибки — ДО lease.failure. При
        // переполнении окна (400/413 window/request-bytes, НЕ минутная квота
        // TPM) эндпоинт полностью исправен: сначала — реактивное in-place
        // сжатие истории на ТЕКУЩЕЙ модели (Codex #7808 / Hermes
        // Provider-proven overflow), и только если оно не помогло — штраф
        // эндпоинта и смена модели. Прежний безусловный lease.failure ронял
        // здоровый эндпоинт в откат ротации и сбрасывал прогретый prompt cache.
        const errMsg = params.error instanceof Error ? params.error.message : String(params.error)
        const failure = contextFailure(params.error)
        if(failure.kind==='window' || failure.kind==='request-bytes')params.run.usageMeter.contextOverflow()
        if(failure.kind==='window' && Number.isSafeInteger(failure.windowTokens) && failure.windowTokens!>0) {
          params.turn.lease.contextTokens=Math.min(params.turn.lease.contextTokens,failure.windowTokens!)
          params.contextBudgets.get(`${params.turn.lease.providerId}/${params.turn.lease.model}`)?.learnWindow(failure.windowTokens!)
        }
        // «Запрос не влез» (413/400 по размеру): аренда должна знать ЧЕСТНЫЙ
        // размер — провайдер назвал его точнее нашей оценки (Requested N).
        const tooLarge = isTooLargeError(errMsg) || failure.kind === 'rate-limit' && /HTTP\s+413\b/i.test(errMsg)
        if (tooLarge && failure.requestLimit !== undefined && Number.isSafeInteger(failure.requestLimit) && failure.requestLimit > 0) params.contextBudgets.get(`${params.turn.lease.providerId}/${params.turn.lease.model}`)?.setRequestLimit(failure.requestLimit)
        let neededTokens = tooLarge ? Math.max(params.estimateTokens(), statedRequestedTokens(errMsg)) : params.estimateTokens()
        // Сбой эндпоинта — не приговор ходу: пробуем следующий из пула, как
        // делает делегат. Переключение по 429 БЕСПЛАТНО: квотный отказ —
        // штатная ротация, а не признак умирающего эндпоинта; лимит
        // переключений тратят только настоящие сбои (5xx, битый ключ).
        const rateLimited = isRateLimitError(params.error)
        // «Модель не умеет tool calling» (400 tools-unsupported) — не сбой, а
        // ПОСТОЯННОЕ свойство пары provider+model: агент всегда шлёт инструменты,
        // и этот эндпоинт не обслужит его никогда. Лечится как у воркера (Д35):
        // пара помечается в конфиге и уходит из ротации навсегда, а переключение
        // БЕСПЛАТНО — иначе заведомо непригодная модель сжигала бы лимит
        // переключений, и ход умирал бы с этим 400 (живой случай), хотя в пуле
        // оставались рабочие модели.
        const toolsUnsupported = params.error instanceof ProviderError && (params.error as ProviderError).kind === "tools-unsupported"
        if (toolsUnsupported) {
          params.markToolsUnsupported?.(params.turn.lease.providerId, params.turn.lease.model)
          params.emit({
            type: "note",
            text: `${params.turn.lease.providerId}/${params.turn.lease.model} не поддерживает tool calling — исключена из ротации`,
          })
        }
        // Минутная токеновая квота (groq: 413 «tokens per minute, Limit N»)
        // по своей природе — rate limit, а не свойство запроса: ЭТОТ эндпоинт
        // не примет такой запрос никогда (лимит меньше запроса), но остальному
        // пулу он по силам. Переключение бесплатно, как у 429, и упавшая пара
        // обязательно исключается из следующей аренды — иначе скоринг выбирал
        // её же, и ход умирал с ложным «не влезает в лимиты» при полном пуле
        // nvidia (живой случай: TPM 6000 < Requested 6911).
        const minuteQuota = tooLarge && /tokens?\s+per\s+minute|\bTPM\b/i.test(errMsg)
        // Явная аннотация обязательна: без неё TS видит цикл вывода
        // failedPair → candidate → next → lease → failedPair (TS7022).
        const failedPair: string = `${params.turn.lease.providerId}/${params.turn.lease.model}`
        const planCode = params.error instanceof ProviderError ? (params.error as ProviderError).responseDetails?.providerCode : undefined
        const accountRejected = planCode === "1005" || planCode === "model-not-entitled"
        // ТЗ-3 (B8): переполнение окна/байтов без TPM и постоянных дефектов —
        // эндпоинт здоров: lease.failure откладывается до перехода к смене
        // эндпоинта или финальной ошибке (failLease).
        const overflowWithoutQuota = tooLarge && !minuteQuota && !toolsUnsupported && !accountRejected
        let leaseFailed = false
        const failLease = () => { if (!leaseFailed) { params.turn.lease.failure(params.error); leaseFailed = true } }
        if (!overflowWithoutQuota) failLease()
        if (accountRejected) quotaRejectedPairs.add(failedPair)
        // Account/verification rejections do not heal by choosing the same endpoint.
        if (["3007", "3012"].includes(planCode ?? "") || accountRejected && params.forcedModel) return { kind: "throw" as const, error: params.error, switches: counters.switches, rateWaits: counters.rateWaits }
        if (rateLimited) {
          const retryAt = Date.now() + rateLimitWaitMs(params.error)
          modelRetryAt.set(failedPair, retryAt)
          if (params.error instanceof LocalQuotaWaitError && (params.error as LocalQuotaWaitError).scope === "provider") {
            providerRetryAt.set(params.turn.lease.providerId, retryAt)
          }
          const reason = localQuotaWait
            ? "Локальное ограничение хаба (" + errMsg.slice(0, 140) + "). Запрос к провайдеру не отправлен"
            : "Лимит запросов провайдера (429)"
          const acquireReady = () => {
            const now = Date.now()
            const excludePairs = [...modelRetryAt].filter(([, until]) => until > now).map(([pair]) => pair)
            excludePairs.push(...quotaRejectedPairs)
            const excludeProviders = [...providerRetryAt].filter(([, until]) => until > now).map(([provider]) => provider)
            const candidate = params.acquire(params.turn.poolRole, neededTokens, params.forcedModel, {
              requireVision: params.requireVision, requireTools: params.tools.length > 0, excludePairs, excludeProviders,
            })
            if (!candidate || excludePairs.includes(candidate.providerId + "/" + candidate.model) || excludeProviders.includes(candidate.providerId)) return null
            return candidate
          }

          let next = acquireReady()
          while (!next && counters.rateWaits < MAX_RATE_WAITS) {
            const now = Date.now()
            const deadlines = [...modelRetryAt].map(([pair, until]) => {
              const provider = pair.slice(0, pair.indexOf("/"))
              return Math.max(until, providerRetryAt.get(provider) ?? 0)
            }).filter(until => until > now)
            const readiness = params.explainAcquire?.(params.turn.poolRole, neededTokens, params.forcedModel, { requireVision: params.requireVision, requireTools: params.tools.length > 0})
            const readyAt = readiness?.earliestReadyAt ?? 0
            const waitMs = deadlines.length
              ? Math.min(...deadlines) - now
              : readyAt > now ? readyAt - now : rateLimitWaitMs(params.error)
            if (waitMs > MAX_RATE_WAIT_MS) break

            counters.rateWaits++
            params.emit({type: "note", text: reason + ". Жду " + Math.ceil(waitMs / 1000) + " с (" + counters.rateWaits + "/" + MAX_RATE_WAITS + ")"})
            params.emit({type: "llm-wait", deadlineAt: now + waitMs, phase: "wait"})
            await abortableSleep(waitMs, params.run.abort.signal)
            if (params.run.abort.signal.aborted) return { kind: "retry-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
            next = acquireReady()
          }
          if (!next) {
            params.emit({type: "note", text: reason + ". Доступного эндпоинта в пределах ожидания нет"})
            return { kind: "throw" as const, error: params.error, switches: counters.switches, rateWaits: counters.rateWaits }
          }

          const nextPair = next.providerId + "/" + next.model
          const action = nextPair !== failedPair
            ? "эндпоинт сменён: " + failedPair + " → " + nextPair
            : next.keyId !== params.turn.lease.keyId ? "сменён ключ модели " + failedPair : "повтор после ожидания: " + failedPair
          params.emit({type: "note", text: action + " — " + reason})
          params.turn.switchLease(next)
          params.emit({type: "endpoint", providerId: next.providerId, model: next.model})
          return { kind: "retry-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
        }

        // ТЗ-3 (B8, дефект D-08): каскад реактивного in-place сжатия на ТЕКУЩЕЙ
        // модели — ПЕРЕД веткой смены эндпоинта. Порядок: бережное физическое
        // сжатие phase-1 (retrofitArtifacts уже отработал выше по ходу хаба;
        // здесь — compactPhysically с replaceStale) → аварийное сжатие → смена
        // модели с neededTokens по УЖЕ СЖАТОЙ истории. Для минутной квоты TPM
        // сжатие контекста бессмысленно — сразу смена эндпоинта.
        if (overflowWithoutQuota && !params.run.abort.signal.aborted) {
          const emergencyBudget=params.contextBudgets.get(`${params.turn.lease.providerId}/${params.turn.lease.model}`) ?? budgetForProvider(params.turn.lease.client.provider,params.turn.lease.contextTokens,params.turn.lease.maxOutputTokens)
          emergencyBudget.observeOverflow(params.messages, params.tools,errMsg)
          const emergencyCount=(value:ChatMessage[])=>emergencyBudget.estimate(value,params.tools)
          const emergencyPolicy=emergencyQualityPolicy(emergencyBudget,emergencyCount(params.messages))
          const emergencyLimit = emergencyTarget(emergencyPolicy.R, emergencyBudget.snapshot(0).inputLimit, params.emergency.count)
          const modelInputLimit = emergencyBudget.snapshot(0).inputLimit
          // Шаг 1: бережное физическое сжатие phase-1 (заглушки наблюдений/команд,
          // stale-reads, дубликаты) — без LLM, сохраняет якоря и evidence.
          const evictedPhys: ChatMessage[] = []
          const phys = emergencyPhysicalTrim({ messages: params.messages, limit: emergencyLimit, target: Math.min(emergencyPolicy.R, emergencyLimit), count: emergencyCount, archive: message => { evictedPhys.push(message) } })
          if (phys.after < phys.before) {
            await Promise.all(evictedPhys.map(message => archiveContextAsync(params.run.chatId, message)))
            params.transcript.replaceAll(...phys.messages)
          }
          if (phys.after < phys.before && phys.after <= modelInputLimit) {
            params.emit({ type: "note", text: `история сжата (phase-1) после превышения окна модели (${phys.before} → ${phys.after} ток.); повтор на той же модели ${failedPair}` })
            return { kind: "retry-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
          }
          // Шаг 2: аварийное сжатие (скриптовая выжимка середины) на той же модели.
          if (canEmergencyCompact(params.emergency, emergencyCount(params.messages), emergencyLimit)) {
            const evicted: ChatMessage[] = []
            const reduced = emergencyCompaction(params.messages, params.currentUserMessage, emergencyLimit, emergencyCount, message => { evicted.push(message) })
            if (reduced) {
              await Promise.all(evicted.map(message => archiveContextAsync(params.run.chatId, message)))
              params.transcript.replaceAll(...reduced)
              params.emergency.count++
              params.emergency.tokensAfter = emergencyCount(params.messages)
              if (emergencyCount(params.messages) <= modelInputLimit) {
                params.emit({ type: "note", text: `история сжата после ошибки размера запроса (сжатие ${params.emergency.count}); повтор на той же модели ${failedPair}` })
                return { kind: "retry-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
              }
            }
          }
          // Шаг 3: локально не влезает — смена модели по сжатой истории.
          neededTokens = params.estimateTokens()
        }

        if (toolsUnsupported || minuteQuota || counters.switches < MAX_ENDPOINT_SWITCHES) {
          if (!toolsUnsupported && !minuteQuota) counters.switches++
          // ТЗ-3 (B8): штрафуем эндпоинт только при переходе к смене (при
          // переполнении окна он здоров — сжатие выше уже попробовали).
          failLease()
          // params.requireVision обязателен и здесь: без него после первого сбоя ход
          // тихо уехал бы на модель, которая приложенную картинку не видит.
          // exclude: та же модель подряд разрешена, лишь когда она в пуле
          // единственная (мягкий фильтр в сервисе); для минутной квоты повтор
          // на ней бессмыслен всегда — запрос больше её лимита.
          const candidate = params.acquire(params.turn.poolRole, neededTokens, params.forcedModel, {
            requireVision: params.requireVision, requireTools: params.tools.length > 0,
            exclude: failedPair,
          })
          // Для минутной квоты та же пара непригодна ПРИНЦИПИАЛЬНО (запрос
          // больше её лимита): мягкий фильтр мог вернуть её как единственную —
          // отбрасываем, иначе цикл бился бы об неё вечно (413 → та же → 413…).
          // Ошибка размера не лечится повтором на той же паре: мягкий фильтр
          // пула возвращает единственную модель снова, и ход крутился бы по
          // «смене» эндпоинта на самого себя, не дойдя до аварийного сжатия.
          const sameModelTooLarge = tooLarge && !!candidate && `${candidate.providerId}/${candidate.model}` === failedPair
          const next =
            candidate && (sameModelTooLarge || (minuteQuota || accountRejected) && `${candidate.providerId}/${candidate.model}` === failedPair || quotaRejectedPairs.has(`${candidate.providerId}/${candidate.model}`)) ? null : candidate
          if (next) {
            params.turn.switchLease(next)
            // Причина смены ОБЯЗАНА быть в заметке: голое «эндпоинт сменён»
            // выглядело как беспричинная чехарда моделей (живой случай:
            // смена после каждого инструмента — на деле 429 от бесплатных
            // провайдеров на каждом запросе). Классифицируем по-человечески,
            // сырой текст ошибки — хвостом, укороченный.
            const reason = minuteQuota
                ? "запрос не влезает в минутную токен-квоту модели"
                : tooLarge
                  ? "запрос не влезает в контекст модели"
                  : toolsUnsupported
                    ? "модель не поддерживает tool calling"
                    : /timeout|таймаут|abort/i.test(errMsg)
                      ? "таймаут запроса"
                      : `сбой: ${errMsg.slice(0, 140)}`
            params.emit({
              type: "note",
              text: `эндпоинт сменён: ${failedPair} → ${next.providerId}/${next.model} — ${reason}`,
            })
            params.emit({ type: "endpoint", providerId: next.providerId, model: next.model })
            return { kind: "next-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
          }
        }
        // Сюда с toolsUnsupported и без next. Null от acquire — это ДВЕ разные
        // беды с разными действиями, и без диагностики они неразличимы (живой
        // случай: пул с 23 tool-моделями, а ошибка хода врала «ни одна не умеет
        // инструменты»). Спрашиваем у сервиса, что на самом деле:
        // tool-моделей нет вовсе → менять состав пула; есть, но в кулдаунах/
        // лимитах → подождать освобождения и продолжить, не тратя переключения.
        if (toolsUnsupported) {
          const info = params.explainAcquire?.(params.turn.poolRole, params.estimateTokens(), params.forcedModel, { requireVision: params.requireVision, requireTools: params.tools.length > 0 })
          if (info && info.toolCapable > 0) {
            if (counters.rateWaits < MAX_RATE_WAITS) {
              counters.rateWaits++
              // Ожидание не раньше 3с (джиттер ротатора) и не дольше 60с за раз:
              // длинные окна добираются следующими итерациями, у которых свой
              // счётчик до MAX_RATE_WAITS — вечного зависания не будет.
              const waitMs = Math.min(Math.max((info.earliestReadyAt ?? Date.now()) - Date.now(), 3000), 60_000)
              params.emit({
                type: "note",
                text:
                  `модель исключена (без tool calling), пригодные есть (${info.toolCapable}), но все ` +
                  `в кулдаунах/лимитах — жду ${Math.round(waitMs / 1000)} с (${counters.rateWaits}/${MAX_RATE_WAITS})`,
              })
              // llm-wait с фазой «wait»: без него UI на время паузы терял
              // модель и таймер, и ожидание выглядело зависанием.
              params.emit({ type: "llm-wait", deadlineAt: Date.now() + waitMs, phase: "wait" })
              await abortableSleep(waitMs, params.run.abort.signal)
              // Пауза кончилась — не гасить отсчёт (deadlineAt: null), а дать
              // фазе обработки сторожевой срок: гашение оставляло UI со
              // секундомером «уже M:SS» до следующего запроса (живой случай
              // 13.08.2026 — «обрабатывает результаты… уже 0:12» без отсчёта).
              // Следующий запрос перекроет срок своим дедлайном.
              params.emit({ type: "llm-wait", deadlineAt: Date.now() + params.turn.lease.requestTimeoutMs, phase: "process" })
              if (!params.run.abort.signal.aborted) {
                const rested = params.acquire(params.turn.poolRole, params.estimateTokens(), params.forcedModel, { requireVision: params.requireVision, requireTools: params.tools.length > 0 })
                if (rested) {
                  params.turn.switchLease(rested)
                  params.emit({ type: "endpoint", providerId: rested.providerId, model: rested.model })
                  return { kind: "next-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
                }
              }
            }
            return { kind: "throw" as const, error: new Error(
              `в пуле есть модели с tool calling (${info.toolCapable}), но все временно недоступны ` +
                `(кулдауны 429/лимиты провайдера). Подождите минуту и повторите запрос.`,
            ), switches: counters.switches, rateWaits: counters.rateWaits }
          }
          return { kind: "throw" as const, error: new Error(
            params.forcedModel
              ? `выбранная модель ${params.forcedModel} не поддерживает вызов инструментов, а агент без них ` +
                `работать не может. Выберите в селекторе модель с поддержкой tool calling или переключитесь на auto.`
              : "ни одна модель в пуле не умеет вызывать инструменты — агент без них работать не может. " +
                "Добавьте в пул модель с поддержкой tool calling и повторите запрос.",
          ), switches: counters.switches, rateWaits: counters.rateWaits }
        }
        // Пул не дал эндпоинта под такой размер (или переключения исчерпаны).
        // Если причина — размер запроса, сжимаем историю существующей лестницей
        // (прунинг + скриптовая выжимка) и повторяем: ответ вместо сырого 413.
        const emergencyBudget=params.contextBudgets.get(`${params.turn.lease.providerId}/${params.turn.lease.model}`) ?? budgetForProvider(params.turn.lease.client.provider,params.turn.lease.contextTokens,params.turn.lease.maxOutputTokens)
        emergencyBudget.observeOverflow(params.messages, params.tools, errMsg2(params.error))
        const emergencyCount=(value:ChatMessage[])=>emergencyBudget.estimate(value,params.tools)
        const emergencyPolicy=emergencyQualityPolicy(emergencyBudget,emergencyCount(params.messages))
        const emergencyLimit = emergencyTarget(emergencyPolicy.R, emergencyBudget.snapshot(0).inputLimit, params.emergency.count)
        if (tooLarge && canEmergencyCompact(params.emergency, emergencyCount(params.messages), emergencyLimit)) {
          // Аварийный локальный шаг после 413: сохраняем начало задачи и
          // последние обмены, а среднюю часть заменяем короткой выжимкой.
          // Исходная история чата остаётся в хранилище и доступна пользователю.
          const evicted: ChatMessage[] = []
          const reduced = emergencyCompaction(params.messages, params.currentUserMessage, emergencyLimit, emergencyCount, message => { evicted.push(message) })
          if (reduced) {
            {
              await Promise.all(evicted.map(message => archiveContextAsync(params.run.chatId, message)))
              params.transcript.replaceAll(...reduced)
              params.emergency.count++
              params.emergency.tokensAfter = emergencyCount(params.messages)
              params.emit({ type: "note", text: `история сжата после ошибки размера запроса (сжатие ${params.emergency.count}); полные сообщения остались в чате` })
              failLease()
              const retry = params.acquire(params.turn.poolRole, params.estimateTokens(), params.forcedModel, { requireVision: params.requireVision, requireTools: params.tools.length > 0 })
              if (retry) {
                params.turn.switchLease(retry)
                params.emit({ type: "endpoint", providerId: retry.providerId, model: retry.model })
                return { kind: "next-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
              }
            }
          }
          params.emit({type:"note",text:"Контекст не помещается. Настройте экономию токенов, выберите модель с большим окном или исключите блоки."})
        }
        // ТЗ-3 (B8): дальше — только смена модели или финальная ошибка:
        // здоровье эндпоинта при переполнении уже не спасём, фиксируем сбой.
        failLease()
        if (tooLarge) {
          // Прежде чем хоронить ход, спрашиваем диагностику: null от acquire
          // при tooLarge — это либо «ни одна модель не вмещает» (честная
          // смерть), либо «вмещающие есть, но временно удержаны» (пейсер,
          // предиктивных окна, breaker) — тогда ждём освобождения, как ветка
          // 429. Без различения ход умирал с ложным «не влезает в лимиты»
          // при полном пуле nvidia (живой случай: убила минутная квота groq).
          const info = params.explainAcquire?.(params.turn.poolRole, neededTokens, params.forcedModel, { requireVision: params.requireVision, requireTools: params.tools.length > 0 })
          if (info && info.toolCapable > 0 && info.earliestReadyAt !== null && counters.rateWaits < MAX_RATE_WAITS) {
            counters.rateWaits++
            const waitMs = Math.min(Math.max(info.earliestReadyAt - Date.now(), 3000), 60_000)
            params.emit({
              type: "note",
              text:
                `запрос не влез в ${failedPair}, вмещающие модели есть (${info.toolCapable}), но заняты — ` +
                `жду ${Math.round(waitMs / 1000)}с (${counters.rateWaits}/${MAX_RATE_WAITS})`,
            })
            // llm-wait с фазой «wait»: пауза видима в UI, а не «зависание».
            params.emit({ type: "llm-wait", deadlineAt: Date.now() + waitMs, phase: "wait" })
            await abortableSleep(waitMs, params.run.abort.signal)
            // Не гасить отсчёт — сторожевой срок фазы обработки (см. выше).
            params.emit({ type: "llm-wait", deadlineAt: Date.now() + params.turn.lease.requestTimeoutMs, phase: "process" })
            if (!params.run.abort.signal.aborted) {
              const rested = params.acquire(params.turn.poolRole, neededTokens, params.forcedModel, {
                requireVision: params.requireVision, requireTools: params.tools.length > 0,
                exclude: failedPair,
              })
              if (rested && `${rested.providerId}/${rested.model}` !== failedPair) {
                params.turn.switchLease(rested)
                params.emit({ type: "endpoint", providerId: rested.providerId, model: rested.model })
                return { kind: "next-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
              }
              // Не дождались другой пары — повтор на текущей допустим только
              // если это НЕ минутная квота (там запрос больше лимита всегда).
              if (!minuteQuota) return { kind: "next-iteration" as const, switches: counters.switches, rateWaits: counters.rateWaits }
            }
          }
          // Сырой HTTP 413 в чате оставлял пользователя без объяснения и
          // совета — переводим на человеческий (в историю попадает message).
          return { kind: "throw" as const, error: new Error(
            `запрос не влезает в лимиты доступных моделей${params.emergency.count ? ` даже после аварийного сжатия истории (${params.emergency.count} раз)` : ""}` +
              `${info ? ` (в пуле ${info.total} эндпоинтов, вмещающих: ${info.toolCapable})` : ""}. ` +
              `Добавьте в пул модель с бОльшим окном/лимитом или начните новый чат. ` +
              `Ответ провайдера: ${errMsg}`,
          ), switches: counters.switches, rateWaits: counters.rateWaits }
        }

  // Дефолтный исход — проброс исходной ошибки (как прежний throw err).
  return { kind: "throw" as const, error: params.error, switches: counters.switches, rateWaits: counters.rateWaits }
}

function errMsg2(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
