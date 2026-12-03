/**
 * Единственная точка владения SQLite-хранилищем подсистемы делегирования
 * (ТЗ «Персистентность состояния ротации и годовая статистика»).
 *
 * Хранит:
 *  - `endpoint_state` — снапшот 1:1 рантайм-состояния эндпоинтов PoolRotator
 *    (EWMA TPS/TTFT/latency, счётчики, circuit breaker), переживает рестарт;
 *  - `events` — сырой журнал значимых событий (task/switch/probe/breaker),
 *    retention 30 дней;
 *  - `rollup_hourly` / `rollup_daily` — вечные агрегаты (суммы/счётчики) для
 *    годовой статистики без распухания файла.
 *
 * Технология — `better-sqlite3` (синхронный API, prepared statements,
 * транзакции), WAL-режим. Никаких ORM. Весь доступ к БД — только отсюда:
 * остальной код видит типизированный API, но не соединение.
 *
 * Живучесть: повреждённый/несовместимый файл БД не роняет хаб — он
 * переименовывается, создаётся чистая БД (эквивалент холодного старта).
 * Секретов/промптов/ответов в БД нет — только идентификаторы, метрики, причины.
 */

import Database from "better-sqlite3"
import fs from "node:fs"
import path from "node:path"
import { getCacheDir } from "../cache-dir"

/** Имя файла БД в каталоге кэша (WAL добавит -wal/-shm рядом). */
const DB_FILE = "delegate-state.db"
/** Текущая версия схемы, известная коду. */
export const SCHEMA_VERSION = 10
/** Ретеншн сырых событий, мс (30 дней). */
const EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** Возраст «мёртвой» строки endpoint_state для чистки janitor'ом, мс (90 дней). */
const ENDPOINT_STALE_MS = 90 * 24 * 60 * 60 * 1000
/** Ширина часового бакета роллапа, мс. */
const HOUR_MS = 60 * 60 * 1000
/** Ширина суточного бакета роллапа, мс. */
const DAY_MS = 24 * 60 * 60 * 1000
/** Сколько суточных бэкапов держим. */
const BACKUP_KEEP = 7

// ---------------------------------------------------------------------------
// Публичные типы (безопасные проекции — никаких соединений наружу)
// ---------------------------------------------------------------------------

/** Снимок состояния эндпоинта для персиста/восстановления (снапшот 1:1). */
export interface EndpointStateRow {
  stateKey: string
  providerId: string
  model: string
  keyId: string
  avgTps: number
  avgTtftMs: number
  avgLatencyMs: number
  tasksDone: number
  tasksFailed: number
  workerTokens: number
  consecutiveFailures: number
  breakerOpenUntil: number
  /** Д78: подряд идущих подтверждений смерти эндпоинта (схема v9). */
  deadStrikes?: number
  /** Д78: забанен как мёртвый до (epoch ms), 0 = нет (схема v9). */
  bannedUntil?: number
  /** ТЗ бенча §4: бейдж пары (reference|capable|basic|weak|dead), null = unrated (схема v10). */
  badge?: string | null
  /** ТЗ бенча §4: оси бейджа — JSON {p,k,r} или null (схема v10). */
  badgeAxes?: string | null
  /** ТЗ бенча §4: момент присвоения бейджа (epoch ms), 0 = не присваивался (схема v10). */
  badgeAt?: number
  lastHealth: string | null
  lastDetail: string | null
  lastUsedAt: number | null
  // --- Квоты (§квоты, схема v2) ---
  /** Начало текущего окна квоты (epoch ms). */
  windowStartedAt: number
  /** Токены, потреблённые в текущем окне квоты. */
  windowTokens: number
  /** Пиковая скорость (ток/с) текущего окна — база детекта замедления. */
  windowBestTps: number
  /** 1 = эндпоинт замедлен «мягким» лимитом. */
  throttled: number
  /** Автообученная скорость в замедленном режиме, ток/с. */
  throttledTps: number
  /** Квотное удержание до (epoch ms). 0 = нет. */
  quotaHeldUntil: number
  /** Автообученный лимит токенов на окно (0 = не выучен). */
  learnedQuotaTokens: number
  /** Сколько раз ловили квотный лимит. */
  quotaHits: number
  /** Токены, потраченные на активные пробы (§пробы), накопительно. */
  probeTokens: number
  // --- Многомерные квоты (TZ-quota-profiles, схема v3) ---
  /** Запросы в текущем календарном окне (rpd). */
  windowRequests?: number
  /** JSON раздельных удержаний по размерностям {dim: epochMs} или null. */
  heldUntilByDim?: string | null
  // --- Н3: одновременная аналитика суток/недели (схема v4) ---
  /** Начало текущих календарных суток учёта (epoch ms). */
  dayStartedAt?: number
  /** Запросы за календарные сутки (rpd, независимо от окна провайдера). */
  dayRequests?: number
  /** Токены за календарные сутки (tokens-day, независимо от окна провайдера). */
  dayTokens?: number
  /** Начало текущей календарной недели учёта (epoch ms). */
  weekStartedAt?: number
  /** Запросы за календарную неделю (rpw). */
  weekRequests?: number
  /** Токены за календарную неделю (tokens-week). */
  weekTokens?: number
  /**
   * v5: скользящий час запросов (`rph`) — JSON-массив epoch-меток или null.
   * Персистится, потому что часовой лимит переживает рестарт процесса: без этого
   * после перезапуска/HMR окно обнулялось и часовая квота перерасходовалась.
   */
  hourRequests?: string | null
  updatedAt: number
}

/**
 * Профиль лимитов пары провайдер×модель (TZ-quota-profiles §4.3). Обучение общее
 * на пару (не на ключ), поэтому хранится отдельно от эндпоинтов.
 */
export interface QuotaProfileRow {
  profileKey: string
  providerId: string
  model: string
  /** JSON: { [dim]: { limit, hits, source, updatedAt } }. */
  limits: string
  updatedAt: number
}

/**
 * Состояние прогона бенча (ТЗ бенча §3а, схема v10). Долгоживущая управляемая
 * задача: переживает рестарт, как задачи делегата. progress и pairs — JSON
 * (структуры §3а), чтобы схема не менялась при эволюции формата прогресса.
 */
export interface BenchRunRow {
  runId: string
  /** running | paused | done | cancelled. */
  status: string
  startedAt: number
  pausedAt: number
  finishedAt: number
  /** JSON прогресса: { pairsTotal, pairsDone, pairsDeferred, currentPair, currentSieve, currentTask }. */
  progress: string
  /** JSON массива пар: [{ pair, state, badge?, resumeAt?, sieveResume?, taskResume? }]. */
  pairs: string
  updatedAt: number
}

/**
 * Вид события. Квотный лимит (§квоты) пишется отдельным видом "quota";
 * "hold_wait" (Н4) — задача отложена в ожидании освобождения удержания;
 * "limit_observed" (2.3) — обновление выученного лимита профиля (наблюдаемость).
 */
export type EventKind = "task" | "switch" | "probe" | "breaker" | "quota" | "hold_wait" | "limit_observed"

/** Входное событие для записи (сырое + вклад в роллапы вычисляется по kind). */
export interface EventInput {
  at?: number
  kind: EventKind
  poolId?: string | null
  taskId?: string | null
  stateKey?: string | null
  providerId?: string | null
  model?: string | null
  keyId?: string | null
  ok?: boolean | null
  reason?: string | null
  cause?: string | null
  ttftMs?: number | null
  genMs?: number | null
  latencyMs?: number | null
  tokensIn?: number | null
  tokensOut?: number | null
  /** Человекочитаемо, БЕЗ секретов/ключей/промптов. */
  detail?: string | null
  /** JSON для полей, не влезших в колонки (from/to свитча и т.п.). */
  extra?: Record<string, unknown> | null
}

/** Строка журнала свитчей из БД (для UI/API). */
export interface SwitchRow {
  at: number
  taskId: string | null
  poolId: string | null
  reason: string
  cause: string | null
  detail: string | null
  from: { providerId: string; model: string; keyId: string } | null
  to: { providerId: string; model: string; keyId: string } | null
}

/** Одна точка временного ряда скорости (для графика замеров в UI). */
export interface SpeedSampleRow {
  /** Момент замера (epoch ms). */
  at: number
  /** Ключ, на котором сделан замер. */
  keyId: string
  /** Источник замера: активная проба или реальная задача. */
  kind: "probe" | "task"
  /** Успешный ли это был вызов. */
  ok: boolean
  /** Мгновенная скорость, ток/с. null — успех без данных о скорости или провал. */
  tps: number | null
}

/** Гранулярность исторического ряда. */
export type Granularity = "hour" | "day"

/** Строка исторического ряда со средними, вычисленными из сумм. */
export interface HistoryRow {
  bucket: number
  stateKey: string
  poolId: string | null
  providerId: string
  model: string
  tasksOk: number
  tasksFail: number
  tokensIn: number
  tokensOut: number
  /** Сумма genMs успешных задач (для агрегации взвешенного TPS по бакету). */
  genMsSum: number
  /** Сумма TTFT успешных задач (для агрегации среднего TTFT по бакету). */
  ttftMsSum: number
  /** Число задач, попавших в ttftMsSum. */
  ttftN: number
  /** Средневзвешенный TPS = tokensOut*1000/genMsSum. */
  avgTps: number
  /** Средний TTFT = ttftMsSum/ttftN. */
  avgTtftMs: number
  ttftMsMin: number | null
  ttftMsMax: number | null
  switches: number
  modelSwitches: number
  rateLimits: number
  breakerOpens: number
}

interface LoggerLike {
  info: (m: string) => void
  warn: (m: string) => void
  error: (m: string) => void
}

const NOOP_LOGGER: LoggerLike = { info: () => {}, warn: () => {}, error: () => {} }

/** Начало часового бакета для метки времени. */
function hourBucket(at: number): number {
  return Math.floor(at / HOUR_MS) * HOUR_MS
}
/** Начало суточного (UTC) бакета для метки времени. */
function dayBucket(at: number): number {
  return Math.floor(at / DAY_MS) * DAY_MS
}

/** Массив миграций: индекс = целевая версия. migrations[1] поднимает 0→1. */
const migrations: Array<(db: Database.Database) => void> = []

migrations[1] = (db) => {
  db.exec(`
    CREATE TABLE endpoint_state (
      state_key            TEXT PRIMARY KEY,
      provider_id          TEXT NOT NULL,
      model                TEXT NOT NULL,
      key_id               TEXT NOT NULL,
      avg_tps              REAL NOT NULL DEFAULT 0,
      avg_ttft_ms          REAL NOT NULL DEFAULT 0,
      avg_latency_ms       REAL NOT NULL DEFAULT 0,
      tasks_done           INTEGER NOT NULL DEFAULT 0,
      tasks_failed         INTEGER NOT NULL DEFAULT 0,
      worker_tokens        INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      breaker_open_until   INTEGER NOT NULL DEFAULT 0,
      last_health          TEXT,
      last_detail          TEXT,
      last_used_at         INTEGER,
      updated_at           INTEGER NOT NULL
    );

    CREATE TABLE events (
      id          INTEGER PRIMARY KEY,
      at          INTEGER NOT NULL,
      kind        TEXT NOT NULL,
      pool_id     TEXT,
      task_id     TEXT,
      state_key   TEXT,
      provider_id TEXT,
      model       TEXT,
      key_id      TEXT,
      ok          INTEGER,
      reason      TEXT,
      cause       TEXT,
      ttft_ms     INTEGER,
      gen_ms      INTEGER,
      latency_ms  INTEGER,
      tokens_in   INTEGER,
      tokens_out  INTEGER,
      detail      TEXT,
      extra       TEXT
    );
    CREATE INDEX idx_events_at       ON events(at);
    CREATE INDEX idx_events_kind_at  ON events(kind, at);
    CREATE INDEX idx_events_state_at ON events(state_key, at);

    CREATE TABLE rollup_hourly (
      bucket         INTEGER NOT NULL,
      state_key      TEXT NOT NULL,
      pool_id        TEXT NOT NULL DEFAULT '',
      provider_id    TEXT NOT NULL,
      model          TEXT NOT NULL,
      tasks_ok       INTEGER NOT NULL DEFAULT 0,
      tasks_fail     INTEGER NOT NULL DEFAULT 0,
      tokens_in      INTEGER NOT NULL DEFAULT 0,
      tokens_out     INTEGER NOT NULL DEFAULT 0,
      gen_ms_sum     INTEGER NOT NULL DEFAULT 0,
      ttft_ms_sum    INTEGER NOT NULL DEFAULT 0,
      ttft_n         INTEGER NOT NULL DEFAULT 0,
      ttft_ms_min    INTEGER,
      ttft_ms_max    INTEGER,
      switches       INTEGER NOT NULL DEFAULT 0,
      model_switches INTEGER NOT NULL DEFAULT 0,
      rate_limits    INTEGER NOT NULL DEFAULT 0,
      breaker_opens  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket, state_key, pool_id)
    );

    CREATE TABLE rollup_daily (
      bucket         INTEGER NOT NULL,
      state_key      TEXT NOT NULL,
      pool_id        TEXT NOT NULL DEFAULT '',
      provider_id    TEXT NOT NULL,
      model          TEXT NOT NULL,
      tasks_ok       INTEGER NOT NULL DEFAULT 0,
      tasks_fail     INTEGER NOT NULL DEFAULT 0,
      tokens_in      INTEGER NOT NULL DEFAULT 0,
      tokens_out     INTEGER NOT NULL DEFAULT 0,
      gen_ms_sum     INTEGER NOT NULL DEFAULT 0,
      ttft_ms_sum    INTEGER NOT NULL DEFAULT 0,
      ttft_n         INTEGER NOT NULL DEFAULT 0,
      ttft_ms_min    INTEGER,
      ttft_ms_max    INTEGER,
      switches       INTEGER NOT NULL DEFAULT 0,
      model_switches INTEGER NOT NULL DEFAULT 0,
      rate_limits    INTEGER NOT NULL DEFAULT 0,
      breaker_opens  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket, state_key, pool_id)
    );
  `)
}

/**
 * v2 (§квоты + §пробы): квотная телеметрия эндпоинта — окно потребления,
 * автообученный лимит, удержание, «мягкое» замедление, расходы на пробы.
 * ALTER TABLE ADD COLUMN с DEFAULT — данные v1 сохраняются без потерь.
 */
migrations[2] = (db) => {
  db.exec(`
    ALTER TABLE endpoint_state ADD COLUMN window_started_at    INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN window_tokens        INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN window_best_tps      REAL    NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN throttled            INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN throttled_tps        REAL    NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN quota_held_until     INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN learned_quota_tokens INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN quota_hits           INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN probe_tokens         INTEGER NOT NULL DEFAULT 0;
  `)
}

/**
 * v3 (TZ-quota-profiles): многомерные квоты. Профиль лимитов пары
 * провайдер×модель (общее обучение rpm/tpm/rpd/tokens-day/tokens-week) хранится
 * в отдельной таблице; на эндпоинте появляются календарные запросы (rpd) и
 * раздельные удержания по размерностям. ADD COLUMN с DEFAULT — данные v2 целы.
 */
migrations[3] = (db) => {
  db.exec(`
    ALTER TABLE endpoint_state ADD COLUMN window_requests   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN held_until_by_dim  TEXT;

    CREATE TABLE quota_profile (
      profile_key TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model       TEXT NOT NULL,
      limits      TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
  `)
}

/**
 * v4 (Н3): одновременная аналитика минута+час+сутки+неделя. На эндпоинте
 * появляются НЕЗАВИСИМЫЕ от окна провайдера счётчики календарных суток
 * (day_*) и недели (week_*) со своими моментами старта — чтобы дневная и
 * недельная детализация не терялись, если провайдер настроен на другое окно, и
 * переживали рестарт. Скользящие минута/час транзиентны и не персистятся.
 * ADD COLUMN с DEFAULT — данные v3 сохраняются без потерь.
 */
migrations[4] = (db) => {
  db.exec(`
    ALTER TABLE endpoint_state ADD COLUMN day_started_at   INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN day_requests     INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN day_tokens       INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN week_started_at  INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN week_requests    INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE endpoint_state ADD COLUMN week_tokens      INTEGER NOT NULL DEFAULT 0;
  `)
}

/**
 * v5: персистенция СКОЛЬЗЯЩЕГО ЧАСА запросов (`rph`).
 *
 * В v4 скользящие минута и час были объявлены транзиентными. Для минуты это
 * верно (окно короче любого рестарта и «само рассасывается»), но для часа —
 * ошибка расхода лимитов: `rph` входит в QUOTA_DIMENSIONS, объявляется в
 * конфигурации и обучается по 429. После рестарта (в dev — на каждом HMR)
 * счётчик часа обнулялся, и хаб считал часовой лимит полностью свободным,
 * отправляя до `rph` запросов сверх фактически потраченных — прямое превышение
 * с последующим 429/блокировкой ключа.
 *
 * Храним как JSON-массив epoch-меток: окно скользящее, поэтому при загрузке
 * старые метки отсеиваются по времени, а не восстанавливаются «как есть».
 */
migrations[5] = (db) => {
  db.exec(`
    ALTER TABLE endpoint_state ADD COLUMN hour_requests TEXT;
  `)
}

/**
 * Д27-следствие: сбрасывает выученные скорости, посчитанные ПО СЛОМАННОМУ замеру.
 *
 * До Д27 `genMs` считался как промежуток «первый чанк → последний», то есть мерил
 * скорость доставки, а не генерации. При слипшихся чанках промежуток сжимался и
 * TPS завышался в разы (в живой БД сохранилось 3384 ток/с там, где провайдер
 * сообщает ~1400). Сам замер исправлен, но EWMA-значения в БД остались
 * отравленными и продолжали влиять на две вещи: ранжирование `adaptive-speed` и
 * вывод таймаута (Д29).
 *
 * Обнуляем производные скорости в endpoint_state. `avgTps = 0` трактуется кодом
 * как «данных нет»: ротация переучится с первых же корректных замеров, а вывод
 * таймаута (Д29) до этого останется на настроенном значении.
 *
 * Плюс гасим `gen_ms` у ПРОШЛЫХ событий. Бейдж скорости в интерфейсе и график
 * считают TPS не из endpoint_state, а из журнала событий (`tokens_out/gen_ms`,
 * скользящая медиана 5 точек). Поэтому обнуления одной колонки недостаточно:
 * пользователь продолжал видеть завышенные 2125 ток/с там, где модель уже
 * переучилась на 1381. `gen_ms = 0` — то же «данных нет»: modelSpeedBadge такие
 * точки пропускает как невалидные, и медиана считается только по замерам,
 * снятым после фикса.
 *
 * Счётчики задач, токенов, сами события и роллапы сохраняются: успех/провал и
 * расход измерены верно, страдала только скорость.
 */
migrations[6] = (db) => {
  db.exec(`
    UPDATE endpoint_state SET avg_tps = 0, window_best_tps = 0, throttled_tps = 0;
  `)
}

/**
 * Д27-следствие, часть 2: гасит `gen_ms` у событий, снятых до фикса замера.
 *
 * Отдельным шагом, а не внутри migrations[6], потому что та могла уже примениться
 * (версия хранится в `meta`, повторно шаг не выполняется), и дополнение её тела
 * не откатило бы журнал у тех, кто обновился раньше.
 *
 * Обязательна, потому что бейдж скорости и график в интерфейсе считают TPS ИЗ
 * ЖУРНАЛА (`tokens_out/gen_ms`, медиана 5 последних валидных точек), а не из
 * `endpoint_state.avg_tps`. Без этой чистки пользователь продолжал видеть старые
 * завышенные значения (2125 ток/с) даже после того, как ротация переучилась на
 * корректные (1381 ток/с) — то есть интерфейс расходился с реальным поведением.
 *
 * `gen_ms = 0` означает «скорость неизвестна»: modelSpeedBadge и график считают
 * такую точку невалидной и пропускают. Сами события остаются — успех/провал,
 * токены и причины по-прежнему видны в истории.
 */
migrations[7] = (db) => {
  db.exec(`
    UPDATE events SET gen_ms = 0 WHERE kind IN ('probe','task') AND gen_ms > 0;
  `)
}

/**
 * Д33-следствие: выбрасывает лимиты, выученные ИЗ ЗАГОЛОВКОВ до исправления
 * определения периода окна.
 *
 * Период раньше угадывался по порогу «reset ≤ 90 с → минута». У провайдеров с
 * семантикой долива (Groq/OpenAI/Mistral) reset на почти полном ведре мал, поэтому
 * СУТОЧНЫЙ лимит попадал в rpm: у llama-3.3-70b оседало rpm=1000 при реальных
 * 30 запросах/мин, у allam — rpm=7000. Хуже того, размерность зависела от степени
 * опустошения ведра, и одна величина попадала то в rpm, то в rpd — в живом профиле
 * лежали ОБА значения 1000 одновременно.
 *
 * Такие записи сами не исправятся: после фикса та же величина пишется в rpd, а
 * ошибочный rpm остаётся навсегда и продолжает разрешать залпы (и разгонять
 * минутный пейсер до 60 мс вместо 2 с). Поэтому вычищаем их принудительно.
 *
 * Удаляем ТОЛЬКО записи с source='headers': они восстанавливаются из первого же
 * ответа провайдера, теперь уже в правильной размерности. Лимиты, выученные по 429
 * и заданные оператором, сохраняются — они не могли быть перепутаны.
 */
migrations[8] = (db) => {
  db.exec(`
    UPDATE quota_profile
       SET limits = COALESCE(
             (
               SELECT json_group_object(key, value)
                 FROM json_each(quota_profile.limits)
                WHERE json_extract(value, '$.source') <> 'headers'
             ),
             '{}'
           )
     WHERE EXISTS (
             SELECT 1
               FROM json_each(quota_profile.limits)
              WHERE json_extract(value, '$.source') = 'headers'
           );
  `)
}

/**
 * Д78: суточный бан «мёртвого» эндпоинта. Два счётчика на строку эндпоинта:
 * dead_strikes — подряд идущих подтверждений смерти, banned_until — до когда
 * забанен (epoch ms). ALTER ADD COLUMN с DEFAULT 0 — старые строки валидны.
 */
migrations[9] = (db) => {
  // Идемпотентно: колонку добавляем, только если её ещё нет. Раскат схемы в
  // тестах (сборка на текущей версии → откат номера → реплей миграций) иначе
  // ловил бы «duplicate column name». На настоящей v8-БД колонок нет — ALTER
  // отработает штатно.
  const cols = new Set(
    (db.prepare("PRAGMA table_info(endpoint_state)").all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (!cols.has("dead_strikes")) {
    db.exec("ALTER TABLE endpoint_state ADD COLUMN dead_strikes INTEGER NOT NULL DEFAULT 0")
  }
  if (!cols.has("banned_until")) {
    db.exec("ALTER TABLE endpoint_state ADD COLUMN banned_until INTEGER NOT NULL DEFAULT 0")
  }
}

/**
 * v10 (ТЗ бенча): бейджи пар + состояние прогонов бенча + идемпотентность по
 * образцу v9 — колонки добавляются только при отсутствии, таблица через
 * IF NOT EXISTS, чтобы реплей миграций на текущей схеме (тестовый раскат)
 * не падал на «duplicate column name».
 *
 * На эндпоинте: badge (текст, null = unrated), badge_axes (JSON {p,k,r}),
 * badge_at (epoch ms присвоения). Бейдж — свойство ПАРЫ провайдер+модель
 * (§4), но хранится в строках эндпоинтов рядом с полями бана Д78: пересдача
 * при разбане Д78 работает через ту же строку, отдельная таблица дала бы
 * второй источник правды.
 *
 * bench_runs — прогоны бенча (§3а): пуск/пауза/стоп/прогресс переживают
 * рестарт. progress/pairs — JSON-колонки, дедуп по паре — на уровне логики.
 */
migrations[10] = (db) => {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(endpoint_state)").all() as Array<{ name: string }>).map((c) => c.name),
  )
  if (!cols.has("badge")) {
    db.exec("ALTER TABLE endpoint_state ADD COLUMN badge TEXT")
  }
  if (!cols.has("badge_axes")) {
    db.exec("ALTER TABLE endpoint_state ADD COLUMN badge_axes TEXT")
  }
  if (!cols.has("badge_at")) {
    db.exec("ALTER TABLE endpoint_state ADD COLUMN badge_at INTEGER NOT NULL DEFAULT 0")
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS bench_runs (
      run_id      TEXT PRIMARY KEY,
      status      TEXT NOT NULL,
      started_at  INTEGER NOT NULL DEFAULT 0,
      paused_at   INTEGER NOT NULL DEFAULT 0,
      finished_at INTEGER NOT NULL DEFAULT 0,
      progress    TEXT NOT NULL DEFAULT '{}',
      pairs       TEXT NOT NULL DEFAULT '[]',
      updated_at  INTEGER NOT NULL
    );
  `)
}

/** Дельта вклада события в роллап (по kind). null — событие роллап не меняет. */
interface RollupDelta {
  stateKey: string
  poolId: string
  providerId: string
  model: string
  tasksOk: number
  tasksFail: number
  tokensIn: number
  tokensOut: number
  genMsSum: number
  ttftSum: number
  ttftN: number
  ttft: number | null
  switches: number
  modelSwitches: number
  rateLimits: number
  breakerOpens: number
}

/**
 * Обёртка соединения SQLite. Ленивое открытие, singleton через globalThis
 * (переживает HMR). Соединение переоткрывается, если резолвнутый путь БД
 * изменился (изоляция тестов с разными MCP_HUB_CACHE_DIR).
 */
export class DelegatePersistence {
  logger: LoggerLike = NOOP_LOGGER
  private db: Database.Database | null = null
  private dbPath: string | null = null
  private stmts: Record<string, Database.Statement> | null = null
  private lastOptimizeAt = 0
  private lastBackupDay = 0
  /** Флашеры, вызываемые перед закрытием БД (§3.1: принудительный флаш по сигналам). */
  private preCloseFlushers = new Set<() => void>()

  /** Актуальный путь к файлу БД (env MCP_HUB_CACHE_DIR уважается). */
  private resolvePath(): string {
    return path.join(getCacheDir(), DB_FILE)
  }

  /** Гарантирует открытое соединение по актуальному пути. */
  private conn(): Database.Database {
    const want = this.resolvePath()
    if (this.db && this.dbPath === want) return this.db
    // Путь сменился (тесты) — закрываем прежнее соединение.
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // best-effort
      }
      this.db = null
      this.stmts = null
    }
    this.open(want)
    return this.db!
  }

  /** Открывает БД по пути с PRAGMA, миграциями и восстановлением при сбоях. */
  private open(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let db: Database.Database
    try {
      db = new Database(file)
      this.applyPragmas(db)
      this.migrate(db)
    } catch (err) {
      // Повреждение/несовместимость: переименовать файл, начать с чистой БД.
      const code = (err as { code?: string })?.code ?? ""
      const suffix = code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB" ? "corrupt" : "error"
      this.quarantine(file, suffix, err)
      db = new Database(file)
      this.applyPragmas(db)
      this.migrate(db)
    }
    this.db = db
    this.dbPath = file
    this.prepare(db)
  }

  /** Обязательные PRAGMA при открытии соединения. */
  private applyPragmas(db: Database.Database): void {
    // auto_vacuum должен быть выставлен до создания таблиц (иначе нужен VACUUM).
    db.pragma("auto_vacuum = INCREMENTAL")
    db.pragma("journal_mode = WAL")
    db.pragma("synchronous = NORMAL")
    db.pragma("busy_timeout = 5000")
    db.pragma("foreign_keys = ON")
  }

  /**
   * Применяет миграции последовательно в одной транзакции. Понижение версии не
   * поддерживается: версия из будущего → карантин файла + чистая БД.
   */
  private migrate(db: Database.Database): void {
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
      | { value: string }
      | undefined
    const current = row ? Number.parseInt(row.value, 10) || 0 : 0
    if (current > SCHEMA_VERSION) {
      throw Object.assign(new Error(`schema_version ${current} новее известной коду ${SCHEMA_VERSION}`), {
        code: "SQLITE_SCHEMA_FUTURE",
      })
    }
    if (current === SCHEMA_VERSION) return
    const apply = db.transaction(() => {
      for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
        const fn = migrations[v]
        if (fn) fn(db)
      }
      db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
        String(SCHEMA_VERSION),
      )
    })
    apply()
  }

  /** Переименовывает повреждённый/несовместимый файл БД (+ wal/shm) и логирует. */
  private quarantine(file: string, suffix: string, err: unknown): void {
    const ts = new Date().toISOString().replace(/[:.]/g, "-")
    const dest = `${file}.${suffix}-${ts}`
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try {
        if (fs.existsSync(f)) fs.renameSync(f, `${dest}${f.slice(file.length)}`)
      } catch {
        // если переименовать не вышло — попробуем удалить, лишь бы не падать
        try {
          fs.rmSync(f, { force: true })
        } catch {
          // best-effort
        }
      }
    }
    this.logger.error(
      `delegate persistence: БД «${path.basename(file)}» непригодна (${err instanceof Error ? err.message : String(err)}) — файл перемещён в «${path.basename(dest)}», старт с чистой БД`,
    )
  }

  /** Готовит prepared statements для текущего соединения. */
  private prepare(db: Database.Database): void {
    this.stmts = {
      upsertState: db.prepare(`
        INSERT INTO endpoint_state (
          state_key, provider_id, model, key_id, avg_tps, avg_ttft_ms, avg_latency_ms,
          tasks_done, tasks_failed, worker_tokens, consecutive_failures, breaker_open_until,
          dead_strikes, banned_until,
          badge, badge_axes, badge_at,
          last_health, last_detail, last_used_at,
          window_started_at, window_tokens, window_best_tps, throttled, throttled_tps,
          quota_held_until, learned_quota_tokens, quota_hits, probe_tokens,
          window_requests, held_until_by_dim,
          day_started_at, day_requests, day_tokens, week_started_at, week_requests, week_tokens,
          hour_requests,
          updated_at
        ) VALUES (
          @stateKey, @providerId, @model, @keyId, @avgTps, @avgTtftMs, @avgLatencyMs,
          @tasksDone, @tasksFailed, @workerTokens, @consecutiveFailures, @breakerOpenUntil,
          @deadStrikes, @bannedUntil,
          @badge, @badgeAxes, @badgeAt,
          @lastHealth, @lastDetail, @lastUsedAt,
          @windowStartedAt, @windowTokens, @windowBestTps, @throttled, @throttledTps,
          @quotaHeldUntil, @learnedQuotaTokens, @quotaHits, @probeTokens,
          @windowRequests, @heldUntilByDim,
          @dayStartedAt, @dayRequests, @dayTokens, @weekStartedAt, @weekRequests, @weekTokens,
          @hourRequests,
          @updatedAt
        )
        ON CONFLICT(state_key) DO UPDATE SET
          provider_id = excluded.provider_id, model = excluded.model, key_id = excluded.key_id,
          avg_tps = excluded.avg_tps, avg_ttft_ms = excluded.avg_ttft_ms, avg_latency_ms = excluded.avg_latency_ms,
          tasks_done = excluded.tasks_done, tasks_failed = excluded.tasks_failed, worker_tokens = excluded.worker_tokens,
          consecutive_failures = excluded.consecutive_failures, breaker_open_until = excluded.breaker_open_until,
          dead_strikes = excluded.dead_strikes, banned_until = excluded.banned_until,
          badge = excluded.badge, badge_axes = excluded.badge_axes, badge_at = excluded.badge_at,
          last_health = excluded.last_health, last_detail = excluded.last_detail,
          last_used_at = excluded.last_used_at,
          window_started_at = excluded.window_started_at, window_tokens = excluded.window_tokens,
          window_best_tps = excluded.window_best_tps, throttled = excluded.throttled,
          throttled_tps = excluded.throttled_tps, quota_held_until = excluded.quota_held_until,
          learned_quota_tokens = excluded.learned_quota_tokens, quota_hits = excluded.quota_hits,
          probe_tokens = excluded.probe_tokens,
          window_requests = excluded.window_requests, held_until_by_dim = excluded.held_until_by_dim,
          day_started_at = excluded.day_started_at, day_requests = excluded.day_requests,
          day_tokens = excluded.day_tokens, week_started_at = excluded.week_started_at,
          week_requests = excluded.week_requests, week_tokens = excluded.week_tokens,
          hour_requests = excluded.hour_requests,
          updated_at = excluded.updated_at
      `),
      loadStates: db.prepare(`SELECT * FROM endpoint_state`),
      upsertProfile: db.prepare(`
        INSERT INTO quota_profile (profile_key, provider_id, model, limits, updated_at)
        VALUES (@profileKey, @providerId, @model, @limits, @updatedAt)
        ON CONFLICT(profile_key) DO UPDATE SET
          provider_id = excluded.provider_id, model = excluded.model,
          limits = excluded.limits, updated_at = excluded.updated_at
      `),
      loadProfiles: db.prepare(`SELECT * FROM quota_profile`),
      upsertBenchRun: db.prepare(`
        INSERT INTO bench_runs (run_id, status, started_at, paused_at, finished_at, progress, pairs, updated_at)
        VALUES (@runId, @status, @startedAt, @pausedAt, @finishedAt, @progress, @pairs, @updatedAt)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status, started_at = excluded.started_at,
          paused_at = excluded.paused_at, finished_at = excluded.finished_at,
          progress = excluded.progress, pairs = excluded.pairs,
          updated_at = excluded.updated_at
      `),
      loadBenchRuns: db.prepare(`SELECT * FROM bench_runs ORDER BY started_at DESC`),
      deleteBenchRun: db.prepare(`DELETE FROM bench_runs WHERE run_id = ?`),
      insertEvent: db.prepare(`
        INSERT INTO events (
          at, kind, pool_id, task_id, state_key, provider_id, model, key_id,
          ok, reason, cause, ttft_ms, gen_ms, latency_ms, tokens_in, tokens_out, detail, extra
        ) VALUES (
          @at, @kind, @poolId, @taskId, @stateKey, @providerId, @model, @keyId,
          @ok, @reason, @cause, @ttftMs, @genMs, @latencyMs, @tokensIn, @tokensOut, @detail, @extra
        )
      `),
      upsertHourly: db.prepare(rollupUpsertSql("rollup_hourly")),
      upsertDaily: db.prepare(rollupUpsertSql("rollup_daily")),
      firstEvent: db.prepare(`SELECT MIN(at) AS m FROM events`),
      firstDaily: db.prepare(`SELECT MIN(bucket) AS m FROM rollup_daily`),
      deleteOldEvents: db.prepare(`DELETE FROM events WHERE id IN (SELECT id FROM events WHERE at < ? ORDER BY id LIMIT ?)`),
    }
  }

  private s(name: string): Database.Statement {
    if (!this.stmts) this.conn()
    return this.stmts![name]
  }

  // -------------------------------------------------------------------------
  // Состояние ротатора
  // -------------------------------------------------------------------------

  /** Читает все строки endpoint_state (для восстановления при старте). */
  loadEndpointStates(): EndpointStateRow[] {
    try {
      this.conn() // гарантируем открытое соединение
      const raw = this.s("loadStates").all() as Array<Record<string, unknown>>
      return raw.map((r) => ({
        stateKey: r.state_key as string,
        providerId: r.provider_id as string,
        model: r.model as string,
        keyId: r.key_id as string,
        avgTps: r.avg_tps as number,
        avgTtftMs: r.avg_ttft_ms as number,
        avgLatencyMs: r.avg_latency_ms as number,
        tasksDone: r.tasks_done as number,
        tasksFailed: r.tasks_failed as number,
        workerTokens: r.worker_tokens as number,
        consecutiveFailures: r.consecutive_failures as number,
        breakerOpenUntil: r.breaker_open_until as number,
        deadStrikes: (r.dead_strikes as number) ?? 0,
        bannedUntil: (r.banned_until as number) ?? 0,
        // ТЗ бенча §4 (схема v10): бейдж пары переживает рестарт 1:1.
        badge: (r.badge as string) ?? null,
        badgeAxes: (r.badge_axes as string) ?? null,
        badgeAt: (r.badge_at as number) ?? 0,
        lastHealth: (r.last_health as string) ?? null,
        lastDetail: (r.last_detail as string) ?? null,
        lastUsedAt: (r.last_used_at as number) ?? null,
        windowStartedAt: (r.window_started_at as number) ?? 0,
        windowTokens: (r.window_tokens as number) ?? 0,
        windowBestTps: (r.window_best_tps as number) ?? 0,
        throttled: (r.throttled as number) ?? 0,
        throttledTps: (r.throttled_tps as number) ?? 0,
        quotaHeldUntil: (r.quota_held_until as number) ?? 0,
        learnedQuotaTokens: (r.learned_quota_tokens as number) ?? 0,
        quotaHits: (r.quota_hits as number) ?? 0,
        probeTokens: (r.probe_tokens as number) ?? 0,
        windowRequests: (r.window_requests as number) ?? 0,
        heldUntilByDim: (r.held_until_by_dim as string) ?? null,
        // Н3: суточная/недельная аналитика (схема v4).
        dayStartedAt: (r.day_started_at as number) ?? 0,
        dayRequests: (r.day_requests as number) ?? 0,
        dayTokens: (r.day_tokens as number) ?? 0,
        weekStartedAt: (r.week_started_at as number) ?? 0,
        weekRequests: (r.week_requests as number) ?? 0,
        weekTokens: (r.week_tokens as number) ?? 0,
        // v5: скользящий час запросов (rph) — переживает рестарт.
        hourRequests: (r.hour_requests as string) ?? null,
        updatedAt: r.updated_at as number,
      }))
    } catch (err) {
      this.logger.error(`delegate persistence: чтение endpoint_state упало: ${msg(err)}`)
      return []
    }
  }

  /** Читает все профили лимитов пар провайдер×модель (TZ-quota §4.3). */
  loadQuotaProfiles(): QuotaProfileRow[] {
    try {
      this.conn()
      const raw = this.s("loadProfiles").all() as Array<Record<string, unknown>>
      return raw.map((r) => ({
        profileKey: r.profile_key as string,
        providerId: r.provider_id as string,
        model: r.model as string,
        limits: r.limits as string,
        updatedAt: r.updated_at as number,
      }))
    } catch (err) {
      this.logger.error(`delegate persistence: чтение quota_profile упало: ${msg(err)}`)
      return []
    }
  }

  /** Батч-UPSERT изменённых профилей лимитов в одной транзакции. */
  saveQuotaProfiles(rows: QuotaProfileRow[]): void {
    if (rows.length === 0) return
    try {
      const db = this.conn()
      const stmt = this.s("upsertProfile")
      const tx = db.transaction((batch: QuotaProfileRow[]) => {
        for (const r of batch) stmt.run(r)
      })
      tx(rows)
    } catch (err) {
      this.logger.error(`delegate persistence: запись quota_profile упала: ${msg(err)}`)
    }
  }

  // -------------------------------------------------------------------------
  // Прогоны бенча (ТЗ бенча §3а, схема v10)
  // -------------------------------------------------------------------------

  /** Читает все прогоны бенча (свежие первыми) — для восстановления при старте. */
  loadBenchRuns(): BenchRunRow[] {
    try {
      this.conn()
      const raw = this.s("loadBenchRuns").all() as Array<Record<string, unknown>>
      return raw.map((r) => ({
        runId: r.run_id as string,
        status: r.status as string,
        startedAt: (r.started_at as number) ?? 0,
        pausedAt: (r.paused_at as number) ?? 0,
        finishedAt: (r.finished_at as number) ?? 0,
        progress: (r.progress as string) ?? "{}",
        pairs: (r.pairs as string) ?? "[]",
        updatedAt: r.updated_at as number,
      }))
    } catch (err) {
      this.logger.error(`delegate persistence: чтение bench_runs упало: ${msg(err)}`)
      return []
    }
  }

  /** UPSERT прогона бенча (инкрементальные обновления прогресса — та же строка). */
  saveBenchRun(row: BenchRunRow): void {
    try {
      this.conn()
      this.s("upsertBenchRun").run(row)
    } catch (err) {
      this.logger.error(`delegate persistence: запись bench_runs упала: ${msg(err)}`)
    }
  }

  /** Удаляет прогон бенча (чистка отменённых/устаревших). */
  deleteBenchRun(runId: string): void {
    try {
      this.conn()
      this.s("deleteBenchRun").run(runId)
    } catch (err) {
      this.logger.error(`delegate persistence: удаление bench_runs упало: ${msg(err)}`)
    }
  }

  /** Батч-UPSERT грязных строк состояния в одной транзакции (коалесинг флашера). */
  saveEndpointStates(rows: EndpointStateRow[]): void {
    if (rows.length === 0) return
    try {
      const db = this.conn()
      const stmt = this.s("upsertState")
      const tx = db.transaction((batch: EndpointStateRow[]) => {
        for (const r of batch) {
          // Многомерные квоты (схема v3): поля опциональны в типе строки, но
          // named-параметры UPSERT'а обязаны присутствовать — нормализуем
          // отсутствующие значения (undefined не биндится в better-sqlite3).
          stmt.run({
            ...r,
            windowRequests: r.windowRequests ?? 0,
            heldUntilByDim: r.heldUntilByDim ?? null,
            // Д78 (схема v9): бан мёртвого эндпоинта — поля опциональны в типе.
            deadStrikes: r.deadStrikes ?? 0,
            bannedUntil: r.bannedUntil ?? 0,
            // ТЗ бенча §4 (схема v10): бейдж пары — поля опциональны в типе.
            badge: r.badge ?? null,
            badgeAxes: r.badgeAxes ?? null,
            badgeAt: r.badgeAt ?? 0,
            // Н3 (схема v4): суточные/недельные окна тоже опциональны в типе.
            dayStartedAt: r.dayStartedAt ?? 0,
            dayRequests: r.dayRequests ?? 0,
            dayTokens: r.dayTokens ?? 0,
            weekStartedAt: r.weekStartedAt ?? 0,
            weekRequests: r.weekRequests ?? 0,
            weekTokens: r.weekTokens ?? 0,
            // v5: скользящий час (rph) — JSON или NULL.
            hourRequests: r.hourRequests ?? null,
          })
        }
      })
      tx(rows)
    } catch (err) {
      this.logger.error(`delegate persistence: запись endpoint_state упала: ${msg(err)}`)
    }
  }

  // -------------------------------------------------------------------------
  // События + роллапы (одна транзакция на событие)
  // -------------------------------------------------------------------------

  /**
   * Пишет сырое событие и, если событие даёт вклад в агрегаты, апсертит часовой
   * и дневной роллапы — всё в одной транзакции. Ошибка записи статистики
   * логируется, но НЕ пробрасывается (доставка ответа задачи важнее статистики).
   */
  recordEvent(ev: EventInput): void {
    try {
      const db = this.conn()
      const at = ev.at ?? Date.now()
      const delta = this.rollupDelta(ev)
      const insert = this.s("insertEvent")
      const upH = this.s("upsertHourly")
      const upD = this.s("upsertDaily")
      const tx = db.transaction(() => {
        insert.run({
          at,
          kind: ev.kind,
          poolId: ev.poolId ?? null,
          taskId: ev.taskId ?? null,
          stateKey: ev.stateKey ?? null,
          providerId: ev.providerId ?? null,
          model: ev.model ?? null,
          keyId: ev.keyId ?? null,
          ok: ev.ok === undefined || ev.ok === null ? null : ev.ok ? 1 : 0,
          reason: ev.reason ?? null,
          cause: ev.cause ?? null,
          ttftMs: numOrNull(ev.ttftMs),
          genMs: numOrNull(ev.genMs),
          latencyMs: numOrNull(ev.latencyMs),
          tokensIn: numOrNull(ev.tokensIn),
          tokensOut: numOrNull(ev.tokensOut),
          detail: ev.detail ?? null,
          extra: ev.extra ? JSON.stringify(ev.extra) : null,
        })
        if (delta) {
          upH.run(rollupParams(hourBucket(at), delta))
          upD.run(rollupParams(dayBucket(at), delta))
        }
      })
      tx()
    } catch (err) {
      this.logger.error(`delegate persistence: запись события «${ev.kind}» упала: ${msg(err)}`)
    }
  }

  /** Вклад события в роллапы по его виду (null — вклада нет, напр. probe). */
  private rollupDelta(ev: EventInput): RollupDelta | null {
    if (!ev.stateKey || !ev.providerId || !ev.model) return null
    const base: RollupDelta = {
      stateKey: ev.stateKey,
      poolId: ev.poolId ?? "",
      providerId: ev.providerId,
      model: ev.model,
      tasksOk: 0,
      tasksFail: 0,
      tokensIn: 0,
      tokensOut: 0,
      genMsSum: 0,
      ttftSum: 0,
      ttftN: 0,
      ttft: null,
      switches: 0,
      modelSwitches: 0,
      rateLimits: 0,
      breakerOpens: 0,
    }
    switch (ev.kind) {
      case "task": {
        const ok = ev.ok === true
        base.tasksOk = ok ? 1 : 0
        base.tasksFail = ok ? 0 : 1
        base.tokensIn = numOr0(ev.tokensIn)
        base.tokensOut = numOr0(ev.tokensOut)
        base.genMsSum = numOr0(ev.genMs)
        if (ok && numOr0(ev.ttftMs) > 0) {
          base.ttft = numOr0(ev.ttftMs)
          base.ttftSum = base.ttft
          base.ttftN = 1
        }
        return base
      }
      case "switch": {
        base.switches = 1
        base.modelSwitches = ev.reason === "model-switch" ? 1 : 0
        base.rateLimits = ev.reason === "rate-limit" || ev.cause === "rate-limit" ? 1 : 0
        return base
      }
      case "breaker": {
        base.breakerOpens = ev.detail === "open" ? 1 : 0
        // Учитываем только открытие; close/half-open-fail в роллап не идут.
        if (base.breakerOpens === 0) return null
        return base
      }
      default:
        return null // probe — только сырое событие
    }
  }

  // -------------------------------------------------------------------------
  // Чтение для UI/API
  // -------------------------------------------------------------------------

  /** Журнал свитчей из БД: events kind='switch', новые сверху, с пагинацией. */
  querySwitches(opts: { from?: number; to?: number; limit?: number; offset?: number } = {}): SwitchRow[] {
    try {
      const db = this.conn()
      const from = opts.from ?? 0
      const to = opts.to ?? Number.MAX_SAFE_INTEGER
      const limit = clampInt(opts.limit ?? 100, 1, 1000)
      const offset = Math.max(0, Math.floor(opts.offset ?? 0))
      const rows = db
        .prepare(
          `SELECT at, task_id, pool_id, reason, cause, detail, extra
           FROM events WHERE kind='switch' AND at >= ? AND at <= ?
           ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .all(from, to, limit, offset) as Array<Record<string, unknown>>
      return rows.map((r) => {
        let extra: { from?: SwitchRow["from"]; to?: SwitchRow["to"] } = {}
        try {
          extra = r.extra ? JSON.parse(r.extra as string) : {}
        } catch {
          extra = {}
        }
        return {
          at: r.at as number,
          taskId: (r.task_id as string) ?? null,
          poolId: (r.pool_id as string) ?? null,
          reason: r.reason as string,
          cause: (r.cause as string) ?? null,
          detail: (r.detail as string) ?? null,
          from: extra.from ?? null,
          to: extra.to ?? null,
        }
      })
    } catch (err) {
      this.logger.error(`delegate persistence: чтение свитчей упало: ${msg(err)}`)
      return []
    }
  }

  /**
   * Временной ряд замеров скорости пары провайдер×модель для графика в UI.
   * Берёт сырые события probe и task (у обоих есть gen_ms/tokens_out), считает
   * мгновенный TPS = tokens_out*1000/gen_ms. Успех без данных о скорости или
   * провал дают tps=null (рисуются как разрыв/маркер). Старые probe-события без
   * tokens_out тоже дают null — новые пишутся уже с ним. По возрастанию времени.
   */
  querySpeedTimeline(
    providerId: string,
    model: string,
    opts: { from?: number; to?: number; limit?: number } = {},
  ): SpeedSampleRow[] {
    try {
      const db = this.conn()
      const from = opts.from ?? 0
      const to = opts.to ?? Number.MAX_SAFE_INTEGER
      const limit = clampInt(opts.limit ?? 500, 1, 20000)
      const rows = db
        .prepare(
          `SELECT at, key_id, kind, ok, gen_ms, tokens_out
           FROM events
           WHERE kind IN ('probe','task') AND provider_id = ? AND model = ? AND at >= ? AND at <= ?
           ORDER BY at ASC, id ASC LIMIT ?`,
        )
        .all(providerId, model, from, to, limit) as Array<Record<string, unknown>>
      return rows.map((r) => {
        const genMs = (r.gen_ms as number) ?? 0
        const out = (r.tokens_out as number) ?? 0
        const ok = (r.ok as number) === 1
        const tps = ok && genMs > 0 && out > 0 ? Math.round((out / genMs) * 1000 * 10) / 10 : null
        return {
          at: r.at as number,
          keyId: (r.key_id as string) ?? "",
          kind: r.kind as "probe" | "task",
          ok,
          tps,
        }
      })
    } catch (err) {
      this.logger.error(`delegate persistence: чтение ряда скорости упало: ${msg(err)}`)
      return []
    }
  }

  /**
   * Сводка для бейджа скорости модели: тренд (скользящая медиана 5 последних
   * валидных замеров — та же оценка, что и линия тренда на графике) и время
   * самого свежего замера (для подписи «N мин назад»). Считается из того же
   * журнала событий, что и график, поэтому число в бейдже совпадает с «тренд
   * (медиана 5)» в окне графика за сутки.
   */
  modelSpeedBadge(providerId: string, model: string): { trendTps: number; lastSampleAt: number } {
    try {
      const db = this.conn()
      // Последние события probe/task по убыванию времени; из них берём 5 самых
      // свежих валидных TPS для медианы и самый свежий at — для «N мин назад».
      const rows = db
        .prepare(
          `SELECT at, ok, gen_ms, tokens_out
           FROM events
           WHERE kind IN ('probe','task') AND provider_id = ? AND model = ?
           ORDER BY at DESC, id DESC LIMIT 200`,
        )
        .all(providerId, model) as Array<Record<string, unknown>>
      if (rows.length === 0) return { trendTps: 0, lastSampleAt: 0 }
      const lastSampleAt = rows[0].at as number
      const validDesc: number[] = []
      for (const r of rows) {
        const genMs = (r.gen_ms as number) ?? 0
        const out = (r.tokens_out as number) ?? 0
        const ok = (r.ok as number) === 1
        // Округляем каждую точку до 0.1 ток/с — ровно как график, чтобы медиана
        // здесь и «тренд (медиана 5)» в окне графика давали одно и то же число.
        if (ok && genMs > 0 && out > 0) validDesc.push(Math.round((out / genMs) * 1000 * 10) / 10)
        if (validDesc.length >= 5) break
      }
      if (validDesc.length === 0) return { trendTps: 0, lastSampleAt }
      const win = [...validDesc].sort((a, b) => a - b)
      const mid = Math.floor(win.length / 2)
      const median = win.length % 2 === 1 ? win[mid] : (win[mid - 1] + win[mid]) / 2
      return { trendTps: Math.round(median * 10) / 10, lastSampleAt }
    } catch (err) {
      this.logger.error(`delegate persistence: сводка скорости модели упала: ${msg(err)}`)
      return { trendTps: 0, lastSampleAt: 0 }
    }
  }

  /** Кол-во свитчей в периоде (для пагинации). */
  countSwitches(opts: { from?: number; to?: number } = {}): number {
    try {
      const db = this.conn()
      const from = opts.from ?? 0
      const to = opts.to ?? Number.MAX_SAFE_INTEGER
      const r = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE kind='switch' AND at >= ? AND at <= ?`).get(from, to) as {
        c: number
      }
      return r.c
    } catch {
      return 0
    }
  }

  /** Исторический ряд агрегатов за период из часового/дневного роллапа. */
  queryHistory(opts: {
    from: number
    to: number
    granularity: Granularity
    poolId?: string | null
    stateKey?: string | null
  }): HistoryRow[] {
    try {
      const db = this.conn()
      const table = opts.granularity === "day" ? "rollup_daily" : "rollup_hourly"
      const where: string[] = ["bucket >= ?", "bucket <= ?"]
      const params: unknown[] = [opts.from, opts.to]
      if (opts.poolId != null) {
        where.push("pool_id = ?")
        params.push(opts.poolId)
      }
      if (opts.stateKey != null) {
        where.push("state_key = ?")
        params.push(opts.stateKey)
      }
      const rows = db
        .prepare(`SELECT * FROM ${table} WHERE ${where.join(" AND ")} ORDER BY bucket ASC`)
        .all(...params) as Array<Record<string, unknown>>
      return rows.map((r) => {
        const genMsSum = r.gen_ms_sum as number
        const tokensOut = r.tokens_out as number
        const ttftN = r.ttft_n as number
        const ttftSum = r.ttft_ms_sum as number
        return {
          bucket: r.bucket as number,
          stateKey: r.state_key as string,
          poolId: ((r.pool_id as string) || null) as string | null,
          providerId: r.provider_id as string,
          model: r.model as string,
          tasksOk: r.tasks_ok as number,
          tasksFail: r.tasks_fail as number,
          tokensIn: r.tokens_in as number,
          tokensOut,
          genMsSum,
          ttftMsSum: ttftSum,
          ttftN,
          avgTps: genMsSum > 0 ? Math.round(((tokensOut * 1000) / genMsSum) * 10) / 10 : 0,
          avgTtftMs: ttftN > 0 ? Math.round(ttftSum / ttftN) : 0,
          ttftMsMin: (r.ttft_ms_min as number) ?? null,
          ttftMsMax: (r.ttft_ms_max as number) ?? null,
          switches: r.switches as number,
          modelSwitches: r.model_switches as number,
          rateLimits: r.rate_limits as number,
          breakerOpens: r.breaker_opens as number,
        }
      })
    } catch (err) {
      this.logger.error(`delegate persistence: чтение истории упало: ${msg(err)}`)
      return []
    }
  }

  /** Горизонт накопленной истории: самое раннее известное событие/бакет. */
  firstDataAt(): number | null {
    try {
      this.conn()
      const ev = (this.s("firstEvent").get() as { m: number | null })?.m ?? null
      const daily = (this.s("firstDaily").get() as { m: number | null })?.m ?? null
      const candidates = [ev, daily].filter((v): v is number => typeof v === "number")
      return candidates.length ? Math.min(...candidates) : null
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------------
  // Обслуживание (janitor / backup)
  // -------------------------------------------------------------------------

  /**
   * Один проход janitor'а: чистка сырых событий старше ретеншна (батчами),
   * удаление мёртвых строк состояния, чекпоинт WAL, инкрементальный вакуум,
   * раз в сутки PRAGMA optimize. Идемпотентен. `activeStateKeys` — эндпоинты,
   * присутствующие в текущей конфигурации (их строки не удаляем).
   */
  runJanitor(activeStateKeys: Set<string>, now = Date.now()): void {
    try {
      const db = this.conn()
      // 1) Сырые события старше 30 дней — батчами по 10 000.
      const cutoff = now - EVENTS_RETENTION_MS
      const delOld = this.s("deleteOldEvents")
      for (;;) {
        const info = delOld.run(cutoff, 10_000)
        if (info.changes < 10_000) break
      }
      // 2) Мёртвые строки состояния: не обновлялись 90 дней И нет в конфиге.
      const staleCutoff = now - ENDPOINT_STALE_MS
      const stale = db.prepare(`SELECT state_key FROM endpoint_state WHERE updated_at < ?`).all(staleCutoff) as Array<{
        state_key: string
      }>
      const drop = db.prepare(`DELETE FROM endpoint_state WHERE state_key = ?`)
      const dropTx = db.transaction((keys: string[]) => {
        for (const k of keys) drop.run(k)
      })
      dropTx(stale.filter((r) => !activeStateKeys.has(r.state_key)).map((r) => r.state_key))
      // 3) Чекпоинт WAL (усечение).
      db.pragma("wal_checkpoint(TRUNCATE)")
      // 4) Инкрементальный вакуум (без блокирующего VACUUM).
      db.pragma("incremental_vacuum(1000)")
      // 5) Раз в сутки — PRAGMA optimize.
      if (now - this.lastOptimizeAt > DAY_MS) {
        db.pragma("optimize")
        this.lastOptimizeAt = now
      }
    } catch (err) {
      this.logger.error(`delegate persistence: janitor упал: ${msg(err)}`)
    }
  }

  /**
   * Суточный онлайн-бэкап штатным API better-sqlite3 (без остановки записи).
   * Хранит последние BACKUP_KEEP копий. Не чаще раза в сутки. Fire-and-forget.
   */
  backupDaily(now = Date.now()): void {
    const day = dayBucket(now)
    if (day === this.lastBackupDay) return
    this.lastBackupDay = day
    try {
      const db = this.conn()
      const dir = path.join(path.dirname(this.dbPath!), "backup")
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, "")
      const dest = path.join(dir, `delegate-state-${stamp}.db`)
      void db
        .backup(dest)
        .then(() => this.pruneBackups(dir))
        .catch((err) => this.logger.warn(`delegate persistence: бэкап не удался: ${msg(err)}`))
    } catch (err) {
      this.logger.warn(`delegate persistence: подготовка бэкапа не удалась: ${msg(err)}`)
    }
  }

  private pruneBackups(dir: string): void {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith("delegate-state-") && f.endsWith(".db"))
        .sort()
      for (const f of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
        fs.rmSync(path.join(dir, f), { force: true })
      }
    } catch {
      // best-effort
    }
  }

  // -------------------------------------------------------------------------
  // Экспорт / импорт снапшота БД (перенос статистики между развёртываниями)
  // -------------------------------------------------------------------------

  /**
   * Консистентный снапшот БД для скачивания: сначала флаш грязных строк всех
   * сервисов (те же флашеры, что перед close), затем онлайн-бэкап штатным API
   * better-sqlite3 во временный файл (WAL вливается в копию, запись не
   * останавливается). Возвращает содержимое файла.
   */
  async exportSnapshot(): Promise<Buffer> {
    for (const fn of this.preCloseFlushers) {
      try {
        fn()
      } catch {
        // best-effort: неудача одного флашера не должна срывать экспорт
      }
    }
    const db = this.conn()
    const tmp = path.join(path.dirname(this.dbPath!), `.export-${process.pid}-${Date.now()}.db`)
    try {
      await db.backup(tmp)
      return fs.readFileSync(tmp)
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }

  async exportSnapshotTo(file: string): Promise<void> {
    for (const flush of this.preCloseFlushers) flush()
    await this.conn().backup(file)
  }

  /**
   * Импорт снапшота БД: валидация (заголовок SQLite, обязательные таблицы,
   * schema_version не новее известной коду), затем атомарная подмена файла.
   * Текущая БД сохраняется рядом как `.pre-import-<ts>` (откат руками).
   * Соединение закрывается; следующий вызов откроет новый файл и при
   * необходимости домигрирует его. После импорта вызывающий обязан
   * перечитать состояние в память (DelegateService.reloadStateFromDb).
   */
  importSnapshot(data: Buffer): void {
    if (data.length < 512 || !data.subarray(0, 16).equals(Buffer.from("SQLite format 3\0", "latin1"))) {
      throw new Error("файл не является базой SQLite")
    }
    const file = this.resolvePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.import-tmp`
    fs.writeFileSync(tmp, data)
    // Валидация на копии, не трогая рабочую БД.
    let check: Database.Database | null = null
    try {
      check = new Database(tmp, { readonly: true, fileMustExist: true })
      const tables = new Set(
        (check.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>).map((r) => r.name),
      )
      for (const t of ["endpoint_state", "events", "rollup_hourly", "rollup_daily", "meta"]) {
        if (!tables.has(t)) throw new Error(`в файле нет обязательной таблицы «${t}» — это не БД делегирования`)
      }
      const row = check.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string } | undefined
      const version = row ? Number.parseInt(row.value, 10) || 0 : 0
      if (version > SCHEMA_VERSION) {
        throw new Error(`schema_version ${version} новее поддерживаемой (${SCHEMA_VERSION}) — обновите хаб`)
      }
      check.close()
      check = null
    } catch (err) {
      try {
        check?.close()
      } catch {
        // best-effort
      }
      fs.rmSync(tmp, { force: true })
      throw err instanceof Error ? err : new Error(String(err))
    }
    // Подмена: закрываем соединение (флаш + чекпоинт текущей БД), убираем
    // прежний файл в сторону, ставим импортированный на его место.
    this.close()
    const ts = new Date().toISOString().replace(/[:.]/g, "-")
    try {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.pre-import-${ts}`)
    } catch {
      fs.rmSync(file, { force: true })
    }
    for (const suffix of ["-wal", "-shm"]) {
      fs.rmSync(`${file}${suffix}`, { force: true })
    }
    fs.renameSync(tmp, file)
    this.logger.info(`delegate persistence: импортирован снапшот БД (${data.length} байт), прежняя БД сохранена как .pre-import-${ts}`)
  }

  /**
   * Регистрирует флашер, который будет вызван перед закрытием БД (§3.1:
   * принудительный флаш грязных строк по SIGINT/SIGTERM/beforeExit).
   * Возвращает функцию отписки.
   */
  registerPreCloseFlush(fn: () => void): () => void {
    this.preCloseFlushers.add(fn)
    return () => this.preCloseFlushers.delete(fn)
  }

  /** Закрывает соединение (для процессных сигналов). Best-effort. */
  close(): void {
    // §3.1: перед закрытием даём сервисам сбросить накопленные грязные строки
    // (флашер может лениво открыть соединение, поэтому вызываем до проверки db).
    // Каждый флашер изолирован (best-effort).
    for (const fn of this.preCloseFlushers) {
      try {
        fn()
      } catch {
        // best-effort: ошибка одного флашера не должна мешать остальным и закрытию
      }
    }
    if (!this.db) return
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)")
      this.db.close()
    } catch {
      // best-effort
    }
    this.db = null
    this.dbPath = null
    this.stmts = null
  }
}

/** SQL UPSERT роллапа (одинаков для часового/дневного). */
function rollupUpsertSql(table: string): string {
  return `
    INSERT INTO ${table} (
      bucket, state_key, pool_id, provider_id, model,
      tasks_ok, tasks_fail, tokens_in, tokens_out, gen_ms_sum,
      ttft_ms_sum, ttft_n, ttft_ms_min, ttft_ms_max,
      switches, model_switches, rate_limits, breaker_opens
    ) VALUES (
      @bucket, @stateKey, @poolId, @providerId, @model,
      @tasksOk, @tasksFail, @tokensIn, @tokensOut, @genMsSum,
      @ttftSum, @ttftN, @ttft, @ttft,
      @switches, @modelSwitches, @rateLimits, @breakerOpens
    )
    ON CONFLICT(bucket, state_key, pool_id) DO UPDATE SET
      tasks_ok       = tasks_ok + excluded.tasks_ok,
      tasks_fail     = tasks_fail + excluded.tasks_fail,
      tokens_in      = tokens_in + excluded.tokens_in,
      tokens_out     = tokens_out + excluded.tokens_out,
      gen_ms_sum     = gen_ms_sum + excluded.gen_ms_sum,
      ttft_ms_sum    = ttft_ms_sum + excluded.ttft_ms_sum,
      ttft_n         = ttft_n + excluded.ttft_n,
      ttft_ms_min    = CASE
                         WHEN excluded.ttft_ms_min IS NULL THEN ttft_ms_min
                         WHEN ttft_ms_min IS NULL THEN excluded.ttft_ms_min
                         ELSE MIN(ttft_ms_min, excluded.ttft_ms_min) END,
      ttft_ms_max    = CASE
                         WHEN excluded.ttft_ms_max IS NULL THEN ttft_ms_max
                         WHEN ttft_ms_max IS NULL THEN excluded.ttft_ms_max
                         ELSE MAX(ttft_ms_max, excluded.ttft_ms_max) END,
      switches       = switches + excluded.switches,
      model_switches = model_switches + excluded.model_switches,
      rate_limits    = rate_limits + excluded.rate_limits,
      breaker_opens  = breaker_opens + excluded.breaker_opens
  `
}

/** Параметры UPSERT роллапа из дельты для конкретного бакета. */
function rollupParams(bucket: number, d: RollupDelta): Record<string, unknown> {
  return {
    bucket,
    stateKey: d.stateKey,
    poolId: d.poolId,
    providerId: d.providerId,
    model: d.model,
    tasksOk: d.tasksOk,
    tasksFail: d.tasksFail,
    tokensIn: d.tokensIn,
    tokensOut: d.tokensOut,
    genMsSum: d.genMsSum,
    ttftSum: d.ttftSum,
    ttftN: d.ttftN,
    ttft: d.ttft,
    switches: d.switches,
    modelSwitches: d.modelSwitches,
    rateLimits: d.rateLimits,
    breakerOpens: d.breakerOpens,
  }
}

function numOrNull(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null
}
function numOr0(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0
}
function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.floor(v)))
}
function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** globalThis singleton — переживает HMR и разделяется между route handlers. */
const globalStore = globalThis as typeof globalThis & { __delegatePersistence?: DelegatePersistence; __delegatePersistenceSignals?: boolean }

export function getDelegatePersistence(): DelegatePersistence {
  if (!globalStore.__delegatePersistence) {
    globalStore.__delegatePersistence = new DelegatePersistence()
  }
  // Закрытие соединения по процессным сигналам (best-effort), регистрируем один раз.
  if (!globalStore.__delegatePersistenceSignals) {
    globalStore.__delegatePersistenceSignals = true
    const closer = () => globalStore.__delegatePersistence?.close()
    process.once("SIGINT", closer)
    process.once("SIGTERM", closer)
    process.once("beforeExit", closer)
  }
  return globalStore.__delegatePersistence
}
