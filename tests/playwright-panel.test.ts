import { afterEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import type { Browser } from "playwright-core"
import { createPanelTransport, PlaywrightPanelDriver } from "@/lib/mcp-hub/agent/playwright-panel"
import { parsePlaywrightPanel, isPlaywrightServer } from "@/lib/mcp-hub/defaults/playwright-panel"

const settings = { enabled: true, cdpEndpoint: "http://127.0.0.1:9222/", hubOrigin: "http://127.0.0.1:3000" }
const disposables: Array<() => Promise<unknown>> = []
afterEach(async () => { for (const dispose of disposables.splice(0)) await dispose(); vi.restoreAllMocks() })

function fixture() {
  let address = "about:blank", connected = true
  const text = { value: "" }
  const hostFrame = { parentFrame: () => null }
  const clicks = vi.fn(async () => {}), fills = vi.fn(async (value: string) => { text.value = value })
  const panel = {
    url: () => address, isDetached: () => false, parentFrame: () => hostFrame,
    goto: vi.fn(async (url: string) => { address = url }),
    evaluate: vi.fn(async () => "panel-value"),
    locator: vi.fn((selector: string) => ({
      ariaSnapshot: vi.fn(async () => `- button "Save" [ref=f2e1]\n- textbox "Name" [ref=f2e2]: ${text.value}`),
      elementHandle: vi.fn(async () => ({ ownerFrame: async () => selector === "aria-ref=f1e99" ? hostFrame : panel, dispose: async () => {} })),
      click: clicks, fill: fills, press: vi.fn(async () => {}),
      evaluate: vi.fn(async () => "element-value"),
    })),
  }
  const iframe = {
    waitFor: vi.fn(async () => {}), elementHandle: vi.fn(async () => ({ contentFrame: async () => panel, dispose: async () => {} })),
    screenshot: vi.fn(async () => Buffer.from("screenshot")),
  }
  const page = {
    url: () => "http://127.0.0.1:3000/", goto: vi.fn(), close: vi.fn(), evaluate: vi.fn(async () => {}),
    locator: vi.fn((selector: string) => selector.startsWith("iframe") ? iframe : ({
      count: async () => selector.includes('"ac_wrong"') ? 0 : 1, isVisible: async () => true, getAttribute: async () => "ac_one",
    })),
    on: vi.fn(), off: vi.fn(),
  }
  const pages = [page]
  const browser = {
    contexts: () => [{ pages: () => pages }], isConnected: () => connected,
    close: vi.fn(async () => { connected = false }), newPage: vi.fn(),
  }
  const connector = vi.fn(async () => browser as unknown /* contract-cast: частичный результат фейка: вызывающий код читает лишь часть полей */ as Browser)
  const allowed = vi.fn((url: string) => { if (url.includes("blocked.invalid")) throw new Error("blocked origin") })
  const driver = new PlaywrightPanelDriver(settings, allowed, connector)
  disposables.push(() => driver.dispose())
  return { driver, browser, page, panel, iframe, pages, connector, allowed, clicks, fills }
}

describe("Playwright panel routing", () => {
  it("navigates only the iframe through the hub proxy, snapshots refs and reuses the connection", async () => {
    const f = fixture()
    const first = await f.driver.call("browser_navigate", { url: "https://example.test/form" }, "ac_one")
    expect(f.panel.goto).toHaveBeenCalledWith("http://127.0.0.1:3000/api/agent/browse/https/example.test/form", expect.any(Object))
    expect(first.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("[ref=f2e1]") })
    await f.driver.call("browser_type", { ref: "f2e2", text: "Alice" }, "ac_one")
    await f.driver.call("browser_click", { ref: "f2e1" }, "ac_one")
    expect(f.fills).toHaveBeenCalledWith("Alice", expect.any(Object))
    expect(f.clicks).toHaveBeenCalledTimes(1)
    expect(f.connector).toHaveBeenCalledTimes(1)
    expect(f.page.goto).not.toHaveBeenCalled()
    expect(f.browser.newPage).not.toHaveBeenCalled()
  })

  it("does not wrap an already proxied local file URL twice", async () => {
    const f = fixture()
    await f.driver.call("browser_navigate", { url: "http://127.0.0.1:3000/api/agent/browse/file/tmp/project/index.html" }, "ac_one")
    expect(f.panel.goto.mock.calls[0][0]).toBe("http://127.0.0.1:3000/api/agent/browse/file/tmp/project/index.html")
  })

  it("goes back only through known panel URLs without traversing the hub's browser history", async () => {
    const f = fixture()
    await f.driver.call("browser_navigate", { url: "https://example.test/one" }, "ac_one")
    await f.driver.call("browser_navigate", { url: "https://example.test/two" }, "ac_one")
    await f.driver.call("browser_navigate_back", {}, "ac_one")
    expect(f.panel.goto.mock.calls.at(-1)?.[0]).toBe("http://127.0.0.1:3000/api/agent/browse/https/example.test/one")
    expect(f.panel.evaluate).not.toHaveBeenCalled()
    expect(f.page.goto).not.toHaveBeenCalled()
  })

  it("rejects refs belonging to the hub page before clicking or evaluating them", async () => {
    const f = fixture()
    await expect(f.driver.call("browser_click", { ref: "f1e99" }, "ac_one")).rejects.toThrow("вне панели")
    await expect(f.driver.call("browser_evaluate", { ref: "f1e99", function: "e => e.click()" }, "ac_one")).rejects.toThrow("вне панели")
    expect(f.clicks).not.toHaveBeenCalled()
  })

  it("returns screenshots of the iframe and clears it without closing the user's browser", async () => {
    const f = fixture()
    const shot = await f.driver.call("browser_take_screenshot", {}, "ac_one")
    expect(shot.content[0]).toMatchObject({ type: "image", mimeType: "image/png", data: Buffer.from("screenshot").toString("base64") })
    await f.driver.call("browser_close", {}, "ac_one")
    expect(f.panel.goto).toHaveBeenCalledWith("about:blank", expect.any(Object))
    expect(f.browser.close).not.toHaveBeenCalled()
    expect(f.page.close).not.toHaveBeenCalled()
  })

  it("does not choose another chat or an ambiguous copy of the same chat", async () => {
    const f = fixture()
    await expect(f.driver.call("browser_snapshot", {}, "ac_wrong")).rejects.toThrow("этот чат")
    f.pages.push(f.page)
    await expect(f.driver.call("browser_snapshot", {}, "ac_one")).rejects.toThrow("несколько вкладок")
  })

  it("never uses a lookalike marker on another origin", async () => {
    const f = fixture()
    f.page.url = () => "https://other.invalid/"
    await expect(f.driver.call("browser_snapshot", {}, "ac_one")).rejects.toThrow("Другие вкладки")
    expect(f.page.evaluate).not.toHaveBeenCalled()
  })

  it("enforces allowed destinations before navigation", async () => {
    const f = fixture()
    await expect(f.driver.call("browser_navigate", { url: "https://blocked.invalid/" }, "ac_one")).rejects.toThrow("blocked origin")
    expect(f.panel.goto).not.toHaveBeenCalled()
  })

  it("reports an unavailable debugger without launching a browser", async () => {
    const connector = vi.fn(async (): Promise<Browser> => { throw new Error("ECONNREFUSED") })
    const driver = new PlaywrightPanelDriver(settings, () => {}, connector)
    disposables.push(() => driver.dispose())
    await expect(driver.call("browser_snapshot", {}, "ac_one")).rejects.toThrow("Отдельный браузер не запускался")
    expect(connector).toHaveBeenCalledTimes(1)
  })

  it("cancels an unfinished connection and prevents late actions", async () => {
    const f = fixture()
    let resolve!: (browser: Browser) => void
    const started = new Promise<void>((done) => {
      f.connector.mockImplementation(() => { done(); return new Promise<Browser>((accept) => { resolve = accept }) })
    })
    const controller = new AbortController()
    const call = f.driver.call("browser_click", { ref: "f2e1" }, "ac_one", controller.signal)
    await started
    controller.abort(new Error("stopped"))
    await expect(call).rejects.toThrow("stopped")
    resolve(f.browser as unknown /* contract-cast: частичный стенд аргумента resolve: заполнены только поля, которые читает сценарий */ as Browser)
    await new Promise<void>((done) => setImmediate(done))
    expect(f.browser.close).toHaveBeenCalledTimes(1)
    expect(f.page.evaluate).not.toHaveBeenCalled()
    expect(f.clicks).not.toHaveBeenCalled()
  })

  it("accepts real MCP list/call requests and forwards the chat identity", async () => {
    const f = fixture()
    const transport = await createPanelTransport(settings, f.allowed, f.driver)
    const client = new Client({ name: "test", version: "1" })
    disposables.unshift(() => client.close())
    await client.connect(transport)
    expect((await client.listTools()).tools.some((t) => t.name === "browser_click")).toBe(true)
    const wrong = await client.callTool({ name: "browser_snapshot", arguments: {}, _meta: { "mcp-hub/chatId": "ac_wrong" } })
    expect(wrong.isError).toBe(true)
    const right = await client.callTool({ name: "browser_snapshot", arguments: {}, _meta: { "mcp-hub/chatId": "ac_one" } })
    expect(right.isError).not.toBe(true)
    expect(right.content).toEqual([expect.objectContaining({ text: expect.stringContaining("Panel chat: ac_one") })])
  })
})

describe("panel settings", () => {
  it("validates CDP and hub URLs and only identifies Playwright stdio sources", () => {
    expect(parsePlaywrightPanel(settings)).toEqual(settings)
    expect(() => parsePlaywrightPanel({ ...settings, cdpEndpoint: "file:///tmp/browser" })).toThrow()
    expect(() => parsePlaywrightPanel({ ...settings, enabled: "yes" })).toThrow()
    expect(isPlaywrightServer("pw-custom", { args: ["@playwright/mcp@latest"] })).toBe(true)
    expect(isPlaywrightServer("other", { args: ["other-mcp"] })).toBe(false)
    expect(isPlaywrightServer("playwright", { transport: "http" })).toBe(false)
  })
})
