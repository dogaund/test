import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js"
import type { Browser, Frame, Locator, Page, ConsoleMessage, Request as BrowserRequest } from "playwright-core"
import { fromProxyPath, hubOrigin, normalizeNavigateTarget, PROXY_PREFIX, toProxyPath } from "../browse-proxy"
import { PANEL_OPEN_EVENT, PANEL_URL_EVENT, type PlaywrightPanelSettings } from "../defaults/playwright-panel"

const str = (description: string) => ({ type: "string", description })
function tool(name: string, description: string, properties: Record<string, object> = {}, required: string[] = []): Tool {
  return { name, description: `${description}. Uses only the visible Coding Agent browser panel, never the hub page or other tabs.`, inputSchema: { type: "object", properties, required } }
}
const ref = str("Element ref from the latest browser_snapshot, e.g. e12")
const PANEL_TOOLS: Tool[] = [
  tool("browser_navigate", "Navigate the panel to a URL", { url: str("HTTP(S) URL or local file path") }, ["url"]),
  tool("browser_snapshot", "Read accessibility snapshot with element refs"),
  tool("browser_take_screenshot", "Return a screenshot image of the panel or element", { ref, type: { type: "string", enum: ["png", "jpeg"] } }),
  tool("browser_click", "Click an element", { ref, element: str("Element description"), doubleClick: { type: "boolean" }, button: { type: "string", enum: ["left", "right", "middle"] }, modifiers: { type: "array", items: { type: "string", enum: ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"] } } }, ["ref"]),
  tool("browser_type", "Fill or type text into an element", { ref, text: str("Text"), submit: { type: "boolean" }, slowly: { type: "boolean" } }, ["ref", "text"]),
  tool("browser_hover", "Hover over an element", { ref }, ["ref"]),
  tool("browser_drag", "Drag an element to another element", { startRef: ref, endRef: ref }, ["startRef", "endRef"]),
  tool("browser_press_key", "Press a key in the panel", { key: str("Key or combination, e.g. Enter or Control+a") }, ["key"]),
  tool("browser_select_option", "Select options in a combobox", { ref, values: { type: "array", items: { type: "string" } } }, ["ref", "values"]),
  tool("browser_fill_form", "Fill textboxes, checkboxes, radios and comboboxes", { fields: { type: "array", items: { type: "object", properties: { ref, type: { type: "string", enum: ["textbox", "checkbox", "radio", "combobox", "slider"] }, value: str("Value, or true/false for checkbox") }, required: ["ref", "type", "value"] } } }, ["fields"]),
  tool("browser_file_upload", "Upload files through a file input in the panel", { ref, paths: { type: "array", items: { type: "string" } } }, ["ref", "paths"]),
  tool("browser_evaluate", "Evaluate a JavaScript function inside the panel frame", { function: str("Function expression: () => document.title, or element => element.textContent"), ref }, ["function"]),
  tool("browser_wait_for", "Wait for text to appear/disappear or wait a number of seconds", { text: str("Text to appear"), textGone: str("Text to disappear"), time: { type: "number", minimum: 0, maximum: 30 } }),
  tool("browser_navigate_back", "Navigate back inside the panel"),
  tool("browser_console_messages", "Read console messages from the panel", { errorsOnly: { type: "boolean" } }),
  tool("browser_network_requests", "Read requests made by the panel"),
  tool("browser_close", "Clear the panel; keep the MCP Hub tab and user browser open"),
]

interface Target { page: Page; frame: Frame; iframe: Locator; chatId: string }
interface Watch { console: string[]; requests: string[]; cleanup: () => void }
export type PanelConnector = (endpoint: string) => Promise<Browser>
const connect: PanelConnector = async (endpoint) => {
  const { chromium } = await import("playwright-core")
  return chromium.connectOverCDP(endpoint, { timeout: 10_000, noDefaults: true })
}
function boundedPush(values: string[], value: string) { values.push(value.slice(0, 4000)); if (values.length > 500) values.shift() }
function sameHubOrigin(value: string, expected: string): boolean {
  try {
    const a = new URL(value), b = new URL(expected)
    const host = (s: string) => ["localhost", "127.0.0.1", "[::1]"].includes(s) ? "loopback" : s
    return a.protocol === b.protocol && host(a.hostname) === host(b.hostname) && a.port === b.port
  } catch { return false }
}

/** Attaches only; no launch(), newPage(), host navigation or host close. */
export class PlaywrightPanelDriver {
  private browser: Browser | null = null
  private connecting: Promise<Browser> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private watches = new Map<Frame, Watch>()
  private histories = new Map<Frame, { urls: string[]; index: number }>()
  private disposed = false
  private generation = 0
  constructor(private settings: PlaywrightPanelSettings, private assertAllowed: (target: string) => void,
    private connector: PanelConnector = connect) {}

  async dispose(): Promise<void> { this.disposed = true; await this.detach() }
  private async detach(): Promise<void> {
    this.generation++
    this.connecting = null
    for (const watch of this.watches.values()) watch.cleanup()
    this.watches.clear()
    this.histories.clear()
    const browser = this.browser; this.browser = null
    // For connectOverCDP this closes our connection, not the user's browser.
    await browser?.close().catch(() => {})
  }
  private async attached(): Promise<Browser> {
    if (this.disposed) throw new Error("Подключение панели закрыто")
    if (this.browser?.isConnected()) return this.browser
    const generation = this.generation
    this.connecting ??= this.connector(this.settings.cdpEndpoint).then(async (browser) => {
      if (this.disposed || generation !== this.generation) { await browser.close(); throw new Error("Подключение панели закрыто") }
      this.browser = browser
      return browser
    }).catch((error) => {
      throw new Error(`Не удалось подключиться к браузеру по CDP (${this.settings.cdpEndpoint}). Откройте MCP Hub в Chrome/Edge с включённой удалённой отладкой и проверьте адрес CDP. Отдельный браузер не запускался. ${error instanceof Error ? error.message : ""}`)
    })
    const pending = this.connecting
    try { return await pending } finally { if (this.connecting === pending) this.connecting = null }
  }
  private async target(chatId?: string, signal?: AbortSignal): Promise<Target> {
    if (chatId && !/^[A-Za-z0-9_-]+$/.test(chatId)) throw new Error("Некорректный идентификатор чата")
    const browser = await this.attached()
    signal?.throwIfAborted()
    const expected = this.settings.hubOrigin || hubOrigin()
    const candidates: Array<{ page: Page; chatId: string }> = []
    const selector = chatId ? `[data-mcp-hub-agent-chat="${chatId}"]` : "[data-mcp-hub-agent-chat]"
    for (const context of browser.contexts()) for (const page of context.pages()) {
      if (!sameHubOrigin(page.url(), expected)) continue
      const marker = page.locator(selector)
      if (await marker.count() !== 1 || !await marker.isVisible()) continue
      const id = await marker.getAttribute("data-mcp-hub-agent-chat")
      if (id && /^[A-Za-z0-9_-]+$/.test(id)) candidates.push({ page, chatId: id })
    }
    if (candidates.length !== 1) throw new Error(candidates.length
      ? "Найдено несколько вкладок подходящего чата MCP Hub. Оставьте одну, чтобы Playwright не выбрал чужую панель."
      : `Откройте ${chatId ? "этот чат" : "один чат"} Coding Agent во вкладке ${expected} подключённого браузера. Другие вкладки не используются.`)
    const selected = candidates[0]
    signal?.throwIfAborted()
    await selected.page.evaluate(({ name, id }) => window.dispatchEvent(new CustomEvent(name, { detail: { chatId: id } })), { name: PANEL_OPEN_EVENT, id: selected.chatId })
    const iframe = selected.page.locator(`iframe[data-mcp-hub-browser-panel="${selected.chatId}"]`)
    await iframe.waitFor({ state: "visible", timeout: 7000 })
    const handle = await iframe.elementHandle()
    const frame = await handle?.contentFrame()
    await handle?.dispose()
    if (!frame) throw new Error("Панель браузера ещё не готова. Повторите вызов")
    for (const [old, watch] of this.watches) if (old.isDetached()) { watch.cleanup(); this.watches.delete(old); this.histories.delete(old) }
    if (!this.watches.has(frame)) this.watch(selected.page, frame)
    if (!this.histories.has(frame)) this.histories.set(frame, { urls: [frame.url()], index: 0 })
    return { ...selected, frame, iframe }
  }
  private watch(page: Page, frame: Frame) {
    const watch: Watch = { console: [], requests: [], cleanup: () => {} }
    const onConsole = (message: ConsoleMessage) => {
      if (message.location().url === frame.url()) boundedPush(watch.console, `[${message.type()}] ${message.text()}`)
    }
    const onRequest = (request: BrowserRequest) => {
      try { if (request.frame() === frame) boundedPush(watch.requests, `${request.method()} ${fromProxyPath(request.url()) ?? request.url()}`) } catch { /* service worker */ }
    }
    page.on("console", onConsole); page.on("request", onRequest)
    watch.cleanup = () => { page.off("console", onConsole); page.off("request", onRequest) }
    this.watches.set(frame, watch)
  }
  private async element(frame: Frame, value: unknown): Promise<Locator> {
    if (typeof value !== "string" || !/^(?:f\d+)?e\d+$/.test(value)) throw new Error("Укажите ref элемента из свежего browser_snapshot")
    const locator = frame.locator(`aria-ref=${value}`)
    const handle = await locator.elementHandle({ timeout: 10_000 })
    if (!handle) throw new Error("Элемент больше не существует. Получите новый browser_snapshot")
    try {
      const owner = await handle.ownerFrame()
      let ancestor = owner
      while (ancestor && ancestor !== frame) ancestor = ancestor.parentFrame()
      // Playwright's fNeM refs can jump to ANY frame of the host page. Verify
      // ownership before any action, including evaluate and screenshots.
      if (ancestor !== frame || !owner) throw new Error("Этот ref находится вне панели текущего чата")
      this.checkFrame(owner)
      return locator
    } finally { await handle.dispose() }
  }
  private checkFrame(frame: Frame) {
    if (frame.url() !== "about:blank") this.assertAllowed(fromProxyPath(frame.url()) ?? frame.url())
  }
  private async sync(target: Target) {
    const url = fromProxyPath(target.frame.url()) ?? target.frame.url()
    await target.page.evaluate(({ name, chatId, url }) => window.dispatchEvent(new CustomEvent(name, { detail: { chatId, url } })),
      { name: PANEL_URL_EVENT, chatId: target.chatId, url })
  }
  private async snapshot(target: Target): Promise<CallToolResult> {
    this.checkFrame(target.frame)
    const history = this.histories.get(target.frame)!
    if (history.urls[history.index] !== target.frame.url()) {
      history.urls = history.urls.slice(0, history.index + 1)
      history.urls.push(target.frame.url())
      if (history.urls.length > 100) history.urls.shift()
      history.index = history.urls.length - 1
    }
    await this.sync(target)
    const snapshot = await target.frame.locator(":root").ariaSnapshot({ mode: "ai", timeout: 5000 })
    return { content: [{ type: "text", text: `Panel chat: ${target.chatId}\nURL: ${fromProxyPath(target.frame.url()) ?? target.frame.url()}\n${snapshot}` }] }
  }

  call(name: string, args: Record<string, unknown>, chatId?: string, signal?: AbortSignal): Promise<CallToolResult> {
    const next = this.queue.then(async () => {
      signal?.throwIfAborted()
      let rejectAbort: ((reason: unknown) => void) | undefined
      const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
      const abort = () => { void this.detach(); rejectAbort?.(signal?.reason ?? new Error("Операция остановлена")) }
      signal?.addEventListener("abort", abort, { once: true })
      try { return await Promise.race([this.perform(name, args, chatId, signal), aborted]) }
      finally { signal?.removeEventListener("abort", abort) }
    })
    this.queue = next.catch(() => {})
    return next
  }
  private async perform(name: string, args: Record<string, unknown>, chatId?: string, signal?: AbortSignal): Promise<CallToolResult> {
    if (!PANEL_TOOLS.some((tool) => tool.name === name)) throw new Error(`Инструмент ${name} недоступен в режиме панели`)
    const target = await this.target(chatId, signal)
    signal?.throwIfAborted()
    const { frame, iframe } = target
    if (name !== "browser_navigate" && name !== "browser_close") this.checkFrame(frame)
    const timeout = { timeout: 10_000 }
    const element = () => this.element(frame, args.ref ?? args.target)
    switch (name) {
      case "browser_navigate": {
        if (typeof args.url !== "string" || !args.url.trim()) throw new Error("Укажите URL")
        const raw = args.url.trim()
        const existingProxy = /^https?:/i.test(raw) && fromProxyPath(raw) !== null ? new URL(raw) : null
        const local = existingProxy?.href ?? normalizeNavigateTarget(raw)
        const proxy = local ? new URL(local).pathname + new URL(local).search + new URL(local).hash : toProxyPath(raw)
        if (!proxy || !proxy.startsWith(PROXY_PREFIX + "/")) throw new Error("Панель поддерживает HTTP(S) и локальные файлы через прокси MCP Hub")
        const url = new URL(proxy, target.page.url()).href
        this.assertAllowed(fromProxyPath(url) ?? raw)
        await frame.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
        break
      }
      case "browser_snapshot": break
      case "browser_take_screenshot": {
        if (args.fullPage) throw new Error("Встроенная панель поддерживает снимок видимой области или элемента. Для fullPage используйте обычный режим Playwright")
        if (args.filename) throw new Error("В режиме панели снимок возвращается изображением в ответе; сохранение по filename не поддерживается")
        const type = args.type === "jpeg" ? "jpeg" : "png"
        const data = await (args.ref ? await element() : iframe).screenshot({ type, ...timeout })
        return { content: [{ type: "image", data: data.toString("base64"), mimeType: `image/${type}` }] }
      }
      case "browser_click":
        await (await element()).click({ ...timeout, clickCount: args.doubleClick ? 2 : 1, button: args.button as "left" | "right" | "middle" | undefined,
          modifiers: args.modifiers as Array<"Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift"> | undefined }); break
      case "browser_type":
        if (typeof args.text !== "string") throw new Error("Укажите текст")
        if (args.slowly) await (await element()).pressSequentially(args.text, { ...timeout, delay: 30 })
        else await (await element()).fill(args.text, timeout)
        if (args.submit) await (await element()).press("Enter", timeout)
        break
      case "browser_hover": await (await element()).hover(timeout); break
      case "browser_drag": await (await this.element(frame, args.startRef)).dragTo(await this.element(frame, args.endRef), timeout); break
      case "browser_press_key": {
        if (typeof args.key !== "string") throw new Error("Укажите клавишу")
        const focused = frame.locator(":focus")
        await (await focused.count() ? focused : frame.locator("body")).press(args.key, timeout)
        break
      }
      case "browser_select_option": await (await element()).selectOption(args.values as string[], timeout); break
      case "browser_fill_form":
        if (!Array.isArray(args.fields)) throw new Error("Укажите поля формы")
        for (const field of args.fields as Array<{ ref: string; type: string; value: string }>) {
          signal?.throwIfAborted()
          const locator = await this.element(frame, field.ref)
          if (field.type === "checkbox" || field.type === "radio") await locator.setChecked(field.value === "true", timeout)
          else if (field.type === "combobox") await locator.selectOption(field.value, timeout)
          else await locator.fill(field.value, timeout)
        }
        break
      case "browser_file_upload": await (await element()).setInputFiles(args.paths as string[], timeout); break
      case "browser_evaluate": {
        if (typeof args.function !== "string") throw new Error("Укажите JavaScript-функцию")
        // Compile for serialization only; execution occurs in the sandboxed
        // browser frame, never in the Node.js process.
        const value = args.ref ? await (await element()).evaluate(new Function("element", `return (${args.function})(element)`) as (element: HTMLElement | SVGElement) => unknown, undefined, timeout)
          : await frame.evaluate(`(${args.function})()`)
        await this.sync(target)
        return { content: [{ type: "text", text: JSON.stringify(value, null, 2) ?? "undefined" }] }
      }
      case "browser_wait_for":
        if (typeof args.text === "string") await frame.getByText(args.text, { exact: false }).first().waitFor({ state: "visible", ...timeout })
        if (typeof args.textGone === "string") await frame.getByText(args.textGone, { exact: false }).first().waitFor({ state: "hidden", ...timeout })
        if (typeof args.time === "number") await new Promise((resolve) => setTimeout(resolve, Math.min(30, Math.max(0, args.time as number)) * 1000))
        break
      case "browser_navigate_back": {
        // Window.history is joint across the host and iframe: traversing it
        // could leave MCP Hub. Reload only a known previous panel URL instead.
        const history = this.histories.get(frame)!
        if (history.index > 0) {
          const index = history.index - 1, url = history.urls[index]
          if (url !== "about:blank") this.assertAllowed(fromProxyPath(url) ?? url)
          await frame.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
          history.index = index
        }
        break
      }
      case "browser_console_messages": {
        const messages = this.watches.get(frame)?.console ?? []
        return { content: [{ type: "text", text: messages.filter((line) => !args.errorsOnly || line.startsWith("[error]")).join("\n") || "Нет сообщений консоли после подключения панели" }] }
      }
      case "browser_network_requests": return { content: [{ type: "text", text: this.watches.get(frame)?.requests.join("\n") || "Нет запросов после подключения панели" }] }
      case "browser_close": await frame.goto("about:blank", timeout); break
    }
    signal?.throwIfAborted()
    return this.snapshot(target)
  }
}

export async function createPanelTransport(settings: PlaywrightPanelSettings, assertAllowed: (target: string) => void,
  driver = new PlaywrightPanelDriver(settings, assertAllowed)) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = new Server({ name: "coding-agent-playwright-panel", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: PANEL_TOOLS }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const chatId = request.params._meta?.["mcp-hub/chatId"]
      return await driver.call(request.params.name, request.params.arguments ?? {}, typeof chatId === "string" ? chatId : undefined, extra.signal)
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }
    }
  })
  server.onclose = () => { void driver.dispose() }
  await server.connect(serverTransport)
  return clientTransport
}
