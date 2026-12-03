/**
 * Движок ротации пар «модель × ключ» внутри провайдера (§ротация).
 *
 * Держит рантайм-статистику по каждой паре: скорость генерации (токены/сек),
 * сглаженную задержку ответа, счётчики успехов/провалов, circuit breaker пары.
 * По статистике выбирает следующую пару согласно стратегии провайдера:
 *   - failover        — держимся одной пары, уходим на следующую при деградации;
 *   - round-robin     — по кругу;
 *   - least-latency   — минимальная средняя задержка;
 *   - fastest-tokens  — максимальная скорость генерации (токены/сек);
 *   - adaptive-speed  — калибровка всех пар → преобладание быстрейших + explore.
 *
 * Во ВСЕХ стратегиях кандидаты дополнительно фильтруются по размеру контекста:
 * пара, чья модель не вмещает текущий запрос, исключается из выбора (§контекст).
 *
 * Секретов не касается: оперирует id ключей и именами моделей.
 */

import type { LLMProvider, PairRuntimeStats, ProviderHealth, QuotaDimension } from "./types"
import type { EndpointStateRow, QuotaProfileRow } from "./persistence"
import { resolveEffective } from "./limits"
import { QUOTA_DIMENSIONS, MINUTE_DIMS, TOKEN_DIMS, profileKey, PREDICT_SAFETY_CALENDAR, PREDICT_SAFETY_MINUTE, PREDICT_SAFETY_TPM, LIMIT_FORGET_MS, LIMIT_FORGET_OVERSHOOTS, DEFAULT_QUOTA_WINDOW, quotaWindowReset, effectiveWeights, endpointStateKey } from "./rotation-model"
import type { QuotaProfile, LimitObservation, QuotaWindowConfig, FailureOutcome, ResolvedEndpoint, PoolSelectOptions, PickWhy, EndpointUsability, BenchBadge, BadgeAxes, BadgeExport, EndpointState, EndpointStateSnapshot } from "./rotation-model"
import * as quotaPart from "./rotation-quota"
import * as blockPart from "./rotation-block"
import * as selectPart from "./rotation-select"
import * as outcomePart from "./rotation-outcome"
import * as persistPart from "./rotation-persist"
export { profileKey, classifyQuotaDimension, DEFAULT_QUOTA_WINDOW, dayWindowStart, weekWindowStart, endpointStateKey, endpointVision, parseBadgeAxesValue } from "./rotation-model"
export type { LearnedLimit, QuotaProfile, LimitObservation, QuotaErrorInfo, QuotaWindowConfig, FailureOutcome, ResolvedEndpoint, PoolSelectOptions, PickWhy, EndpointUsability, BenchBadge, BadgeAxes, BadgeExport, EndpointStateSnapshot } from "./rotation-model"


/**
 * Ротатор пулов: единый глобальный стор статистики по каждому ЭНДПОИНТУ
 * (провайдер × модель × ключ) и выбор следующего эндпоинта пула по стратегии.
 *
 * Один экземпляр на сервис (в отличие от ProviderRotator — по одному на
 * провайдера). Статистика эндпоинта переиспользуется всеми пулами, где он
 * состоит (§6: статистика ведётся на уровне эндпоинта). Секретов не касается.
 */
export class PoolRotator {
  endpoints = new Map<string, EndpointState>()
  /**
   * Архив бейджей по паре провайдер+модель (ключ `providerId\u0000model`).
   * Бейдж — это вердикт о СПОСОБНОСТЯХ модели (§4), он не привязан к рантайм-
   * метрикам эндпоинта и не должен теряться при prune/dropProvider (напр. при
   * правке провайдера или временном исчезновении модели из конфига). Пишется
   * сквозь setBadge, наполняется при restore из БД и переживает пересборку
   * endpoints. При (пере)появлении эндпоинта его бейдж восстанавливается в ensure.
   */
  badgeArchive = new Map<string, { badge: BenchBadge; axes: BadgeAxes | null; at: number }>()
  /**
   * Приёмник изменений бейджа для переносимого `.mcp-hub/badges.json`
   * (TZ-badges-persistence §5). Ротатор сам в файловую систему не лезет —
   * подписку ставит service, как и для остальных сторов.
   */
  private badgeSink: ((e: BadgeExport | { providerId: string; model: string; badge: null }) => void) | null = null
  /**
   * Профили лимитов пар провайдер×модель (TZ-quota-profiles §1.2). Обучение
   * общее на пару: 429 на любом ключе обновляет профиль и сразу действует на
   * все ключи (P3). Ключ — profileKey(providerId, model).
   */
  profiles = new Map<string, QuotaProfile>()
  /**
   * Д73: ручные провайдерские declaredLimits по providerId — нужны для атрибуции
   * 429 (отличить исчерпание ОБЩЕГО пула ключа от лимита самой модели). Питается в
   * seedDeclaredLimits при каждом select; не персистится (дублирует конфиг).
   */
  provDeclared = new Map<string, Partial<Record<QuotaDimension, number>>>()
  /**
   * Д73: подсказки «похоже на общий лимит провайдера» по ключу
   * `${providerId}::${keyId}::${dim}` → суммарное наблюдённое потребление и время.
   * Ставится, когда 429 атрибутирован account-wide, а модель НЕ пессимизируется.
   */
  accountWideHints = new Map<string, { observed: number; at: number }>()
  /** Ключи профилей, изменившихся с прошлого флаша (для персистентности §4.3). */
  profilesDirty = new Set<string>()
  /**
   * 2.3: очередь наблюдений практических лимитов (журнал `limit_observed`).
   * Сервис забирает её `takeLimitObservations()` на коалесинг-таймере.
   */
  limitObservations: LimitObservation[] = []
  /**
   * Ключи эндпоинтов, чьё состояние изменилось с прошлого флаша в БД (§3.1).
   * Фоновый флашер сервиса раз в 2с забирает их одним batch-UPSERT'ом.
   */
  dirty = new Set<string>()
  /** Курсоры round-robin по пулам (id пула → индекс). */
  rrCursors = new Map<string, number>()
  /** Как был сделан последний pick() — для причин в журнале свитчей (§3.3/§6.3). */
  lastWhy: PickWhy = "order"
  /**
   * Резолвер настроек окна квоты провайдера (§квоты). Инжектится сервисом из
   * ProviderLimits; до инжекта — дефолт (сутки, сброс 00:00 UTC).
   */
  quotaCfg: (providerId: string) => QuotaWindowConfig = () => DEFAULT_QUOTA_WINDOW

  /** Задаёт резолвер настроек окна квоты (сервис отдаёт limits провайдера). */
  setQuotaConfigResolver(fn: (providerId: string) => QuotaWindowConfig): void {
    this.quotaCfg = fn
  }

  /**
   * 2.3: забирает и очищает накопленные наблюдения лимитов (журнал
   * `limit_observed`). Вызывается сервисом на том же коалесинг-таймере, что и
   * флаш грязных строк, — по одному событию на КАЖДОЕ изменение профиля.
   */
  takeLimitObservations(): LimitObservation[] {
    if (this.limitObservations.length === 0) return []
    const out = this.limitObservations
    this.limitObservations = []
    return out
  }

  /**
   * Н8: засев профиля пары объявленными оператором лимитами модели
   * (`declaredLimits`). Идемпотентно: повторные вызовы с тем же значением —
   * no-op (не растят dirty). Заголовочный лимит не перетирается. Вызывается из
   * `usable()` перед предиктивной проверкой — пустой профиль стартует с
   * известными лимитами, а не «вслепую».
   */
  /**
   * Д34: публичный засев объявленных лимитов для путей, идущих МИМО select()/usable().
   *
   * Фоновые пробы и прямые вызовы по паре модель×ключ не проходят выбор эндпоинта,
   * поэтому объявленные лимиты в профиль не попадали. Для Groq это критично:
   * RPM не приходит ни в одном заголовке (проверено живьём на всех пяти моделях —
   * приходят только rpd и tpm), значит profileOf().limits.rpm оставался пустым,
   * а минутный пейсер, который читает именно его, молчал. Живой замер до правки:
   * 10 проб подряд с интервалом 230 мс — темп 237 запросов/мин при лимите 30.
   *
   * Идемпотентен: повторный вызов с тем же значением профиль не меняет и события
   * наблюдения не плодит (см. learnProfileLimit, ветка "declared").
   */
  seedDeclaredFor(c: ResolvedEndpoint, now = Date.now()): void {
    quotaPart.seedDeclaredLimits(this, c, now)
  }

  /** Request-scoped reservation; double release cannot consume another request's reservation. */
  reserveTokens(providerId: string, model: string, keyId: string, tokens: number): () => void {
    const state = this.ensure(providerId, model, keyId)
    const amount = Math.max(0, Math.ceil(tokens))
    state.reservedTokens = (state.reservedTokens ?? 0) + amount
    let released = false
    return () => {
      if (released) return
      released = true
      state.reservedTokens = Math.max(0, (state.reservedTokens ?? 0) - amount)
    }
  }

  /**
   * Отметка старта запроса (§3.2): +1 к скользящей минуте (rpm) и календарным
   * запросам (rpd). Токены учитываются на завершении (recordSuccess/probe).
   */
  noteRequestStart(providerId: string, model: string, keyId: string, now = Date.now()): void {
    const s = this.ensure(providerId, model, keyId)
    quotaPart.rollWindow(this, s, now)
    quotaPart.cleanMinute(this, s, now)
    quotaPart.cleanHour(this, s, now)
    s.minuteRequests.push(now)
    s.hourRequests.push(now) // Н3: скользящий час запросов (rph)
    s.windowRequests += 1
    // Н3: считаем запросы суток и недели независимо от окна провайдера.
    s.dayRequests += 1
    s.weekRequests += 1
    // Н9: запрос стартовал — резервируем слот in-flight и отмечаем момент старта
    // для минутного пейсера.
    s.inFlightRequests += 1
    s.lastRequestStartAt = now
    this.dirty.add(endpointStateKey(providerId, model, keyId))
  }

  /**
   * Н9: запрос завершился (успех/провал/abort) — освобождаем слот in-flight.
   * Обязателен парно к noteRequestStart, иначе резерв «залипнет» и предиктивная
   * проверка навсегда исключит эндпоинт. Клампится в 0 (двойной вызов безопасен).
   */
  noteRequestEnd(providerId: string, model: string, keyId: string): void {
    const s = this.endpoints.get(endpointStateKey(providerId, model, keyId))
    if (!s) return
    s.inFlightRequests = Math.max(0, s.inFlightRequests - 1)
  }

  /**
   * Н9: момент (epoch ms), до которого старт следующего запроса эндпоинта
   * откладывается минутным пейсером. 0 — пейсинг не активен или интервал уже
   * выдержан. Используется планировщиком как «отложенный старт, не провал»:
   * после выбора эндпоинта диспетчер ждёт до этого момента, а не проваливает
   * задачу. Наружу отдаётся по паре ключ×модель (не по EndpointState).
   */
  pacedUntil(providerId: string, model: string, keyId: string, now = Date.now()): number {
    const s = this.endpoints.get(endpointStateKey(providerId, model, keyId))
    if (!s) return 0
    const interval = quotaPart.paceInterval(this, s)
    if (interval <= 0 || !s.lastRequestStartAt) return 0
    const until = s.lastRequestStartAt + interval
    return until > now ? until : 0
  }

  /**
   * Н9 п.2/п.3: сколько миллисекунд подождать ПЕРЕД стартом следующего запроса
   * на УЖЕ выбранном эндпоинте.
   *
   * Нужно внутри живой сессии: sticky-эндпоинт держится всю задачу, поэтому
   * `select()`/`usable()` (а с ними и предиктивная проверка) между итерациями
   * больше не вызываются — без этой проверки длинная задача выпускала бы
   * итерации залпом и ловила 429 на эндпоинте с малым rpm/tpm.
   *
   * Учитываются ТОЛЬКО скользящие минутные ограничения — они освобождаются сами
   * в пределах минуты, поэтому короткое ожидание всегда предпочтительнее провала:
   *  - минутный пейсер (`60000/rpm × PACE_FACTOR` между стартами);
   *  - rpm: следующий запрос перелил бы минутный лимит;
   *  - tpm: `minuteTokens + оценка_итерации > tpm × 0.95` (ТЗ Н9 п.3).
   *
   * Календарные окна (rpd/rpw/токены суток) здесь НЕ ждутся: их освобождение
   * измеряется часами, это работа лестницы Н4 (`earliestAvailability` +
   * `hold_wait`) на уровне планировщика, а не пауза внутри задачи.
   */
  nextRequestDelay(
    providerId: string,
    model: string,
    keyId: string,
    est: { neededPromptTokens?: number; maxOutputTokens?: number } = {},
    now = Date.now(),
  ): number {
    const s = this.endpoints.get(endpointStateKey(providerId, model, keyId))
    if (!s) return 0
    quotaPart.rollWindow(this, s, now)
    let at = this.pacedUntil(providerId, model, keyId, now)
    const p = quotaPart.profileOf(this, providerId, model)
    if (p) {
      for (const dim of ["rps", "rpm", "tpm"] as const) {
        const lim = p.limits[dim]
        if (!lim || lim.limit <= 0) continue
        if (lim.source === "429" && lim.hits < 1) continue
        const used = quotaPart.consumptionOf(this, s, dim, now)
        // Собственный запрос ещё не стартовал, поэтому in-flight — это ЧУЖИЕ
        // параллельные запросы (тот же резерв, что в predictiveBlock).
        const estimate =
          dim === "tpm" ? (est.neededPromptTokens ?? 0) + (est.maxOutputTokens ?? 0) : 1 + s.inFlightRequests
        const safety = dim === "tpm" ? PREDICT_SAFETY_TPM : PREDICT_SAFETY_MINUTE
        if (used + (dim === "tpm" ? (s.reservedTokens ?? 0) : 0) + estimate > lim.limit * safety) {
          const rel = blockPart.dimReleaseAt(this, s, dim, now)
          if (rel > at) at = rel
        }
      }
    }
    return at > now ? at - now : 0
  }

  /**
   * Н2: учёт токенов ПО ФАКТУ каждой итерации воркера (а не одним всплеском в
   * recordSuccess). Кладёт токены и в минутное окно tpm, и в окно квоты
   * (tokens-day|week) в момент завершения итерации — параллельная задача сразу
   * видит реальное потребление, ложных tpm-удержаний «после крупной задачи»
   * больше нет. Вызывается сервисом из onUsage-колбэка сессии.
   */
  noteUsage(providerId: string, model: string, keyId: string, tokens: number, now = Date.now()): void {
    if (!(tokens > 0)) return
    const s = this.ensure(providerId, model, keyId)
    quotaPart.rollWindow(this, s, now)
    s.windowTokens += tokens // окно квоты (§квоты) — по факту итерации
    // Н3: токены суток и недели ведутся независимо от окна провайдера.
    s.dayTokens += tokens
    s.weekTokens += tokens
    quotaPart.noteTokens(this, s, tokens, now) // минутное окно tpm (§3.2)
    // §3.4-overshoot проверяется в recordSuccess на завершении задачи (не здесь,
    // чтобы не считать один и тот же промах дважды: noteUsage + recordSuccess).
    this.dirty.add(endpointStateKey(providerId, model, keyId))
  }

  /**
   * Д68: снять удержания пары по СВЕЖЕЙ УЛИКЕ живой пробы. Вызывается только с
   * пути ПРЯМОГО обращения (пин модели) и только после пробы, вернувшей «ok».
   *
   * Почему это не нарушает Н10 (успех НЕ снимает календарное удержание). Запрет
   * Н10 защищает от гонки: рабочий запрос задачи А мог стартовать ДО того, как
   * удержание поставила задача Б, и его успех — устаревшая улика. Здесь улика
   * заведомо свежая: проба отправлена ПОСЛЕ обнаружения удержания и вернулась
   * успехом, то есть провайдер прямо сейчас обслуживает эту пару. Держать её
   * после такого ответа значит верить своей записи больше, чем провайдеру.
   *
   * Живой повод (разбор Д67): пара стояла под удержанием, задача 239 из 240 с
   * ждала его снятия и падала `no_provider`, а ручная «проверить подключение»
   * тут же отвечала успехом — окно лимита давно истекло, но снять запись было
   * нечем: заголовков x-ratelimit-* этот провайдер не присылает, а без них
   * канал Н10 (`remaining > 0`) не срабатывает.
   */
  clearHoldsByLiveProbe(providerId: string, model: string, keyId: string): boolean {
    const k = endpointStateKey(providerId, model, keyId)
    const s = this.endpoints.get(k)
    if (!s) return false
    const now = Date.now()
    let cleared = false
    for (const d of Object.keys(s.heldUntilByDim) as QuotaDimension[]) {
      const until = s.heldUntilByDim[d]
      if (until !== undefined && until > now) {
        delete s.heldUntilByDim[d]
        cleared = true
      }
    }
    if (s.quotaHeldUntil > now) {
      s.quotaHeldUntil = 0
      cleared = true
    }
    if (cleared) this.dirty.add(k)
    return cleared
  }

  /**
   * Применяет лимиты из заголовков x-ratelimit-* ответа (§2.5). Пишет лимит в
   * профиль (source="headers", приоритет), а при наличии remaining —
   * синхронизирует локальный счётчик потребления ключа (used = limit - remaining).
   */
  applyRateLimitHeaders(
    providerId: string,
    model: string,
    keyId: string,
    parsed: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
    now?: Parameters<typeof quotaPart.applyRateLimitHeaders>[5],
    opts?: { fillOnly?: boolean },
  ): void {
    return quotaPart.applyRateLimitHeaders(this, providerId, model, keyId, parsed, now, opts)
  }
  /**
   * Протухание выученных лимитов (§3.4): по паре провайдер×модель за 14 суток не
   * поймано 429 размерности D, но потребление ≥ 3 раз превышало лимит без ошибок
   * → лимит сбрасывается. source="headers" НЕ протухает. Возвращает список
   * забытых (для журнала `quota_forgot`).
   */
  forgetStaleLimits(now = Date.now()): Array<{ providerId: string; model: string; dimension: QuotaDimension }> {
    const out: Array<{ providerId: string; model: string; dimension: QuotaDimension }> = []
    for (const p of this.profiles.values()) {
      for (const dim of Object.keys(p.limits) as QuotaDimension[]) {
        const lim = p.limits[dim]
        // Н8: declared — конфиг оператора, не протухает (пере-засевается при старте).
        if (!lim || lim.source === "headers" || lim.source === "declared" || lim.limit <= 0) continue
        if (now - lim.updatedAt <= LIMIT_FORGET_MS) continue
        if ((lim.overshoots ?? 0) < LIMIT_FORGET_OVERSHOOTS) continue
        delete p.limits[dim]
        this.profilesDirty.add(profileKey(p.providerId, p.model))
        out.push({ providerId: p.providerId, model: p.model, dimension: dim })
      }
    }
    return out
  }

  /**
   * HARD RESET (UI): стирает ТОЛЬКО эмпирически выученные (source="429") лимиты
   * провайдера — форсирует переразведку. Объявленные оператором (declared) и
   * заголовочные (headers) значения сохраняются. Возвращает список стёртых
   * размерностей для журналирования.
   */
  resetLearnedLimits(providerId: string): Array<{ providerId: string; model: string; dimension: QuotaDimension }> {
    return this.resetLimitsBySource(providerId, ["429"])
  }

  /**
   * ДЕ24: сброс выученных лимитов ПО ИСТОЧНИКАМ (дропдаун удаления).
   * Удаляет только рантайм-источники (`headers`/`429`), живущие в профиле;
   * `declared` чистится в конфиге провайдера (сервис). Если удалённый
   * источник был победившим в `limits[dim]` — пересчитываем победителя
   * из оставшихся в `bySource` (приоритет declared > headers > 429), либо
   * удаляем размерность, если ничего не осталось. `model` сужает сброс
   * до одной модели (для модельного дропдауна).
   */
  resetLimitsBySource(
    providerId: string,
    sources: Array<"429" | "headers">,
    model?: string,
  ): Array<{ providerId: string; model: string; dimension: QuotaDimension }> {
    const out: Array<{ providerId: string; model: string; dimension: QuotaDimension }> = []
    const drop = new Set(sources)
    for (const p of this.profiles.values()) {
      if (p.providerId !== providerId) continue
      if (model !== undefined && p.model !== model) continue
      for (const dim of Object.keys(p.limits) as QuotaDimension[]) {
        const lim = p.limits[dim]
        if (!lim) continue
        const bs = lim.bySource ?? {}
        let touched = false
        for (const src of drop) {
          if (bs[src]) { delete bs[src]; touched = true }
        }
        if (!touched) continue
        // Победивший источник удалён — пересчитываем победителя.
        if (drop.has(lim.source as "429" | "headers")) {
          const won = resolveEffective(bs)
          if (won) {
            p.limits[dim] = { limit: won.limit, hits: lim.hits, source: won.source, updatedAt: lim.updatedAt, overshoots: 0, unlimited: won.unlimited || undefined, bySource: { ...bs } }
          } else {
            delete p.limits[dim]
          }
        } else {
          p.limits[dim] = { ...lim, bySource: { ...bs } }
        }
        this.profilesDirty.add(profileKey(p.providerId, p.model))
        out.push({ providerId: p.providerId, model: p.model, dimension: dim })
      }
    }
    return out
  }

  /** Публичный снимок профиля пары (§5.3, UI узла модели). */
  profileSnapshot(providerId: string, model: string): QuotaProfile | null {
    return persistPart.profileSnapshot(this, providerId, model)
  }
  /** Причина последнего успешного select(): explore/score/calibration/stale/sticky/order. */
  whyLastPick(): PickWhy {
    return this.lastWhy
  }

  /**
   * Диагностика пригодности КОНКРЕТНОГО эндпоинта в наборе кандидатов (§3.3):
   * почему sticky-эндпоинт задачи мог быть исключён из выбора. "absent" — его
   * нет среди кандидатов (выбыл из пула/провайдера/нет ключа), "context" — модель
   * не вмещает текущий запрос (§4), "breaker" — circuit breaker открыт или идёт
   * неподтверждённый half-open trial, "ok" — эндпоинт был пригоден.
   */
  usabilityOf(candidates: ResolvedEndpoint[], stateKey: string, opts: PoolSelectOptions): EndpointUsability {
    const c = candidates.find((x) => x.stateKey === stateKey)
    if (!c) return "absent"
    if (!this.fits(c, opts.neededPromptTokens)) return "context"
    const s = this.endpoints.get(c.stateKey)
    if (s) {
      const now = Date.now()
      // Н8: засеваем объявленные лимиты (идемпотентно) — как в usable(). Без
      // этого диагностика расходилась с реальным выбором: пара, объявленные
      // лимиты которой ещё не попали в профиль, показывалась «ok», хотя
      // select() её исключал (или наоборот).
      quotaPart.seedDeclaredLimits(this, c, now)
      quotaPart.rollWindow(this, s, now)
      // Раздельные удержания размерностей (§3.1): минутные (rpm/tpm) → "rate",
      // календарные (rpd/tokens-*) → "quota".
      for (const dim of QUOTA_DIMENSIONS) {
        const until = s.heldUntilByDim[dim]
        if (until !== undefined && until > now) return MINUTE_DIMS.has(dim) ? "rate" : "quota"
      }
      if (s.quotaHeldUntil > now) return "quota"
      // Д78: суточный бан мёртвого эндпоинта — отдельная причина, до breaker
      // (bannedUntil тоже даёт phase="open", но клиенту важно видеть именно бан).
      if (s.bannedUntil > now) return "banned"
      const phase = this.breakerPhase(s, now)
      if (phase === "open") return "breaker"
      if (phase === "half-open" && s.trialInFlight) return "breaker"
      // Предиктивное удержание (§3.3): следующий запрос перелил бы лимит.
      const pred = blockPart.predictiveBlock(this, c, s, opts.neededPromptTokens, now)
      if (pred) return MINUTE_DIMS.has(pred) ? "rate" : "quota"
      // 2.1: обгон целевого темпа календарного окна в режиме `steady` — это тоже
      // квотное ограничение (временное, до выравнивания темпа).
      if (blockPart.steadyBudgetBlock(this, c, s, opts, now)) return "quota"
      if (s.throttled) return "throttled"
    }
    return "ok"
  }

  /**
   * Можно ли потратить на эндпоинт ОДИН фоновый запрос (активную пробу, §пробы),
   * не нарушив ИЗВЕСТНЫЙ лимит. Проба — реальный запрос и тратит ту же квоту,
   * что рабочая задача, поэтому спрашивать разрешение обязательно.
   *
   * Намеренно проверяет только ЖЁСТКИЕ ограничения:
   *  - удержания размерностей (`heldUntilByDim`: rpm/rph/rpd/tpm/tokens-*) и
   *    легаси-поле `quotaHeldUntil` — превысить их значит заработать 429;
   *  - предиктивный блок (§3.3) — следующий запрос перелил бы объявленный или
   *    выученный лимит, то есть отказ известен заранее.
   *
   * И намеренно НЕ проверяет мягкие/скоростные причины:
   *  - `steadyBudgetBlock` (пейсинг §2.1) сглаживает РАБОЧУЮ нагрузку по окну;
   *    одна проба в час в него не «вписывается» по определению, и запрет по
   *    пейсингу глушил бы пробы почти всегда именно у провайдеров с малым rpd —
   *    ровно там, где свежий замер скорости нужнее всего;
   *  - `throttled` — это про медленный эндпоинт, а не про лимит: пробы и есть
   *    способ узнать, что скорость вернулась;
   *  - breaker — им управляет сам планировщик проб (открытый откладывает,
   *    half-open подтверждает восстановление).
   */
  backgroundSpendAllowed(
    c: ResolvedEndpoint,
    neededPromptTokens: number,
    now = Date.now(),
    /**
     * Д30: сколько токенов вывода фоновый запрос реально просит. Проба просит
     * фиксированные PROBE_MAX_TOKENS, и без этого параметра резервировался весь
     * `maxOutputTokens` модели — из-за чего проба навсегда блокировалась по tpm
     * у моделей с большим бюджетом вывода (llama 32768 против tpm 12000).
     */
    expectedOutputTokens?: number,
  ): boolean {
    const s = this.endpoints.get(c.stateKey)
    // Про эндпоинт ещё ничего не известно — тратить нечего, лимит не нарушить.
    if (!s) return true
    // Как в usable(): засеваем объявленные лимиты и прокручиваем окно, иначе
    // предиктивный блок судил бы по устаревшим счётчикам.
    quotaPart.seedDeclaredLimits(this, c, now)
    quotaPart.rollWindow(this, s, now)
    for (const dim of QUOTA_DIMENSIONS) {
      const until = s.heldUntilByDim[dim]
      if (until !== undefined && until > now) return false
    }
    if (s.quotaHeldUntil > now) return false
    if (blockPart.predictiveBlock(this, c, s, neededPromptTokens, now, expectedOutputTokens)) return false
    return true
  }

  /**
   * c15 (аудит c14, C14-5): удерживается ли пара провайдер×модель×ключ ПРЯМО
   * сейчас по КАЛЕНДАРНОЙ квоте (tokens-day/tokens-week/rpd/rpw/rph) или
   * легаси quotaHeldUntil. Лёгкая проверка БЕЗ предиктивного блока и breaker:
   * для эвристик бюджета роутера (workerPoolEconomics) важно лишь «жив ли
   * эндпоинт по дневной/недельной квоте», а полный отбор делает select().
   * Минутные удержания (rps/rpm/tpm) НАМЕРЕННО не учитываются: секунды простоя
   * не должны перестраивать бюджет роутера туда-сюда.
   */
  isPairHeld(providerId: string, model: string, keyId: string, now = Date.now()): boolean {
    const s = this.endpoints.get(endpointStateKey(providerId, model, keyId))
    if (!s) return false
    quotaPart.rollWindow(this, s, now)
    if (s.quotaHeldUntil > now) return true
    for (const dim of Object.keys(s.heldUntilByDim) as QuotaDimension[]) {
      if (MINUTE_DIMS.has(dim)) continue
      const until = s.heldUntilByDim[dim]
      if (until !== undefined && until > now) return true
    }
    return false
  }

  ensure(providerId: string, model: string, keyId: string): EndpointState {
    const k = endpointStateKey(providerId, model, keyId)
    let s = this.endpoints.get(k)
    if (!s) {
      s = {
        providerId,
        model,
        keyId,
        avgLatencyMs: 0,
        avgTps: 0,
        avgTtftMs: 0,
        tasksDone: 0,
        tasksFailed: 0,
        workerTokens: 0,
        consecutiveFailures: 0,
        breakerOpenUntil: 0,
        deadStrikes: 0,
        bannedUntil: 0,
        lastHealth: "unknown",
        windowStartedAt: 0,
        windowTokens: 0,
        windowBestTps: 0,
        windowSamples: 0,
        slowStreak: 0,
        throttled: false,
        throttledTps: 0,
        quotaHeldUntil: 0,
        learnedQuotaTokens: 0,
        quotaHits: 0,
        probeTokens: 0,
        minuteRequests: [],
        minuteTokens: [],
        hourRequests: [],
        windowRequests: 0,
        dayStartedAt: 0,
        dayRequests: 0,
        dayTokens: 0,
        weekStartedAt: 0,
        weekRequests: 0,
        weekTokens: 0,
        heldUntilByDim: {},
        inFlightRequests: 0,
      }
      // Восстанавливаем бейдж пары из архива (§4): вердикт о способностях модели
      // переживает пересборку эндпоинтов (prune/dropProvider), т.к. не зависит от
      // рантайм-метрик. Так удаление/правка провайдера не «сбрасывает» бенч.
      const archived = this.badgeArchive.get(`${providerId}\u0000${model}`)
      if (archived) {
        s.badge = archived.badge
        s.badgeAxes = archived.axes ? { ...archived.axes } : null
        s.badgeAt = archived.at
        this.dirty.add(k)
      }
      this.endpoints.set(k, s)
    }
    return s
  }

  private isOpen(s: EndpointState): boolean {
    return s.breakerOpenUntil > Date.now()
  }

  /**
   * Фаза circuit breaker эндпоинта (§2.7):
   *  - "closed"    — breaker не открыт, обычный трафик;
   *  - "open"      — cooldown не истёк, эндпоинт исключён;
   *  - "half-open" — cooldown истёк, но эндпоинт ещё не подтверждён: пускаем один
   *                  пробный вызов, затем один успех закрывает / один провал
   *                  снова открывает breaker.
   */
  breakerPhase(s: EndpointState, now = Date.now()): "closed" | "open" | "half-open" {
    // Д78: суточный бан мёртвого эндпоинта доминирует над обычной фазой — пока
    // он держится, эндпоинт "open" (полностью исключён, без half-open проб).
    // Одна точка проверки → все места выбора (роутинг/скоринг/стата) исключают
    // забаненный эндпоинт автоматически, править каждое из них не нужно.
    if (s.bannedUntil > now) return "open"
    if (s.breakerOpenUntil === 0) return "closed"
    if (s.breakerOpenUntil > now) return "open"
    return "half-open"
  }

  /**
   * Д75: состояние эндпоинта по тройке (провайдер, модель, ключ). Нужно там, где
   * вызывающий знает пару и ключ, но не держит ResolvedEndpoint со stateKey —
   * например при пересчёте брони резолвером сессии. Возвращает undefined, если
   * состояния ещё нет: расхода тогда тоже нет, и вычитать нечего.
   */
  private stateFor(providerId: string, model: string, keyId: string): EndpointState | undefined {
    for (const s of this.endpoints.values()) {
      if (s.providerId === providerId && s.model === model && s.keyId === keyId) return s
    }
    return undefined
  }

  /** Помещается ли запрос в контекст эндпоинта (промпт + резерв на ответ + оверхед). */
  private fits(c: ResolvedEndpoint, neededPromptTokens?: number): boolean {
    if (!neededPromptTokens || neededPromptTokens <= 0) return true
    const needed = neededPromptTokens + this.effectiveMaxOut(c, neededPromptTokens)
    return needed <= c.contextTokens
  }

  /**
   * Д38: вмещается ли запрос в ТОКЕНОВОЕ ОКНО квоты (tpm/tokens-day/tokens-week),
   * а не в контекстное окно модели.
   *
   * Живой повод (замер по журналу): задачи dt_a6b79c07 и dt_e89f7d4f висели 460 и
   * 656 с и обе умерли, хотя рядом в пуле работали свободные эндпоинты. Причина:
   * у groq/gpt-oss-120b выученный tpm=8000, а итерация просила ~18000 токенов.
   * `fits()` смотрит только контекст (131K — влезает), поэтому кандидат считался
   * пригодным; `predictiveReleaseAt` возвращал «освободится со следующей минутой»
   * (~60 с), это меньше порога ожидания, и лестница Н4 повторяла hold_wait без
   * предела (23 повтора подряд). Ждать тут бессмысленно ПО ПОСТРОЕНИЮ: минутное
   * окно обнулится, но запрос всё равно не влезет — он больше самого лимита.
   *
   * Лимиты неизвестны -> запрета не выдумываем: пустой профиль не повод отсекать
   * живой эндпоинт (иначе на старте, до первого замера, пул выглядел бы пустым).
   */
  private fitsBudget(c: ResolvedEndpoint, opts: PoolSelectOptions): boolean {
    const prompt = opts.neededPromptTokens ?? 0
    const needed = prompt + this.effectiveMaxOut(c, prompt)
    if (needed <= 0) return true
    const limits = quotaPart.profileOf(this, c.ref.providerId, c.ref.model)?.limits
    if (!limits) return true
    for (const dim of TOKEN_DIMS) {
      const lim = limits[dim]?.limit
      if (typeof lim === "number" && lim > 0 && needed > lim) return false
    }
    return true
  }

  /**
   * Д45: паспортный потолок вывода модели, УРЕЗАННЫЙ по выученным токеновым
   * лимитам эндпоинта. Потолок из реестра (напр. 65536) — свойство модели, а
   * tpm ключа (напр. 8000) — свойство тарифа; резервировать паспортный потолок
   * против такого лимита значит исключить эндпоинт из пула ЦЕЛИКОМ для любых
   * задач (тот же класс, что Д30/Д38). Урезание считается на каждом выборе от
   * ЖИВОГО профиля — испорченный или выученный заново лимит подхватывается сам,
   * в конфиг ничего не пишется. Пол OUT_RESERVE_FLOOR оставляет запросу шанс,
   * когда даже урезанный запас не влезает: тогда честно откажет fitsBudget.
   */
  effectiveMaxOut(c: ResolvedEndpoint, promptTokens = 0, now = Date.now()): number {
    return this.effectiveMaxOutFor(
      c.ref.providerId,
      c.ref.model,
      c.maxOutputTokens,
      promptTokens,
      c.contextTokens,
      // Д75: ключ известен — значит известен и расход по его окнам.
      c.ref.keyId,
      now,
    )
  }

  /**
   * Д45: та же логика по (providerId, model) — для вызовов вне контекста выбора
   * (например, перенастройка клиента сессии при ротации пары). Если профиля или
   * токеновых лимитов у эндпоинта НЕТ (nvidia не отдаёт tpm) — возвращается
   * полный паспортный потолок: урезать нечем, и урезать НЕЛЬЗЯ.
   */
  effectiveMaxOutFor(
    providerId: string,
    model: string,
    ceiling: number,
    promptTokens = 0,
    contextTokens?: number,
    keyId?: string,
    now = Date.now(),
  ): number {
    let out = ceiling
    // Д52: второй ограничитель того же класса, что tpm, — КОНТЕКСТНОЕ окно.
    // В реестре у части моделей output == context (nemotron-3-super 262144/262144,
    // nemotron-nano-9b-v2 и llama-3.1-8b-instant 131072/131072): формально это
    // верно (при пустом промпте под ответ можно отдать всё окно), но резерв
    // берётся ПОЛНЫЙ, и тогда fits даёт prompt + ctx + 512 > ctx*0.95 при ЛЮБОМ
    // непустом промпте — эндпоинт выпадает из пула навсегда (замер до правки:
    // ctx=out=131072, промпт 1000 → select НЕТ, hasFittingBudget false).
    // Урезаем по остатку окна. Переполнение это НЕ маскирует: когда промпт сам
    // не влезает, room уходит ниже пола и fits честно отказывает по
    // prompt + OUT_RESERVE_FLOOR + overhead > ctx × window.safety (профиль worker).
    if (typeof contextTokens === "number" && contextTokens > 0) {
      const room = contextTokens - promptTokens
      out = Math.min(out, Math.max(1, room))
    }
    const limits = quotaPart.profileOf(this, providerId, model)?.limits
    if (!limits) return out
    // Д75: состояние ключа нужно, чтобы вычесть УЖЕ израсходованное. Без keyId
    // (вызов вне контекста ключа) вычитать нечего — остаётся прежнее поведение.
    const st = keyId ? this.stateFor(providerId, model, keyId) : undefined
    for (const dim of TOKEN_DIMS) {
      const lim = limits[dim]?.limit
      if (typeof lim === "number" && lim > 0) {
        // Д74: room считаем от того же порога, против которого бронь потом
        // проверяет fits, — иначе урезание не достигает цели. С сырым lim выходит
        // estimate = lim - overhead, а fits сравнивает с lim*safety, и при
        // lim*(1-safety) > overhead запрос не влезает НИКОГДА: условие истинно
        // даже при пустом окне, ожидание не сходится, эндпоинт выпадает из пула
        // навсегда. Порог отсечки — lim > overhead/(1-safety) = 10240 при
        // safety 0.95 и overhead 512: gpt-oss-120b (tpm 8000) проходил, а
        // llama-3.3-70b-versatile (tpm 12000) падал на всех 6 задачах замера
        // с оценкой ожидания ~62с, которая не сходилась.
        const safety =
          dim === "tpm" ? PREDICT_SAFETY_TPM : MINUTE_DIMS.has(dim) ? PREDICT_SAFETY_MINUTE : PREDICT_SAFETY_CALENDAR
        // Д75: вычитаем израсходованное по этой же размерности. Блокирующая
        // проверка сравнивает `used + estimate` с тем же порогом, поэтому бронь,
        // посчитанная от ПОЛНОГО лимита, у почти исчерпанного окна заведомо не
        // проходила — остаток окна не использовался вовсе. Живой случай:
        // llama-3.3-70b-versatile при tokens-day 90548/100000 получала удержание
        // ~8.8 ч до суточного сброса, хотя оставшихся ~4.4к токенов хватало на
        // короткую задачу. С вычетом used сумма `used + промпт + бронь` равна
        // `lim*safety - overhead` и проходит по построению.
        const used = st ? quotaPart.consumptionOf(this, st, dim, now) : 0
        const room = Math.floor(lim * safety) - used - promptTokens
        out = Math.min(out, Math.max(1, room))
      }
    }
    return out
  }

  /**
   * Д76: сколько токенов эндпоинт реально отдаст ПРЯМО СЕЙЧАС.
   *
   * Зачем отдельный запрос, когда есть `effectiveMaxOutFor`. Тот считает бронь под
   * ОТВЕТ и потому вычитает промпт; здесь нужен полный остаток окна (промпт и ответ
   * вместе), чтобы от него считать пороги сжатия истории. Формула та же самая —
   * `lim*safety - used - overhead` — иначе сжатие ориентировалось бы на один порог,
   * а блокирующая проверка на другой, и они бы разошлись.
   *
   * Возвращает САМУЮ УЗКУЮ размерность: именно она решает, влезет запрос или нет, и
   * именно её срок сброса надо называть заказчику.
   *
   * Лимиты неизвестны (nvidia не отдаёт tpm) -> `Infinity` и `dim: null`: ограничений
   * не выдумываем, иначе сжимали бы историю без всякой причины.
   */
  remainingTokenBudget(
    providerId: string,
    model: string,
    keyId: string,
    now = Date.now(),
  ): { tokens: number; dim: QuotaDimension | null; resetAt: number | null } {
    const limits = quotaPart.profileOf(this, providerId, model)?.limits
    if (!limits) return { tokens: Number.POSITIVE_INFINITY, dim: null, resetAt: null }
    const st = this.stateFor(providerId, model, keyId)
    if (st) quotaPart.rollWindow(this, st, now)
    let best: { tokens: number; dim: QuotaDimension; resetAt: number } | null = null
    for (const dim of TOKEN_DIMS) {
      const lim = limits[dim]?.limit
      if (typeof lim !== "number" || lim <= 0) continue
      const safety =
        dim === "tpm" ? PREDICT_SAFETY_TPM : MINUTE_DIMS.has(dim) ? PREDICT_SAFETY_MINUTE : PREDICT_SAFETY_CALENDAR
      const used = st ? quotaPart.consumptionOf(this, st, dim, now) : 0
      const room = Math.floor(lim * safety) - used
      if (!best || room < best.tokens) {
        best = { tokens: room, dim, resetAt: st ? blockPart.dimReleaseAt(this, st, dim, now) : now }
      }
    }
    if (!best) return { tokens: Number.POSITIVE_INFINITY, dim: null, resetAt: null }
    // Отрицательный остаток клампим в 0: «долг» по окну наружу не выносим — ноль уже
    // означает «сейчас не влезет ничего», и для решения этого достаточно.
    return { tokens: Math.max(0, best.tokens), dim: best.dim, resetAt: best.resetAt }
  }

  /**
   * Д38: способно ли хоть одно токеновое окно пула вместить запрос. Нужен, чтобы
   * отсечь заведомо невозможное ожидание СРАЗУ, честным провалом с диагностикой,
   * а не 11 минутами бессмысленных hold_wait.
   */
  hasFittingBudget(candidates: ResolvedEndpoint[], opts: PoolSelectOptions): boolean {
    return candidates.some((c) => this.fits(c, opts.neededPromptTokens) && this.fitsBudget(c, opts))
  }

  /**
   * Кандидаты, пригодные к запуску: контекст вмещает запрос и breaker не в фазе
   * "open". В фазе "half-open" (§2.7) эндпоинт пригоден, только если по нему ещё
   * НЕ идёт пробный вызов (`trialInFlight`) — так после cooldown уходит ровно
   * один пробный запрос, а не весь трафик разом.
   */
  private usable(candidates: ResolvedEndpoint[], opts: PoolSelectOptions): ResolvedEndpoint[] {
    const now = Date.now()
    return candidates.filter((c) => {
      if (!this.fits(c, opts.neededPromptTokens)) return false
      // Бенч (§3 ТЗ бенча): пара под прогоном не выдаётся обычному трафику —
      // параллельные ручные пробы давали ложные 180с-зависания (урок №2 Д77).
      if (!opts.allowBenching && this.benchingKeys.has(`${c.ref.providerId}|${c.ref.model}`)) return false
      // Н8: засеваем объявленные лимиты до предиктивной проверки (идемпотентно).
      quotaPart.seedDeclaredLimits(this, c, now)
      const s = this.endpoints.get(c.stateKey)
      if (!s) return true
      quotaPart.rollWindow(this, s, now)
      // Раздельные удержания размерностей (§3.1): любой активный hold исключает ключ.
      if (blockPart.effectiveHeldUntil(this, s) > now) return false
      const phase = this.breakerPhase(s, now)
      if (phase === "open") return false
      if (phase === "half-open" && s.trialInFlight) return false
      // Предиктивное удержание (§3.3): не запускаем запрос, который перельёт лимит.
      if (blockPart.predictiveBlock(this, c, s, opts.neededPromptTokens, now)) return false
      // 2.1: в режиме `steady` эндпоинт, обогнавший целевой темп календарного
      // окна, временно не выбирается (задача ждёт, а не сжигает дневную квоту).
      if (blockPart.steadyBudgetBlock(this, c, s, opts, now)) return false
      return true
    })
  }

  /** Есть ли эндпоинт, чья модель вмещает запрос (ранняя диагностика «не влезают»). */
  hasFitting(candidates: ResolvedEndpoint[], neededPromptTokens?: number): boolean {
    return candidates.some((c) => this.fits(c, neededPromptTokens))
  }

  /**
   * Есть ли среди кандидатов хотя бы один ПРИГОДНЫЙ ПРЯМО СЕЙЧАС эндпоинт — тот
   * же критерий, по которому работает `select()` (контекст вмещает, breaker не
   * открыт, нет квотного удержания/предиктивного блока/steady-пейсинга).
   *
   * Нужен кросс-провайдерному выбору (§2): без него провайдер, у которого ВСЕ
   * эндпоинты под удержанием, мог обойти в сортировке полностью свободного —
   * и задача уходила в ожидание (или падала no_provider) при живом соседе.
   *
   * Чистая проверка: не двигает round-robin-курсор и не помечает trial, поэтому
   * безопасна для вызова на каждом кандидате перед фактическим select().
   */
  hasUsable(candidates: ResolvedEndpoint[], opts: PoolSelectOptions): boolean {
    return this.usable(candidates, opts).length > 0
  }

  /**
   * Выбирает следующий эндпоинт пула. null — нет пригодного (все в breaker /
   * ни один не вмещает контекст). `poolId` нужен только для курсора round-robin.
   */
  select(poolId: string, candidates: ResolvedEndpoint[], opts: PoolSelectOptions): ResolvedEndpoint | null {
    const cands = this.usable(candidates, opts)
    if (cands.length === 0) return null
    return selectPart.markTrial(this, selectPart.pick(this, poolId, cands, opts))
  }

  /**
   * Н4: ближайший момент (epoch ms), когда хотя бы один кандидат снова станет
   * пригоден к запуску — снятие минутного/календарного удержания, закрытие
   * circuit breaker, освобождение предиктивного окна размерности или минутного
   * пейсера. Отсекаются кандидаты, которые не станут пригодны НИКОГДА: контекст
   * их модели не вмещает запрос вообще. Возвращает null, если ждать бессмысленно
   * (ни один эндпоинт не вмещает запрос) — тогда честный провал no_provider.
   *
   * Вызывается сервисом, когда `select()` вернул null: если ближайшее
   * освобождение в пределах порога ожидания пула — задача ждёт, а не падает.
   */
  earliestAvailability(candidates: ResolvedEndpoint[], opts: PoolSelectOptions, now = Date.now()): number | null {
    let earliest = Number.POSITIVE_INFINITY
    for (const c of candidates) {
      if (!this.fits(c, opts.neededPromptTokens)) continue // контекст не влезет никогда — не ждём
      // Д38: токеновое окно квоты меньше самого запроса — обнуление окна не поможет.
      if (!this.fitsBudget(c, opts)) continue
      // Н8: те же объявленные лимиты, что видит usable() (идемпотентно). Иначе
      // расчёт момента освобождения игнорировал бы declared-лимиты и возвращал
      // «свободен сейчас» для пары, которую select() только что отверг, — задача
      // крутилась бы в холостом цикле «ждать 0 мс → снова null».
      quotaPart.seedDeclaredLimits(this, c, now)
      const s = this.endpoints.get(c.stateKey)
      if (!s) return now // состояния нет → эндпоинт пригоден прямо сейчас
      quotaPart.rollWindow(this, s, now)
      const at = blockPart.endpointReadyAt(this, c, s, opts, now)
      if (at < earliest) earliest = at
    }
    return Number.isFinite(earliest) ? earliest : null
  }

  /**
   * Кросс-провайдерное ранжирование (§2): лучший (максимальный) score эндпоинта
   * КАЖДОГО провайдера среди кандидатов всего пула. В отличие от select(), НЕ
   * мутирует состояние — не двигает round-robin-курсор и не ставит half-open
   * trial. Сервис использует это, чтобы упорядочить провайдеров по скорости их
   * лучшего эндпоинта (а окончательный выбор конкретного эндпоинта делает уже
   * select() внутри выбранного провайдера). Так adaptive-speed действительно
   * сравнивает эндпоинты РАЗНЫХ провайдеров между собой.
   *
   * Возвращает Map<providerId → score> (больше = быстрее/надёжнее; +Infinity —
   * ещё не откалиброван, такого провайдера ставим первым для докалибровки).
   * Провайдеры без пригодных эндпоинтов (контекст/breaker) в карту не попадают.
   */
  providerRanking(candidates: ResolvedEndpoint[], opts: PoolSelectOptions): Map<string, number> {
    const cands = this.usable(candidates, opts)
    const now = Date.now()
    const w = effectiveWeights(opts.scoreWeights)
    const maxTps = Math.max(0, ...cands.map((c) => this.endpoints.get(c.stateKey)?.avgTps ?? 0))
    const ttfts = cands.map((c) => this.endpoints.get(c.stateKey)?.avgTtftMs ?? 0).filter((v) => v > 0)
    const minTtft = ttfts.length ? Math.min(...ttfts) : 0
    const best = new Map<string, number>()
    for (const c of cands) {
      const score = selectPart.scoreOf(this, this.endpoints.get(c.stateKey), maxTps, minTtft, now, w)
      const prev = best.get(c.ref.providerId)
      if (prev === undefined || score > prev) best.set(c.ref.providerId, score)
    }
    return best
  }

  /** Успех эндпоинта: EWMA задержки / TPS / TTFT, сброс breaker. */
  recordSuccess(
    providerId: string,
    model: string,
    keyId: string,
    sample: { latencyMs: number; genMs?: number; ttftMs?: number; outputTokens?: number; workerTokens?: number },
  ): void {
    return outcomePart.recordSuccess(this, providerId, model, keyId, sample)
  }
  /**
   * Провал эндпоинта: при пороге/rate-limit — открыть breaker. Провал пробного
   * вызова half-open (§2.7) снова открывает breaker немедленно (одной ошибки
   * достаточно — эндпоинт ещё «на испытательном сроке»).
   */
  recordFailure(
    providerId: string,
    model: string,
    keyId: string,
    health: ProviderHealth,
    detail?: string,
    retryAfterMs?: number | null,
    rateLimits?: Partial<Record<QuotaDimension, { limit: number; remaining?: number; resetMs?: number }>>,
  ): FailureOutcome {
    return outcomePart.recordFailure(this, providerId, model, keyId, health, detail, retryAfterMs, rateLimits)
  }
  /**
   * Фиксирует результат probe эндпоинта (health без задачи).
   *
   * §пробы 4.4: успешный замер пишется в ТУ ЖЕ статистику, что и рабочие
   * задачи — EWMA TPS/TTFT обновляются (не только seed), замер участвует в
   * детекте «мягкого» замедления. Токены пробы (`tokens`) учитываются в
   * `windowTokens` (реальное потребление квоты) и в отдельном `probeTokens`
   * (видны накладные расходы). Пока рабочей статистики нет (tasksDone=0) —
   * замер работает как «холодный» seed (§1.5).
   *
   * Ошибки проб классифицируются как рабочие: квотный 429 в пробе
   * (health="quota") ставит квотное удержание — лимит пойман пробой, а не
   * рабочим запросам. Возвращает true, если удержание установлено впервые.
   */
  setProbeResult(
    providerId: string,
    model: string,
    keyId: string,
    health: ProviderHealth,
    detail?: string,
    latencyMs?: number,
    speed?: { genMs?: number | null; ttftMs?: number | null; outputTokens?: number },
    opts?: { tokens?: number; retryAfterMs?: number | null },
  ): boolean {
    return outcomePart.setProbeResult(this, providerId, model, keyId, health, detail, latencyMs, speed, opts)
  }
  /** Снимок состояния эндпоинта (или null, если ещё не измерялся). */
  /**
   * Д29: выученная скорость пары «провайдер × модель» для вывода таймаута.
   *
   * Берём МИНИМУМ положительных avgTps по ключам, а не максимум: меньшая скорость
   * даёт больший выведенный таймаут, то есть ошибка оценки уводит в сторону
   * «подождать лишнее», а не «оборвать живой запрос». Ключ на скорость влиять не
   * должен, но если замеры разошлись — доверяем пессимистичному.
   *
   * 0 означает «данных нет» (новый эндпоинт, рестарт до первых замеров): вызывающий
   * обязан в этом случае остаться на настроенном значении.
   */
  learnedTpsFor(providerId: string, model: string): number {
    let min = 0
    for (const s of this.endpoints.values()) {
      if (s.providerId !== providerId || s.model !== model) continue
      if (!Number.isFinite(s.avgTps) || s.avgTps <= 0) continue
      min = min === 0 ? s.avgTps : Math.min(min, s.avgTps)
    }
    return min
  }

  snapshot(providerId: string, model: string, keyId: string): EndpointStateSnapshot | null {
    const s = this.endpoints.get(endpointStateKey(providerId, model, keyId))
    if (!s) return null
    const now = Date.now()
    quotaPart.rollWindow(this, s, now)
    return {
      ...s,
      windowResetAt: quotaWindowReset(this.quotaCfg(providerId), now),
      heldUntilByDim: { ...s.heldUntilByDim },
      dims: persistPart.buildDims(this, s, now),
    }
  }

  /**
   * ТЗ бенча §4: присваивает бейдж ПАРЕ провайдер+модель — всем её эндпоинтам
   * (бейдж — свойство пары, не ключа). null = снять бейдж (пара снова unrated,
   * например при пересдаче после разбана Д78). Изменённые строки помечаются
   * грязными и уходят в БД штатным флашером.
   */
  /** Пары, тестируемые бенчем прямо сейчас (транзиентно, не персистится). */
  private benchingKeys = new Set<string>()

  /** Бенч (§3): включить/снять изоляцию пары от обычного трафика. */
  setBenching(providerId: string, model: string, on: boolean): void {
    const key = `${providerId}|${model}`
    if (on) this.benchingKeys.add(key)
    else this.benchingKeys.delete(key)
  }

  isBenching(providerId: string, model: string): boolean {
    return this.benchingKeys.has(`${providerId}|${model}`)
  }

  /**
   * Момент освобождения квотного удержания пары (максимум по её эндпоинтам);
   * 0 — удержания нет. Бенч берёт отсюда resumeAt для quota-deferred (§3а).
   */
  quotaResumeAt(providerId: string, model: string): number {
    const now = Date.now()
    let max = 0
    for (const s of this.endpoints.values()) {
      if (s.providerId !== providerId || s.model !== model) continue
      const held = blockPart.effectiveHeldUntil(this, s)
      if (held > now && held > max) max = held
    }
    return max
  }

  setBadge(
    providerId: string,
    model: string,
    badge: BenchBadge | null,
    axes: BadgeAxes | null = null,
    at = Date.now(),
  ): void {
    // Архив — источник правды, переживающий prune/dropProvider (§4). null снимает.
    const archiveKey = `${providerId}\u0000${model}`
    if (badge) this.badgeArchive.set(archiveKey, { badge, axes: axes ? { ...axes } : null, at })
    else this.badgeArchive.delete(archiveKey)
    for (const [k, s] of this.endpoints) {
      if (s.providerId !== providerId || s.model !== model) continue
      s.badge = badge
      s.badgeAxes = badge && axes ? { ...axes } : null
      s.badgeAt = badge ? at : 0
      this.dirty.add(k)
    }
    // Зеркалим вердикт в переносимый файл: без этого бейдж снова остался бы
    // только в игнорируемой БД и терялся при переносе проекта.
    if (badge) this.badgeSink?.({ providerId, model, badge, axes: axes ? { ...axes } : null, at })
    else this.badgeSink?.({ providerId, model, badge: null })
  }

  /** Подписка на изменения бейджей (переносимое хранилище). */
  setBadgeSink(sink: ((e: BadgeExport | { providerId: string; model: string; badge: null }) => void) | null): void {
    this.badgeSink = sink
  }

  /** Бейдж пары провайдер+модель (общий для всех её ключей); null — пара не бенчена. */
  badgeFor(providerId: string, model: string): BenchBadge | null {
    for (const s of this.endpoints.values()) {
      if (s.providerId === providerId && s.model === model) return s.badge ?? null
    }
    // Живого эндпоинта ещё нет (модель только что добавлена/переприслана в конфиг,
    // проба не проходила) — берём вердикт из архива (§4). Так удаление+возврат
    // модели не «теряет» бейдж до первой пробы.
    return this.badgeArchive.get(`${providerId}\u0000${model}`)?.badge ?? null
  }

  /**
   * Оси бейджа пары (эндпоинт → архив, как badgeFor). Нужны стартовой проверке
   * полноты сит: бейдж, выставленный по недомеренным осям, подлежит снятию.
   */
  badgeAxesFor(providerId: string, model: string): BadgeAxes | null {
    for (const s of this.endpoints.values()) {
      if (s.providerId === providerId && s.model === model) return s.badgeAxes ?? null
    }
    return this.badgeArchive.get(`${providerId}\u0000${model}`)?.axes ?? null
  }

  /** Оси бейджа из архива (для отображения, когда живого эндпоинта ещё нет). */
  archivedBadge(providerId: string, model: string): { badge: BenchBadge; axes: BadgeAxes | null } | null {
    const a = this.badgeArchive.get(`${providerId}\u0000${model}`)
    return a ? { badge: a.badge, axes: a.axes } : null
  }

  /** Снимок вердиктов из архива — для зеркалирования в переносимый файл. */
  exportBadges(): BadgeExport[] {
    return persistPart.exportBadges(this)
  }
  /**
   * Сливает вердикты переносимого файла с поднятыми из БД (TZ §4). Новее по `at`
   * выигрывает; при РАВНЫХ метках — файл, как явно перенесённый пользователем.
   * Победившие записи файла кладутся в архив и в живые эндпоинты, строки
   * помечаются dirty, чтобы БД догнала файл.
   *
   * Возвращает пары, где победила БД (или которых в файле нет вовсе) — их
   * вызывающий обязан дописать в файл. Именно этот возврат делает самолечение:
   * при пустом файле в него уезжают все вердикты из БД без ручных шагов.
   */
  importBadges(entries: BadgeExport[]): BadgeExport[] {
    return persistPart.importBadges(this, entries)
  }
  /**
   * Время последнего замера/использования любого эндпоинта провайдера (§пробы
   * preflight): максимум lastUsedAt по всем его эндпоинтам. Обновляется и рабочей
   * задачей, и пробой — поэтому служит признаком «свежести» для предполётной
   * пробы. 0 — провайдер ещё ни разу не измерялся (замер устарел «бесконечно»).
   */
  providerLastActivityAt(providerId: string): number {
    let max = 0
    for (const s of this.endpoints.values()) {
      if (s.providerId !== providerId) continue
      const at = s.lastUsedAt ?? 0
      if (at > max) max = at
    }
    return max
  }

  /**
   * Эндпоинты с «залежавшимся» замером для фоновой перепроверки (§2.5): считаем
   * stale те, у которых уже была статистика (`tasksDone>0`), breaker не открыт и
   * с последнего использования прошло больше `olderThanMs`. Возвращаем только
   * ключи состояний — вызывающий сам сопоставляет их с активными эндпоинтами
   * пула и решает, кого перепроверить probe'ом, чтобы не гнать боевую задачу.
   */
  staleEndpoints(olderThanMs: number, now = Date.now()): Array<{ providerId: string; model: string; keyId: string }> {
    const out: Array<{ providerId: string; model: string; keyId: string }> = []
    for (const s of this.endpoints.values()) {
      if (s.tasksDone === 0) continue
      if (this.breakerPhase(s, now) === "open") continue
      if (now - (s.lastUsedAt ?? 0) <= olderThanMs) continue
      out.push({ providerId: s.providerId, model: s.model, keyId: s.keyId })
    }
    return out
  }

  /**
   * Публичная статистика пар КОНКРЕТНОГО провайдера (§12): единый источник для
   * провайдер-снимка UI. Раньше это давал отдельный ProviderRotator на провайдера,
   * из-за чего каждый успех/провал писался в ДВА стора (двойной учёт). Теперь
   * PoolRotator — единственный стор, а провайдер-статы — его проекция по provider.id.
   */
  publicStatsForProvider(provider: LLMProvider): PairRuntimeStats[] {
    return persistPart.publicStatsForProvider(this, provider)
  }
  /**
   * Сбрасывает состояние эндпоинтов, которых больше нет в конфиге (после
   * hot-reload реестра): удаляет записи по несуществующим провайдерам, а для
   * переданных провайдеров — по исчезнувшим моделям/ключам.
   */
  prune(providers: LLMProvider[]): void {
    const valid = new Map<string, { models: Set<string>; keys: Set<string> }>()
    for (const p of providers) {
      const keys = new Set(p.keys.map((k) => k.id))
      keys.add("local")
      valid.set(p.id, { models: new Set(p.models.map((m) => m.id)), keys })
    }
    for (const [k, s] of this.endpoints) {
      const v = valid.get(s.providerId)
      if (!v || !v.models.has(s.model) || !v.keys.has(s.keyId)) this.endpoints.delete(k)
    }
  }

  /** Manual unblock preserves usage, learned limits, speed samples and live reservations. */
  resetLocalBlocks(providerId: string, model?: string): { endpoints: number; models: string[] } {
    const models = new Set<string>()
    let endpoints = 0
    for (const [key, state] of this.endpoints) {
      if (state.providerId !== providerId || model !== undefined && state.model !== model) continue
      state.consecutiveFailures = 0
      state.breakerOpenUntil = 0
      state.deadStrikes = 0
      state.bannedUntil = 0
      state.quotaHeldUntil = 0
      state.heldUntilByDim = {}
      state.throttled = false
      state.slowStreak = 0
      state.recentTps = []
      if (!state.inFlightRequests) state.trialInFlight = false
      state.lastHealth = "unknown"
      state.lastDetail = undefined
      this.dirty.add(key)
      models.add(state.model)
      endpoints++
    }
    return { endpoints, models: [...models] }
  }

  /**
   * Полностью удаляет статистику всех эндпоинтов провайдера (после смены
   * baseUrl/protocol в hot-reload): прежние замеры больше не относятся к новому
   * бэкенду, поэтому их нельзя учитывать в score. Также чистит round-robin-курсоры
   * не требуется (они по пулам, а не по провайдерам).
   */
  dropProvider(providerId: string): void {
    for (const [k, s] of this.endpoints) {
      if (s.providerId === providerId) this.endpoints.delete(k)
    }
  }

  // ---------------------------------------------------------------------------
  // Персистентность (ТЗ §3): восстановление 1:1 + затухание, коалесинг флаша
  // ---------------------------------------------------------------------------

  /**
   * Восстанавливает состояние эндпоинтов из БД при старте (§3.2). Метрики/счётчики
   * переносятся 1:1; открытый breaker переводится в half-open (breakerOpenUntil =
   * now — мгновенный переход в пробную фазу §2.7). Затухание доверия НЕ
   * пересчитывается — им заведует механизм свежести по восстановленному
   * lastUsedAt (§2.6). Флаг trialInFlight не восстанавливается (после рестарта
   * полётов нет). Восстановленные строки НЕ помечаются грязными.
   */
  restore(rows: EndpointStateRow[], now?: Parameters<typeof persistPart.restore>[2]): void {
    return persistPart.restore(this, rows, now)
  }
  /**
   * Забирает строки эндпоинтов, изменившихся с прошлого флаша, и очищает набор
   * «грязных» (§3.1). Пропавшие из памяти ключи (prune/dropProvider) тихо
   * игнорируются. пустой массив — писать нечего.
   */
  takeDirtyRows(now = Date.now()): EndpointStateRow[] {
    if (this.dirty.size === 0) return []
    const out: EndpointStateRow[] = []
    for (const k of this.dirty) {
      const s = this.endpoints.get(k)
      if (s) out.push(persistPart.toRow(this, k, s, now))
    }
    this.dirty.clear()
    return out
  }

  /** Есть ли несброшенные изменения состояния (для флашера). */
  hasDirty(): boolean {
    return this.dirty.size > 0 || this.profilesDirty.size > 0
  }

  /**
   * Возвращает ключи в набор «грязных» после НЕУДАВШЕЙСЯ записи в БД.
   *
   * `takeDirtyRows` очищает набор до того, как запись состоялась. Если
   * `saveEndpointStates` бросит (SQLITE_FULL при заполненном диске, SQLITE_BUSY,
   * повреждённый файл), изменения потеряются НАВСЕГДА — а это счётчики расхода
   * квоты: после рестарта хаб недоучтёт уже потраченное и превысит лимит. Флашер
   * обязан вернуть ключи сюда, чтобы следующий тик (через 2 с) повторил запись.
   *
   * Ключи, состояние которых успело исчезнуть из памяти (prune/dropProvider),
   * повторная попытка тихо проигнорирует — как и обычный `takeDirtyRows`.
   */
  restoreDirty(stateKeys: Iterable<string>): void {
    for (const k of stateKeys) this.dirty.add(k)
  }

  /** Симметрично `restoreDirty`, но для профилей лимитов пар (§4.3). */
  restoreDirtyProfiles(profileKeys: Iterable<string>): void {
    for (const k of profileKeys) this.profilesDirty.add(k)
  }

  // --- Персистентность профилей лимитов (TZ-quota §4.3) ---

  /** Забирает изменённые профили пар и очищает набор «грязных». */
  takeDirtyProfileRows(now?: Parameters<typeof persistPart.takeDirtyProfileRows>[1]): QuotaProfileRow[] {
    return persistPart.takeDirtyProfileRows(this, now)
  }
  /** Восстанавливает профили лимитов из БД при старте (§4.3). НЕ помечает грязными. */
  restoreProfiles(rows: QuotaProfileRow[]): void {
    return persistPart.restoreProfiles(this, rows)
  }
  /**
   * Миграция §1.3: переносит легаси `learnedQuotaTokens`/`quotaHits` эндпоинтов
   * (уровень ключа, до многомерных квот) в профиль пары провайдер×модель
   * (уровень пары — общее обучение P3). Если у нескольких ключей пары значения
   * различаются — берётся МАКСИМУМ как ближайший к истинному лимиту окна.
   * Токеновая размерность длинного окна выбирается по настройке провайдера
   * (§2.4). Существующий лимит этой размерности НЕ перетирается (профиль из БД
   * приоритетнее легаси-полей). Вызывается один раз при старте после restore*.
   * Возвращает число созданных записей профиля (для журнала/лога).
   */
  migrateLegacyQuotaLimits(now?: Parameters<typeof persistPart.migrateLegacyQuotaLimits>[1]): number {
    return persistPart.migrateLegacyQuotaLimits(this, now)
  }
  /** Все текущие ключи состояний (для janitor: какие строки БД ещё «живые»). */
  activeStateKeys(): Set<string> {
    return new Set(this.endpoints.keys())
  }
}
