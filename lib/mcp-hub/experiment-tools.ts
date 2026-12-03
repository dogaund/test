/**
 * ARCH7 §8.3 X4, X10 (этап 7.6b): исполнение экспериментальных встроенных
 * инструментов агента за флагами методик (по умолчанию выключены):
 *  - run_script (методика script-tools, X4) — скрипт в node:vm вызывает
 *    инструменты чтения через тот же ToolCallPipeline (callFromEndpoint с
 *    профилем вызывающего: правила проекта, guards каталогов и сайтов, журнал);
 *  - grep_files mode "ast" (методика structural-grep, X10) — структурный поиск
 *    по TS/JS через имеющийся typescript, для прочих языков — честный отказ.
 * Внешнему клиенту оба недоступны: его tools/list и поведение прежние (§2.3).
 */
import { buildRunScriptTool, runToolScript, RUN_SCRIPT_TOOL_NAME } from "./script-tools"
import { compileStructuralPattern } from "./structural-grep"
import { evaluatePermission } from "./pipeline/permissions"
import { consumerProfileOf } from "./pipeline/profile"
import { browserPanelContext } from "./agent/browser-panel-context"
import type { ExposedTool } from "./meta-tools"
import type { StructuralMatcher } from "./native-tools"
import type { HubCore } from "./hub-core"

type TextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

const textResult = (text: string, isError = false): TextResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) })

/** Текст результата инструмента (текстовые блоки подряд). */
function resultText(result: unknown): { text: string; isError: boolean } {
  const record = result && typeof result === "object" ? (result as { content?: unknown; isError?: unknown }) : {}
  const blocks = Array.isArray(record.content) ? record.content : []
  const text = blocks.flatMap(block => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : [])).join("\n")
  return { text, isError: record.isError === true }
}

/** Схемы экспериментальных инструментов агента: run_script и grep_files с режимом "ast". */
export function experimentAgentTools(native: readonly ExposedTool[], flags: { scriptTools: boolean; structuralGrep: boolean }): ExposedTool[] {
  const out = native.map(tool => (flags.structuralGrep && tool.name === "grep_files" ? withStructuralMode(tool) : tool))
  return flags.scriptTools ? [...out, buildRunScriptTool()] : out
}

function withStructuralMode(tool: ExposedTool): ExposedTool {
  const schema = tool.inputSchema as { properties?: Record<string, unknown> } & Record<string, unknown>
  return {
    ...tool,
    description: `${tool.description ?? ""} mode:"ast" — structural search in TS/JS with a code pattern ($X — any node, $$$ — any list), e.g. pattern "fetch($URL, $$$)".`,
    inputSchema: { ...schema, properties: { ...(schema.properties ?? {}), mode: { type: "string", enum: ["regex", "ast"] } } },
  }
}

export class ExperimentTools {
  constructor(private readonly core: HubCore) {}

  /** Инструмент исполняется здесь (run_script). */
  handles(name: string): boolean {
    return name === RUN_SCRIPT_TOOL_NAME
  }

  /**
   * grep_files mode "ast": сопоставитель, строка отказа или undefined (обычный regex).
   * Только агенту и только при методике structural-grep; иначе mode игнорируется, как до 7.6b.
   */
  structuralMatcher(args: Record<string, unknown>): StructuralMatcher | string | undefined {
    if (args.mode !== "ast" || !this.core.experiment("structural-grep")) return undefined
    if (consumerProfileOf(browserPanelContext.getStore()).kind === "external") return undefined
    return typeof args.pattern === "string" && args.pattern ? compileStructuralPattern(args.pattern) : undefined
  }

  /** run_script (X4): только агент, только при методике script-tools. */
  async runScript(args: Record<string, unknown>): Promise<TextResult> {
    const profile = consumerProfileOf(browserPanelContext.getStore())
    if (profile.kind === "external" || !this.core.experiment("script-tools")) return textResult("run_script недоступен: методика script-tools выключена или вызов не от агента.", true)
    const code = typeof args.code === "string" ? args.code : ""
    if (!code.trim()) throw new Error('run_script: требуется параметр "code"')
    const ctx = profile.projectDir ? { projectDir: profile.projectDir } : {}
    const outcome = await runToolScript(code, {
      call: async (name, callArgs) => {
        // Подтверждение человека скрипт не получает: правило ask — отказ (вызовите инструмент напрямую).
        const decision = evaluatePermission(profile.permissions, { name, arguments: callArgs }, ctx)
        if (decision?.kind === "ask") return { text: `run_script: ${name} требует подтверждения по правилу «${decision.rule}» — вызовите инструмент напрямую`, isError: true }
        return resultText(await this.core.callFromEndpoint(name, callArgs))
      },
    })
    this.core.logger.info(null, `run_script: ${outcome.calls} вызов(ов) инструментов${outcome.isError ? ", с ошибкой" : ""}`)
    this.core.usageStats.record("hub", RUN_SCRIPT_TOOL_NAME, { rawChars: outcome.text.length, sentChars: outcome.text.length })
    return textResult(outcome.text, outcome.isError)
  }
}
