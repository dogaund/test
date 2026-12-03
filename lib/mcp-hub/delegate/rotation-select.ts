/**
 * ARCH7 7.8: выбор эндпоинта PoolRotator — pick, адаптивный выбор (explore/exploit),
 * ранжирование по скору, уверенность, ранги задержки и TPS, признак медленной пары.
 * Функции получают ротатор первым аргументом.
 */
import type { ScoreWeights } from "./types"
import { SLOW_FACTOR, SLOW_FLOOR_MS, STALE_MS, EXPLOIT_TOP_MARGIN, EXPLORE_ADAPT_K, EXPLORE_MAX, EXPLORE_WEIGHT_FLOOR, STALE_REPROBE_MIN_INTERVAL_MS, THROTTLE_SCORE_PENALTY, SLOW_SCORE_PENALTY, SLOW_REPROBE_MIN_INTERVAL_MS, effectiveWeights, DECAY_HALFLIFE_MS, DECAY_FLOOR } from "./rotation-model"
import type { ResolvedEndpoint, PoolSelectOptions, EndpointState } from "./rotation-model"
import type { PoolRotator } from "./rotation"
import * as blockPart from "./rotation-block"

/** Ядро выбора по стратегии (без учёта half-open-пометки). Фиксирует lastWhy (§3.3). */
export function pick(svc: PoolRotator, poolId: string, cands: ResolvedEndpoint[], opts: PoolSelectOptions): ResolvedEndpoint {
  // Sticky (§3.3): держимся текущего эндпоинта задачи, пока он пригоден.
  // Замедленный «мягким» лимитом (throttled, §квоты) эндпоинт sticky НЕ
  // удерживает — уходим на быстрые, если есть незамедленная альтернатива.
  if (opts.stickyTo) {
    const stuck = cands.find((c) => c.stateKey === opts.stickyTo)
    if (stuck) {
      const s = svc.endpoints.get(stuck.stateKey)
      const hasFastAlternative = cands.some((c) => c !== stuck && !svc.endpoints.get(c.stateKey)?.throttled)
      if (!s?.throttled || !hasFastAlternative) {
        svc.lastWhy = "sticky"
        return stuck
      }
    }
  }

  switch (opts.strategy) {
    case "round-robin": {
      const cur = svc.rrCursors.get(poolId) ?? 0
      const p = cands[cur % cands.length]
      svc.rrCursors.set(poolId, (cur + 1) % Math.max(1, cands.length))
      svc.lastWhy = "order"
      return p
    }
    case "least-latency":
      svc.lastWhy = "score"
      return cands.slice().sort((a, b) => latencyRank(svc, a) - latencyRank(svc, b))[0]
    case "fastest-tokens":
      svc.lastWhy = "score"
      return cands.slice().sort((a, b) => tpsRank(svc, b) - tpsRank(svc, a))[0]
    case "adaptive-speed":
      return selectAdaptive(svc, poolId, cands, opts)
    case "failover":
    default: {
      svc.lastWhy = "order"
      const primary = cands[0]
      const s = svc.endpoints.get(primary.stateKey)
      if (s && isSlow(svc, s)) {
        const next = cands.find((c) => c.stateKey !== primary.stateKey)
        if (next) return next
      }
      return primary
    }
  }
}

/**
 * Помечает пробный вызов half-open эндпоинта (§2.7): если выбранный эндпоинт в
 * фазе half-open, ставим `trialInFlight`, чтобы `usable` временно исключил его
 * до итога (успех/провал/probe снимают флаг). Для closed-эндпоинтов — no-op.
 */
export function markTrial(svc: PoolRotator, pick: ResolvedEndpoint): ResolvedEndpoint {
  const s = svc.endpoints.get(pick.stateKey)
  if (s && svc.breakerPhase(s) === "half-open") s.trialInFlight = true
  return pick
}

/**
 * adaptive-speed: калибровка (равномерно) → ранжирование по score →
 * АДАПТИВНЫЙ explore (Н5; в него вплетена stale-перепроверка Н11) →
 * эксплуатация лучшей группы по score × запас квоты (§2.2). Фоновый re-probe
 * (§2.5) держит замеры свежими, поэтому принудительный stale — лишь страховка
 * и идёт только в explore-доле, а не перед ранжированием (Н11).
 */
function selectAdaptive(svc: PoolRotator, poolId: string, cands: ResolvedEndpoint[], opts: PoolSelectOptions): ResolvedEndpoint {
  const stateOf = (c: ResolvedEndpoint) => svc.endpoints.get(c.stateKey) ?? svc.ensure(c.ref.providerId, c.ref.model, c.ref.keyId)
  const warmup = Math.max(1, opts.warmupSuccesses)

  // 1) Калибровка: пока есть недогретый эндпоинт — тестируем наименее изученный.
  // Д38: «недогретость» считаем по ПОПЫТКАМ, а не по успехам. Иначе эндпоинт,
  // который никогда не завершает задачу успешно (медленный, рвётся по таймауту),
  // навсегда остаётся с tasksDone === 0, бесконечно считается недогретым и
  // забирает калибровочный слот на каждой задаче, вытесняя рабочие эндпоинты.
  const attemptsOf = (c: ResolvedEndpoint) => {
    const s = stateOf(c)
    return s.tasksDone + s.tasksFailed
  }
  const underWarmed = cands.filter((c) => stateOf(c).tasksDone < warmup && attemptsOf(c) < warmup)
  if (underWarmed.length > 0) {
    svc.lastWhy = "calibration"
    // По попыткам же: иначе среди недогретых первым снова окажется вечный
    // неудачник (tasksDone === 0), а не тот, кого действительно не пробовали.
    return underWarmed.slice().sort((a, b) => attemptsOf(a) - attemptsOf(b))[0]
  }
  // 2) Ранжирование по score (быстрейший+отзывчивый+надёжный+свежий вперёд).
  const now = Date.now()
  const ranked = rankByScore(svc, cands, now, effectiveWeights(opts.scoreWeights))
  const bestScore = ranked[0].score
  if (ranked.length <= 1 || !Number.isFinite(bestScore)) {
    svc.lastWhy = "score"
    return ranked[0].c
  }

  // Exploit (§2.2): основная доля трафика уходит лучшИМ эндпоинтАМ (не строго
  // топ-1) — группе, чей score в пределах EXPLOIT_TOP_MARGIN от лидера; внутри
  // группы выбор взвешен по score × запас квоты (2.2), чтобы эндпоинт с
  // бо́льшим остатком календарного окна предпочитался при близкой скорости.
  //
  // Д40: вынесено в замыкание, потому что к взвешенному выбору ведут ДВА
  // пути — обычный exploit и explore, которому нечего исследовать. Раньше
  // второй путь возвращал `ranked[0]` в обход взвешивания, и «исследовать
  // нечего» превращалось в жёсткую привилегию лидера.
  const exploitPick = (): ResolvedEndpoint => {
    svc.lastWhy = "score"
    const top = ranked.filter((x) => x.score >= bestScore * EXPLOIT_TOP_MARGIN)
    if (top.length <= 1) return ranked[0].c
    const weighted = top.map((x) => ({ c: x.c, w: x.score * blockPart.quotaHeadroom(svc, stateOf(x.c), now) }))
    const total = weighted.reduce((sum, x) => sum + x.w, 0)
    if (!(total > 0)) return top[0].c
    let roll = Math.random() * total
    for (const x of weighted) {
      roll -= x.w
      if (roll <= 0) return x.c
    }
    return weighted[weighted.length - 1].c
  }

  // Н5: адаптивная доля explore. topSize — размер exploit-группы (score ≥
  // EXPLOIT_TOP_MARGIN от лидера). Мало в топе → чаще пробуем остальных.
  const topSize = ranked.filter((x) => x.score >= bestScore * EXPLOIT_TOP_MARGIN).length
  const base = Math.min(1, Math.max(0, opts.exploreRatio))
  const exploreEff = Math.min(
    EXPLORE_MAX,
    Math.max(base, base * (1 + EXPLORE_ADAPT_K * (1 - topSize / ranked.length))),
  )

  if (Math.random() < exploreEff) {
    // Д38: из кандидатов на explore убираем структурно медленные, которых уже
    // пробовали недавно (см. SLOW_REPROBE_MIN_INTERVAL_MS). Без этого медленный
    // эндпоинт получал ТЕМ БОЛЬШЕ трафика, чем сильнее его штрафовали.
    // Д40: explore нужен, чтобы пробовать тех, кого exploit НЕ выбирает.
    // Прежний `ranked.slice(1)` отрезал ровно одного лидера, хотя exploit
    // раздаёт трафик всей группе «score ≥ EXPLOIT_TOP_MARGIN от лидера». На
    // равных по скорости эндпоинтах это давало систематический перекос:
    // exploit делил свою долю пополам, а вся explore-доля доставалась
    // второму — замеренные 42.5% против 57.5%. Теперь исследуем только тех,
    // кто вне exploit-группы.
    const restAll = ranked.filter((x) => x.score < bestScore * EXPLOIT_TOP_MARGIN)
    const rest = restAll.filter((x) => {
      const s = stateOf(x.c)
      if (!isSlow(svc, s)) return true
      return now - (s.lastSlowPickAt ?? 0) > SLOW_REPROBE_MIN_INTERVAL_MS
    })
    // Исследовать нечего: либо все вне топа — недавно пробованные медленные,
    // либо вся группа и есть топ. Решает взвешенный exploit (он уже честно
    // делит трафик внутри группы), а не безусловный лидер.
    if (rest.length === 0) return exploitPick()
    // Н11: stale-перепроверка вплетена в explore-долю (не перед ранжированием)
    // и ограничена одним пиком на эндпоинт за интервал — залежавшиеся не
    // перехватывают подряд первые запросы после простоя пула.
    const stale = rest
      .filter((x) => {
        const s = stateOf(x.c)
        return now - (s.lastUsedAt ?? 0) > STALE_MS && now - (s.lastStalePickAt ?? 0) > STALE_REPROBE_MIN_INTERVAL_MS
      })
      .sort((a, b) => (stateOf(a.c).lastUsedAt ?? 0) - (stateOf(b.c).lastUsedAt ?? 0))
    if (stale.length > 0) {
      svc.lastWhy = "stale"
      const pick = stale[0].c
      stateOf(pick).lastStalePickAt = now
      return pick
    }
    // Н5: взвешенный explore — вероятность пропорциональна score (с полом),
    // «почти топ» перепроверяется чаще безнадёжных, худшие — изредка.
    svc.lastWhy = "explore"
    const weights = rest.map((x) => Math.max(x.score, EXPLORE_WEIGHT_FLOOR))
    const total = weights.reduce((sum, w) => sum + w, 0)
    let roll = Math.random() * total
    // Д38: помечаем момент дорогой пробы, чтобы следующая была не раньше
    // SLOW_REPROBE_MIN_INTERVAL_MS.
    const markSlowPick = (c: ResolvedEndpoint) => {
      const s = stateOf(c)
      if (isSlow(svc, s)) s.lastSlowPickAt = now
      return c
    }
    for (let i = 0; i < rest.length; i++) {
      roll -= weights[i]
      if (roll <= 0) return markSlowPick(rest[i].c)
    }
    return markSlowPick(rest[rest.length - 1].c)
  }

  return exploitPick()
}

/**
 * Ранжирует кандидатов по убыванию score (§1.6). score нормируется в рамках
 * набора кандидатов: TPS — доля от максимума, TTFT — доля лучшего (минимального)
 * TTFT к текущему, надёжность — доля успехов, всё домножается на «свежесть»
 * (§2.6). Неизмеренные компоненты берутся нейтральными (1.0), чтобы отсутствие
 * замера TTFT не штрафовало быстрый эндпоинт.
 */
function rankByScore(svc: PoolRotator, cands: ResolvedEndpoint[], now: number, w: ScoreWeights): { c: ResolvedEndpoint; score: number }[] {
  const states = cands.map((c) => svc.endpoints.get(c.stateKey))
  const maxTps = Math.max(0, ...states.map((s) => s?.avgTps ?? 0))
  const ttfts = states.map((s) => s?.avgTtftMs ?? 0).filter((v) => v > 0)
  const minTtft = ttfts.length ? Math.min(...ttfts) : 0
  return cands
    .map((c) => ({ c, score: scoreOf(svc, svc.endpoints.get(c.stateKey), maxTps, minTtft, now, w) }))
    .sort((a, b) => b.score - a.score)
}

/** Взвешенный score эндпоинта в [0..1] по конфигурируемым весам пула (§1.6, см. rankByScore). */
export function scoreOf(svc: PoolRotator, s: EndpointState | undefined, maxTps: number, minTtft: number, now: number, w: ScoreWeights): number {
  // Вперёд пропускаем только ЕЩЁ НЕ ПРОБОВАННЫЕ (докалибровка). Д38: раньше
  // условием было tasksDone === 0, поэтому эндпоинт, который никогда не успевал
  // (например, всегда рвётся по таймауту), навсегда оставался «неизмеренным» и
  // вечно получал +Infinity — то есть выбирался первым на каждой задаче.
  if (!s || (s.tasksDone === 0 && s.tasksFailed === 0)) return Number.POSITIVE_INFINITY
  // Д38: неизвестную скорость нельзя считать лучшей — иначе ни одного успешного
  // замера не имеющий эндпоинт получает tpsNorm/ttftNorm = 1 и обгоняет реально
  // быстрые. Неизвестность у непроверенного = 0, у измеренного (нет счётчиков
  // токенов) остаётся 1.
  const measured = s.tasksDone > 0
  const tpsNorm = maxTps > 0 && s.avgTps > 0 ? s.avgTps / maxTps : measured ? 1 : 0
  const ttftNorm = minTtft > 0 && s.avgTtftMs > 0 ? Math.min(1, minTtft / s.avgTtftMs) : measured ? 1 : 0
  const attempts = s.tasksDone + s.tasksFailed
  const reliability = attempts > 0 ? s.tasksDone / attempts : 1
  const recency = confidence(svc, s, now)
  const base = w.tps * tpsNorm + w.ttft * ttftNorm + w.reliability * reliability + w.recency * recency
  // «Мягкий» лимит (§квоты): замедленный эндпоинт получает жёсткий штраф —
  // трафик уходит на быстрые, но эндпоинт остаётся доступен (перепроверки
  // снимут throttled, когда скорость восстановится).
  const afterThrottle = s.throttled ? base * THROTTLE_SCORE_PENALTY : base
  // Д38: структурно медленный эндпоинт (см. SLOW_SCORE_PENALTY) уходит в конец
  // очереди. Штрафы throttled и isSlow независимы: первый про просадку скорости
  // внутри окна, второй — про отставание от остальных эндпоинтов пула.
  return isSlow(svc, s) ? afterThrottle * SLOW_SCORE_PENALTY : afterThrottle
}

/** Свежесть замера ∈ [DECAY_FLOOR..1] по возрасту lastUsedAt (§2.6). */
function confidence(svc: PoolRotator, s: EndpointState, now: number): number {
  const age = now - (s.lastUsedAt ?? now)
  if (age <= 0) return 1
  return Math.max(DECAY_FLOOR, Math.pow(0.5, age / DECAY_HALFLIFE_MS))
}

function latencyRank(svc: PoolRotator, c: ResolvedEndpoint): number {
  const s = svc.endpoints.get(c.stateKey)
  if (!s || s.tasksDone === 0) return 0
  return s.avgLatencyMs
}

function tpsRank(svc: PoolRotator, c: ResolvedEndpoint): number {
  const s = svc.endpoints.get(c.stateKey)
  if (!s || s.tasksDone === 0 || s.avgTps <= 0) return Number.POSITIVE_INFINITY
  return s.avgTps
}

function isSlow(svc: PoolRotator, s: EndpointState): boolean {
  if (s.tasksDone === 0 || s.avgLatencyMs <= 0) return false
  const others = [...svc.endpoints.values()].filter((x) => x !== s && x.tasksDone > 0 && x.avgLatencyMs > 0)
  if (others.length === 0) return false
  const avg = others.reduce((sum, x) => sum + x.avgLatencyMs, 0) / others.length
  return s.avgLatencyMs > Math.max(SLOW_FLOOR_MS, avg * SLOW_FACTOR)
}
