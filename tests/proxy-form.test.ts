import { describe, it, expect } from "vitest"
import { decodeProxyRows, encodeProxyRows } from "../lib/proxy-form"

describe("proxy form credentials", () => {
  it("keeps the address visible without exposing encoded credentials", () => {
    const original = "socks5://u%40name:p%3Ass%40word@127.0.0.1:1080"
    const rows = decodeProxyRows(original)
    expect(rows[0]).toEqual({ route: "", address: "socks5://127.0.0.1:1080", username: "u@name", password: "p:ss@word" })
    expect(encodeProxyRows(rows)).toBe(original)
  })
  it("preserves Windows per-protocol proxy selection", () => {
    const original = "http=127.0.0.1:8080;https=http://user:pass@localhost:8443;socks=socks5://localhost:1080"
    expect(encodeProxyRows(decodeProxyRows(original))).toBe(original)
    expect(decodeProxyRows(original).map(row => row.address).join(";")).not.toContain("pass")
  })
  it("accepts an empty disabled proxy and plain host:port", () => {
    expect(encodeProxyRows(decodeProxyRows(""))).toBe("")
    expect(encodeProxyRows(decodeProxyRows("127.0.0.1:52812"))).toBe("127.0.0.1:52812")
  })
  it("rejects credentials pasted into the visible address field", () => {
    expect(() => encodeProxyRows([{ route: "", address: "http://user:secret@host:80", username: "", password: "" }])).toThrow("отдельных полях")
  })
})
