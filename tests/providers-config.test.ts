/**
 * §H.3.1 providers-config: валидация конфига, дубли, no-key, localhost,
 * hot-reload и — критично — сокрытие секретов в публичной проекции.
 */
import { describe, it, expect, afterEach } from "vitest"
import fs from "node:fs"
import { validateProvider, readProvidersConfig, buildProviderView } from "@/lib/mcp-hub/delegate/providers-config"
import {
  deriveRequestTimeoutMs,
  REQUEST_TIMEOUT_DEFAULT_MS,
  REQUEST_TIMEOUT_MIN_MS,
} from "@/lib/mcp-hub/delegate/types"
import { setupHarness, providerRaw, FakeLLMServer, type Harness, type ProviderOpts } from "./helpers/harness"

const cleanups: Array<() => void> = []
const servers: FakeLLMServer[] = []

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  for (const s of servers.splice(0)) await s.stop()
  delete process.env.CFG_TEST_KEY
})

function harness(seed: ProviderOpts[] = []): Harness {
  const h = setupHarness(seed)
  cleanups.push(h.cleanup)
  return h
}

async function server(): Promise<FakeLLMServer> {
  const s = new FakeLLMServer()
  await s.start()
  s.enqueue({ kind: "text", text: '{"summary":"ok","steps":[]}' })
  servers.push(s)
  return s
}

describe("validateProvider — отбраковка битых записей (§2)", () => {
  it("не-объект отбраковывается с warning", () => {
    const warns: string[] = []
    expect(validateProvider(42, (m) => warns.push(m))).toBeNull()
    expect(warns[0]).toMatch(/не является объектом/)
  })

  it("некорректный id (не slug) отбраковывается", () => {
    const warns: string[] = []
    const p = validateProvider(
      { id: "Bad Id!", protocol: "openai", baseUrl: "https://x.test", model: "m" },
      (m) => warns.push(m),
    )
    expect(p).toBeNull()
    expect(warns.join()).toMatch(/id/)
  })

  it("не-http baseUrl отбраковывается", () => {
    const warns: string[] = []
    expect(
      validateProvider({ id: "p", protocol: "openai", baseUrl: "ftp://x", model: "m" }, (m) => warns.push(m)),
    ).toBeNull()
    expect(warns.join()).toMatch(/baseUrl/)
  })

  it("запись без единой модели отбраковывается", () => {
    const warns: string[] = []
    expect(
      validateProvider({ id: "p", protocol: "openai", baseUrl: "https://x.test" }, (m) => warns.push(m)),
    ).toBeNull()
    expect(warns.join()).toMatch(/модель/)
  })

  it("валидная запись нормализуется (дефолты limits/pricing/vision)", () => {
    const p = validateProvider({ id: "p", protocol: "openai", baseUrl: "https://x.test/", model: "m" })
    expect(p).toBeTruthy()
    expect(p!.baseUrl).toBe("https://x.test") // хвостовой слэш срезан
    expect(p!.capabilities.vision).toBe("none")
    expect(p!.limits.requestTimeoutMs).toBeGreaterThan(0)
    expect(p!.useProxy).toBe(true)
    expect(validateProvider({ id: "direct", protocol: "openai", baseUrl: "https://x.test", model: "m", useProxy: false })!.useProxy).toBe(false)
  })
})

describe("readProvidersConfig — дубли и битый файл (§2)", () => {
  it("excludes retired browser accounts and their pool references without changing API-key providers or the source file", () => {
    const h = harness()
    const legacy = { id: "old-account", protocol: "anthropic", accountAuth: "zai-web", baseUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic", model: "GLM-5.3", keys: [{ id: "account", enabled: true, apiKeyEnv: "" }] }
    const api = { id: "zai", protocol: "openai", baseUrl: "https://api.z.ai/api/coding/paas/v4", model: "glm-5.3", apiKey: "ordinary-api-key" }
    const gpt = { id: "chatgpt-account", protocol: "openai", accountAuth: "chatgpt", baseUrl: "https://chatgpt.com/backend-api/codex", model: "gpt-6.1-sol" }
    const content = JSON.stringify({ providers: [legacy, api, gpt], pools: [{ id: "default", enabled: true, endpoints: [{ providerId: "old-account", model: "GLM-5.3", keyId: "account" }] }, { id: "router", enabled: true, endpoints: [{ providerId: "old-account", model: "GLM-5.3", keyId: "account" }] }] })
    fs.writeFileSync(h.configPath, content)
    const warnings: string[] = [], config = readProvidersConfig(message => warnings.push(message))
    expect(config.providers.map(item => item.id)).toEqual(["zai", "chatgpt-account"])
    expect(config.providers[0].keys[0].apiKey).toBe("ordinary-api-key")
    expect(config.providers[1].accountAuth).toBe("chatgpt")
    expect(config.pools.every(pool => pool.endpoints.every(endpoint => endpoint.providerId !== "old-account"))).toBe(true)
    expect(warnings.join(" ")).toContain("подключение Z.ai через браузер удалено")
    expect(warnings.join(" ")).not.toContain("ordinary-api-key")
    expect(fs.readFileSync(h.configPath, "utf8")).toBe(content)
  })
  it("does not downgrade a removed account to an unauthenticated generic provider", () => {
    expect(validateProvider({ id: "legacy", protocol: "anthropic", accountAuth: "zai-web", baseUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic", model: "GLM-5.3", apiKey: "old" })).toBeNull()
  })
  it("handles a configuration consisting entirely of removed browser connections", () => {
    const h = harness()
    fs.writeFileSync(h.configPath, JSON.stringify({ providers: [{ id: "old-account", protocol: "anthropic", accountAuth: "zai-web", baseUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic", model: "GLM-5.3" }] }))
    const config = readProvidersConfig()
    expect(config.providers).toEqual([])
    expect(config.pools.every(pool => pool.endpoints.length === 0)).toBe(true)
  })
  it("дубль id: вторая запись отбрасывается с warning", () => {
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [
          { id: "dup", protocol: "openai", baseUrl: "https://a.test", model: "m" },
          { id: "dup", protocol: "openai", baseUrl: "https://b.test", model: "m" },
        ],
      }),
      "utf8",
    )
    const warns: string[] = []
    const cfg = readProvidersConfig((m) => warns.push(m))
    expect(cfg.providers).toHaveLength(1)
    expect(cfg.providers[0].baseUrl).toBe("https://a.test") // первый выигрывает
    expect(warns.join()).toMatch(/дубль/)
  })

  it("отсутствующий файл → пустой реестр (zero-provider режим)", () => {
    const h = harness()
    fs.rmSync(h.configPath, { force: true })
    const cfg = readProvidersConfig()
    expect(cfg.providers).toHaveLength(0)
    expect(cfg.defaults.maxIterations).toBeGreaterThan(0)
  })
})

describe("инвариант конфига A.2.4 (I.1)", () => {
  it("requestTimeoutMs ≥ taskTimeoutMs → warning, запись остаётся валидной", () => {
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [providerRaw({ id: "slow", baseUrl: "https://slow.test", requestTimeoutMs: 400_000 })],
        defaults: { taskTimeoutMs: 300_000 },
      }),
      "utf8",
    )
    const warns: string[] = []
    const cfg = readProvidersConfig((m) => warns.push(m))
    // Провайдер не отбраковывается — только предупреждение.
    expect(cfg.providers).toHaveLength(1)
    expect(warns.join()).toMatch(/requestTimeoutMs.*taskTimeoutMs/)
  })

  it("requestTimeoutMs < taskTimeoutMs → без предупреждения", () => {
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [providerRaw({ id: "ok", baseUrl: "https://ok.test", requestTimeoutMs: 60_000 })],
        defaults: { taskTimeoutMs: 300_000 },
      }),
      "utf8",
    )
    const warns: string[] = []
    readProvidersConfig((m) => warns.push(m))
    expect(warns.join()).not.toMatch(/requestTimeoutMs/)
  })

  it("Д28: requestTimeoutMs на нижней границе → предупреждение", () => {
    // Раньше проверялась только верхняя граница, поэтому таймаут в 1 с проходил
    // валидацию молча и рвал КАЖДЫЙ живой запрос по `request-timeout`.
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [providerRaw({ id: "tiny", baseUrl: "https://tiny.test", requestTimeoutMs: 1_000 })],
        defaults: { taskTimeoutMs: 300_000 },
      }),
      "utf8",
    )
    const warns: string[] = []
    const cfg = readProvidersConfig((m) => warns.push(m))
    expect(cfg.providers).toHaveLength(1) // предупреждение, не отбраковка
    expect(warns.join()).toMatch(/нижней границе/)
  })

  it("Д28: per-model переопределение таймаута тоже проверяется", () => {
    // buildProviderView делает per-model override эффективным в рантайме, значит
    // и диагностировать его нужно наравне с провайдер-уровневым.
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [
          {
            ...providerRaw({ id: "pm", baseUrl: "https://pm.test", requestTimeoutMs: 60_000 }),
            models: [{ id: "m1", enabled: true, requestTimeoutMs: 1_000 }],
          },
        ],
        defaults: { taskTimeoutMs: 300_000 },
      }),
      "utf8",
    )
    const warns: string[] = []
    readProvidersConfig((m) => warns.push(m))
    expect(warns.join()).toMatch(/models\[m1\].*нижней границе/)
  })
})

describe("Д28: дефолт таймаута — общий для сервера и формы настроек", () => {
  it("канонический дефолт подставляется, а не минимум валидатора", () => {
    // Корень инцидента: форма держала свою копию дефолта и подставляла в неё
    // МИНИМУМ (1000 мс). Проверяем, что отсутствующий таймаут даёт именно
    // канонические 60 000 мс, а минимум остаётся только защитой от опечатки.
    expect(REQUEST_TIMEOUT_DEFAULT_MS).toBe(60_000)
    expect(REQUEST_TIMEOUT_MIN_MS).toBeLessThan(REQUEST_TIMEOUT_DEFAULT_MS)

    // Берём валидную заготовку и убираем ИМЕННО таймаут — тогда сработает
    // подстановка дефолта, а остальные обязательные поля останутся на месте.
    const raw = providerRaw({ id: "nodefault", baseUrl: "https://nd.test" })
    delete (raw.limits as Record<string, unknown>).requestTimeoutMs

    const warns: string[] = []
    const p = validateProvider(raw, (m) => warns.push(m))
    expect(p).not.toBeNull()
    expect(p!.limits.requestTimeoutMs).toBe(REQUEST_TIMEOUT_DEFAULT_MS)
  })
})

describe("Д29: вывод таймаута из выученной скорости", () => {
  const configuredMs = REQUEST_TIMEOUT_DEFAULT_MS

  it("без данных о скорости остаётся настроенное значение", () => {
    // Гадать на пустом месте опаснее, чем подождать по настройке: новый эндпоинт
    // и состояние после рестарта обязаны вести себя как раньше.
    expect(deriveRequestTimeoutMs({ configuredMs, tps: 0, maxOutputTokens: 4096 })).toBe(configuredMs)
    expect(deriveRequestTimeoutMs({ configuredMs, tps: -5, maxOutputTokens: 4096 })).toBe(configuredMs)
    expect(deriveRequestTimeoutMs({ configuredMs, tps: Number.NaN, maxOutputTokens: 4096 })).toBe(configuredMs)
    // Бюджет вывода неизвестен/бессмысленен — оценивать генерацию нечем.
    expect(deriveRequestTimeoutMs({ configuredMs, tps: 500, maxOutputTokens: 0 })).toBe(configuredMs)
  })

  it("быстрая модель ужимает таймаут, но не ниже пола", () => {
    // Замер живого Groq: allam ~1400 ток/с. 4096 токенов ≈ 2.9 с генерации,
    // с тройным запасом ≈ 8.8 с + 15 с на TTFT → заметно меньше 60 с.
    const fast = deriveRequestTimeoutMs({ configuredMs, tps: 1400, maxOutputTokens: 4096 })
    expect(fast).toBeLessThan(configuredMs)
    expect(fast).toBeGreaterThanOrEqual(20_000)

    // Даже у абсурдно быстрой модели таймаут не проваливается ниже пола: иначе
    // единичная сетевая задержка превращалась бы в ложный провал.
    expect(deriveRequestTimeoutMs({ configuredMs, tps: 100_000, maxOutputTokens: 16 })).toBe(
      20_000,
    )
  })

  it("настроенный таймаут — потолок: медленная модель его не растягивает", () => {
    // Ключевое свойство. Пользователь задал верхнюю границу ожидания, и
    // автоматика не имеет права её превышать, как бы медленно ни было измерено.
    const slow = deriveRequestTimeoutMs({ configuredMs, tps: 5, maxOutputTokens: 32_768 })
    expect(slow).toBe(configuredMs)
    // И при крошечном потолке результат тоже не выше него.
    expect(deriveRequestTimeoutMs({ configuredMs: 5_000, tps: 1000, maxOutputTokens: 4096 })).toBe(5_000)
  })

  it("больший бюджет вывода даёт не меньший таймаут (монотонность)", () => {
    const small = deriveRequestTimeoutMs({ configuredMs, tps: 250, maxOutputTokens: 512 })
    const mid = deriveRequestTimeoutMs({ configuredMs, tps: 250, maxOutputTokens: 2048 })
    const big = deriveRequestTimeoutMs({ configuredMs, tps: 250, maxOutputTokens: 8192 })
    expect(small).toBeLessThanOrEqual(mid)
    expect(mid).toBeLessThanOrEqual(big)
  })

  it("медленнее скорость — не меньше таймаут (монотонность по TPS)", () => {
    const atFast = deriveRequestTimeoutMs({ configuredMs, tps: 1200, maxOutputTokens: 8192 })
    const atSlow = deriveRequestTimeoutMs({ configuredMs, tps: 200, maxOutputTokens: 8192 })
    expect(atSlow).toBeGreaterThanOrEqual(atFast)
  })

  it("выведенный таймаут покрывает реально замеренное время ответа", () => {
    // Практическая проверка на живых числах: qwen отвечал 5944 мс при ~184 ток/с.
    // Выведенный таймаут обязан быть заведомо больше — иначе автоматика начнёт
    // рвать нормальные запросы, то есть воспроизведёт исходный дефект.
    const derived = deriveRequestTimeoutMs({ configuredMs, tps: 184, maxOutputTokens: 200 })
    expect(derived).toBeGreaterThan(5_944)
  })
})

describe("здоровье по ключам: no-key vs localhost (§2/§3.1)", () => {
  it("не-localhost провайдер без заданного env → health no-key", () => {
    const h = harness([
      {
        id: "remote",
        baseUrl: "https://remote.test",
        keys: [{ id: "k1", apiKeyEnv: "CFG_TEST_KEY" }],
      } as ProviderOpts,
    ])
    // CFG_TEST_KEY не задан в окружении.
    const pub = h.service.listProvidersPublic().find((p) => p.id === "remote")
    expect(pub?.keyPresent).toBe(false)
    expect(pub?.health).toBe("no-key")
  })

  it("localhost без ключа допустим (keyPresent=true, не no-key)", async () => {
    const live = await server() // baseUrl 127.0.0.1
    const h = harness([{ id: "local", baseUrl: live.baseUrl }])
    const pub = h.service.listProvidersPublic().find((p) => p.id === "local")
    expect(pub?.keyPresent).toBe(true)
    expect(pub?.health).not.toBe("no-key")
  })
})

describe("hot-reload notifyConfigChanged (§2)", () => {
  it("изменение файла реестра подхватывается после notifyConfigChanged", () => {
    const h = harness([{ id: "a", baseUrl: "https://a.test" } as ProviderOpts])
    expect(h.service.listProvidersPublic().map((p) => p.id)).toEqual(["a"])
    // Дописываем второго провайдера прямо в файл и уведомляем сервис.
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [
          providerRaw({ id: "a", baseUrl: "https://a.test" }),
          providerRaw({ id: "b", baseUrl: "https://b.test" }),
        ],
      }),
      "utf8",
    )
    h.service.notifyConfigChanged()
    expect(h.service.listProvidersPublic().map((p) => p.id).sort()).toEqual(["a", "b"])
  })
})

describe("проекция ключей в публичном представлении", () => {
  it("env-based ключ: значение env-переменной не утекает в проекцию", () => {
    process.env.CFG_TEST_KEY = "super-secret-value-123"
    const h = harness([
      {
        id: "secret",
        baseUrl: "https://remote.test",
        keys: [{ id: "k1", apiKeyEnv: "CFG_TEST_KEY" }],
      } as ProviderOpts,
    ])
    const pub = h.service.listProvidersPublic().find((p) => p.id === "secret")!
    const serialized = JSON.stringify(pub)
    // Значение самой env-переменной не резолвится в проекцию.
    expect(serialized).not.toContain("super-secret-value-123")
    // Отдаётся только имя env-переменной и флаг наличия.
    expect(serialized).toContain("CFG_TEST_KEY")
    expect(pub.keys[0].keyPresent).toBe(true)
    // Для env-ключа сырое значение apiKey отсутствует.
    expect(pub.keys[0].apiKey).toBeUndefined()
  })

  it("сырой ключ: apiKey отдаётся в проекции (для показа в UI по «глазику»)", () => {
    const h = harness([
      {
        id: "raw",
        baseUrl: "https://remote.test",
        keys: [{ id: "k1", apiKey: "sk-raw-operator-key-999" }],
      } as ProviderOpts,
    ])
    const pub = h.service.listProvidersPublic().find((p) => p.id === "raw")!
    // Сырой ключ, введённый оператором, доступен в проекции и помечен как заданный.
    expect(pub.keys[0].apiKey).toBe("sk-raw-operator-key-999")
    expect(pub.keys[0].keyPresent).toBe(true)
  })
})

describe("Д34: минутный лимит модели — единственный источник (declaredLimits)", () => {
  /** Читает нормализованную модель провайдера из конфига на диске. */
  function firstModel(models: unknown[]) {
    const h = harness()
    fs.writeFileSync(
      h.configPath,
      JSON.stringify({
        providers: [
          {
            // rpm провайдера отличен от нуля: иначе тест наследования сравнивал бы
            // ноль с нулём и прошёл бы даже при потерянном fallback.
            ...providerRaw({
              id: "one",
              baseUrl: "https://one.test",
              rpm: 7,
              keys: [{ id: "k1", apiKeyEnv: "CFG_TEST_KEY" }],
            }),
            models,
          },
        ],
        defaults: { taskTimeoutMs: 300_000 },
      }),
      "utf8",
    )
    const cfg = readProvidersConfig(() => {})
    const provider = cfg.providers.find((p) => p.id === "one")!
    return { provider, model: provider.models.find((m) => m.id === "m1")! }
  }

  it("легаси-поле model.rpm сворачивается в declaredLimits.rpm", () => {
    // Инцидент: один и тот же минутный лимит задавался двумя полями. `model.rpm`
    // читал троттлинг провайдера, `declaredLimits.rpm` — пейсер профиля, поэтому
    // правка одного молча не влияла на второй механизм. Конфиги, написанные до
    // объединения, обязаны продолжать работать без правки руками.
    const { model } = firstModel([{ id: "m1", enabled: true, rpm: 30 }])
    expect(model.declaredLimits?.rpm).toBe(30)
    // Легаси-поля в типе больше нет, поэтому обращаемся через unknown: проверяем
    // именно то, что после нормализации дубль не остался лежать в объекте.
    expect((model as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as Record<string, unknown>).rpm).toBeUndefined()
  })

  it("при конфликте declaredLimits главнее легаси-rpm", () => {
    // declaredLimits новее и описывает все размерности сразу, поэтому именно оно
    // остаётся победителем — иначе устаревшее поле молча возвращало старый лимит.
    const { model } = firstModel([{ id: "m1", enabled: true, rpm: 30, declaredLimits: { rpm: 15 } }])
    expect(model.declaredLimits?.rpm).toBe(15)
  })

  it("rpm: 0 не переносится: отсутствие записи и есть «лимит неизвестен»", () => {
    // В старой схеме 0 значил «без лимита». declaredLimits хранит только
    // положительные лимиты, поэтому 0 обязан исчезнуть, а не осесть нулём и
    // притвориться выученным лимитом «ноль запросов в минуту».
    const { model } = firstModel([{ id: "m1", enabled: true, rpm: 0 }])
    expect(model.declaredLimits?.rpm).toBeUndefined()
  })

  it("троттлинг и профиль читают одно число: declaredLimits → view.limits.rpm", () => {
    // Ровно тот дефект, что наблюдался на Groq: в профиле лимит был, а троттлинг
    // работал по провайдер-уровневому значению и выпускал запросы мимо лимита.
    const { provider, model } = firstModel([{ id: "m1", enabled: true, declaredLimits: { rpm: 12 } }])
    const view = buildProviderView(provider, model, provider.keys[0])
    expect(view.limits.rpm).toBe(12)
  })

  it("модель без объявленного лимита наследует значение провайдера", () => {
    // Провайдер-уровневый rpm остаётся значением ПО УМОЛЧАНИЮ, иначе модели без
    // объявленного лимита потеряли бы всякий клиентский троттл.
    const { provider, model } = firstModel([{ id: "m1", enabled: true }])
    const view = buildProviderView(provider, model, provider.keys[0])
    expect(view.limits.rpm).toBe(provider.limits.rpm)
  })
})
