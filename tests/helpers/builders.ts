/**
 * ARCH7 §5.2 (этап 7.0): типизированные стенды вместо приведений.
 *
 * Объект старого формата под `as never` компилируется даже без обязательного
 * поля — так прошла ошибка `bench:economy` в s2 (контекст видимости с
 * legacy-полями planMode/tokenEconomy вместо оси access). Стенд строится из
 * ПОЛНЫХ дефолтов типа и частичного переопределения: смена контракта ломает
 * компиляцию стенда в одном месте, а не молча проходит в каждом тесте.
 *
 * Слияние: обычные объекты (прототип Object/null) — рекурсивно; массивы,
 * Map/Set, экземпляры классов и функции — заменяются целиком. `undefined` в
 * переопределении означает «оставить дефолт».
 *
 * Модуль используется тестами и офлайн-бенчем (scripts/bench-c22-ab.mts).
 */
import { ContextBudget } from "@/lib/mcp-hub/agent/context-budget"
import type { ToolGuardState } from "@/lib/mcp-hub/agent/core/tool-guards"
import type { PrepareIterationParams } from "@/lib/mcp-hub/agent/core/iteration-context"
import { CONTEXT_TABLE } from "@/lib/mcp-hub/agent/core/policy/table"
import type { EndpointLease } from "@/lib/mcp-hub/agent/session-types"
import type { AgentChat, ToolCallRecord } from "@/lib/mcp-hub/agent/types"
import type { WorkerLLMClient } from "@/lib/mcp-hub/delegate/llm-client"
import type { LLMProvider } from "@/lib/mcp-hub/delegate/types"
import type { ChatMessage, ToolDef } from "@/lib/mcp-hub/protocol"
import { DEFAULT_CODE_INDEX_SETTINGS, type CodeIndexSettings } from "@/lib/mcp-hub/types"

export { testAccess, testPolicy, visibilityOf, type TestModeFlags } from "./turn-config"

type Primitive = string | number | bigint | boolean | symbol | null | undefined

/** Частичное переопределение: вложенные обычные объекты — тоже частичные. */
export type DeepPartial<T> = T extends Primitive | ((...args: never[]) => unknown) | ReadonlyArray<unknown> | ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
  ? T
  : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function merge(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) out[key] = merge(base[key], value)
  return out
}

/**
 * Полный объект типа T: дефолты + частичное переопределение. Дефолты
 * обязаны быть полными (это проверяет компилятор на месте объявления стенда).
 */
export function build<T>(defaults: T, overrides?: DeepPartial<T>): T {
  // contract-cast: результат слияния полных дефолтов T с DeepPartial<T> — снова T (слияние не меняет форму).
  return merge(defaults, overrides) as T
}

/* --- Провайдер и клиент -------------------------------------------------- */

/** Провайдер без сети: все обязательные поля LLMProvider. */
export function testProvider(overrides?: DeepPartial<LLMProvider>): LLMProvider {
  return build<LLMProvider>({
    id: "test-provider",
    label: "test-provider",
    protocol: "openai",
    baseUrl: "http://127.0.0.1:9",
    apiKeyEnv: "",
    model: "test-model",
    enabled: true,
    freeTokens: false,
    probes: { enabled: false, intervalMinutes: 0, preflightEnabled: false, preflightFreshnessMinutes: 0 },
    models: [{ id: "test-model", enabled: true }],
    keys: [],
    rotation: "failover",
    capabilities: { vision: "none", toolCalling: "native", maxContextTokens: 100_000, maxOutputTokens: 4_000 },
    limits: { requestTimeoutMs: 5_000, maxConcurrent: 1, rpm: 0, quotaWindow: "day", quotaResetHour: 0, quotaResetDay: 1, slowdownFactor: 1 },
    pricing: { inputPer1M: 0, outputPer1M: 0 },
  }, overrides)
}

/** Клиент без LLM: complete() бросает, probe() — мгновенный «замер». */
export function testWorkerClient(overrides: Partial<WorkerLLMClient> = {}): WorkerLLMClient {
  return {
    provider: testProvider(),
    async complete() { throw new Error("стенд: без LLM") },
    async probe() { return { ttftMs: 1, genMs: 1, outputTokens: 1 } },
    ...overrides,
  }
}

/** Аренда эндпоинта для TurnState. */
export function testLease(overrides: Partial<EndpointLease> = {}): EndpointLease {
  return {
    client: testWorkerClient(),
    providerId: "bench", model: "registry", keyId: "k",
    contextTokens: 100_000, maxOutputTokens: 4_000, requestTimeoutMs: 5_000,
    noteStart: () => {}, success: () => {}, failure: () => {},
    ...overrides,
  }
}

/* --- Чат, записи, состояние гардов -------------------------------------- */

/** Чат: обязательные поля AgentChat (необязательные остаются отсутствующими). */
export function testChat(overrides?: DeepPartial<AgentChat>): AgentChat {
  return build<AgentChat>({ id: "ac_test", projectId: "ap_test", title: "test", createdAt: 0, updatedAt: 0, messages: [] }, overrides)
}

/** Запись вызова инструмента хода. */
export function testRecord(overrides?: DeepPartial<ToolCallRecord>): ToolCallRecord {
  return build<ToolCallRecord>({ callId: "c1", name: "fs__read_text_file", args: "{}", result: "ok", isError: false, durationMs: 1 }, overrides)
}

/** Состояние гардов хода (Skeleton Guard, кредиты патчей, loop-guard). */
export function testToolGuardState(overrides: Partial<ToolGuardState> = {}): ToolGuardState {
  return {
    loopGuardStop: false,
    skeletonIntercepted: new Set<string>(),
    skeletonGuardCache: new Map(),
    routerOutlineCallsUsed: 0,
    patchReadCredits: new Map(),
    editedFiles: new Set<string>(),
    recallCounts: new Map(),
    destructiveEscalation: null,
    pendingPhaseCheckpoint: null,
    recoveryRefusals: 0,
    visionDelegations: 0,
    ...overrides,
  }
}

/** Настройки кодового индекса (все поля CodeIndexSettings). */
export function testCodeIndexSettings(overrides?: DeepPartial<CodeIndexSettings>): CodeIndexSettings {
  return build<CodeIndexSettings>({ ...DEFAULT_CODE_INDEX_SETTINGS }, overrides)
}

/* --- Параметры prepareIterationContext ---------------------------------- */

/** Обязательные «сценарные» поля итерации; остальное — нейтральные дефолты. */
export type IterationScenario = Pick<PrepareIterationParams, "chatId" | "turn" | "transcript" | "messages" | "settings" | "projectDir" | "buildState">

/**
 * Параметры одной итерации контекста (ТЗ ARCH7 §5.2, `mkParams`): экономная
 * подготовка — без изменений, клиент компакции — без LLM (фоновая сводка
 * удалена этапом 7.1).
 */
export function mkParams(scenario: IterationScenario, overrides: Partial<PrepareIterationParams> = {}): PrepareIterationParams {
  return {
    getTools: () => [] as ToolDef[],
    context: CONTEXT_TABLE.economy,
    budget: new ContextBudget({ maxContextTokens: 40_000, maxOutputTokens: 1_500, vision: "none", toolCalling: "native" }),
    lastRequestAt: undefined, cacheTtlSeconds: 300, isCacheCold: false,
    computeLiveStaleEcon: () => ({ freeRewrite: false, staleEcon: { kRem: 3, readMult: 0.1, writeMult: 1, pHit: 1 } }),
    hasPreparedRequest: false, iter: 0, signal: new AbortController().signal,
    logger: { info: () => {}, warn: () => {} }, emitNote: () => {},
    setCompactionState: () => {},
    prepareEconomy: async (frozen: ChatMessage[]) => ({ messages: frozen, changed: false, rawCount: frozen.length }),
    compactionClient: () => testWorkerClient(),
    archive: async () => {}, onProviderCompactionUsage: () => 0,
    onWorkingSet: () => {},
    ...scenario,
    ...overrides,
  }
}
