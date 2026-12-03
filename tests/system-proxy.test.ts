import { describe, expect, it, vi } from "vitest"
import { createSystemProxyReader, parseWindowsSystemProxy, systemProxyBypasses, type SystemProxySnapshot } from "@/lib/mcp-hub/delegate/system-proxy"

const output = `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:55932;https=127.0.0.1:55932;socks=127.0.0.1:55931
    ProxyOverride    REG_SZ    <local>;*.internal;localhost;127.*;example.com:443
`
describe("system proxy settings", () => {
  it("reads the enabled flag and per-protocol addresses independently of Windows localization", () => {
    expect(parseWindowsSystemProxy(output)).toMatchObject({ source: "windows", enabled: true, server: "http=127.0.0.1:55932;https=127.0.0.1:55932;socks=127.0.0.1:55931", automatic: false })
    expect(parseWindowsSystemProxy(output.replace("0x1", "0x0")).enabled).toBe(false)
    expect(parseWindowsSystemProxy("ProxyServer REG_SZ 127.0.0.1:55932").enabled).toBe(false)
  })
  it("detects PAC and WPAD without fetching or executing scripts", () => {
    expect(parseWindowsSystemProxy(output + "    AutoConfigURL REG_SZ http://example.com/proxy.pac").automatic).toBe(true)
    expect(parseWindowsSystemProxy(output, "DefaultConnectionSettings REG_BINARY 460000000100000009000000").automatic).toBe(true)
    expect(parseWindowsSystemProxy(output, "DefaultConnectionSettings REG_BINARY 460000000100000003000000").automatic).toBe(false)
  })
  it("honors exact Windows bypass patterns, local names and port restrictions", () => {
    const snapshot = parseWindowsSystemProxy(output)
    for (const target of ["http://printer", "https://localhost", "https://127.0.0.2", "https://test.internal", "https://example.com"]) expect(systemProxyBypasses(target, snapshot), target).toBe(true)
    for (const target of ["https://chatgpt.com", "https://badexample.com", "http://example.com", "https://example.com.evil.org"]) expect(systemProxyBypasses(target, snapshot), target).toBe(false)
  })
  it("supports NO_PROXY domain suffixes without matching unrelated names", () => {
    const snapshot: SystemProxySnapshot = { source: "environment", enabled: true, server: "", bypass: ".example.com,localhost" }
    expect(systemProxyBypasses("https://sub.example.com", snapshot)).toBe(true)
    expect(systemProxyBypasses("https://example.com", snapshot)).toBe(true)
    expect(systemProxyBypasses("https://badexample.com", snapshot)).toBe(false)
  })
  it("shares concurrent reads and refreshes after a port change", async () => {
    let now = 0
    const first = parseWindowsSystemProxy(output)
    const second = { ...first, server: "127.0.0.1:60000" }
    const load = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const read = createSystemProxyReader(load, () => now)
    expect(await Promise.all([read(), read(), read()])).toEqual([first, first, first])
    now = 4999; expect(await read()).toEqual(first)
    expect(load).toHaveBeenCalledTimes(1)
    now = 5000; expect(await read()).toEqual(second)
    expect(load).toHaveBeenCalledTimes(2)
  })
  it("bounds repeated failures and never substitutes stale proxy settings", async () => {
    let now = 0
    const load = vi.fn().mockRejectedValueOnce(Error("registry unavailable")).mockResolvedValueOnce(parseWindowsSystemProxy(output))
    const read = createSystemProxyReader(load, () => now)
    await expect(read()).rejects.toThrow("registry unavailable")
    await expect(read()).rejects.toThrow("registry unavailable")
    expect(load).toHaveBeenCalledTimes(1)
    now = 5000; expect((await read()).enabled).toBe(true)
  })
})
