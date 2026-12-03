/**
 * ARCH5 §4.3: единый харнесс AgentSessionService для unit/session-тестов.
 *
 * Зачем: 34 файла создавали `new AgentSessionService(...)` напрямую и не
 * освобождали его — интервальный планировщик продолжений (5 с) и фоновый
 * прогрев кодового индекса (SQLite-воркер на каждый startTurn) переживали
 * тест, давали гонки при teardown и падения вида `tz13-c16:374`.
 *
 * Контракт:
 *  - по умолчанию `schedulerAutoStart: false` и `warmupCodeIndex: false`
 *    (тесты планировщика/индекса включают их ЯВНО);
 *  - сервис, созданный внутри теста (или его beforeEach), освобождается
 *    `dispose()` по завершении этого теста; созданный на уровне файла
 *    (describe/beforeAll) — в afterAll файла;
 *  - `collectUntilDone` ждёт событие `done` по подписке, а не поллингом
 *    `vi.waitFor(isRunning)`; `deferred` — явный барьер вместо `setTimeout`.
 *
 * Импортировать СТАТИЧЕСКИ на верхнем уровне файла: afterAll регистрируется
 * на корневом наборе файла при сборе тестов. Файлам с динамическим импортом
 * сессии — trackSessionService из ./session-lifecycle.
 */
import { AgentSessionService, type AgentEvent, type AgentSessionOptions } from "@/lib/mcp-hub/agent/session"
import { TEST_SESSION_DEFAULTS, trackSessionService } from "./session-lifecycle"
import { collectEvents, mkLease } from "./session-fixtures"
import type { DelegateHost } from "@/lib/mcp-hub/delegate/host"
import type { WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { EndpointLease } from "@/lib/mcp-hub/agent/session"

export { TEST_SESSION_DEFAULTS, trackSessionService, deferred, flushMicrotasks, type Deferred } from "./session-lifecycle"

type SessionDeps = ConstructorParameters<typeof AgentSessionService>[0]

/** Создать сервис сессий с дефолтами харнеса и автоматическим dispose(). */
export function createTestSessionService(deps: SessionDeps, options: AgentSessionOptions = {}): AgentSessionService {
  return trackSessionService(new AgentSessionService(deps, { ...TEST_SESSION_DEFAULTS, ...options }))
}

/** События хода до `done` включительно (подписка, без поллинга). */
export const collectUntilDone = (svc: AgentSessionService, chatId: string, timeoutMs = 10_000): Promise<AgentEvent[]> => collectEvents(svc, chatId, timeoutMs)

export interface TestStandParts<C extends WorkerLLMClient, H extends DelegateHost> {
  client: C
  host: H
  listTools: SessionDeps["listTools"]
  /** Аренда, построенная ОДИН раз — acquire возвращает тот же объект. */
  lease?: (client: C) => EndpointLease
  /** Новая аренда на КАЖДЫЙ acquire (по умолчанию — общий mkLease). */
  leaseEach?: (client: C) => EndpointLease
  /** Прочие зависимости сервиса (poolDisabledMessage, withinBoundaries, hubMaxIterations, …). */
  deps?: Omit<Partial<SessionDeps>, "host" | "listTools" | "acquire">
  options?: AgentSessionOptions
}

export interface TestStand<C extends WorkerLLMClient, H extends DelegateHost> {
  svc: AgentSessionService
  client: C
  host: H
}

/**
 * ARCH5 §4.2: стенд «модель + хост + сервис» вместо копий mkService.
 * Семантика аренды задаётся явно: `lease` (одна на стенд) или `leaseEach`
 * (новая на каждый acquire) — как в заменённых копиях.
 */
export function createTestStand<C extends WorkerLLMClient, H extends DelegateHost>(parts: TestStandParts<C, H>): TestStand<C, H> {
  const once = parts.lease?.(parts.client)
  const each = parts.leaseEach ?? ((client: C) => mkLease(client))
  const svc = createTestSessionService({
    ...parts.deps,
    host: parts.host,
    listTools: parts.listTools,
    acquire: once ? () => once : () => each(parts.client),
  } as SessionDeps, parts.options)
  return { svc, client: parts.client, host: parts.host }
}
