/**
 * Выключенные пулы как гейт делегирования.
 *
 * Оба пула разрешено выключить — это состояние «делегирование отключено». Для
 * внешних подключений (MCP/API) оно обязано выглядеть как обычный набор
 * инструментов БЕЗ делегирования: инструмент в списке заставлял бы модель
 * тратить ход на вызов, который гарантированно вернёт отказ. Coding Agent
 * вместо этого получает просьбу включить пул — это проверяется в
 * agent-session.test.ts.
 *
 * Проверяется через реальный менеджер: гейт живёт в getExposedTools, и юнит-тест
 * сервиса его бы не увидел. Менеджер — синглтон на общем конфиге, поэтому каждый
 * тест возвращает тумблеры в исходное состояние в finally: иначе выключенный пул
 * протёк бы в соседние файлы тестов.
 */
import { describe, it, expect } from "vitest"

const hasDelegate = (names: string[]): boolean => names.some((n) => n.includes("delegate"))

/** Менеджер + сервис + снимок состояния тумблеров для восстановления. */
async function ctx() {
  const { getHubManager } = await import("@/lib/mcp-hub/hub")
  const { DEFAULT_POOL_ID, validateProvider } = await import("@/lib/mcp-hub/delegate/providers-config")
  // Идентификатор пула роутера — часть формата llm-providers.json (ARCH7 7.6b: литерал вместо экспорта для тестов).
  const ROUTER_POOL_ID = "router"
  const manager = getHubManager()
  const svc = manager.getDelegateService()
  const before = new Map(svc.listPools().map((p) => [p.id, p.enabled]))
  const providers = [...svc.getConfig().providers]
  svc.getConfig().providers.push(validateProvider({ id: "pool-gate-fixture", protocol: "openai", baseUrl: "http://127.0.0.1:1", model: "fixture-model", enabled: true })!)
  const restore = () => {
    svc.getConfig().providers.splice(0, svc.getConfig().providers.length, ...providers)
    for (const [id, enabled] of before) svc.updatePool(id, { enabled })
  }
  const toolNames = () => manager.getExposedTools().map((t) => t.name)
  return { svc, restore, toolNames, DEFAULT_POOL_ID, ROUTER_POOL_ID }
}

describe("внешняя выдача: пулы как гейт делегирования", () => {
  it("включённый пул воркеров — инструменты делегирования публикуются", async () => {
    const { svc, restore, toolNames, DEFAULT_POOL_ID } = await ctx()
    try {
      expect(svc.updatePool(DEFAULT_POOL_ID, { enabled: true }).ok).toBe(true)
      expect(svc.hasEnabledPool()).toBe(true)
      expect(hasDelegate(toolNames())).toBe(true)
    } finally {
      restore()
    }
  })

  it("оба пула выключены — делегирования в tools/list нет, остальные инструменты остаются", async () => {
    const { svc, restore, toolNames, DEFAULT_POOL_ID, ROUTER_POOL_ID } = await ctx()
    try {
      expect(svc.updatePool(DEFAULT_POOL_ID, { enabled: false }).ok).toBe(true)
      expect(svc.updatePool(ROUTER_POOL_ID, { enabled: false }).ok).toBe(true)
      expect(svc.hasEnabledPool()).toBe(false)

      const names = toolNames()
      expect(hasDelegate(names)).toBe(false)
      expect(names.some((n) => n.includes("task_status"))).toBe(false)
      // Главное: скрыто ТОЛЬКО делегирование — обычная работа инструментами жива.
      expect(names.length).toBeGreaterThan(0)
    } finally {
      restore()
    }
  })

  it("возврат тумблера возвращает инструменты в выдачу", async () => {
    const { svc, restore, toolNames, DEFAULT_POOL_ID, ROUTER_POOL_ID } = await ctx()
    try {
      svc.updatePool(DEFAULT_POOL_ID, { enabled: false })
      svc.updatePool(ROUTER_POOL_ID, { enabled: false })
      expect(hasDelegate(toolNames())).toBe(false)

      expect(svc.updatePool(DEFAULT_POOL_ID, { enabled: true }).ok).toBe(true)
      expect(hasDelegate(toolNames())).toBe(true)
    } finally {
      restore()
    }
  })
})
