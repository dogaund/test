/**
 * Общий тестовый стенд подсистемы делегирования (§H.2).
 *
 * Поднимает изолированный DelegateService: свой временный
 * MCP_HUB_PROVIDERS_CONFIG (пустой реестр на старте) и MCP_HUB_CACHE_DIR
 * (task-store + class-stats пишут в temp), плюс FakeHost и одна/несколько
 * FakeLLMServer. Провайдеры добавляются через upsertProvider — baseUrl
 * указывает на 127.0.0.1 (локальный, ключ не требуется).
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DelegateService } from "@/lib/mcp-hub/delegate/service"
import { REQUEST_TIMEOUT_DEFAULT_MS } from "@/lib/mcp-hub/delegate/types"
import type { DelegateMetric } from "@/lib/mcp-hub/usage-stats"
import { FakeHost } from "./fake-host"
import { FakeLLMServer } from "./fake-llm-server"

export interface ProviderOpts {
  id: string
  baseUrl: string
  freeTokens?: boolean
  enabled?: boolean
  protocol?: "openai" | "anthropic"
  vision?: "none" | "weak" | "full"
  maxConcurrent?: number
  rpm?: number
  requestTimeoutMs?: number
  pricing?: { inputPer1M: number; outputPer1M: number }
  /** Потолок окна провайдера (capabilities.maxContextTokens); дефолт 32768. */
  maxContextTokens?: number
  /**
   * Бюджет вывода провайдера (capabilities.maxOutputTokens); дефолт 4096.
   * Нужен сценарию Д30: у живых моделей он бывает больше tpm (32768 против
   * 12000), и резерв «по максимуму» тогда блокировал фоновую пробу навсегда.
   */
  maxOutputTokens?: number
  outputFloor?: number
  /**
   * Модели пула; `contextTokens` нужен сценариям К2 (разные окна в одном пуле),
   * `declaredLimits` — сценариям Н8/Н9 (объявленные лимиты засевают профиль пары,
   * без них пейсер молчит, пока не выучит лимит из 429/заголовков).
   */
  models?: Array<
    | string
    | {
        id: string
        vision?: "none" | "weak" | "full"
        contextTokens?: number
        declaredLimits?: Partial<Record<"rpm" | "rph" | "rpd" | "rpw" | "tpm" | "tokens-day" | "tokens-week", number>>
      }
  >
  keys?: Array<{ id: string; apiKeyEnv?: string; apiKey?: string }>
  probes?: {
    enabled?: boolean
    intervalMinutes?: number
    preflightEnabled?: boolean
    preflightFreshnessMinutes?: number
  }
}

/** Собирает raw-объект провайдера для upsertProvider. */
export function providerRaw(opts: ProviderOpts): Record<string, unknown> {
  return {
    id: opts.id,
    label: opts.id,
    protocol: opts.protocol ?? "openai",
    baseUrl: opts.baseUrl,
    model: "fake-model",
    enabled: opts.enabled ?? true,
    freeTokens: opts.freeTokens ?? false,
    models: opts.models ?? ["fake-model"],
    keys: opts.keys,
    capabilities: {
      vision: opts.vision ?? "none",
      toolCalling: "native",
      maxContextTokens: opts.maxContextTokens ?? 32_768,
      maxOutputTokens: opts.maxOutputTokens ?? 4_096,
      ...(opts.outputFloor === undefined ? {} : {outputFloor:opts.outputFloor}),
    },
    limits: {
      requestTimeoutMs: opts.requestTimeoutMs ?? REQUEST_TIMEOUT_DEFAULT_MS,
      maxConcurrent: opts.maxConcurrent ?? 2,
      rpm: opts.rpm ?? 0,
    },
    pricing: opts.pricing ?? { inputPer1M: 0, outputPer1M: 0 },
    ...(opts.probes ? { probes: opts.probes } : {}),
  }
}

export interface Harness {
  service: DelegateService
  host: FakeHost
  /** Записанные вызовы usage.recordDelegate. */
  metrics: DelegateMetric[]
  /** Счётчик вызовов usage.recordLowMemoryRefusal (отказы гейта по ОЗУ). */
  refusals: { count: number }
  configPath: string
  cacheDir: string
  /** Пересоздаёт сервис на тех же config/cache (эмуляция рестарта хаба). */
  restart: () => DelegateService
  cleanup: () => void
}

/**
 * Создаёт изолированный стенд. `seed` — провайдеры, записываемые в конфиг ДО
 * конструирования сервиса (без авто-probe, для детерминированных сценариев).
 * Тесты авто-probe (§D.2.1) добавляют провайдеров через service.upsertProvider.
 */
export function setupHarness(seed: ProviderOpts[] = []): Harness {
  const prevConfig = process.env.MCP_HUB_PROVIDERS_CONFIG
  const prevCache = process.env.MCP_HUB_CACHE_DIR
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-harness-"))
  const configPath = path.join(root, "llm-providers.json")
  const cacheDir = path.join(root, "cache")
  process.env.MCP_HUB_PROVIDERS_CONFIG = configPath
  process.env.MCP_HUB_CACHE_DIR = cacheDir
  if (seed.length > 0) {
    fs.writeFileSync(configPath, JSON.stringify({ providers: seed.map(providerRaw), defaults: {} }, null, 2), "utf8")
  }

  const host = new FakeHost()
  const metrics: DelegateMetric[] = []
  const refusals = { count: 0 }
  const usage = {
    recordDelegate: (m: DelegateMetric) => void metrics.push(m),
    recordLowMemoryRefusal: () => void refusals.count++,
  }

  let service = new DelegateService(host, usage)

  return {
    service,
    host,
    metrics,
    refusals,
    configPath,
    cacheDir,
    restart() {
      service.dispose()
      service = new DelegateService(host, usage)
      // Обновляем ссылку в наружу отданном объекте.
      ;(this as Harness).service = service
      return service
    },
    cleanup() {
      try {
        service.dispose()
      } catch {
        // сервис мог быть уже освобождён
      }
      if (prevConfig === undefined) delete process.env.MCP_HUB_PROVIDERS_CONFIG
      else process.env.MCP_HUB_PROVIDERS_CONFIG = prevConfig
      if (prevCache === undefined) delete process.env.MCP_HUB_CACHE_DIR
      else process.env.MCP_HUB_CACHE_DIR = prevCache
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        // темп уберёт ОС
      }
    },
  }
}

export { FakeHost, FakeLLMServer }
