/**
 * DelegateService — оркестратор подсистемы делегирования (§5, §8, §9, §10).
 *
 * Владеет:
 *  - реестром провайдеров (кэш readProvidersConfig + hot-reload через notifyConfigChanged);
 *  - пулом задач с планировщиком и лимитом параллелизма (maxPoolConcurrency);
 *  - circuit breaker'ом по провайдеру (N подряд ошибок => временно disabled);
 *  - циклом «попытка → верификация → фидбек → ретрай → эскалация»;
 *  - учётом метрик делегирования в usage-stats (§10).
 *
 * Не знает про HTTP/MCP-транспорт: наружу торчат callDelegate/getTaskStatus,
 * которые вызываются из meta-tools (hub__delegate / hub__task_status) и API.
 */

import type { AgentModelOption, DelegateRequest, DelegateResponse, DelegateStatsPublic, DelegateTask, EndpointCatalogEntry, EndpointRef, LLMProvider, LLMProvidersConfig, ModelDiscoveryResult, ProviderHealth, ProviderPublic, RotationPool, RouterSubtask, RouterSubtaskResult, RotationPoolPublic, SwitchEntry, SwitchReason, TaskStatus, TpsSample, VisionCapability } from "./types"
import type { DelegateHost } from "./host"
import { type RollbackOutcome } from "./file-edits"
import { readProvidersConfig, isKeyPresent, writeProvidersConfig, validateProvider, buildProviderView, usableKeys, normalizePools, isLocalBaseUrl } from "./providers-config"
import { createWorkerClient, type WorkerLLMClient } from "./llm-client"
import type { HeaderLimit, QuotaDimension } from "../protocol"
import { PoolRotator, endpointStateKey, endpointVision, DEFAULT_QUOTA_WINDOW, parseBadgeAxesValue, type BadgeExport } from "./rotation"
import { DelegateTaskStore } from "./task-store"
import { ClassStatsStore } from "./class-stats-store"
import { BadgesStore } from "./badges-store"
import { BenchRunsStore, mergeBenchRuns } from "./bench-runs-store"
import { TaskMemoryTracker } from "./task-memory"
import { DEFAULT_MEMORY_GUARD_SETTINGS } from "../config"
import { MEASURED_MEM_HEADROOM, availableMemoryMb, processRssMb } from "../system-memory"
import type { MemoryGuardSettings } from "../types"
import { getDelegatePersistence, type DelegatePersistence } from "./persistence"
import { BenchRunner } from "./bench-runner"
import { readHubUserSettings } from "../agent/core/policy/settings-snapshot"
import { getCacheDir } from "../cache-dir"
import { backupBusy } from "../backup-lock"
import { appendFileSync, mkdirSync } from "node:fs"
import { join as joinPath } from "node:path"
import type { UsageStats } from "../usage-stats"
import { ACTIVE_PROBE_TICK_MS, STATE_FLUSH_INTERVAL_MS, JANITOR_FIRST_DELAY_MS, JANITOR_INTERVAL_MS } from "./service-shared"
import type { BreakerState, RuntimeCounters } from "./service-shared"
import * as quotasPart from "./service-quotas"
import * as poolPart from "./service-pool"
import * as probesPart from "./service-probes"
import * as outcomePart from "./service-outcome"
import * as escalationPart from "./service-escalation"
import * as runPart from "./service-run"


export class DelegateService {
  config: LLMProvidersConfig
  breakers = new Map<string, BreakerState>()
  counters = new Map<string, RuntimeCounters>()
  /**
   * Единственный ротатор/стор статистики: кросс-провайдерный выбор эндпоинтов
   * пулов И рантайм-статистика на уровне эндпоинта (§2, §6, §12). Заменяет
   * прежнюю пару «ProviderRotator на провайдера + PoolRotator-зеркало».
   */
  poolRotator = new PoolRotator()
  store = new DelegateTaskStore()
  /** Каскадный бенч-раннер (§3а ТЗ бенча); ленивая инициализация в getBenchRunner(). */
  benchRunner: BenchRunner | null = null
  /** Персистентная статистика success rate по классам задач (§B.2.3). */
  classStats = new ClassStatsStore()
  /**
   * Переносимые бейджи в `.mcp-hub/badges.json` (TZ-badges-persistence). Вердикт
   * о способностях модели — это часы замеров, он обязан переживать перенос
   * проекта, поэтому живёт в трекаемом файле, а не только в игнорируемой БД.
   */
  private badgesStore = new BadgesStore()
  /** Переносимые прогоны бенча в `.mcp-hub/bench-runs.json` (§3.4). */
  private benchRunsStore = new BenchRunsStore()
  /** Замеры расхода ОЗУ по классам задач — вход для гейта на входе в пул. */
  taskMemory = new TaskMemoryTracker()
  /** Сколько задач отклонено гейтом по ОЗУ (счётчик для плашки в UI). */
  private lowMemoryRefusals = 0
  /** Таймер планировщика активных проб пула (§пробы). null — не запущен. */
  private activeProbeTimer: NodeJS.Timeout | null = null
  /**
   * План активных проб (§пробы 4.3): для каждого эндпоинта пула — текущий
   * адаптивный интервал, момент следующей пробы и последний probe-TPS (для
   * сравнения «стабильности»). Ключ — endpointStateKey.
   */
  probePlan = new Map<string, { intervalMs: number; nextAt: number; lastTps: number }>()
  /** Сколько активных проб выполняется прямо сейчас (низкий параллелизм, §пробы 4.4). */
  probesInFlight = 0
  /**
   * Тик планировщика проб уже выполняется. Тик асинхронный и при медленном
   * провайдере (таймаут пробы кратно больше периода 10с) успел бы наложиться
   * сам на себя: перекрывающиеся тики гоняют один и тот же план и пересчитывают
   * `nextAt` из устаревшего `now`. Пробы и так внутренне ограничены
   * ACTIVE_PROBE_CONCURRENCY, поэтому лишний тик просто пропускаем.
   */
  probeTickBusy = false
  /** Персистентное SQLite-хранилище состояния/статистики ротации (ТЗ «Персистентность»). */
  persistence: DelegatePersistence = getDelegatePersistence()
  /** Таймер коалесинг-флаша грязных строк endpoint_state раз в 2с (§3.1). */
  private flushTimer: NodeJS.Timeout | null = null
  /** Таймер janitor'а (первый прогон через 60с, далее раз в 6ч; §5). */
  private janitorTimer: NodeJS.Timeout | null = null
  /** Отписка pre-close флашера в persistence (§3.1: флаш по SIGINT/SIGTERM/beforeExit). */
  private unregisterPreCloseFlush: (() => void) | null = null
  running = new Map<string, AbortController>()
  /** Задачи, чей running-контроллер прерван РАДИ переназначения (§B.2.5), а не отмены. */
  reassigning = new Set<string>()
  draining = false
  /**
   * Сервис уже утилизирован (dispose): состояние отфлашено, БД вот-вот закроют.
   * Останавливать таймеры недостаточно — тик, начатый до dispose, продолжил бы
   * стучаться к провайдерам и писать статистику в закрытую БД.
   */
  disposed = false
  /** Ожидающие завершения задачи (sync-режим): task_id → резолверы. */
  waiters = new Map<string, Array<() => void>>()
  /** Скользящее окно timestamps LLM-запросов на провайдера (лимит limits.rpm). */
  rpmWindows = new Map<string, number[]>()
  /** Кольцевой журнал свитчей эндпоинтов с причинами (§3.3), новые в конце. */
  switchJournal: SwitchEntry[] = []
  /** Кольцевой ряд замеров TPS завершённых задач (§6.3), новые в конце. */
  tpsSeries: TpsSample[] = []
  /**
   * Отложенная причина следующего свитча задачи (§3.3): проставляется при
   * провайдер-уровневом переходе (failover-5xx/reassign), где новый эндпоинт ещё
   * не выбран; потребляется в runOnProvider при фактическом выборе пары.
   */
  pendingSwitch = new Map<string, { reason: SwitchReason; detail: string; from: EndpointRef | null }>()
  /**
   * Задача → провайдер, чей слот `inFlight` она сейчас держит. Нужна, чтобы
   * ожидание воркеров вернуло слот, а финальный `finally` не вернул его дважды.
   */
  heldProviderSlot = new Map<string, string>()

  constructor(
    public host: DelegateHost,
    // recordLowMemoryRefusal опционален: тестовые двойники передают только
    // recordDelegate, и требовать от них новый метод значило бы ломать их все.
    public usage: Pick<UsageStats, "recordDelegate"> & Partial<Pick<UsageStats, "recordLowMemoryRefusal">>,
  ) {
    this.config = readProvidersConfig((m) => host.logger.warn(m))
    this.warnTimeoutInvariant()
    // ДЕ25: снапшоты живут ровно столько, сколько задача видна в пуле. Без этой
    // привязки каталог кэша рос бы вечно: задачу вытеснил MAX_FINISHED, а её
    // baseline-байты остались бы на диске навсегда.
    this.store.setOnEvict((taskId) => {
      try {
        this.host.evictSnapshots?.(taskId)
      } catch (err) {
        this.host.logger.warn(
          `delegate: не удалось удалить снапшоты задачи ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
    // Настройки окна квоты провайдера для ротатора (§квоты 2.4): резолвер читает
    // живой this.config, поэтому hot-reload/CRUD подхватываются автоматически.
    this.poolRotator.setQuotaConfigResolver((providerId) => {
      const p = this.config.providers.find((x) => x.id === providerId)
      if (!p) return DEFAULT_QUOTA_WINDOW
      return {
        window: p.limits.quotaWindow,
        resetHour: p.limits.quotaResetHour,
        resetDay: p.limits.quotaResetDay,
        slowdownFactor: p.limits.slowdownFactor,
      }
    })
    // Активные пробы пула (§пробы): фоновый планировщик с адаптивным интервалом.
    // Единственный источник фоновых проб. Управляется галочкой и интервалом
    // (по умолчанию 60 мин) в настройках каждого провайдера, чтобы беречь RPD.
    // catch обязателен: без него любое исключение внутри тика превращается в
    // unhandled rejection, а Node по умолчанию валит на этом весь процесс хаба.
    this.activeProbeTimer = setInterval(() => {
      void probesPart.runActiveProbes(this).catch((err) => {
        this.host.logger.warn(
          `delegate: тик активных проб упал: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }, ACTIVE_PROBE_TICK_MS)
    this.activeProbeTimer.unref?.()
    this.initPersistence()
    // §9: пул задач поднимаем с диска сразу при старте, не дожидаясь первого
    // делегирования. Иначе dispose()/HMR в процессе, где делегирований не было,
    // писал бы на диск пустой пул (запись теперь ещё и запрещена до загрузки).
    void this.store.ensureLoaded().catch(() => {})
  }

  /**
   * Инициализация персистентности (ТЗ §3): проброс логгера хаба, восстановление
   * состояния ротатора из БД (метрики 1:1, open-breaker'ы → half-open), запуск
   * коалесинг-флашера (2с) и janitor'а (первый прогон через 60с, далее раз в 6ч).
   */
  private initPersistence(): void {
    this.persistence.logger = this.host.logger
    try {
      const valid = this.configStateKeys()
      // Игнорируем строки исчезнувших из конфигурации эндпоинтов (§3.2.5): в память
      // не поднимаем, но и не удаляем — их вычистит janitor через 90 дней.
      const rows = this.persistence.loadEndpointStates().filter((r) => valid.has(r.stateKey))
      this.poolRotator.restore(rows)
      // Бейджи из переносимого `.mcp-hub/badges.json` (TZ-badges-persistence §4):
      // сливаем с поднятыми из БД. Без этого вердикты жили бы только в
      // игнорируемом кэше и терялись при каждом переносе проекта.
      this.syncBadgesWithFile()
      // Профили лимитов пар (TZ-quota §4.3): общее обучение rpm/tpm/rpd/… переживает рестарт.
      const profiles = this.persistence.loadQuotaProfiles()
      this.poolRotator.restoreProfiles(profiles)
      // Миграция §1.3: легаси learnedQuotaTokens ключей → профиль пары (максимум).
      // Идемпотентна: уже восстановленные профили не перетираются.
      const migrated = this.poolRotator.migrateLegacyQuotaLimits()
      if (migrated > 0) {
        this.host.logger.info(`delegate: мигрировано ${migrated} легаси квотных лимит(а/ов) в профили пар (§1.3)`)
      }
      if (rows.length > 0 || profiles.length > 0) {
        this.host.logger.info(
          `delegate: восстановлено состояние ${rows.length} эндпоинт(ов) и ${profiles.length} квотных профил(я/ей) из БД`,
        )
      }
    } catch (err) {
      this.host.logger.error(`delegate: восстановление состояния из БД упало: ${err instanceof Error ? err.message : String(err)}`)
    }
    this.flushTimer = setInterval(() => this.flushDirtyStates(), STATE_FLUSH_INTERVAL_MS)
    this.flushTimer.unref?.()
    // §3.1: принудительный флаш грязных строк перед закрытием БД по процессным
    // сигналам (SIGINT/SIGTERM/beforeExit) — persistence вызовет его в close().
    this.unregisterPreCloseFlush = this.persistence.registerPreCloseFlush(() => this.flushDirtyStates())
    this.janitorTimer = setTimeout(() => {
      this.runMaintenance()
      this.janitorTimer = setInterval(() => this.runMaintenance(), JANITOR_INTERVAL_MS)
      this.janitorTimer.unref?.()
    }, JANITOR_FIRST_DELAY_MS)
    this.janitorTimer.unref?.()
  }

  /** Множество ключей состояний всех эндпоинтов текущей конфигурации (провайдер×модель×ключ). */
  private configStateKeys(): Set<string> {
    const keys = new Set<string>()
    for (const p of this.config.providers) {
      for (const m of p.models) {
        for (const k of p.keys) keys.add(endpointStateKey(p.id, m.id, k.id))
        // Local providers use a synthetic key; its persisted recovery state is valid too.
        if (p.keys.length === 0 && isLocalBaseUrl(p.baseUrl)) keys.add(endpointStateKey(p.id, m.id, "local"))
      }
    }
    return keys
  }

  /** Сбрасывает «грязные» строки состояния эндпоинтов в БД одним batch-UPSERT (§3.1). */
  private flushDirtyStates(): void {
    // Тикает раз в 2с из setInterval. Синхронное исключение здесь НЕ ловится
    // ничем (это uncaughtException, а не unhandled rejection) и по умолчанию
    // завершает процесс: заполнившийся диск (SQLITE_FULL) или залоченная БД
    // (SQLITE_BUSY) уронили бы весь хаб. Работа в памяти от сбоя записи не
    // зависит — состояние актуально, поэтому флаш обязан деградировать тихо.
    //
    // Каждый блок изолирован своим try: сбой строк состояния не должен мешать
    // записи профилей и наоборот. При неудаче ключи возвращаются в dirty-набор —
    // takeDirty* очищает его ДО того, как запись состоялась, и без возврата
    // расход квоты потерялся бы навсегда (после рестарта хаб недоучёл бы
    // потраченное и превысил лимит).
    const rows = this.poolRotator.takeDirtyRows()
    if (rows.length > 0) {
      try {
        this.persistence.saveEndpointStates(rows)
      } catch (err) {
        this.poolRotator.restoreDirty(rows.map((r) => r.stateKey))
        this.host.logger.warn(
          `delegate: запись состояния ${rows.length} эндпоинт(ов) не удалась, повтор через ${Math.round(STATE_FLUSH_INTERVAL_MS / 1000)}с: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    // Профили лимитов пар (TZ-quota §4.3) флашатся тем же коалесинг-таймером.
    const profileRows = this.poolRotator.takeDirtyProfileRows()
    if (profileRows.length > 0) {
      try {
        this.persistence.saveQuotaProfiles(profileRows)
      } catch (err) {
        this.poolRotator.restoreDirtyProfiles(profileRows.map((r) => r.profileKey))
        this.host.logger.warn(
          `delegate: запись ${profileRows.length} квотных профил(я/ей) не удалась, повтор через ${Math.round(STATE_FLUSH_INTERVAL_MS / 1000)}с: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    // 2.3 (наблюдаемость): журналируем КАЖДОЕ обновление выученного лимита —
    // источник, размерность, старое→новое значение. Так оператор видит, что
    // система соблюдает лимиты «на практике», и откуда лимит вообще взялся.
    // Журнал наблюдений — только наблюдаемость: терять записи неприятно, но
    // безопасно (в отличие от счётчиков расхода выше), поэтому возврата нет.
    // try обязателен по той же причине — иначе сбой БД валит процесс из таймера.
    try {
      for (const o of this.poolRotator.takeLimitObservations()) {
        this.persistence.recordEvent({
          kind: "limit_observed",
          stateKey: `${o.providerId}\u0000${o.model}`,
          providerId: o.providerId,
          model: o.model,
          keyId: o.keyId ?? null,
          reason: o.source,
          detail: `limit_observed dim=${o.dimension} ${o.from || "—"}→${o.to} (${o.source})`,
          extra: { dimension: o.dimension, from: o.from, to: o.to, source: o.source },
          at: o.at,
        })
      }
    } catch (err) {
      this.host.logger.warn(
        `delegate: журналирование наблюдений лимитов не удалось: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /** Один цикл обслуживания БД (§5): janitor чистки + суточный онлайн-бэкап. */
  private runMaintenance(): void {
    if (backupBusy() || this.disposed) return
    // Тоже вызывается из таймера — синхронное исключение завершило бы процесс.
    // Обслуживание НЕ обязательно для работы хаба (чистка старых строк и копия
    // БД), а `backupDaily` — самая вероятная операция для SQLITE_FULL, поэтому
    // сбой должен деградировать до предупреждения: следующий цикл повторит.
    // Шаги изолированы по отдельности — упавшая чистка не должна отменять
    // бэкап, а сбой обоих не должен мешать забыванию протухших лимитов
    // (последнее живёт в памяти и на расход квоты влияет напрямую).
    try {
      this.persistence.runJanitor(this.configStateKeys())
    } catch (err) {
      this.host.logger.warn(`delegate: чистка БД не удалась: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      this.persistence.backupDaily()
    } catch (err) {
      this.host.logger.warn(`delegate: суточный бэкап БД не удался: ${err instanceof Error ? err.message : String(err)}`)
    }
    // §3.4 TZ-quota: забываем протухшие выученные лимиты (14 суток без 429 при
    // многократном превышении) и журналируем каждое забывание событием quota_forgot.
    try {
      const forgotten = this.poolRotator.forgetStaleLimits()
      for (const f of forgotten) {
        this.persistence.recordEvent({
          kind: "quota",
          stateKey: `${f.providerId}\u0000${f.model}`,
          providerId: f.providerId,
          model: f.model,
          reason: "forgot",
          detail: `quota_forgot dim=${f.dimension}`,
        })
      }
    } catch (err) {
      this.host.logger.warn(
        `delegate: забывание протухших лимитов не удалось: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /** Тест-хук (§7): синхронный прогон обслуживания БД. */
  runMaintenanceForTest(): void {
    this.runMaintenance()
  }

  /** Тест-хук (§7): синхронный флаш грязных строк состояния в БД. */
  flushStatesForTest(): void {
    this.flushDirtyStates()
  }

  /** Тест-хук (§7): ротатор пула — для проверок расхода квоты и dirty-набора. */
  getRotatorForTest(): PoolRotator {
    return this.poolRotator
  }

  /** Доступ к персистентному хранилищу (для read-only API истории/свитчей). */
  getPersistence(): DelegatePersistence {
    return this.persistence
  }

  /**
   * Слияние бейджей с переносимым `.mcp-hub/badges.json` (TZ-badges-persistence §4).
   * Файл — переносимая правда для вердиктов, БД — рантайм-кэш. Новее по `at`
   * выигрывает; при равных метках — файл, как явно перенесённый пользователем.
   *
   * Пары, где победила БД (или которых в файле нет вовсе), дописываются в файл —
   * это самолечение: при пустом файле все накопленные вердикты уезжают в проект
   * сами, без отдельной команды миграции.
   */
  private syncBadgesWithFile(): void {
    try {
      const fromFile: BadgeExport[] = this.badgesStore.list().map((r) => ({
        providerId: r.providerId,
        model: r.model,
        badge: r.badge as BadgeExport["badge"],
        // Оси проходят ту же валидацию, что и строки БД: правка файла руками не
        // должна протащить в рантайм мусор вместо чисел.
        axes: parseBadgeAxesValue(r.axes),
        at: r.at,
      }))
      const stale = this.poolRotator.importBadges(fromFile)
      for (const e of stale) {
        this.badgesStore.set({
          providerId: e.providerId,
          model: e.model,
          badge: e.badge,
          axes: e.axes ? { ...e.axes } : null,
          at: e.at,
        })
      }
      if (stale.length > 0) this.badgesStore.flush()
      if (fromFile.length > 0 || stale.length > 0) {
        this.host.logger.info(
          `delegate: бейджи синхронизированы с .mcp-hub/badges.json (из файла ${fromFile.length}, дописано ${stale.length})`,
        )
      }
      // Дальнейшие присвоения/снятия сразу зеркалим в файл.
      this.poolRotator.setBadgeSink((e) => {
        if (e.badge === null) {
          this.badgesStore.delete(e.providerId, e.model)
          return
        }
        const full = e as BadgeExport
        this.badgesStore.set({
          providerId: full.providerId,
          model: full.model,
          badge: full.badge,
          axes: full.axes ? { ...full.axes } : null,
          at: full.at,
        })
      })
      // Слияние могло изменить строки эндпоинтов — БД должна догнать файл.
      this.flushDirtyStates()
    } catch (err) {
      this.host.logger.error(
        `delegate: синхронизация бейджей с файлом упала: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * Перечитывает состояние ротатора из БД после импорта снапшота (без
   * рестарта процесса). Накопленные «грязные» строки до-импортного состояния
   * отбрасываются, иначе ближайший флаш перетёр бы импортированные данные.
   */
  reloadStateFromDb(): void {
    this.poolRotator.takeDirtyRows()
    this.poolRotator.takeDirtyProfileRows()
    const valid = this.configStateKeys()
    const rows = this.persistence.loadEndpointStates().filter((r) => valid.has(r.stateKey))
    this.poolRotator.restore(rows)
    this.poolRotator.restoreProfiles(this.persistence.loadQuotaProfiles())
    this.host.logger.info(`delegate: состояние перечитано из импортированной БД (${rows.length} эндпоинт(ов))`)
  }

  /**
   * Инвариант уровней таймаута (§A.2.4): requestTimeoutMs < taskTimeoutMs <
   * hardTimeoutMs. При нарушении — только warning, значения не меняем.
   */
  private warnTimeoutInvariant(): void {
    const taskTimeout = this.config.defaults.taskTimeoutMs
    for (const p of this.config.providers) {
      if (p.limits.requestTimeoutMs >= taskTimeout) {
        this.host.logger.warn(
          `delegate: у провайдера "${p.id}" requestTimeoutMs (${p.limits.requestTimeoutMs}) ≥ taskTimeoutMs (${taskTimeout}) — нарушен инвариант уровней таймаута (§A.2.4)`,
        )
      }
    }
  }

  /** Тест-хук (§пробы): синхронно прогоняет один тик планировщика активных проб. */
  async runActiveProbesForTest(): Promise<void> {
    await probesPart.runActiveProbes(this)
  }

  /** Вызывается hot-reload вотчером при изменении llm-providers.json (§2, §8). */
  notifyConfigChanged(): void {
    const prev = new Map(this.config.providers.map((p) => [p.id, p]))
    this.config = readProvidersConfig((m) => this.host.logger.warn(m))
    // Сбрасываем breaker для провайдеров, чьи параметры изменились.
    for (const p of this.config.providers) {
      const before = prev.get(p.id)
      if (!before || before.baseUrl !== p.baseUrl || before.protocol !== p.protocol) {
        this.breakers.delete(p.id)
        // Смена бэкенда — прежние замеры эндпоинтов провайдера недействительны.
        this.poolRotator.dropProvider(p.id)
      }
    }
    // Чистим статистику эндпоинтов по исчезнувшим провайдерам/моделям/ключам.
    this.poolRotator.prune(this.config.providers)
    this.warnTimeoutInvariant()
    this.host.logger.info(`delegate: реестр провайдеров перезагружен (${this.config.providers.length} шт.)`)
  }

  /** Останавливает фоновые таймеры (для graceful shutdown/тестов). */
  dispose(): void {
    this.disposed = true
    // Планировщик проб обязан умереть вместе с сервисом: при HMR/пересоздании
    // старый таймер иначе продолжал бы «щупать» провайдеров параллельно с новым
    // сервисом (двойной расход RPD) и писать в уже отфлашенное состояние.
    if (this.activeProbeTimer) {
      clearInterval(this.activeProbeTimer)
      this.activeProbeTimer = null
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    if (this.janitorTimer) {
      clearTimeout(this.janitorTimer)
      clearInterval(this.janitorTimer)
      this.janitorTimer = null
    }
    // Синхронно фиксируем пул и статистику классов до пересоздания (§F.3).
    this.store.flushSync()
    this.classStats.flush()
    // Переносимые вердикты и прогоны — до пересоздания сервиса, иначе debounce
    // не успел бы дописать последние изменения при HMR/рестарте.
    this.badgesStore.flush()
    this.benchRunsStore.flush()
    // Тот же контракт, что у classStats: сэмплер RSS обязан умереть вместе с
    // сервисом, иначе при HMR старый интервал продолжал бы писать замеры.
    this.taskMemory.dispose()
    // Принудительный флаш накопленных изменений состояния эндпоинтов в БД (§3.1).
    this.flushDirtyStates()
    // Отписываем pre-close флашер: сервис пересоздаётся, старый экземпляр
    // не должен флашиться при закрытии БД.
    this.unregisterPreCloseFlush?.()
    this.unregisterPreCloseFlush = null
  }

  async prepareStateBackup(): Promise<void> {
    await this.store.ensureLoaded()
    if (this.running.size || this.store.list().some((t) => ["queued", "running", "verifying"].includes(t.status)) ||
        this.benchRunner?.status()?.status === "running") {
      throw new Error("Завершите или остановите задачи делегирования и тестирование моделей перед копированием")
    }
    if (this.probesInFlight) throw new Error("Идёт проверка провайдера. Повторите копирование после её завершения")
    this.store.flushSync()
    this.classStats.flush()
    this.badgesStore.flush()
    this.benchRunsStore.flush()
    this.flushDirtyStates()
  }

  getConfig(): LLMProvidersConfig {
    return this.config
  }

  // -------------------------------------------------------------------------
  // Реестр провайдеров (публичные проекции без секретов), §3.1/§4
  // -------------------------------------------------------------------------

  listProvidersPublic(): ProviderPublic[] {
    return this.config.providers.map((p) => quotasPart.toPublic(this, p))
  }

  /** CRUD: добавить/обновить провайдера (§4). Возвращает публичную проекцию. */
  upsertProvider(raw: unknown): { ok: true; provider: ProviderPublic } | { ok: false; error: string } {
    const warnings: string[] = []
    const validated = validateProvider(raw, (m) => warnings.push(m))
    if (!validated) return { ok: false, error: warnings[0] ?? "невалидная запись провайдера" }
    const before = this.config.providers.find((p) => p.id === validated.id)
    const providers = this.config.providers.filter((p) => p.id !== validated.id)
    providers.push(validated)
    // Пересобираем пулы под новый набор провайдеров (§5.9): чистим протухшие
    // ссылки, добавляем новые включённые эндпоинты в дефолт-пул.
    const pools = normalizePools(this.config.pools, providers, (m) => this.host.logger.warn(m))
    this.persist({ ...this.config, providers, pools })
    this.breakers.delete(validated.id)
    // Смена бэкенда (baseUrl/protocol) — прежние замеры эндпоинтов недействительны (§12).
    if (before && (before.baseUrl !== validated.baseUrl || before.protocol !== validated.protocol)) {
      this.poolRotator.dropProvider(validated.id)
    }
    // Модели/ключи могли измениться — убираем из единого стора исчезнувшие эндпоинты.
    this.poolRotator.prune(providers)
    // первое включение (enabled: false → true) — фоновый probe без блокировки (§D.2.1).
    const enabledTransition = validated.enabled && (!before || !before.enabled)
    if (enabledTransition && isKeyPresent(validated)) {
      void this.probeProvider(validated.id).catch((err) =>
        this.host.logger.warn(`delegate: авто-probe при включении "${validated.id}" упал: ${err instanceof Error ? err.message : String(err)}`),
      )
    }
    // Выключение (enabled: true → false): queued-задачи возвращаем в пул,
    // running — довершаются (§2.2/§B.2.5).
    if (before?.enabled && !validated.enabled) {
      escalationPart.reassignTasksFrom(this, validated.id, "provider_disabled", { abortRunning: false })
    }
    return { ok: true, provider: quotasPart.toPublic(this, validated) }
  }

  /**
   * Временной ряд замеров скорости модели (пробы + реальные задачи) по всем её
   * ключам — для графика в карточке провайдера. Источник — персистентный журнал
   * событий, поэтому ряд переживает рестарты. По возрастанию времени.
   */
  modelSpeedTimeline(
    providerId: string,
    model: string,
    opts: { from?: number; to?: number; limit?: number } = {},
  ): import("./persistence").SpeedSampleRow[] {
    return this.persistence.querySpeedTimeline(providerId, model, opts)
  }

  /** Explicit manual recovery. This never probes, enables models or clears usage. */
  unblockProvider(id: string, model?: string): { ok: true; endpoints: number; models: string[]; persisted: boolean; remaining: Array<{ model: string; reason: string }> } | { ok: false; error: string } {
    const provider = this.config.providers.find(item => item.id === id)
    if (!provider) return { ok: false, error: "Провайдер не найден" }
    if (model !== undefined && !provider.models.some(item => item.id === model)) return { ok: false, error: "Модель не найдена" }
    this.breakers.delete(id)
    const reset = this.poolRotator.resetLocalBlocks(id, model)
    // Do not immediately re-block the endpoint with an automatic probe.
    const nextProbeAt = Date.now() + provider.probes.intervalMinutes * 60_000
    for (const item of provider.models) {
      if (model !== undefined && item.id !== model) continue
      for (const key of usableKeys(provider)) {
        const stateKey = endpointStateKey(id, item.id, key.id)
        const plan = this.probePlan.get(stateKey)
        if (plan) plan.nextAt = Math.max(plan.nextAt, nextProbeAt)
        else this.probePlan.set(stateKey, { intervalMs: provider.probes.intervalMinutes * 60_000, nextAt: nextProbeAt, lastTps: 0 })
      }
    }
    this.flushDirtyStates()
    const persisted = !this.poolRotator.hasDirty()
    this.host.logger.info(`delegate: вручную сняты локальные блокировки ${id}${model ? `/${model}` : ""}: подключений ${reset.endpoints}. Серверные ограничения не изменены.`)
    const rows = poolPart.listAgentModels(this, "worker").filter(row => row.id.startsWith(`${id}/`) && (model === undefined || row.id === `${id}/${model}`))
    const remaining = rows.filter(row => !row.available).map(row => ({ model: row.id.slice(id.length + 1), reason: row.reason ?? "Недоступна" }))
    if (!rows.length) remaining.push({ model: model ?? "", reason: "В пуле LLM-воркеров нет этого подключения. Проверьте состав пула и включение моделей." })
    return { ok: true, ...reset, persisted, remaining }
  }

  /**
   * CRUD: переименовать провайдера (сменить его id/slug). Атомарно переносит
   * ссылки на провайдера во всех пулах (endpoints), сбрасывает статистику старого
   * id в роторе (пересоберётся при следующих пробах) и переназначает задачи,
   * привязанные к старому id. Возвращает публичную проекцию под новым id.
   */
  renameProvider(oldId: string, newId: string): { ok: true; provider: ProviderPublic } | { ok: false; error: string } {
    const trimmed = newId.trim()
    if (oldId === trimmed) {
      const cur = this.config.providers.find((p) => p.id === oldId)
      return cur ? { ok: true, provider: quotasPart.toPublic(this, cur) } : { ok: false, error: `Провайдер "${oldId}" не найден` }
    }
    if (!/^[a-z0-9-]+$/.test(trimmed)) {
      return { ok: false, error: "id должен быть slug из строчных букв, цифр и дефисов" }
    }
    const existing = this.config.providers.find((p) => p.id === oldId)
    if (!existing) return { ok: false, error: `Провайдер "${oldId}" не найден` }
    if (this.config.providers.some((p) => p.id === trimmed)) {
      return { ok: false, error: `Провайдер с id "${trimmed}" уже существует` }
    }

    // Провайдер под новым id (label подтягиваем к новому id, если он совпадал со старым).
    const renamed: LLMProvider = {
      ...existing,
      id: trimmed,
      label: existing.label === oldId ? trimmed : existing.label,
    }
    const providers = this.config.providers.map((p) => (p.id === oldId ? renamed : p))

    // Переносим ссылки во всех пулах: endpoints с providerId === oldId → newId.
    const pools = this.config.pools.map((pool) => ({
      ...pool,
      endpoints: pool.endpoints.map((e) => (e.providerId === oldId ? { ...e, providerId: trimmed } : e)),
    }))
    const normalized = normalizePools(pools, providers, (m) => this.host.logger.warn(m))

    this.persist({ ...this.config, providers, pools: normalized })

    // Переносим внутреннее состояние на новый id: статистику старого id роняем
    // (пересоберётся пробами), брейкеры/счётчики чистим, задачи переназначаем.
    this.poolRotator.dropProvider(oldId)
    this.poolRotator.prune(providers)
    this.breakers.delete(oldId)
    this.counters.delete(oldId)
    // Окно RPM тоже привязано к id: иначе провайдер, созданный позже под
    // прежним id, наследовал бы чужие метки времени и «тормозился» по rpm.
    quotasPart.dropRpmWindows(this, oldId)
    escalationPart.reassignTasksFrom(this, oldId, "provider_renamed", { abortRunning: true })

    return { ok: true, provider: quotasPart.toPublic(this, renamed) }
  }

  deleteProvider(id: string): boolean {
    const before = this.config.providers.length
    const providers = this.config.providers.filter((p) => p.id !== id)
    if (providers.length === before) return false
    // Чистим ссылки удалённого провайдера из всех пулов (§5.9).
    const pools = normalizePools(this.config.pools, providers, (m) => this.host.logger.warn(m))
    this.persist({ ...this.config, providers, pools })
    this.breakers.delete(id)
    this.counters.delete(id)
    quotasPart.dropRpmWindows(this, id)
    // Удаляем статистику всех эндпоинтов провайдера из единого стора (§12).
    this.poolRotator.dropProvider(id)
    // Переназначаем очередь и прерываем running-задачи удалённого провайдера (§B.2.5).
    escalationPart.reassignTasksFrom(this, id, "provider_deleted", { abortRunning: true })
    return true
  }

  persist(config: LLMProvidersConfig): void {
    this.config = config
    writeProvidersConfig(config)
  }

  /**
   * Д35: помечает модель как неспособную к tool calling и сохраняет это в конфиг.
   *
   * Пишем на диск, а не в память процесса: иначе после рестарта хаб снова выбрал
   * бы эту модель и снова получил 400 — то есть каждый перезапуск заново
   * сжигал бы попытки задач на заведомо непригодном эндпоинте.
   */
  /**
   * Публичный вход пометки для сессии агента: её цикл ходов живёт вне сервиса
   * (agent/session.ts) и при 400 «tool calling is not supported» должен выучить
   * непригодность пары так же, как воркер, — иначе знание оставалось бы только
   * у делегата, а агент наступал бы на ту же модель в каждом новом ходе.
   */
  noteToolsUnsupported(providerId: string, modelId: string): void {
    quotasPart.markModelToolsUnsupported(this, providerId, modelId)
  }

  /**
   * Аренда эндпоинта для Coding Agent. Агент ведёт СВОЙ multi-turn цикл и не
   * может пользоваться callDelegate (тот одноразов), но обязан ходить через ту
   * же ротацию/квоты/троттлинг, что и делегат — иначе он жёг бы лимиты мимо
   * учёта и мимо breaker'ов. Метод отдаёт готовый клиент и три колбэка учёта;
   * вызывающий ОБЯЗАН перед каждым complete() звать noteStart, а после —
   * success или failure. null — в пуле нет ни одного пригодного эндпоинта.
   */
  acquireAgentEndpoint(
    role: "worker" | "router" | "vision" | "summary",
    neededPromptTokens?: number,
    forcedModel?: string | null,
    opts?: { requireVision?: boolean; requireTools?: boolean; exclude?: string | string[]; excludePairs?: string[]; excludeProviders?: string[]; maxOutputTokens?: number },
  ): {
    client: WorkerLLMClient
    providerId: string
    model: string
    keyId: string
    contextTokens: number
    maxOutputTokens: number
    /**
     * Таймаут запроса к этому эндпоинту, мс. Сессия агента показывает по нему
     * обратный отсчёт «сколько модели позволено думать до смены эндпоинта»:
     * это ровно тот дедлайн, по которому complete() упадёт с request-timeout
     * и цикл хода возьмёт следующую модель из пула.
     */
    requestTimeoutMs: number
    /** Vision-способность выбранной модели — для vision-делегаций сессии агента. */
    vision?: "none" | "weak" | "full"
    noteStart: () => void
    success: (sample: { latencyMs: number; genMs?: number | null; ttftMs?: number | null; outputTokens?: number }) => void
    failure: (err: unknown) => void
  } | null {
    return poolPart.acquireAgentEndpoint(this, role, neededPromptTokens, forcedModel, opts)
  }
  /**
   * Диагностика «почему acquireAgentEndpoint вернул null»: те же фильтры, что
   * в acquire, но с подсчётом на каждом шаге и моментом ближайшего
   * освобождения. Нужна сессии агента, чтобы различать принципиально разные
   * ситуации с разными действиями: «tool-моделей нет вовсе» (менять пул) против
   * «модели есть, но все в кулдаунах/лимитах» (подождать и повторить). Раньше
   * обе схлопывались в один null, и ошибка хода врала про отсутствие моделей
   * при полном пуле (живой случай: 23 tool-модели nvidia, а ход умер с 400).
   */
  explainAgentAcquire(
    role: "worker" | "router" | "vision" | "summary",
    neededPromptTokens?: number,
    forcedModel?: string | null,
    opts?: { requireVision?: boolean; requireTools?: boolean },
  ): {
    /** Кандидатов в пуле всего (после пина, если задан). */
    total: number
    /** Из них умеют tool calling (после vision-фильтра, если требовался). */
    toolCapable: number
    /** Ближайший момент освобождения хотя бы одного пригодного (epoch ms) или null. */
    earliestReadyAt: number | null
  } {
    return poolPart.explainAgentAcquire(this, role, neededPromptTokens, forcedModel, opts)
  }
  /**
   * Список моделей пула агента для селектора в composer — уникальные пары
   * «providerId/modelId» (ключи схлопнуты: выбор ключа остаётся за ротацией).
   */
  listAgentModels(role: "worker" | "router"): AgentModelOption[] {
    return poolPart.listAgentModels(this, role)
  }
  /**
   * Vision-способность запинённой модели. Нужна движку агента, чтобы отказать
   * ДО аренды эндпоинта с внятной причиной, а не после невнятного ответа.
   * null — модели нет в пуле (или пин пустой).
   */
  /** Inspect a pinned endpoint without touching the rotator or reserving quota. */
  summaryContextWindow(): number {
    const pool=poolPart.agentPool(this, "summary")
    if(!pool)return 0
    return poolPart.resolveEndpoints(this, pool).reduce((max,c)=>Math.max(max,c.contextTokens),0)
  }

  previewAgentModel(role: "worker" | "router", forcedModel?: string | null) {
    if (!forcedModel || forcedModel === "auto") return null
    const pool = poolPart.agentPool(this, role)
    const endpoint = pool && poolPart.filterForcedModel(this, poolPart.resolveEndpoints(this, pool), forcedModel)[0]
    if (!endpoint) return null
    const view = buildProviderView(endpoint.provider, endpoint.model, endpoint.key)
    return {client: createWorkerClient(view), contextTokens: endpoint.contextTokens, maxOutputTokens: endpoint.maxOutputTokens, requestTimeoutMs: view.limits.requestTimeoutMs}
  }

  agentModelVision(role: "worker" | "router", forcedModel?: string | null): VisionCapability | null {
    if (!forcedModel || forcedModel === "auto") return null
    const pool = poolPart.agentPool(this, role)
    if (!pool) return null
    const found = poolPart.filterForcedModel(this, poolPart.resolveEndpoints(this, pool), forcedModel)[0]
    return found ? endpointVision(found) : null
  }

  /**
   * Человеческое объяснение, почему режим агента не может работать: пул роли
   * выключен. null — пул включён, препятствий нет. Текст уходит и в событие
   * error, и в Error хода (в историю чата попадает именно message ошибки).
   */
  agentPoolDisabledMessage(role: "worker" | "router"): string | null {
    if (poolPart.agentPool(this, role)) return null
    return role === "router"
      ? "пул ROUTER выключен, а режим агента — ROUTER. Включите пул ROUTER в панели LLM-воркеры или переключите режим агента на «LLM воркеры»."
      : "пул «LLM воркеры» выключен, а режим агента — «LLM воркеры». Включите пул в панели LLM-воркеры или переключите режим агента на ROUTER."
  }

  /**
   * Есть ли хоть один включённый ИСПОЛНЯЮЩИЙ пул, то есть работает ли
   * делегирование вообще.
   *
   * Пул VISION не считается: он «глаза» (распознаёт скриншоты), а не
   * исполнитель — включённый VISION при выключенных ROUTER и воркерах не
   * способен исполнить ни одной задачи, и делегирование фактически выключено.
   *
   * Оба исполняющих пула выключены — законное состояние: оператор отключил
   * делегирование целиком. Coding Agent показывает просьбу включить пул, а
   * внешняя выдача tools/list не публикует инструменты делегирования (см.
   * getExposedTools), чтобы модель не звала инструмент, который гарантированно
   * вернёт отказ.
   */
  hasEnabledPool(): boolean {
    return this.config.pools.some((p) => (p.role === "workers" || p.role === "router") && p.enabled !== false)
  }

  /**
   * c14 (аудит c13, V4-1): сводка экономики пула воркеров для адаптивного
   * бюджета прямых чтений ROUTER. usable — сколько эндпоинтов реально годятся
   * (провайдер доступен, модель включена и умеет инструменты, есть ключ);
   * cheapestInputPer1M — цена входа самого дешёвого из них ($/1M токенов,
   * 0 — бесплатный эндпоинт). null — пригодных воркеров нет вовсе: роутеру
   * незачем делегировать, бюджет прямых чтений расширяется.
   */
  workerPoolEconomics(): { usable: number; cheapestInputPer1M: number } | null {
    return poolPart.workerPoolEconomics(this)
  }
  /** Сырой список пулов (для API/патчей). */
  listPools(): RotationPool[] {
    return this.config.pools
  }

  /**
   * Каталог всех эндпоинтов реестра (провайдер × модель × ключ) для дерева
   * выбора в UI (§5): включая выключенные — с метками и признаками пригодности.
   */
  getEndpointCatalog(): EndpointCatalogEntry[] {
    return poolPart.getEndpointCatalog(this)
  }
  /** Публичные проекции всех пулов с агрегатами и живыми статами эндпоинтов (§5, §6). */
  listPoolsPublic(): RotationPoolPublic[] {
    return poolPart.listPoolsPublic(this)
  }
  /**
   * Пишет в БД событие task (успех/провал попытки на эндпоинте) с метриками
   * попытки (§4.1). Метрики берутся из состояния задачи; секретов/промптов нет.
   */
  persistTaskEvent(task: DelegateTask, ref: EndpointRef, ok: boolean, detail?: string): void {
    return escalationPart.persistTaskEvent(this, task, ref, ok, detail)
  }
  /** Журнал свитчей + ряд TPS для вкладки «Статистика» (§3.3/§6.3). Копии, новые в конце. */
  getDelegateStats(): DelegateStatsPublic {
    return { switches: [...this.switchJournal], tps: [...this.tpsSeries] }
  }

  /**
   * CRUD: частично обновить пул (состав эндпоинтов, настройки, тумблер ROUTER).
   * Создание и удаление пулов отсутствуют: пулов ровно два и они системные.
   * `id`, `role` и `isDefault` неизменны.
   */
  updatePool(
    id: string,
    patch: Record<string, unknown>,
  ): { ok: true; pool: RotationPoolPublic } | { ok: false; error: string } {
    return poolPart.updatePool(this, id, patch)
  }
  /**
   * Health-probe провайдера (§4): дешёвый запрос в 1 токен. Можно указать
   * конкретную пару `{ model, keyId }` — тогда проверяется именно она и её
   * результат пишется в статистику ротатора (§ротация, per-model probe).
   * Без указания — берётся первая enabled-модель и первый пригодный ключ.
   */
  probeProvider(
    id: string,
    opts?: { model?: string; keyId?: string; activeProbe?: boolean; fillOnly?: boolean },
  ): Promise<{
    health: ProviderHealth
    detail?: string
    model?: string
    keyId?: string
    tps?: number
    /** §2.5: лимиты, распознанные из заголовков ответа пробы (каскад автозаполнения UI). */
    headerLimits?: Partial<Record<QuotaDimension, HeaderLimit>>
  }> {
    return probesPart.probeProvider(this, id, opts)
  }
  /**
   * Авто-обнаружение моделей провайдера (§discovery): GET /models (OpenAI) или
   * GET /v1/models (Anthropic). Можно указать `keyId` — каким ключом пула
   * спрашивать. Размер контекста возвращается только если сервер его отдал.
   */
  discoverProviderModels(id: string, keyId?: string): Promise<ModelDiscoveryResult> {
    return probesPart.discoverProviderModels(this, id, keyId)
  }
  /**
   * Ad-hoc обнаружение моделей по ЧЕРНОВИКУ провайдера (§2.6). В отличие от
   * discoverProviderModels НЕ требует сохранённого провайдера и хотя бы одной
   * модели: весь смысл дискавери — заполнить пустой список при создании нового
   * провайдера. Строит минимальный view (protocol/baseUrl/ключ/таймаут) и
   * спрашивает /models напрямую. Секрет используется разово и не сохраняется.
   */
  discoverModelsFromDraft(draft: {
    protocol?: unknown
    baseUrl?: unknown
    apiKey?: unknown
    apiKeyEnv?: unknown
    known?: unknown
  }): Promise<ModelDiscoveryResult> {
    return probesPart.discoverModelsFromDraft(this, draft)
  }
  /**
   * Начальный замер лимитов (§2.6 п.2): сразу после дискавери по одному дешёвому
   * probe-запросу на каждую ВКЛЮЧЁННУЮ модель, чтобы снять x-ratelimit-* и
   * заполнить профиль пары провайдер×модель ещё до первой рабочей задачи.
   * Последовательно, с паузой ≥1.5с (не спровоцировать RPM свежего ключа),
   * максимум 10 моделей за раз; остальные обучатся лениво при использовании.
   * Провайдеры без заголовков просто останутся на обучении по 429 (§2.5 п.4).
   * Идемпотентно и безопасно: переиспользует probeProvider (headers → профиль).
   */
  initialLimitProbe(id: string, opts?: { keyId?: string; maxModels?: number }): Promise<{ probed: string[] }> {
    return probesPart.initialLimitProbe(this, id, opts)
  }
  /**
   * Д72 (каскад автозаполнения): собирает объявленные лимиты из ДВУХ источников —
   * (1) выделенный limits-API провайдера (самый точный, где есть — OpenAI), и
   * (2) заголовки ответа проб (initialLimitProbe заполняет профиль x-ratelimit-*).
   * Возвращает оба среза для префилла формы; НИЧЕГО не пишет в конфиг сам —
   * решение применять берёт оператор в UI. Ручной ввод формой не затирается.
   *
   * Точка вызова: кнопка «Обновить лимиты от провайдера» и добавление ключа.
   */
  discoverProviderLimits(id: string, opts?: { keyId?: string; probeHeaders?: boolean; models?: string[] }): Promise<{
    ok: boolean
    /** Из выделенного limits-API (per-model). Пусто, если API/ключа нет. */
    apiPerModel?: Record<string, Partial<Record<QuotaDimension, number>>>
    /** Из заголовков проб по каждой опрошенной модели. */
    headerPerModel?: Record<string, Partial<Record<QuotaDimension, HeaderLimit>>>
  }> {
    return probesPart.discoverProviderLimits(this, id, opts)
  }
  /**
   * HARD RESET лимитов провайдера (UI): стирает ТОЛЬКО эмпирически выученное
   * (source="429") и форсирует переразведку. Ручной declared и заголовки —
   * сохраняются. Стёртые профили флашатся немедленно, каждое стирание журналируется.
   */
  hardResetLimits(id: string): { ok: boolean; cleared: number } {
    return quotasPart.hardResetLimits(this, id)
  }
  /**
   * ДЕ24: сброс лимитов ПО ВЫБРАННЫМ ИСТОЧНИКАМ (дропдаун).
   * `headers`/`429` чистятся в рантайм-профиле; `declared` — в конфиге
   * (provider.limits.declaredLimits и по-модельные model.declaredLimits). `model`
   * сужает сброс до одной модели (модельный дропдаун).
   */
  resetLimitsBySource(id: string, opts: {
      sources: Array<"429" | "headers" | "declared">
      model?: string
      /**
       * Д73: уровень сброса. `provider` — только общий лимит провайдера (модели не
       * трогаем, рантайма у провайдера нет); `all-models` — все модели, но НЕ
       * провайдерский declared; не задан — прежнее поведение (model задан → одна
       * модель; model не задан → всё сразу, для hardReset).
       */
      scope?: "provider" | "all-models"
    }): { ok: boolean; cleared: number } {
    return quotasPart.resetLimitsBySource(this, id, opts)
  }
  // -------------------------------------------------------------------------
  // Публичный API: hub__delegate / hub__task_status (§5)
  // -------------------------------------------------------------------------
  callDelegate(req: DelegateRequest): Promise<DelegateResponse> {
    return runPart.callDelegate(this, req)
  }
  /**
   * Роутер: исполняет подзадачи оркестратора на пуле воркеров.
   *
   * Подзадачи — обычные задачи хаба, поэтому им достаётся вся существующая
   * механика: ротация, квоты, breaker, ретраи, лимит `maxPoolConcurrency`.
   * Элементы одного вызова запускаются одновременно, а сколько из них поедет
   * параллельно, решает планировщик по свободным слотам.
   */
  readonly warmReleases = new Map<string, () => void>()

  runRouterSubtasks(
    parent: DelegateTask,
    subtasks: RouterSubtask[],
    signal: AbortSignal,
  ): Promise<RouterSubtaskResult[]> {
    return runPart.runRouterSubtasks(this, parent, subtasks, signal)
  }
  /**
   * Гарантирует, что персистентный пул задач (§9) поднят с диска, ПЕРЕД любым
   * чтением (UI, task_status). Без этого свежий процесс отдавал бы пустой пул:
   * задача, прерванная рестартом, выглядела бы «не найдена» вместо обещанного
   * §9 статуса failed/hub_restarted, а UI не показывал бы историю задач.
   */
  async ensureTasksLoaded(): Promise<void> {
    await this.store.ensureLoaded()
  }

  /**
   * Бенч-раннер (§3а ТЗ бенча): единственная точка доступа, собирает зависимости
   * из сервиса. Ленивая инициализация — конструктор сервиса не трогаем.
   */
  getBenchRunner(): BenchRunner {
    if (this.benchRunner) return this.benchRunner
    this.benchRunner = new BenchRunner({
      callDelegate: (req) => this.callDelegate(req),
      workerTextFor: (taskId) => {
        const task = this.store.get(taskId)
        if (!task) return ""
        return task.log
          .filter((e) => e.role === "assistant")
          .map((e) => String(e.text ?? ""))
          .join("\n")
      },
      toolCallSeen: (taskId) => {
        const task = this.store.get(taskId)
        if (!task) return false
        return task.log.some((e) => e.role === "tool_call")
      },
      // Полный журнал бенч-задач (решение заказчика): пул задач держит лишь 20
      // завершённых, ответы моделей вытесняются раньше разбора (кейс
      // llama-3.1-8b-instant: capable впритык, а тексты уже потеряны).
      // JSONL, append, файл на день в каталоге кэша — не в git.
      benchTaskLog: (entry) => {
        try {
          const dir = joinPath(getCacheDir(), "bench-logs")
          mkdirSync(dir, { recursive: true })
          const day = new Date().toISOString().slice(0, 10)
          appendFileSync(joinPath(dir, `bench-${day}.jsonl`), JSON.stringify(entry) + "\n", "utf8")
        } catch (err) {
          this.host.logger.warn(`бенч: запись журнала задач упала: ${err instanceof Error ? err.message : String(err)}`)
        }
      },
      listPairs: () =>
        this.config.providers
          .filter((p) => p.enabled && isKeyPresent(p))
          .flatMap((p) =>
            p.models
              .filter((m) => m.enabled)
              .map((m) => ({ providerId: p.id, model: m.id, supportsTools: m.supportsTools !== false })),
          ),
      setBadge: (providerId, model, badge, axes) => {
        this.poolRotator.setBadge(providerId, model, badge, axes)
        this.flushDirtyStates()
      },
      hasBadge: (providerId, model) => this.poolRotator.badgeFor(providerId, model) !== null,
      badgeAxes: (providerId, model) => this.poolRotator.badgeAxesFor(providerId, model),
      badgeOf: (providerId, model) => this.poolRotator.badgeFor(providerId, model),
      setBenching: (providerId, model, on) => this.poolRotator.setBenching(providerId, model, on),
      quotaResumeAt: (providerId, model) => this.poolRotator.quotaResumeAt(providerId, model),
      // Прогон пишем и в БД, и в переносимый `.mcp-hub/bench-runs.json`: после
      // переноса проекта незавершённый прогон обязан ДОСЧИТЫВАТЬСЯ, а не
      // начинаться заново (TZ-badges-persistence §3.4).
      saveRun: (row) => {
        this.persistence.saveBenchRun(row)
        this.benchRunsStore.save(row)
      },
      loadRuns: () => {
        const merged = mergeBenchRuns(this.persistence.loadBenchRuns(), this.benchRunsStore.list())
        // Приехавшие из файла прогоны кладём в БД (UPSERT идемпотентен): дальше
        // рантайм работает с БД как обычно.
        for (const row of merged) this.persistence.saveBenchRun(row)
        // И симметрично — зеркалируем в файл. Без этого в переносимый JSON
        // попадали только прогоны, которых коснулась запись после старта: всё
        // накопленное до внедрения стора осталось бы в БД и потерялось при
        // переносе. Ретеншн внутри стора сам отсечёт лишние терминальные.
        for (const row of merged) this.benchRunsStore.save(row)
        return merged
      },
      // По умолчанию включено (не задано — включено): иначе отложенные квотой
      // пары после конца прогона висят навсегда, пока не нажмут «Пуск» руками.
      benchAutoResume: () => readHubUserSettings().benchAutoResume !== false,
      log: (msg) => this.host.logger?.info?.(msg),
    })
    // Восстановление прогона после рестарта хаба (§3а): без этого вызова
    // состояние из bench_runs никогда не поднималось — после каждого рестарта
    // dev-сервера бенч «исчезал» и его приходилось запускать заново вручную.
    // running → paused (мягкая пауза), а при галочке benchAutoResume прогон
    // продолжается сам с недопройденного места.
    this.benchRunner.restore()
    // Пересчёт при старте: бейджи по недомеренным ситам (старая логика «инфра
    // вне знаменателя» — кейс GLM 5.2) снимаются, пары ждут дотеста.
    this.benchRunner.sweepUndermeasuredBadges()
    return this.benchRunner
  }

  getTaskStatus(taskId: string): DelegateResponse | null {
    const task = this.store.get(taskId)
    if (!task) return null
    return outcomePart.toResponse(this, task)
  }

  /**
   * ДЕ25: откат по команде — единая точка для native-инструмента
   * `rollback_edits` и REST `POST /api/delegate/tasks/[id]/rollback`.
   * `null` — задачи в пуле уже нет, значит и снапшотов нет.
   */
  rollbackTask(taskId: string): RollbackOutcome | null {
    const task = this.store.get(taskId)
    if (!task) return null
    return outcomePart.rollbackTaskEdits(this, task)
  }

  listTasks(filter?: { status?: TaskStatus }): DelegateTask[] {
    return this.store.list(filter)
  }

  /** Полная запись задачи (для деталей в UI: effectiveBudget/savedBreakdown/brute, §I.3). */
  getTask(taskId: string): DelegateTask | null {
    return this.store.get(taskId) ?? null
  }

  async cancelTask(taskId: string): Promise<boolean> {
    await this.store.ensureLoaded()
    const ok = this.store.requestCancel(taskId)
    if (ok) this.running.get(taskId)?.abort()
    return ok
  }

  // -------------------------------------------------------------------------
  // Гейт по ОЗУ на входе в пул
  // -------------------------------------------------------------------------

  /** Настройки гейта из конфига хаба; без метода у хоста — дефолты. */
  private memoryGuardSettings(): MemoryGuardSettings {
    return this.host.memoryGuard?.() ?? DEFAULT_MEMORY_GUARD_SETTINGS
  }

  /** Доступная ОЗУ и RSS. Через хост, если он умеет, иначе напрямую. */
  private memoryUsageNow(): { availableMb: number; rssMb: number } {
    return this.host.memoryUsage?.() ?? { availableMb: availableMemoryMb(), rssMb: processRssMb() }
  }

  /**
   * Хватает ли памяти, чтобы принять ещё одну задачу этого класса.
   *
   * Порог = `reserveMb + оценка × 1.5`, где 1.5 — тот же MEASURED_MEM_HEADROOM,
   * которым менеджер уже защищает старт MCP-серверов: замер это замер, реальный
   * расход всегда немного выше. `reserveMb` — неприкосновенный пол, он и есть
   * запас для УЖЕ принятых задач: каждая новая обязана оставить его свободным
   * поверх собственной оценки.
   *
   * Считаем именно от доступной ОЗУ (`availableMemoryMb`, с учётом лимита
   * cgroup), а не от процента общей: OOM-killer срабатывает от абсолютной
   * нехватки.
   */
  checkMemoryFor(classKey: string): {
    ok: boolean
    availableMb: number
    requiredMb: number
    estimateMb: number
    rssMb: number
    measured: boolean
    samples: number
  } {
    const settings = this.memoryGuardSettings()
    const est = this.taskMemory.estimate(classKey, settings.taskEstimateMb)
    const { availableMb, rssMb } = this.memoryUsageNow()
    const requiredMb = settings.reserveMb + Math.ceil(est.estimateMb * MEASURED_MEM_HEADROOM)
    return {
      // Выключенный гейт всегда пропускает, но цифры считаем всё равно — они
      // нужны UI и логу, чтобы было видно, ЧТО пропустили.
      ok: !settings.enabled || availableMb >= requiredMb,
      availableMb,
      requiredMb,
      estimateMb: est.estimateMb,
      rssMb,
      measured: est.measured,
      samples: est.samples,
    }
  }

  /**
   * Немедленный отказ по нехватке ОЗУ — форма та же, что у noProviderResponse
   * (задача НЕ создана, `task_id` пуст). В summary кладём всю арифметику: сколько
   * доступно, сколько нужно и из чего сложился порог. Без этих чисел заказчик не
   * может решить, подождать ему или раздробить задачу, и получил бы бесполезное
   * «недостаточно памяти».
   */
  lowMemoryResponse(check: ReturnType<DelegateService["checkMemoryFor"]>): DelegateResponse {
    const s = this.memoryGuardSettings()
    const origin = check.measured
      ? `замер класса задачи (p95 по ${check.samples} прогонам)`
      : "оценка по умолчанию (замеров этого класса ещё нет)"
    this.lowMemoryRefusals++
    this.usage?.recordLowMemoryRefusal?.()
    this.host.logger.warn(
      `delegate: задача отклонена по ОЗУ — доступно ${check.availableMb} МБ, нужно ${check.requiredMb} МБ ` +
        `(резерв ${s.reserveMb} + ${check.estimateMb} × ${MEASURED_MEM_HEADROOM}), RSS хаба ${check.rssMb} МБ`,
    )
    return {
      task_id: "",
      status: "failed",
      provider: null,
      steps: [],
      summary:
        `Задача не принята: не хватает ОЗУ. Доступно ${check.availableMb} МБ, ` +
        `требуется ${check.requiredMb} МБ = резерв ${s.reserveMb} МБ + ${check.estimateMb} МБ × ${MEASURED_MEM_HEADROOM} ` +
        `(${origin}). RSS хаба сейчас ${check.rssMb} МБ, активных задач ${this.taskMemory.activeCount()}. ` +
        `Дождитесь завершения текущих задач, разбейте задачу на части или уменьшите резерв в настройках хаба.`,
      usage: { iterations: 0, workerTokens: 0, free: false },
      reason: "low_memory",
    }
  }

  /** Сколько задач отклонено гейтом по ОЗУ за жизнь процесса. */
  getLowMemoryRefusals(): number {
    return this.lowMemoryRefusals
  }

  // -------------------------------------------------------------------------
  // планировщик пула (§9)
  // -------------------------------------------------------------------------

  /**
   * Fire-and-forget запуск планировщика. Единственный разрешённый способ
   * «толкнуть» очередь из синхронного кода: голый `void this.schedule()`
   * превращал любой сбой планировщика в unhandled rejection, а Node по
   * умолчанию завершает на нём процесс — вместе со всем пулом задач.
   */
  scheduleSoon(): void {
    if (backupBusy() || this.disposed) return
    void this.schedule().catch((err) => {
      this.host.logger.error(
        `delegate: планировщик пула упал: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }

  schedule(): Promise<void> {
    return runPart.schedule(this)
  }
  /** Блокирует до появления свободного слота в окне rpm. 0 = без лимита. */
  acquireRpm(provider: LLMProvider, signal?: AbortSignal): Promise<void> {
    return quotasPart.acquireRpm(this, provider, signal)
  }
  /**
   * ДЕ25: откат ВСЕХ тронутых задачей файлов к baseline первого касания.
   * Вызывается авто-триггером (`report === null`) и по команде оператора.
   *
   * Идемпотентно: повторный вызов ничего не восстанавливает и сообщает об этом
   * через `alreadyRolledBack` — оператор мог нажать «Откатить» дважды.
   */
  rollbackTaskEdits(task: DelegateTask): RollbackOutcome {
    return outcomePart.rollbackTaskEdits(this, task)
  }
}
