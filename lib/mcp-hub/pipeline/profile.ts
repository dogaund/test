/**
 * ARCH7 §2.1–2.2 (этап 7.2): профиль потребителя конвейера вызова инструмента.
 *
 * Водитель хода (чат, воркер, внешний клиент /api/mcp) передаёт в конвейер
 * не строку `caller`, а профиль. Это ЕДИНСТВЕННОЕ место, где признак
 * вызывающего из контекста вызова превращается в поведение: стадии
 * конвейера читают только поля профиля. Различия между потребителями
 * допустимы только там, где их задаёт профиль (контрактные тесты на три
 * профиля — tests/contracts/tool-call-pipeline.test.ts).
 *
 * Определение потребителя сохраняет прежнюю семантику хаба (c14, дефект 1):
 * чат — контекст с chatId и caller не worker/mcp (легаси-контексты с chatId
 * без caller — тоже чат); воркер — caller "worker"; остальное — внешний клиент.
 */
import type { BrowserPanelCallContext } from "../agent/browser-panel-context"
import type { PermissionRules } from "./permissions"
import type { ProjectHooks } from "./hooks"
import type { ExternalAccessProfile } from "../types"

export type ConsumerKind = "chat" | "worker" | "external"

export interface ConsumerProfile {
  readonly kind: ConsumerKind
  /** Один архив и один инструмент дочитки для всех потребителей (ARCH7 §2.2). */
  readonly archive: "recall"
  /**
   * Кто режет результат по размеру: `consumer` — сессия чата/воркера (капы
   * поступления политики + art_/recall), `hub` — хаб (схлопывание списков и
   * общий кап с указателем recall).
   */
  readonly caps: "consumer" | "hub"
  /**
   * Кто подтверждает опасное действие (правило ask): человек в чате, политика
   * (`dontAsk`) у воркера; у внешнего клиента — по профилю токена (§2.3):
   * `client` — клиент сам (trusted, прежние вызовы без водителя), `elicit` —
   * хаб спрашивает (guarded: MRTR или очередь одобрения в UI с таймаутом).
   */
  readonly confirm: "human" | "policy" | "client" | "elicit"
  /** TTL-кэш идемпотентных инструментов: только безопасные внешние чтения (чат) или все идемпотентные. */
  readonly ttlCache: "safe-only" | "idempotent"
  /**
   * Безпотерьная чистка результата (ANSI/minify/шум консоли/since/dedup):
   * `consumer` — в сессии при поступлении (ToolResultIngestor), `hub` — в стадии ingest хаба.
   */
  readonly cleanup: "consumer" | "hub"
  /** Неявный since-фильтр лог-инструментов по времени прошлого вызова. */
  readonly autoSince: boolean
  /** Схемы search_tools: полные (модель чата видит вложенные поля) или компактные. */
  readonly schemas: "full" | "compact"
  /**
   * Архив, на который ссылаются подвалы дайджестов. Инструмент один — recall
   * (ARCH7 §2.2, 7.6); читает он архив сессии (чат, воркер: art_ + история) или
   * хранилище результатов хаба (внешний клиент).
   */
  readonly recallArchive: "session" | "hub"
  /** Дефолтные аргументы (jpeg@60 и т.п.) при включённой панели Playwright: чат их не получает (интерактивный просмотр). */
  readonly panelDefaults: "skip" | "apply"
  /** Суффикс изоляции наблюдений (dedup/скриншоты) между чатами и задачами. */
  readonly observationScope: string
  /** Ключ изоляции since/TTL (задача воркера). */
  readonly dedupScope: string
  readonly chatId?: string
  readonly projectDir?: string
  readonly allowedServers?: string[]
  /** Правила проекта deny/ask/allow (ARCH7 §2.6); у внешнего клиента — правила выбранного проекта. */
  readonly permissions?: PermissionRules
  /** Хуки проекта PreToolUse/PostToolUse/PostToolBatch/SessionStart (ARCH7 §2.6, этап 7.6). */
  readonly hooks?: ProjectHooks
  /**
   * Экономия, зависящая от контекста потребителя (§2.3): маркер «результат не
   * изменился», diff наблюдений, неизменный/обрезанный скриншот, неявный since.
   * Чат и воркер — как до этапа (true); внешний клиент через водителя — по
   * токену (trusted — false); внешний вызов без водителя — как до этапа.
   */
  readonly contextEconomy: boolean
  /**
   * ARCH7 §3.4 п.1, §2.3 (этап 7.6b): дайджест снимков страниц в стадии ingest ХАБА
   * (оглавление ≤ 1,5K токенов, полный снимок — в хранилище хаба, recall {id, pattern}).
   * Только внешний клиент через водителя с токеном guarded/read-only и economy: true;
   * trusted и прежние вызовы без водителя — снимок целиком, как до этапа. Чат и
   * воркер делают дайджест сами при поступлении (ToolResultIngestor) — здесь false.
   */
  readonly snapshotDigest: boolean
  /** Профиль доступа токена внешнего клиента (только kind = external через водителя). */
  readonly externalAccess?: ExternalAccessProfile
  /** Ключ внешней сессии (журнал «Внешние сессии»). */
  readonly sessionKey?: string
}

function consumerKindOf(store: BrowserPanelCallContext | undefined): ConsumerKind {
  if (store?.caller !== "worker" && store?.caller !== "mcp" && !!store?.chatId) return "chat"
  return store?.caller === "worker" ? "worker" : "external"
}

/** Профиль из контекста вызова (AsyncLocalStorage browserPanelContext). */
export function consumerProfileOf(store: BrowserPanelCallContext | undefined): ConsumerProfile {
  const kind = consumerKindOf(store)
  const dedupScope = store?.dedupScope ? `#${store.dedupScope}` : ""
  const common = {
    archive: "recall" as const,
    dedupScope,
    ...(store?.chatId !== undefined ? { chatId: store.chatId } : {}),
    ...(store?.projectDir !== undefined ? { projectDir: store.projectDir } : {}),
    ...(store?.allowedServers !== undefined ? { allowedServers: store.allowedServers } : {}),
    ...(store?.permissions !== undefined ? { permissions: store.permissions } : {}),
    ...(store?.hooks !== undefined ? { hooks: store.hooks } : {}),
  }
  if (kind === "chat") {
    return Object.freeze({
      ...common, kind, caps: "consumer", confirm: "human", ttlCache: "safe-only", cleanup: "consumer", autoSince: false, contextEconomy: true, snapshotDigest: false,
      schemas: "full", recallArchive: "session", panelDefaults: "skip",
      observationScope: `#chat=${store?.chatId ?? ""}${store?.dedupScope ? `#worker=${store.dedupScope}` : ""}`,
    })
  }
  if (kind === "worker") {
    return Object.freeze({
      ...common, kind, caps: "consumer", confirm: "policy", ttlCache: "idempotent", cleanup: "hub", autoSince: true, contextEconomy: true, snapshotDigest: false,
      schemas: "compact", recallArchive: "session", panelDefaults: "apply",
      // ТЗ-c22 (B-04): воркер без явного dedupScope изолирован по chatId (если он есть).
      observationScope: !store?.dedupScope && store?.chatId ? `#worker-chat=${store.chatId}` : "",
    })
  }
  // ARCH7 §2.3 (этап 7.4): внешний клиент через ExternalMcpDriver — профиль токена.
  const external = store?.external
  if (external) {
    // S13 (ТЗ §2.3): экономия, зависящая от контекста клиента, выключена для trusted —
    // раньше autoSince/contextEconomy шли по economy без исключения trusted, в отличие
    // от snapshotDigest ниже, который уже проверял access !== "trusted".
    return Object.freeze({
      ...common, kind, caps: "hub", confirm: external.access === "guarded" ? "elicit" : "client", ttlCache: "idempotent", cleanup: "hub",
      autoSince: external.economy && external.access !== "trusted", contextEconomy: external.economy && external.access !== "trusted", externalAccess: external.access, sessionKey: external.sessionKey,
      snapshotDigest: external.economy && external.access !== "trusted",
      schemas: "compact", recallArchive: "hub", panelDefaults: "apply", observationScope: "",
    })
  }
  return Object.freeze({
    ...common, kind, caps: "hub", confirm: "client", ttlCache: "idempotent", cleanup: "hub", autoSince: true, contextEconomy: true, snapshotDigest: false,
    schemas: "compact", recallArchive: "hub", panelDefaults: "apply", observationScope: "",
  })
}
