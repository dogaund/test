import { describe, expect, it, vi } from "vitest"
import { validateBrowseTarget } from "@/lib/mcp-hub/agent/browse-network"

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => [{ address: host === "localhost" ? "127.0.0.1" : "93.184.215.14", family: 4 }]),
}))

const publicConfig = { allowedOrigins: ["example.com"], originsEnforced: true }

describe("browser proxy network policy", () => {
  it("accepts an allowed public site", async () => {
    await expect(validateBrowseTarget("https://example.com/", publicConfig)).resolves.toMatchObject({
      url: expect.objectContaining({ hostname: "example.com" }),
    })
  })

  it("rejects forbidden origins and private IPs, including if enforcement is off", async () => {
    await expect(validateBrowseTarget("https://other.example/", publicConfig)).rejects.toThrow()
    for (const url of ["http://127.0.0.1:3000/", "http://localhost:3000/", "http://169.254.169.254/"]) {
      await expect(validateBrowseTarget(url, { allowedOrigins: [], originsEnforced: false })).rejects.toThrow()
    }
  })

  it("requires an exact entry to opt in to a local dev server", async () => {
    await expect(validateBrowseTarget("http://127.0.0.1:3000/", {
      allowedOrigins: ["http://127.0.0.1:3000"], originsEnforced: true,
    })).resolves.toMatchObject({ address: { address: "127.0.0.1" } })
    await expect(validateBrowseTarget("http://127.0.0.1:3001/", {
      allowedOrigins: ["http://127.0.0.1:3000"], originsEnforced: true,
    })).rejects.toThrow()
  })
})
