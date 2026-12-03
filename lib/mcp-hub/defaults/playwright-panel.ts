import type { ServerConfig } from "../types"

export interface PlaywrightPanelSettings {
  enabled: boolean
  cdpEndpoint: string
  hubOrigin: string
}
const DEFAULT_PLAYWRIGHT_PANEL: PlaywrightPanelSettings = {
  enabled: false, cdpEndpoint: "http://127.0.0.1:9222", hubOrigin: "",
}
export function isPlaywrightServer(name: string, config: Pick<ServerConfig, "args" | "transport">): boolean {
  return (!config.transport || config.transport === "stdio") &&
    (name.toLowerCase() === "playwright" || (config.args ?? []).some((arg) => /(?:^|\/)@?playwright\/mcp(?:@|$)/i.test(arg)))
}
export function parsePlaywrightPanel(value: unknown): PlaywrightPanelSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Некорректные настройки панели Playwright")
  const raw = value as Record<string, unknown>
  if (typeof raw.enabled !== "boolean" || typeof raw.cdpEndpoint !== "string" || typeof raw.hubOrigin !== "string") throw new Error("Укажите режим Playwright и адрес подключения CDP")
  const endpoint = new URL(raw.cdpEndpoint.trim())
  if (!["http:", "https:", "ws:", "wss:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) throw new Error("Адрес CDP должен быть URL HTTP(S) или WS(S) без логина и пароля")
  let origin = ""
  if (raw.hubOrigin) {
    const url = new URL(raw.hubOrigin)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Некорректный адрес вкладки MCP Hub")
    origin = url.origin
  }
  return { enabled: raw.enabled, cdpEndpoint: endpoint.href, hubOrigin: origin }
}
export function resolvePlaywrightPanel(value: unknown): PlaywrightPanelSettings {
  try { return parsePlaywrightPanel(value) } catch { return { ...DEFAULT_PLAYWRIGHT_PANEL } }
}

export const PANEL_OPEN_EVENT = "mcp-hub:playwright-open-panel"
export const PANEL_URL_EVENT = "mcp-hub:playwright-panel-url"
