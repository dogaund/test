/**
 * Д46: параметры модели (vision/контекст/макс. вывод) — из реестра models.dev,
 * ручные поля убраны из UI. Точная запись провайдера в реестре перекрывает
 * сохранённые в конфиге значения при каждой нормализации; модели вне реестра
 * сохраняют то, что записано в конфиге (для них знание приходит из онлайн-
 * фолбэка при обнаружении и живёт в конфиге).
 *
 * Урок Д46 (vision="yes"): здесь же закреплено, что enum vision после
 * нормализации всегда валиден ("none"|"weak"|"full") — незнакомое значение не
 * может молча стать "none" для vision-модели, потому что реестр перекрывает.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("../lib/mcp-hub/delegate/models-registry.json", async original => {
  const actual = await original<{ default: Record<string, unknown> }>()
  const { default: fixture } = await import("./fixtures/models-registry.json")
  return { default: { ...actual.default, ...fixture } }
})
import { validateProvider } from "../lib/mcp-hub/delegate/providers-config"
import { lookupModel } from "../lib/mcp-hub/delegate/models-registry"

function rawProvider(models: unknown[]): Record<string, unknown> {
  return {
    id: "nvidia",
    protocol: "openai",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: (models[0] as { id?: string })?.id ?? "m",
    apiKeyEnv: "NVIDIA_API_KEY",
    models,
  }
}

describe("Д46: реестр — источник истины для vision/контекста/вывода", () => {
  it("точная запись реестра перекрывает мусор из конфига", () => {
    // В конфиге сохранён устаревший контекст и vision:none — как было до правки.
    const p = validateProvider(
      rawProvider([
        { id: "meta/llama-3.2-90b-vision-instruct", contextTokens: 200_000, maxOutputTokens: 4096, vision: "none" },
      ]),
    )
    expect(p).not.toBeNull()
    const m = p!.models[0]
    const reg = lookupModel("nvidia", "meta/llama-3.2-90b-vision-instruct")
    expect(reg?.source).toBe("provider")
    // Реестр: ctx=128000, out=8192, vision=true — конфиг обязан подчиниться.
    expect(m.contextTokens).toBe(128_000)
    expect(m.maxOutputTokens).toBe(8_192)
    expect(m.vision).toBe("full")
  })

  it("не-vision модель из реестра получает vision:none даже если в конфиге full", () => {
    const p = validateProvider(rawProvider([{ id: "z-ai/glm-5.2", vision: "full" }]))
    const m = p!.models[0]
    expect(m.vision).toBe("none")
    expect(m.contextTokens).toBe(1_000_000)
  })

  it("модель вне реестра сохраняет значения конфига (знание из онлайн-фолбэка)", () => {
    const p = validateProvider(
      rawProvider([{ id: "totally/unknown-model-2029", contextTokens: 77_777, maxOutputTokens: 5_555, vision: "weak" }]),
    )
    const m = p!.models[0]
    expect(lookupModel("nvidia", "totally/unknown-model-2029")).toBeNull()
    expect(m.contextTokens).toBe(77_777)
    expect(m.maxOutputTokens).toBe(5_555)
    expect(m.vision).toBe("weak")
  })

  it("урок vision=yes: после нормализации enum всегда валиден", () => {
    const p = validateProvider(
      rawProvider([
        { id: "minimaxai/minimax-m3", vision: "yes" }, // мусор, каким я сам испортил конфиг
        { id: "totally/unknown-model-2029", vision: "yes" },
      ]),
    )
    const [known, unknown] = p!.models
    // Известная реестру vision-модель: мусор перекрыт правдой.
    expect(known.vision).toBe("full")
    // Неизвестная: мусор нормализован в "none" (normalizeVision), не в падение.
    expect(["none", "weak", "full"]).toContain(unknown.vision)
  })
})
