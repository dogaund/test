/**
 * Fake-реализация DelegateHost для тестов (§H.2): инструменты-моки,
 * result-store на Map, счётчики вызовов.
 */

import { resolveMemoryGuardSettings } from "@/lib/mcp-hub/config"
import type { DelegateHost, HostToolResult } from "@/lib/mcp-hub/delegate/host"
import type { ToolDef } from "@/lib/mcp-hub/delegate/llm-client"
import type { MemoryGuardSettings } from "@/lib/mcp-hub/types"

export interface FakeTool {
  def: ToolDef
  /** Обработчик вызова; по умолчанию — текст "ok". */
  handler?: (args: Record<string, unknown>) => HostToolResult | Promise<HostToolResult>
  screenshot?: boolean
}

export function textResult(text: string, isError = false): HostToolResult {
  return { content: [{ type: "text", text }], isError }
}

export function imageResult(dataBase64 = "aGVsbG8=", mimeType = "image/png"): HostToolResult {
  return { content: [{ type: "image", data: dataBase64, mimeType }], isError: false }
}

export class FakeHost implements DelegateHost {
  private tools = new Map<string, FakeTool>()
  private artifacts = new Map<string, string>()
  private artifactSeq = 0
  /** Счётчики вызовов инструментов: имя → количество. */
  readonly callCounts = new Map<string, number>()
  /** Полная история вызовов (имя + аргументы). */
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = []
  readonly logs: Array<{ level: "info" | "warn" | "error"; msg: string }> = []

  logger = {
    info: (msg: string) => this.logs.push({ level: "info", msg }),
    warn: (msg: string) => this.logs.push({ level: "warn", msg }),
    error: (msg: string) => this.logs.push({ level: "error", msg }),
  }

  /**
   * Доступная ОЗУ (МБ), которую видит гейт задач. По умолчанию заведомо много.
   *
   * Это НЕ косметика: без переопределения гейт читал бы реальную память машины, и
   * любой тест делегирования падал бы на загруженном CI по причине, к его предмету
   * не относящейся. Тесты гейта выставляют это поле явно.
   */
  memoryAvailableMb = 100_000
  /** RSS процесса (МБ), который видит гейт — попадает в текст отказа. */
  memoryRssMb = 200
  /** Частичный override настроек гейта; null — дефолты. */
  memoryGuardOverride: Partial<MemoryGuardSettings> | null = null

  memoryGuard(): MemoryGuardSettings {
    return resolveMemoryGuardSettings(this.memoryGuardOverride)
  }

  memoryUsage(): { availableMb: number; rssMb: number } {
    return { availableMb: this.memoryAvailableMb, rssMb: this.memoryRssMb }
  }

  addTool(name: string, opts: Partial<Omit<FakeTool, "def">> & { description?: string; inputSchema?: Record<string, unknown> } = {}): void {
    this.tools.set(name, {
      def: {
        name,
        description: opts.description ?? `fake tool ${name}`,
        inputSchema: opts.inputSchema ?? { type: "object", properties: {} },
      },
      handler: opts.handler,
      screenshot: opts.screenshot,
    })
  }

  async runTool(prefixedName: string, args: Record<string, unknown>): Promise<HostToolResult> {
    this.callCounts.set(prefixedName, (this.callCounts.get(prefixedName) ?? 0) + 1)
    this.calls.push({ name: prefixedName, args })
    const tool = this.tools.get(prefixedName)
    if (!tool) throw new Error(`неизвестный инструмент ${prefixedName}`)
    return tool.handler ? tool.handler(args) : textResult("ok")
  }

  resolveToolDefs(names: string[]): ToolDef[] {
    const out: ToolDef[] = []
    for (const n of names) {
      const t = this.tools.get(n)
      if (t) out.push(t.def)
    }
    return out
  }

  isScreenshotTool(prefixedName: string): boolean {
    return this.tools.get(prefixedName)?.screenshot === true
  }

  storeArtifact(label: string, text: string): string | null {
    const id = `res_${++this.artifactSeq}`
    this.artifacts.set(id, text)
    return id
  }

  readArtifact(id: string): string | null {
    return this.artifacts.get(id) ?? null
  }

  /** Прямая запись артефакта под заданным id (для тестов верификации). */
  seedArtifact(id: string, text: string): void {
    this.artifacts.set(id, text)
  }
}
