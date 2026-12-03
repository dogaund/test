/**
 * ARCH7 7.8: исполнение задач DelegateService — планировщик очереди, прогон задачи на
 * провайдере, callDelegate и подзадачи роутера. Функции получают сервис первым аргументом.
 */
import { browserPanelContext } from "../agent/browser-panel-context"
import type { DelegateRequest, DelegateResponse, DelegateTask, EndpointRef, FailureReason, LLMProvider, RouterSubtask, RouterSubtaskResult, SwitchReason, TaskStatus } from "./types"
import { buildProviderView } from "./providers-config"
import { ProviderError } from "./llm-client"
import { isDirectCall } from "./types"
// S13 (контракт 7.8): endpointStateKey — значение; тянем его из нейтрального
// rotation-model.ts, а не из фасада ./rotation.
import { endpointStateKey } from "./rotation-model"
import { backupBusy } from "../backup-lock"
import { PrefixWarmGate, subtaskPrefixKey } from "./prefix-warm-gate"
import { MEMORY_RETRY_DELAY_MS, sleepAbortable, formatWaitRu } from "./service-shared"
import type { DelegateService } from "./service"
import * as escalationPart from "./service-escalation"
import * as poolPart from "./service-pool"
import * as outcomePart from "./service-outcome"
import * as quotasPart from "./service-quotas"

/**
 * Верхний уровень исполнения: жёсткий потолок пула (§A.2.3) + цикл смены
 * провайдера при исчерпании 5xx-повторов (§A.2.1). Всё, что специфично для
 * одного провайдера (ротация пар, попытки, верификация, provider-ретраи),
 * живёт в runOnProvider().
 */
async function runTask(svc: DelegateService, task: DelegateTask): Promise<void> {
  if (task.status !== "queued") return
  const controller = new AbortController()
  svc.running.set(task.id, controller)
  task.status = "running"
  task.startedAt = Date.now()
  // Замер расхода ОЗУ начинаем со фактического старта: до него задача память не
  // занимала. Парный onTaskFinish живёт в finish() — единственной точке
  // терминального статуса, к тому же идемпотентной.
  svc.taskMemory.onTaskStart(task.id, poolPart.classKeyOf(svc, task.request))
  svc.store.touch(task.id)

  // Жёсткий потолок = 2 × нерасширенный task-timeout (§A.2.3). Считается от
  // фактического старта и покрывает ВСЁ (LLM, backoff, верификацию, скрипты).
  const base = task.request.budget ?? {}
  const baseTimeoutMs = base.timeoutMs ?? svc.config.defaults.taskTimeoutMs
  const hardTimeoutMs = 2 * baseTimeoutMs
  let hardTimedOut = false
  let hardTimer: NodeJS.Timeout | null = null
  const hardGuard = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => {
      hardTimedOut = true
      controller.abort(new Error("hard-pool-timeout"))
      reject(new Error("hard-pool-timeout"))
    }, hardTimeoutMs)
    hardTimer.unref?.()
  })

  try {
    const excluded = new Set(task.excludedProviders ?? [])
    for (;;) {
      const provider = svc.config.providers.find((p) => p.id === task.provider)
      if (!provider) {
        outcomePart.finish(svc, task, "failed", "no_provider", "Провайдер задачи больше не существует.")
        return
      }
      const autoSelected = task.requestedProvider == null

      // Предполётная проба (§пробы preflight): для авто-выбранного провайдера с
      // включённой галочкой и устаревшим замером делаем короткий пробный вызов
      // ПЕРЕД взятием в работу. Провал → исключаем провайдера и берём следующего
      // кандидата (как при 5xx-failover). Явно запрошенный провайдер не пробуем
      // (подменять его нельзя — «следующего кандидата» нет).
      if (autoSelected && poolPart.preflightNeeded(svc, provider)) {
        // Слот провайдера занимаем НА ВРЕМЯ ПРОБЫ. Иначе на этом `await`
        // runTask() отпускает поток, синхронный цикл schedule() продолжает
        // раздавать задачи, и все они видят ещё не увеличенный `inFlight`
        // (его ставит runOnProvider() ниже) — на провайдере с
        // maxConcurrent: 1 одновременно оказывалось столько задач, сколько
        // успел раздать один проход планировщика. Побочный эффект полезен:
        // фоновые пробы (§4.2) тоже считают провайдера занятым.
        const probeCounters = quotasPart.ensureCounters(svc, provider.id)
        probeCounters.inFlight++
        let probe: Awaited<ReturnType<DelegateService["probeProvider"]>>
        try {
          probe = await svc.probeProvider(provider.id, { activeProbe: true })
        } finally {
          probeCounters.inFlight = Math.max(0, probeCounters.inFlight - 1)
        }
        if (probe.health !== "ok") {
          excluded.add(provider.id)
          task.excludedProviders = [...excluded]
          const next = poolPart.selectProvider(svc, undefined, task)
          if (next) {
            escalationPart.logReassign(svc, task, provider.id, next.id, "preflight_probe_failed")
            svc.pendingSwitch.set(task.id, {
              reason: "preflight-failed",
              detail: `предполётная проба "${provider.id}" не прошла (${probe.health}${probe.detail ? `: ${probe.detail}` : ""}), переход на "${next.id}"`,
              from: escalationPart.taskEndpoint(svc, task),
            })
            task.provider = next.id
            task.attempt = 0
            svc.store.touch(task.id)
            continue
          }
          outcomePart.finish(svc, 
            task,
            "failed",
            "no_provider",
            `Предполётная проба провайдера "${provider.id}" не прошла (${probe.health}), другие кандидатов нет.`,
          )
          return
        }
      }

      const outcome = await Promise.race([
        runOnProvider(svc, task, provider, controller, baseTimeoutMs),
        hardGuard,
      ])
      if (outcome.kind === "finished") return
      // Повторы на провайдере исчерпаны (5xx-серия либо 429/квота, устоявшая
      // против ротации пар и backoff'а) — однократная смена провайдера, если он
      // выбирался планировщиком.
      const rateLimited = outcome.err.status === 429
      // Д35: «модель не умеет tool calling» — свойство МОДЕЛИ, а не провайдера.
      // Исключать здесь провайдера целиком было бы грубой ошибкой: одна
      // неподходящая модель Groq выбросила бы из ротации и все остальные его
      // модели (включая рабочие), а если Groq — единственный провайдер, задача
      // падала бы `no_provider` при живых способных эндпоинтах. Модель уже
      // помечена в конфиге и выбыла из resolveEndpoints, поэтому повторный
      // заход на этого же провайдера возьмёт следующую модель.
      // Опознаём по `kind`, а не по тексту сообщения: сообщение — человеческая
      // строка, её переформулировка молча сломала бы эту ветку.
      const toolsUnsupported = outcome.err.kind === "tools-unsupported"
      if (toolsUnsupported) {
        // Провайдер в силе — но только если у него ещё остались пригодные пары.
        if (quotasPart.providerHasUsablePair(svc, provider)) {
          task.attempt = 0
          svc.store.touch(task.id)
          continue
        }
      }
      excluded.add(provider.id)
      task.excludedProviders = [...excluded]
      const next = autoSelected ? poolPart.selectProvider(svc, undefined, task) : null
      if (next) {
        escalationPart.logReassign(svc, task, provider.id, next.id, rateLimited ? "provider_quota_failover" : "provider_5xx_failover")
        svc.pendingSwitch.set(task.id, {
          // Отдельной причины под «квотный кросс-провайдерный failover» в
          // журнале нет — переиспользуем существующую "quota" (она уже
          // документирована и отрисована в UI), различая случаи в detail.
          reason: rateLimited ? "quota" : "failover-5xx",
          detail: rateLimited
            ? `провайдер "${provider.id}": лимит/квота не отпустила (429), переход на "${next.id}"`
            : `провайдер "${provider.id}": повторы на 5xx исчерпаны, переход на "${next.id}"`,
          from: escalationPart.taskEndpoint(svc, task),
        })
        task.provider = next.id
        task.attempt = 0
        svc.store.touch(task.id)
        continue
      }
      // Исчерпание лимитов на середине задачи — НЕ то же, что поломка
      // провайдера, хотя раньше оба случая приходили заказчику одинаково:
      // "provider_error: Ошибка провайдера: <сырой текст 429>". Заказчик не
      // мог отличить «подожди до сброса» от «чини провайдера».
      //
      // Сюда попадаем, только когда лечение уже не помогло: лестница сжатия
      // К2 отработала, ротация пар внутри провайдера отработала, backoff
      // отработал, а кросс-провайдерный failover не нашёл замены (next всегда
      // null на этой строке). Поэтому сообщаем сразу и задачу не продолжаем.
      if (rateLimited) {
        const quota = quotasPart.isQuota429(svc, outcome.err)
        const waitMs = outcome.err.retryAfterMs
        const when = waitMs && waitMs > 0 ? ` Ближайший сброс — через ${formatWaitRu(waitMs)}.` : ""
        const tried = [...excluded].join(", ") || provider.id
        outcomePart.finish(svc, 
          task,
          "failed",
          "quota_exhausted",
          `Лимиты исчерпаны: ${quota ? "суточная/недельная квота" : "минутный rate-limit"} ` +
            `не отпустила ни одного провайдера пула. Испробованы: ${tried}. ` +
            `Сжатие контекста и ротация пар ключ×модель не помогли.${when} ` +
            `Задача остановлена на середине — после исчерпания новых запросов к моделям не делалось. ` +
            `Ответ провайдера: ${outcome.err.message.slice(0, 200)}`,
        )
        return
      }
      outcomePart.finish(svc, task, "failed", "provider_error", `Ошибка провайдера: ${outcome.err.message}`)
      return
    }
  } catch (err) {
    // переназначение (§B.2.5): running-задача прервана из-за delete/breaker —
    // возвращаем в очередь с чистым контекстом (счётчики ретраев не тратятся).
    if (svc.reassigning.has(task.id)) {
      svc.reassigning.delete(task.id)
      task.status = "queued"
      task.startedAt = null
      task.attempt = 0
      task.excludedProviders = []
      svc.store.touch(task.id)
      svc.scheduleSoon()
      return
    }
    if (hardTimedOut) {
      outcomePart.finish(svc, task, "failed", "timeout", `Жёсткий потолок пула (${hardTimeoutMs} мс) превышен. [hard_pool_timeout]`)
    } else if (controller.signal.aborted && svc.store.isCancelRequested(task.id)) {
      outcomePart.finish(svc, task, "cancelled", "cancelled", "Задача отменена оператором.")
    } else {
      outcomePart.finish(svc, task, "failed", "provider_error", `Внутренняя ошибка: ${err instanceof Error ? err.message : String(err)}`)
    }
  } finally {
    if (hardTimer) clearTimeout(hardTimer)
    svc.running.delete(task.id)
  }
}

/**
 * Исполнение задачи на КОНКРЕТНОМ провайдере: расширение бюджета freeTokens
 * (§C.2.1), brute-режим (§C.2.2), ротация пар, цикл попыток с верификацией и
 * provider-ретраями (§A.2.1). Возвращает "finished" (задача завершена) или
 * "failover" (5xx исчерпаны, нужно сменить провайдера).
 */
async function runOnProvider(
  svc: DelegateService,
  task: DelegateTask,
  provider: LLMProvider,
  controller: AbortController,
  baseTimeoutMs: number,
): Promise<{ kind: "finished" } | { kind: "failover"; err: ProviderError }> {
  // Пул задачи (§5): фильтр членство + стратегия/explore/warmup/sticky пула.
  const pool = poolPart.resolvePool(svc, task.poolId)
  // §6: фактический выбор эндпоинта делает единый PoolRotator среди кандидатов
  // ВЫБРАННОГО провайдера (кросс-провайдерное ранжирование уже отработало в
  // selectProvider, §2). §4: при явном согласии на «неограниченный» контекст
  // poolSelectOptions обнуляет neededPromptTokens — эндпоинт не исключается по окну.
  const allCandidates = poolPart.resolveEndpoints(svc, pool, provider, task.request.model)
  // Мягкое избегание эндпоинта раздающего (avoidEndpoint): пулы могут
  // пересекаться по составу, и без фильтра подзадача уезжала бы на ту же
  // модель, которая её и раздала (наблюдалось вживую: агент-роутер на
  // nemotron делегировал — и подзадачу исполнял тот же nemotron из пула
  // воркеров). Фильтр не применяется при явном пине модели (заказчик назвал
  // адрес) и отступает, если после него кандидатов не осталось: последний
  // живой эндпоинт лучше, чем отказ.
  const avoid = task.request.avoidEndpoint
  const preferred =
    avoid && !task.request.model
      ? allCandidates.filter((c) => !(c.provider.id === avoid.providerId && c.model.id === avoid.model))
      : allCandidates
  const candidates = preferred.length > 0 ? preferred : allCandidates
  // Sticky (§3.3): держимся ранее выбранного эндпоинта задачи, пока он пригоден.
  const stickyTo = pool.sticky && task.model && task.keyId ? endpointStateKey(provider.id, task.model, task.keyId) : undefined
  const opts = poolPart.poolSelectOptions(svc, pool, task, stickyTo)
  // Обычный режим: пара берётся чистой ротацией по оптимальному расходу.
  // Отбор ограничен пулом (отмеченные оператором пары), бейджи не влияют.
  let pair = svc.poolRotator.select(pool.id, candidates, opts)
  // Метка нужна ветке Д68: живая проба может вернуть пару в игру, и тогда надо
  // выйти из разбора «пары нет» к обычному исполнению, а не возвращать провал.
  selection: if (!pair) {
    // Д26: пустой список кандидатов — это НЕ проблема контекста. `hasFitting([])`
    // возвращает false (`[].some` всегда false), и раньше обе ситуации сливались
    // в одно сообщение «запрос (~8 токенов) не вмещается ни в одну модель» — при
    // окне 131K. Диагноз отправлял искать несуществующую проблему с контекстом,
    // тогда как эндпоинты провайдера просто не включены в пул (или исключены
    // через excludedEndpoints). Разделяем причины: сообщение должно называть ту,
    // которая действительно имела место.
    if (candidates.length === 0) {
      // Д37: список мог опустеть УЖЕ В ХОДЕ задачи — например, единственная модель
      // провайдера была снята с ротации как не поддерживающая tool calling (400
      // «Tool calling is not supported», Groq allam-2-7b). Для авто-выбранного
      // провайдера это не повод валить задачу: рядом в пуле есть другие провайдеры,
      // поэтому отдаём failover — верхний цикл исключит этого и возьмёт следующего.
      // Явно запрошенный провайдер подменять нельзя, там честный no_provider.
      if (task.requestedProvider == null) {
        return {
          kind: "failover",
          err: new ProviderError(
            `У провайдера "${provider.id}" не осталось пригодных эндпоинтов в пуле "${pool.name}".`,
            503,
          ),
        }
      }
      outcomePart.finish(svc, 
        task,
        "failed",
        "no_provider",
        `Не удалось выбрать модель: у провайдера "${provider.id}" нет ни одного эндпоинта в пуле "${pool.name}". Добавьте модель в пул или снимите её из исключений пула.`,
      )
      return { kind: "finished" }
    }
    // Контекст не влезает ни в одну модель пула — ждать бессмысленно, честный провал.
    if (!svc.poolRotator.hasFitting(candidates, opts.neededPromptTokens)) {
      outcomePart.finish(svc, 
        task,
        "failed",
        "context_overflow",
        `Не удалось выбрать модель: запрос (~${opts.neededPromptTokens ?? 0} токенов) не вмещается ни в одну модель пула на провайдере "${provider.id}".`,
      )
      return { kind: "finished" }
    }
    // Д38: запрос больше самого ТОКЕНОВОГО ЛИМИТА (tpm/tokens-day) любой модели —
    // ждать бессмысленно по построению: окно обнулится, а запрос всё равно не
    // влезет. Живой повод: groq/gpt-oss-120b с tpm=8000 против итерации ~18000
    // токенов давал бесконечный цикл hold_wait по ~60 с (23 повтора, 656 с).
    if (!svc.poolRotator.hasFittingBudget(candidates, opts)) {
      outcomePart.finish(svc, 
        task,
        "failed",
        "context_overflow",
        `Не удалось выбрать модель: запрос (~${opts.neededPromptTokens ?? 0} токенов) превышает минутный/суточный ТОКЕНОВЫЙ лимит каждой модели пула на провайдере "${provider.id}". Ожидание не помогло бы: окно квоты меньше самого запроса. Уменьшите запрос или добавьте модель с бо́льшим лимитом.`,
      )
      return { kind: "finished" }
    }
    // Д68: ПРЯМОЕ обращение (задан и провайдер, и модель) не встаёт в очередь за
    // пулом. Пул с его удержаниями — механизм РАСПРЕДЕЛЕНИЯ нагрузки между парами;
    // когда пара названа явно, распределять нечего, и единственный осмысленный
    // вопрос — отвечает ли она СЕЙЧАС. Ответ даёт живая проба тем же путём, что
    // кнопка «проверить подключение»: реальный HTTP мимо записей об удержании.
    //
    // Живой повод (Д67): пара стояла под удержанием, задача 239 из 240 с ждала
    // его снятия и падала `no_provider`, а ручная проверка отвечала успехом за
    // секунду — окно лимита давно истекло. Снять запись было нечем: заголовков
    // x-ratelimit-* этот провайдер не присылает, поэтому канал Н10 (`remaining > 0`)
    // молчал, а успех рабочего запроса удержание не снимает (тоже Н10).
    //
    // Итог для прямого вызова: доступна — работаем немедленно; недоступна —
    // немедленный отказ С ПРИЧИНОЙ от провайдера (429/нет ключа/таймаут), а не
    // ожидание неизвестно чего с безымянным `no_provider` в конце.
    if (isDirectCall(task)) {
      const pinned = candidates.find((c) => c.model.id === task.request.model) ?? candidates[0]
      const probe = await svc.probeProvider(provider.id, {
        model: pinned.model.id,
        keyId: pinned.key.id,
        activeProbe: true,
      })
      if (probe.health === "ok") {
        svc.poolRotator.clearHoldsByLiveProbe(provider.id, pinned.model.id, pinned.key.id)
        const retry = svc.poolRotator.select(pool.id, candidates, opts)
        if (retry) {
          pair = retry
          break selection
        }
      } else {
        outcomePart.finish(svc, 
          task,
          "failed",
          "no_provider",
          `Прямое обращение к «${provider.id}/${pinned.model.id}» невозможно: проба подключения вернула ` +
            `«${probe.health}»${probe.detail ? ` (${probe.detail})` : ""}. Ожидание освобождения лимита пропущено: ` +
            `для явно названной пары важно, отвечает ли она сейчас.`,
        )
        return { kind: "finished" }
      }
    }
    // Н4: лестница деградации — если ближайшее освобождение удержания/breaker в
    // пределах порога ожидания пула, задача возвращается в очередь с отложенным
    // стартом (событие hold_wait), а не падает no_provider. «Лучший из худших»
    // (throttled/half-open) уже покрыт usable(): такие эндпоинты пригодны и были
    // бы выбраны select() — сюда попадаем, только когда все реально удержаны.
    const now = Date.now()
    const earliest = svc.poolRotator.earliestAvailability(candidates, opts, now)
    const maxWait = pool.maxHoldWaitMs
    if (earliest !== null && earliest - now <= maxWait) {
      escalationPart.holdWaitRequeue(svc, task, provider, earliest, now, maxWait)
      return { kind: "finished" }
    }
    const whenS = earliest !== null ? `~${Math.max(1, Math.round((earliest - now) / 1000))}s` : "неизвестно"
    outcomePart.finish(svc, 
      task,
      "failed",
      "no_provider",
      `Нет доступного эндпоинта пула на провайдере "${provider.id}" (breaker/удержание лимита). ` +
        `Ближайшее освобождение: ${whenS} (> порога ожидания ${Math.round(maxWait / 1000)}s).`,
    )
    return { kind: "finished" }
  }
  // Страховка для сужения типа: все ветви разбора «пары нет» выше либо вернули
  // результат, либо задали pair через `break selection`. Если ветвление однажды
  // изменят и путь без пары появится — задача должна честно упасть, а не уронить
  // процесс обращением к null.
  if (!pair) {
    outcomePart.finish(svc, task, "failed", "no_provider", `Внутренняя ошибка выбора эндпоинта на провайдере "${provider.id}".`)
    return { kind: "finished" }
  }
  const view = buildProviderView(provider, pair.model, pair.key)
  const counters = quotasPart.ensureCounters(svc, provider.id)
  counters.inFlight++
  // Слот провайдера держится всю сессию, а оркестратор внутри неё ЖДЁТ
  // воркеров, не обращаясь к провайдеру. Помечаем владельца слота, чтобы
  // такое ожидание умело его вернуть (releaseProviderSlot).
  svc.heldProviderSlot.set(task.id, provider.id)
  // Журнал свитчей (§3.3): фиксируем выбор эндпоинта с причиной. pendingSwitch
  // проставлен провайдер-уровневым переходом (failover/reassign); иначе — либо
  // первичный выбор (нет прежнего эндпоинта), либо смена внутри провайдера с
  // раздельными причинами (§6.3): не влез контекст / explore / скорость / breaker.
  const pending = svc.pendingSwitch.get(task.id)
  svc.pendingSwitch.delete(task.id)
  const prevEndpoint = pending ? pending.from : escalationPart.taskEndpoint(svc, task)
  const toEndpoint: EndpointRef = { providerId: provider.id, model: pair.model.id, keyId: pair.key.id }
  let switchReason: SwitchReason
  let switchDetail: string
  if (pending) {
    switchReason = pending.reason
    switchDetail = pending.detail
  } else if (!prevEndpoint) {
    switchReason = "initial"
    switchDetail = `первичный выбор эндпоинта пула «${pool.name}»`
  } else {
    // Диагностируем, ПОЧЕМУ sticky-эндпоинт не удержался (§3.3):
    // контекст (§4) / breaker / выбыл из кандидатов / плановый explore / score.
    const prevKey = endpointStateKey(prevEndpoint.providerId, prevEndpoint.model, prevEndpoint.keyId)
    const usability = svc.poolRotator.usabilityOf(candidates, prevKey, opts)
    const why = svc.poolRotator.whyLastPick()
    if (usability === "context") {
      switchReason = "context-overflow"
      switchDetail = `прежний эндпоинт «${prevEndpoint.model}» не вмещает запрос (~${opts.neededPromptTokens ?? 0} токенов)`
    } else if (usability === "banned") {
      switchReason = "sticky-break"
      switchDetail = `прежний эндпоинт «${prevEndpoint.model}» забанен как мёртвый (сутки после серии жёстких сбоев)`
    } else if (usability === "breaker") {
      switchReason = "sticky-break"
      switchDetail = `circuit breaker прежнего эндпоинта «${prevEndpoint.model}» открыт`
    } else if (usability === "absent") {
      switchReason = "sticky-break"
      switchDetail = "прежний эндпоинт выбыл из кандидатов пула (исключён из пула / нет ключа / другой провайдер)"
    } else if (why === "explore") {
      switchReason = "explore"
      switchDetail = "плановая перепроверка альтернатив (explore-доля adaptive-speed)"
    } else if (why === "calibration" || why === "stale") {
      switchReason = "explore"
      switchDetail = why === "calibration" ? "докалибровка эндпоинта (warm-up)" : "перепроверка залежавшегося эндпоинта"
    } else if (why === "score") {
      switchReason = "speed"
      switchDetail = "score-ранжирование выбрало более быстрый эндпоинт (§1.6)"
    } else {
      switchReason = "sticky-break"
      switchDetail = "прежний эндпоинт стал непригоден"
    }
  }
  escalationPart.recordSwitch(svc, task, switchReason, prevEndpoint, toEndpoint, switchDetail)
  task.model = pair.model.id
  task.keyId = pair.key.id
  task.free = provider.freeTokens
  task.status = "running"

  // Н9: минутный пейсер — «отложенный старт, не провал». Если выбранный
  // эндпоинт стартовал запрос недавно (в пределах 60000/rpm × 1.05 мс), ждём
  // до освобождения интервала, а не бьём залпом (равномерный поток вместо
  // «залп + простой»). Ожидание прерывается abort'ом задачи (timeout/отмена).
  const pacedUntil = svc.poolRotator.pacedUntil(provider.id, pair.model.id, pair.key.id)
  const paceDelay = pacedUntil > 0 ? pacedUntil - Date.now() : 0
  if (paceDelay > 0 && !controller.signal.aborted) {
    await sleepAbortable(paceDelay, controller.signal)
    if (controller.signal.aborted) {
      // Возврат слота здесь ручной: эта ветка ещё вне try/finally сессии.
      // Снимаем и отметку владения, иначе она осталась бы висеть в карте.
      svc.heldProviderSlot.delete(task.id)
      counters.inFlight = Math.max(0, counters.inFlight - 1)
      // `sleepAbortable` при аборте резолвится ТИХО (не бросает), поэтому здесь
      // обязателен явный финиш. Раньше возвращался `finished` без него: задача
      // навсегда оставалась в статусе `running` — sync-вызов `callDelegate`
      // висел вечно (ответ по HTTP не приходил), а её слот `countActive()`
      // считался занятым, то есть пропускная способность пула утекала при
      // каждой отмене/таймауте во время паузы пейсера.
      // §B.2.5: провайдер удалён/выключен/ушёл в breaker, пока задача ждала слот
      // пейсера. Это НЕ провал: задача обязана вернуться в очередь и переехать на
      // другого провайдера. Финиш здесь убивал бы её (и навсегда оставлял id в
      // `reassigning`), хотя причина аборта — служебное переназначение.
      if (svc.reassigning.has(task.id)) throw new Error("reassign")
      if (svc.store.isCancelRequested(task.id)) {
        outcomePart.finish(svc, task, "cancelled", "cancelled", "Задача отменена оператором во время ожидания минутного лимита.")
      } else {
        // Task-level дедлайн ещё не заведён (он ставится ниже), поэтому сюда
        // приводит только жёсткий потолок пула (§A.2.3) или внешний abort.
        outcomePart.finish(svc, 
          task,
          "failed",
          "timeout",
          `Ожидание минутного лимита (пейсер Н9) прервано таймаутом задачи (потолок ${2 * baseTimeoutMs} мс).`,
        )
      }
      return { kind: "finished" }
    }
  }

  // Расширенный бюджет для freeTokens (§C.2.1). timeoutMs НЕ расширяется.
  const base = task.request.budget ?? {}
  const baseMaxIterations = base.maxIterations ?? svc.config.defaults.maxIterations
  const baseMaxRetries = base.maxRetries ?? svc.config.defaults.maxRetries
  const effMaxIterations = provider.freeTokens ? baseMaxIterations * 2 : baseMaxIterations
  const effMaxRetries = provider.freeTokens ? baseMaxRetries + 1 : baseMaxRetries
  task.effectiveBudget = {
    maxIterations: effMaxIterations,
    maxRetries: effMaxRetries,
    timeoutMs: baseTimeoutMs,
    hardTimeoutMs: 2 * baseTimeoutMs,
  }

  // Task-level таймаут (§A.2.3 средний уровень): abort общего контроллера.
  const deadline = setTimeout(() => controller.abort(new Error("task-timeout")), baseTimeoutMs)
  deadline.unref?.()
  svc.store.touch(task.id)

  try {
    // brute-режим: только для freeTokens-провайдера (§C.2.2).
    if (task.request.brute === true) {
      if (!provider.freeTokens) {
        task.bruteIgnored = true
      } else {
        return await escalationPart.runBrute(svc, task, provider, pair, view, controller, effMaxIterations)
      }
    }

    // К4: окно выбранного эндпоинта — основа порогов лестницы контекста.
    const session = outcomePart.buildSession(svc, 
      task,
      view,
      effMaxIterations,
      controller.signal,
      pair.contextTokens,
      pair.model.id,
      pair.key.id,
    )
    task.visionDowngraded = session.visionDowngraded

    let finalReason: FailureReason | null = null
    for (task.attempt = 0; task.attempt <= effMaxRetries; task.attempt++) {
      if (svc.store.isCancelRequested(task.id)) {
        outcomePart.finish(svc, task, "cancelled", "cancelled", "Задача отменена оператором.")
        return { kind: "finished" }
      }
      const attempt = await escalationPart.runAttemptWithProviderRetries(svc, session, task, provider, pair, view, controller.signal)
      if (attempt === "failover") return { kind: "failover", err: new ProviderError("5xx исчерпаны", 500) }
      // Д35: модель не умеет инструменты. Несём честный 400 с понятным текстом:
      // подмена на «5xx исчерпаны» соврала бы в диагностике и увела бы
      // расследование к сети/провайдеру вместо конфига модели.
      if (attempt === "failover-tools") {
        return {
          kind: "failover",
          err: new ProviderError(
            `модель «${pair.model.id}» не поддерживает tool calling`,
            400,
            null,
            undefined,
            "tools-unsupported",
          ),
        }
      }
      // Квотный failover несёт статус 429 — верхний уровень по нему выбирает
      // формулировку перехода («лимит не отпустил») и, если замены нет,
      // финиширует задачу с внятным сообщением об исчерпании лимитов.
      //
      // Несём ИСХОДНУЮ ошибку, а не синтетическую. Прежде здесь создавался
      // `new ProviderError("квота/лимит провайдера исчерпаны", 429)`, и вместе
      // с ней терялись Retry-After и текст провайдера — поэтому финальное
      // сообщение заказчику вырождалось в «минутный rate-limit» без срока
      // сброса, хотя провайдер прислал «daily quota exceeded, Retry-After
      // 21600». Поймано тестом quota-exhausted-reported.
      //
      // Проверка объектная, поэтому стоит ПОСЛЕ строковых сентинелов: оператор
      // `in` на строковом примитиве бросает TypeError.
      if ("quotaFailover" in attempt) {
        return { kind: "failover", err: attempt.quotaFailover }
      }
      // К2(в): вмещающего окна в пуле нет — честный провал с диагностикой
      // «требуется ~X токенов, максимум Y», без клейма на эндпоинт.
      if ("contextOverflow" in attempt) {
        outcomePart.syncSessionState(svc, task, session)
        outcomePart.pushTaskLog(svc, task, `context_overflow: ${attempt.contextOverflow}`)
        outcomePart.finish(svc, task, "failed", "context_overflow", attempt.contextOverflow)
        return { kind: "finished" }
      }
      outcomePart.syncSessionState(svc, task, session)
      // §2.5: лимиты из заголовков x-ratelimit-* последнего ответа → профиль пары
      // (source="headers", приоритет над обучением по 429) + синк потребления ключа.
      // Провайдер берём ИЗ ПАРЫ: лестница К2 может увести задачу на эндпоинт
      // другого провайдера (switchToLargerContext ищет окно по всему пулу), и
      // тогда локальный `provider` уже устарел — заголовки писались бы в профиль
      // несуществующей комбинации «старый провайдер × новая модель».
      if (session.lastRateLimits) {
        svc.poolRotator.applyRateLimitHeaders(pair.provider.id, pair.model.id, pair.key.id, session.lastRateLimits)
      }

      if (attempt.budgetExhausted) {
        finalReason = "budget_exhausted"
        if (task.attempt < effMaxRetries) {
          session.addFeedback(`Достигнут лимит итераций (${effMaxIterations}) без финального отчёта. Заверши задачу и верни ТОЛЬКО JSON-отчёт.`)
          continue
        }
        break
      }
      if (!attempt.report) {
        finalReason = "verification_failed"
        // ДЕ25: ЕДИНСТВЕННЫЙ авто-триггер откатa. Отчёт не распознан — значит
        // мы не знаем, что именно воркер сделал с файлами. Оставить правки
        // «наполовину» опаснее, чем откатить: следующая попытка иначе правила
        // бы уже испорченный файл, накладывая ошибку на ошибку.
        const rolled = outcomePart.rollbackTaskEdits(svc, task)
        const undone = rolled.files.filter((f) => f.result === "restored").map((f) => f.path)
        if (task.attempt < effMaxRetries) {
          if (undone.length > 0) {
            // Воркер обязан узнать, что его правок больше нет: без этого он
            // считает работу сделанной и во второй попытке лишь пересказывает
            // отчёт вместо повторного применения изменений.
            session.markRolledBack(undone)
            session.addFeedback(
              `Отчёт не распознан (${attempt.jsonError ?? "нет JSON"}) → правки файлов ОТМЕНЕНЫ: ${undone.join(", ")}. ` +
                "Выполни задачу заново И верни строго JSON по схеме.",
            )
          } else {
            session.addFeedback(`Не удалось разобрать отчёт: ${attempt.jsonError ?? "нет JSON"}. Верни строго JSON по схеме.`)
          }
          continue
        }
        break
      }

      task.status = "verifying"
      svc.store.touch(task.id)
      const stepResults = await outcomePart.verifyAll(svc, task, attempt.report, attempt.summary)
      task.steps = stepResults
      task.summary = attempt.summary
      const failed = stepResults.filter((s) => s.status === "failed")
      if (failed.length === 0) {
        // Итог фиксируем на ФАКТИЧЕСКОМ эндпоинте (pair.provider): после свитча
        // окна на другого провайдера успех, TPS-замер и событие журнала иначе
        // приписывались бы старому провайдеру с моделью нового.
        outcomePart.finishSuccess(svc, task, pair.provider, pair)
        return { kind: "finished" }
      }
      finalReason = "verification_failed"
      if (task.attempt < effMaxRetries) {
        const feedback = failed.map((s) => `- этап "${s.id}" НЕ подтверждён: ${s.evidence ?? "нет доказательства"}`).join("\n")
        session.addFeedback(`Верификация не пройдена. Исправь и повтори следующие этапы, затем верни новый JSON-отчёт:\n${feedback}`)
        task.status = "running"
        continue
      }
      break
    }

    if (svc.store.isCancelRequested(task.id)) {
      outcomePart.finish(svc, task, "cancelled", "cancelled", "Задача отменена оператором.")
      return { kind: "finished" }
    }
    const reason = finalReason ?? "verification_failed"
    const status: TaskStatus = reason === "budget_exhausted" || reason === "verification_failed" ? "escalated" : "failed"
    outcomePart.finish(svc, task, status, reason, task.summary || "Задача не завершена: ретраи исчерпаны. Требуется вмешательства оркестратора.")
    return { kind: "finished" }
  } catch (err) {
    // Прерывание ради переназначения (§B.2.5): не финишируем здесь, пробрасываем
    // наверх — runTask() перепоставит задачу в очередь на другого провайдера.
    if (svc.reassigning.has(task.id)) throw err
    if (controller.signal.aborted && svc.store.isCancelRequested(task.id)) {
      outcomePart.finish(svc, task, "cancelled", "cancelled", "Задача отменена оператором.")
    } else if (controller.signal.aborted) {
      // Абортирован общим контроллером: task-timeout (hard-timeout ловит runTask).
      // Клэйм — на фактическом эндпоинте пары (см. выше про свитч окна).
      quotasPart.recordFailure(svc, pair.provider.id, new ProviderError("task-timeout", 0))
      escalationPart.failEndpoint(svc, task, pair.provider.id, pair.model.id, pair.key.id, "error", `Таймаут задачи (${baseTimeoutMs} мс)`)
      outcomePart.finish(svc, task, "failed", "timeout", `Таймаут задачи (${baseTimeoutMs} мс).`)
    } else if (err instanceof ProviderError) {
      // Пин модели (бенч, явный model в запросе): ротация пар была невозможна,
      // 429 характеризует одну модель — провайдерский breaker не распахиваем.
      quotasPart.recordFailure(svc, pair.provider.id, err, { modelScoped: task.request.model != null })
      escalationPart.failEndpoint(svc, task, pair.provider.id, pair.model.id, pair.key.id, quotasPart.classifyError(svc, err), err.message.slice(0, 200), err.retryAfterMs, err.rateLimits)
      // §A.2.1: 429/квота, устоявшая против внутрипровайдерной ротации пар И
      // backoff'а, — это исчерпание ИМЕННО ЭТОГО провайдера, а не задачи.
      // Раньше здесь был безусловный finish: провайдер выбрал дневную квоту —
      // задача умирала, хотя в пуле стоял живой провайдер (кросс-провайдерный
      // переход был реализован только для 5xx). Отдаём наверх failover: цикл
      // runTask исключит провайдера и переназначит задачу; если альтернатив
      // нет, он сам финиширует её тем же provider_error с этим же сообщением.
      // Клейм на эндпоинт (удержание квоты) уже проставлен выше — лимиты
      // учтены независимо от того, найдётся замена или нет.
      if (err.status === 429) return { kind: "failover", err }
      // Д49: 413 «Request too large» (в т.ч. TPM-кап groq: «Limit 8000,
      // Requested 17442») — это ограничение КОНКРЕТНОЙ пары провайдер×модель,
      // а не приговор задаче: у соседнего провайдера окно может быть в разы
      // больше. Раньше задача умирала с provider_error, хотя в пуле стояли
      // живые модели с большим контекстом. Отдаём failover — runTask исключит
      // провайдера и переназначит; без альтернатив сам финиширует той же ошибкой.
      if (err.status === 413) return { kind: "failover", err }
      outcomePart.finish(svc, task, "failed", "provider_error", `Ошибка провайдера: ${err.message}`)
    } else {
      quotasPart.recordFailure(svc, pair.provider.id, err)
      const msg = err instanceof Error ? err.message : String(err)
      escalationPart.failEndpoint(svc, task, pair.provider.id, pair.model.id, pair.key.id, "error", msg.slice(0, 200))
      // Д49: таймаут ЗАПРОСА (request-timeout из combineSignals) и сетевые
      // сбои — беда конкретного эндпоинта, а не задачи. Раньше такой Error
      // (не ProviderError) финишировал задачу «Внутренняя ошибка:
      // request-timeout», хотя рядом стояли живые провайдеры. Failover.
      if (/request-timeout|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|network/i.test(msg)) {
        // Оборачиваем в ProviderError (статус 0 = сетевой уровень), чтобы
        // тип совпадал с веткой 429/413 и ротация обработала единообразно.
        return { kind: "failover", err: new ProviderError(msg.slice(0, 200), 0) }
      }
      outcomePart.finish(svc, task, "failed", "provider_error", `Внутренняя ошибка: ${msg}`)
    }
    return { kind: "finished" }
  } finally {
    clearTimeout(deadline)
    // Слот возвращаем только если он всё ещё за нами: ожидание воркеров могло
    // отдать его раньше, и второй декремент отобрал бы слот у чужой задачи.
    if (svc.heldProviderSlot.delete(task.id)) {
      counters.inFlight = Math.max(0, counters.inFlight - 1)
    }
  }
}

/** Реализация DelegateService.callDelegate (контракт описан у метода класса). */
export async function callDelegate(svc: DelegateService, req: DelegateRequest): Promise<DelegateResponse> {
  await svc.store.ensureLoaded()
  // Пин модели проверяем ДО создания задачи: опечатка в id или модель с
  // supportsTools:false иначе дала бы пустой список кандидатов и невнятный
  // no_provider уже в очереди. Здесь причина называется прямо.
  if (req.model) {
    const p = svc.config.providers.find((x) => x.id === req.provider)
    const m = p?.models.find((x) => x.id === req.model)
    if (!p) return escalationPart.noProviderResponse(svc, `провайдер "${req.provider}" не найден`)
    if (!m) {
      const known = p.models.map((x) => x.id).join(", ")
      return escalationPart.noProviderResponse(svc, `модель "${req.model}" не найдена у провайдера "${p.id}". Известные: ${known}`)
    }
    if (m.enabled === false) return escalationPart.noProviderResponse(svc, `модель "${req.model}" выключена в конфиге`)
    if (m.supportsTools === false) {
      return escalationPart.noProviderResponse(svc, 
        `модель "${req.model}" помечена supportsTools:false — как воркер непригодна (воркер всегда отправляет инструменты)`,
      )
    }
  }
  // Роутер: если пул ROUTER включён, непуст и в нём есть доступная модель —
  // задача идёт к оркестратору, который раздаёт подзадачи воркерам. Иначе
  // (выключен, пуст, все модели недоступны) — прямой путь на пул воркеров,
  // то есть поведение системы до появления ROUTER.
  const activation = poolPart.routerActivation(svc, req)
  const routedPoolId = activation.active ? poolPart.routerPool(svc)?.id ?? null : null
  // Подзадача от агента-роутера: второй оркестратор поверх первого не нужен —
  // именно из-за него подзадача возвращалась в пул ROUTER, к той же модели,
  // что её и раздала. Исполняют воркеры, а ROUTER остаётся крайним случаем.
  // Закреплённый вызов не переадресуем — по той же причине, что и в
  // routerActivation: заказчик назвал конкретный адрес и ждёт ответ оттуда.
  const agentPoolId =
    req.agentRouter === true && req.provider === undefined && req.model === undefined
      ? poolPart.agentDelegatePoolId(svc, req)
      : null
  const poolId = agentPoolId ?? routedPoolId
  // Ранняя проверка доступность (не плодим зомби-задачу, если провайдеров нет).
  const initial = poolPart.selectProvider(svc, req.provider, { request: req, poolId })
  if (!initial) {
    const detail = req.provider
      ? `провайдер "${req.provider}" недоступен (выключен, нет ключа или circuit breaker)`
      : "нет доступных провайдеров-воркеров"
    return escalationPart.noProviderResponse(svc, detail)
  }
  // Гейт по ОЗУ — ДО создания задачи, по тем же причинам, что и проверка
  // провайдеров выше: зомби-задача в пуле не нужна, а отказ обязан прийти
  // мгновенно И синхронному вызову, И асинхронному (иначе заказчик получил бы
  // task_id, который никогда не поедет). Уже принятую задачу отказом не
  // тронем — её защищает reserveMb.
  const mem = svc.checkMemoryFor(poolPart.classKeyOf(svc, req))
  if (!mem.ok) return svc.lowMemoryResponse(mem)

  const isAsync = req.async === true
  const task = svc.store.create(req, !isAsync)
  task.requestedProvider = req.provider ?? null
  // c14 (аудит c13, дефект 1): снимаем контекст проекта ЗАКАЗЧИКА в момент
  // постановки — планировщик позже раздаёт задачи из таймеров и чужих
  // microtask-цепочек, где стор AsyncLocalStorage то протекает от чата
  // (воркер получал сырые результаты), то теряется (воркер терял projectDir
  // и allowedServers). Явная обёртка запуска воркера в этот контекст (см.
  // runSessionInPanelContext) закрывает обе гонки. chatId сюда НЕ входит:
  // артефакты задачи живут в хранилище воркера.
  {
    const panel = browserPanelContext.getStore()
    if (panel && (panel.projectDir !== undefined || panel.allowedServers !== undefined)) {
      task.panelContext = {
        projectDir: panel.projectDir,
        allowedServers: panel.allowedServers, ...(panel.permissions ? { permissions: panel.permissions } : {}), ...(panel.hooks ? { hooks: panel.hooks } : {}),
        caller: "worker",
        dedupScope: task.id,
      }
    }
  }
  // Привязываем задачу к пулу: ROUTER, если он активен, иначе пул воркеров.
  // Заказ агента-роутера перебивает активацию: пул уже выбран выше.
  task.poolId = poolPart.resolvePool(svc, poolId ?? req.pool).id
  // routed=true поднимает оркестратор внутри задачи. Для заказа агента-роутера
  // это была бы вторая оркестрация поверх агента, поэтому подзадача идёт
  // обычным воркером.
  task.routed = agentPoolId === null && activation.active
  // Причина отката пишется в журнал задачи (видно в дашборде), но НЕ в ответ
  // заказчику: формат ответа остаётся неизменным.
  if (agentPoolId !== null) {
    task.routerDowngradeReason = `подзадачу поставил агент-роутер: исполняет пул «${task.poolId}» без вложенной оркестрации`
  } else if (!activation.active && activation.reason) {
    task.routerDowngradeReason = activation.reason
  }
  // Sync-задача стартует немедленно — фиксируем провайдер сразу. Async-задача
  // выбирает провайдер в момент СТАРТА (внутри schedule), чтобы поддержать
  // переназначение при disable/delete/breaker (§B.2.6).
  if (!isAsync) task.provider = initial.id
  svc.store.touch(task.id)

  if (isAsync) {
    // Фоновый режим: запускаем и сразу отдаём task_id (§5.1).
    svc.scheduleSoon()
    return {
      task_id: task.id,
      status: "queued",
      provider: null,
      steps: [],
      summary: "Задача поставлена в очередь. Опрашивайте hub__task_status по task_id.",
      usage: { iterations: 0, workerTokens: 0, free: initial.freeTokens },
    }
  }

  // Синхронный режим: задача идёт через ОБЩИЙ пул (лимит maxPoolConcurrency и
  // приоритет sync в очереди), а мы ждём её терминального статуса.
  const done = waitForTask(svc, task.id)
  svc.scheduleSoon()
  await done
  return outcomePart.toResponse(svc, task)
}

/** Реализация DelegateService.runRouterSubtasks (контракт описан у метода класса). */
export async function runRouterSubtasks(
  svc: DelegateService,
  parent: DelegateTask,
  subtasks: RouterSubtask[],
  signal: AbortSignal,
): Promise<RouterSubtaskResult[]> {
  // Два разных числа, и путать их нельзя: `workerCalls` — это ВЫЗОВЫ
  // инструмента (по ним считается бюджет maxWorkerCalls), а один такой вызов
  // может нести несколько подзадач. Оператору нужно второе: иначе у задачи с
  // одним вызовом на три подзадачи видно «1», а работали трое.
  parent.workerCalls = (parent.workerCalls ?? 0) + 1
  parent.workerSubtasks = (parent.workerSubtasks ?? 0) + subtasks.length
  // Пока оркестратор ждёт воркеров, он не занимает слот параллелизма, иначе
  // роутеры заняли бы все слоты и ждали подзадачи, которым слотов не осталось.
  parent.awaitingWorkers = true
  // Слот maxConcurrent провайдера — тоже про одновременные ОБРАЩЕНИЯ, а не про
  // ожидание. Держать его, пока идут воркеры, значит отобрать у них место на
  // том же провайдере: при лимите 2 подзадачи шли бы по одной, при лимите 1 —
  // не пошли бы вовсе. Возвращаем слот на время ожидания и берём снова после.
  const heldProvider = svc.heldProviderSlot.get(parent.id)
  if (heldProvider !== undefined) {
    svc.heldProviderSlot.delete(parent.id)
    const c = quotasPart.ensureCounters(svc, heldProvider)
    c.inFlight = Math.max(0, c.inFlight - 1)
  }
  svc.store.touch(parent.id)
  svc.scheduleSoon()
  try {
    // Запись кэша prefix-подзапросов ждёт ответа первого только у Anthropic; без такого провайдера подзадачи стартуют вместе.
    const gate = svc.config.providers.some((p) => p.enabled && p.protocol === "anthropic") ? new PrefixWarmGate() : undefined
    const parentTools = parent.request.tools
    return await Promise.all(subtasks.map((s) => {
      const warm = gate?.join(subtaskPrefixKey(s.tools?.length ? s.tools : parentTools))
      return runRouterSubtask(svc, parent, s, signal, warm).finally(() => warm?.release())
    }))
  } finally {
    parent.awaitingWorkers = false
    // Слот берём назад: сессия оркестратора продолжится и снова пойдёт к
    // провайдеру, а её `finally` ждёт наш слот на месте. Кратковременный
    // перебор лимита на единицу здесь предпочтительнее ожидания свободного
    // слота: последнее вернуло бы тот самый дедлок, от которого мы уходим.
    if (heldProvider !== undefined) {
      quotasPart.ensureCounters(svc, heldProvider).inFlight++
      svc.heldProviderSlot.set(parent.id, heldProvider)
    }
    svc.store.touch(parent.id)
    svc.scheduleSoon()
  }
}

/** Роутер: одна подзадача на пуле воркеров. Никогда не бросает. */
async function runRouterSubtask(
  svc: DelegateService,
  parent: DelegateTask,
  subtask: RouterSubtask,
  signal: AbortSignal,
  warm?: { leader: boolean; release: () => void; wait: () => Promise<void> },
): Promise<RouterSubtaskResult> {
  const fail = (error: string): RouterSubtaskResult => ({
    task: subtask.task,
    status: "failed",
    summary: "",
    error,
  })
  if (signal.aborted) return fail("задача-оркестратор прервана")
  await warm?.wait()
  if (signal.aborted) return fail("задача-оркестратор прервана")

  // Набор инструментов подзадачи — ПОДМНОЖЕСТВО инструментов исходной задачи:
  // оркестратор может сузить права воркера, но не расширить свои.
  const parentTools = parent.request.tools
  let tools = subtask.tools
  if (tools && parentTools && parentTools.length > 0) {
    tools = tools.filter((t) => parentTools.includes(t))
  }

  const req: DelegateRequest = {
    ...parent.request,
    task: subtask.task,
    tools: tools && tools.length > 0 ? tools : parentTools,
    // Подзадача выполняется исполнителем: пул воркеров, синхронное ожидание,
    // без вложенной оркестрации (глубина строго 1).
    pool: poolPart.workersPool(svc).id,
    async: false,
    // Модель/провайдер не наследуем: подзадача проходит обычный отбор по пулу
    // воркеров. Иначе пин оркестратора увёл бы исполнение на модель роутера.
    provider: undefined,
    model: undefined,
    // Эндпоинт самого оркестратора подзадача мягко избегает: пулы могут
    // пересекаться, и без этого ротация выбирала бы для подзадачи ту же
    // модель, которая её раздала. Наследованное значение (эндпоинт агента)
    // сохраняем как запасное — оркестратора без эндпоинта не бывает, но
    // при его отсутствии лучше избегать хотя бы раздающего уровнем выше.
    avoidEndpoint:
      parent.provider && parent.model
        ? { providerId: parent.provider, model: parent.model }
        : parent.request.avoidEndpoint,
  }

  const mem = svc.checkMemoryFor(poolPart.classKeyOf(svc, req))
  if (!mem.ok) return fail("недостаточно памяти хаба для подзадачи")

  const child = svc.store.create(req, true)
  child.poolId = poolPart.workersPool(svc).id
  child.routed = false
  child.parentTaskId = parent.id
  // c15 (аудит c14, C14-3, дыра 1): подзадачи оркестратора наследуют контекст
  // проекта заказчика (projectDir/allowedServers). В c14 его получали только
  // задачи, поставленные напрямую из чата: дочерние воркеры роутера теряли
  // каталог проекта — пути резолвились от каталога хаба, а tool-серверы не
  // фильтровались списком проекта. chatId по-прежнему НЕ наследуется.
  if (parent.panelContext) {
    child.panelContext = { ...parent.panelContext, caller: "worker", dedupScope: child.id }
  }
  const initial = poolPart.selectProvider(svc, undefined, child)
  if (!initial) {
    outcomePart.finish(svc, child, "failed", "no_provider", "Нет доступных воркеров для подзадачи.")
    return fail("нет доступных воркеров (ключ, квота или circuit breaker)")
  }
  child.provider = initial.id
  svc.store.touch(child.id)
  if (warm?.leader) svc.warmReleases.set(child.id, warm.release)

  // Отмена оркестратора должна снимать и его подзадачи, иначе они продолжали бы
  // жечь квоты на результат, который уже никому не нужен.
  const onAbort = () => svc.store.requestCancel(child.id)
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    const done = waitForTask(svc, child.id)
    svc.scheduleSoon()
    await done
  } finally {
    signal.removeEventListener("abort", onAbort)
    warm?.release()
    svc.warmReleases.delete(child.id)
  }

  const fresh = svc.store.get(child.id) ?? child
  if (fresh.status !== "done") {
    return {
      task: subtask.task,
      status: fresh.status,
      summary: "",
      provider: fresh.provider ?? undefined,
      model: fresh.model ?? undefined,
      error: fresh.reason ? `${fresh.reason}: ${fresh.summary || "без деталей"}` : fresh.summary || "не выполнена",
    }
  }
  return {
    task: subtask.task,
    status: fresh.status,
    summary: fresh.summary,
    provider: fresh.provider ?? undefined,
    model: fresh.model ?? undefined,
  }
}

/** Реализация DelegateService.schedule (контракт описан у метода класса). */
export async function schedule(svc: DelegateService): Promise<void> {
  if (backupBusy() || svc.disposed) return
  if (svc.draining) return
  svc.draining = true
  try {
    const limit = svc.config.defaults.maxPoolConcurrency
    // Запускаем задачи, пока есть свободные слоты и очередь. Задачи провайдеров,
    // упёршихся в limits.maxConcurrent, пропускаем — их подберёт следующий
    // вызов schedule() после завершения любой задачи.
    for (const next of svc.store.queued()) {
      if (svc.store.countActive() >= limit) break
      if (svc.running.has(next.id)) continue
      // Н4: задача отложена лестницей деградации (все эндпоинты под удержанием) —
      // пропускаем до наступления scheduledAt; её разбудит отдельный таймер.
      if (next.scheduledAt && next.scheduledAt > Date.now()) continue

      // Гейт по ОЗУ перед СТАРТОМ уже принятой задачи. Здесь она НЕ падает:
      // отказывать по задаче, которую уже приняли и по которой заказчик получил
      // task_id, поздно и невежливо. Откладываем старт, как это делает
      // holdWaitRequeue для лимитов провайдера. Исключение — когда активных
      // задач нет: тогда ждать нечего (память освободить некому), и задача
      // просто идёт в работу, иначе она зависла бы в очереди навсегда.
      if (svc.store.countActive() > 0) {
        const mem = svc.checkMemoryFor(poolPart.classKeyOf(svc, next.request))
        if (!mem.ok) {
          next.scheduledAt = Date.now() + MEMORY_RETRY_DELAY_MS
          svc.store.touch(next.id)
          escalationPart.wakeAt(svc, next.scheduledAt)
          continue
        }
      }

      // Разрешаем провайдер задачи В МОМЕНТ СТАРТА (§B.2.6): для async выбор
      // происходит здесь, что делает возможным переназначение (§B.2.5).
      let provider = next.provider ? svc.config.providers.find((p) => p.id === next.provider) : null
      // Провайдер стал недоступен (disable/delete/breaker open) и выбирался
      // планировщиком — возвращаем задачу в общий пул для переназначения.
      if (provider && !quotasPart.isAvailable(svc, provider) && next.requestedProvider == null) {
        escalationPart.logReassign(svc, next, provider.id, null, "provider_unavailable")
        next.provider = null
        provider = null
      }
      if (!provider) {
        const chosen = poolPart.selectProvider(svc, next.requestedProvider ?? undefined, next)
        if (!chosen) {
          // Кандидатов не осталось — задача проваливается (§B.2.5).
          outcomePart.finish(svc, next, "failed", "no_provider", "Нет доступного провайдера для задачи (переназначение невозможно).")
          continue
        }
        if (next.provider && next.provider !== chosen.id) escalationPart.logReassign(svc, next, next.provider, chosen.id, "reassigned")
        next.provider = chosen.id
        svc.store.touch(next.id)
        provider = chosen
      }

      if (
        provider.limits.maxConcurrent > 0 &&
        quotasPart.ensureCounters(svc, provider.id).inFlight >= provider.limits.maxConcurrent
      ) {
        continue
      }
      // Задачи крутим в фоне, не блокируя цикл (sync-ожидающие разбудятся через finish()).
      // runTask сам ловит ошибки задачи, но сбой в его catch/finally (например
      // при записи финального статуса) не должен уносить процесс: без catch
      // это unhandled rejection. Освобождённый слот всё равно перераздаём.
      void runTask(svc, next)
        .catch((err) => {
          svc.host.logger.error(
            `delegate: задача "${next.id}" упала вне обработчика: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
        .then(() => svc.scheduleSoon())
    }
  } finally {
    svc.draining = false
  }
}

/** Промис, разрешающийся при переходе задачи в терминальный статус (finish()). */
function waitForTask(svc: DelegateService, taskId: string): Promise<void> {
  const t = svc.store.get(taskId)
  if (!t || (t.status !== "queued" && t.status !== "running" && t.status !== "verifying")) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    const arr = svc.waiters.get(taskId) ?? []
    arr.push(resolve)
    svc.waiters.set(taskId, arr)
  })
}
