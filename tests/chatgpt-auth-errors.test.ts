import { describe, expect, it } from "vitest"
import { chatGptResponseError } from "@/lib/mcp-hub/delegate/chatgpt-auth-errors"

describe("ChatGPT authorization failure diagnostics", () => {
  it("distinguishes browser challenges without exposing response content", async () => {
    const response = new Response("<html>Cloudflare secret-session-cookie</html>", { status: 403, headers: { "cf-mitigated": "challenge", "cf-ray": "test-123" } })
    const error = await chatGptResponseError(response, "начало входа", "Через прокси http://localhost:3128")
    expect(error.details.kind).toBe("challenge")
    expect(error.details.requestId).toBe("test-123")
    expect(error.message).toContain("Cloudflare")
    expect(error.message).not.toContain("secret-session-cookie")
  })
  it("keeps an unspecified 403 cause uncertain", async () => {
    const error = await chatGptResponseError(new Response("Forbidden", { status: 403 }), "начало входа", "Напрямую")
    expect(error.details.kind).toBe("forbidden")
    expect(error.message).toContain("Причина запрета не указана")
    expect(error.message).toContain("код")
  })
  it("reports device permission and region codes separately", async () => {
    for (const [code, kind] of [["device_auth_disabled", "device_disabled"], ["unsupported_country_region_territory", "region"]]) {
      const error = await chatGptResponseError(Response.json({ error: { code, access_token: "do-not-log" } }, { status: 403 }), "вход", "Прокси")
      expect(error.details.kind).toBe(kind)
      expect(error.message).not.toContain("do-not-log")
    }
  })
  it("reports proxy credentials rejection explicitly", async () => {
    const error = await chatGptResponseError(new Response("Proxy auth", { status: 407 }), "вход", "Прокси")
    expect(error.details.kind).toBe("proxy_auth")
  })
  it("bounds even a large error body", async () => {
    const error = await chatGptResponseError(new Response("x".repeat(100_000), { status: 403 }), "вход", "Напрямую")
    expect(error.message.length).toBeLessThan(1000)
  })
})
