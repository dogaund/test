/**
 * Гейт починки превью v0: прокси песочницы добавляет cf-заголовки Cloudflare
 * к каждому запросу дашборда, и guard принимал превью за cloudflared-туннель
 * (403 на все управляющие API — дашборд вечно «Инициализация…»).
 *
 * Внутри песочницы (маркер V0_RUNTIME_URL) cf-заголовки НЕ считаются
 * туннелем; без маркера (машина владельца) поведение прежнее.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/mcp-hub/hub", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/mcp-hub/hub")>()), getHubManager: () => ({
  ensureInitialized: async () => {}, settings: () => ({ auth: { enabled: false, token: null } }),
}) }))

import { guardDashboardRequest } from "../lib/mcp-hub/api-guard"

const CF_HEADERS = { "cf-connecting-ip": "203.0.113.7", "cf-ray": "abc123" }

describe("api-guard: превью-песочница v0", () => {
  let savedRuntimeUrl: string | undefined

  beforeEach(() => {
    savedRuntimeUrl = process.env.V0_RUNTIME_URL
  })

  afterEach(() => {
    if (savedRuntimeUrl === undefined) delete process.env.V0_RUNTIME_URL
    else process.env.V0_RUNTIME_URL = savedRuntimeUrl
  })

  it("в песочнице запрос с cf-заголовками проходит без авторизации", async () => {
    process.env.V0_RUNTIME_URL = "https://mcp-hub.v0.build"
    const denied = await guardDashboardRequest(
      new Request("http://preview.example.com/api/servers", { headers: CF_HEADERS }),
    )
    expect(denied).toBeNull()
  })

  it("без маркера песочницы cf-заголовки по-прежнему означают туннель", async () => {
    delete process.env.V0_RUNTIME_URL
    const denied = await guardDashboardRequest(
      new Request("http://tunnel.example.com/api/servers", { headers: CF_HEADERS }),
    )
    expect(denied).not.toBeNull()
    // Авторизация выключена по умолчанию — удалённый доступ запрещён полностью.
    expect(denied?.status).toBe(403)
  }, 30000)

  it("локальный запрос без cf-заголовков проходит в обоих режимах", async () => {
    delete process.env.V0_RUNTIME_URL
    const denied = await guardDashboardRequest(new Request("http://127.0.0.1:3000/api/servers"))
    expect(denied).toBeNull()
  })
})
