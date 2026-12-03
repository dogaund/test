/**
 * ТЗ-c18 v2, этапы A–B: точки интеграции консолидированного набора инструментов
 * (code_outline / code_search / code_refs) в хаб и Coding Agent.
 *
 *  1. EXPLORE_TOOL_WHITELIST содержит инструменты индекса; все имена пресета
 *     проходят classifyWriteCall === null (CI-инвариант c10 — read-only).
 *  2. Классификация: isReadOnlyTool/isReadOnlyCall для code_refs (Plan Mode и
 *     параллельная предвыборка), isDangerousTool === false.
 *  3. SYSTEM_TOOL_DEFAULTS: code_refs в карточке; code_symbol/code_impact из
 *     карточки исчезли (остались диспетчерскими алиасами).
 *  4. DEFAULT_TOOL_RESULT_LIMITS.hub: капы ответов code_*.
 *  5. Системный промпт направляет агента на индекс с первого хода.
 *  6. CODE_TOOL_RE (ingest-дедуп/наблюдения) распознаёт code_refs.
 */
import { describe, expect, it } from "vitest"
import { EXPLORE_TOOL_WHITELIST } from "@/lib/mcp-hub/delegate/meta"
import { classifyWriteCall } from "@/lib/mcp-hub/delegate/file-edits"
import { isReadOnlyTool, isReadOnlyCall, isDangerousTool } from "@/lib/mcp-hub/agent/classify"
import { SYSTEM_TOOL_DEFAULTS, resolveSystemToolEnabled } from "@/lib/mcp-hub/system-tools"
import { DEFAULT_TOOL_RESULT_LIMITS } from "@/lib/mcp-hub/presets"
import { NATIVE_TOOL_NAMES, CODE_INDEX_TOOL_NAMES, buildNativeTools } from "@/lib/mcp-hub/native-tools"
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "@/lib/mcp-hub/agent/system-prompt"
import { CODE_TOOL_RE } from "@/lib/mcp-hub/agent/file-observations"
import { TOOL_ALIASES, aliasArguments } from "@/lib/mcp-hub/pipeline/aliases"

describe("ТЗ-c18 v2 · этапы A/B: интеграция code_refs", () => {
  it("пресет delegate_explore получил инструменты индекса (read-only)", () => {
    for (const name of ["code_outline", "code_search", "code_refs"]) {
      expect(EXPLORE_TOOL_WHITELIST, name).toContain(name)
      expect(classifyWriteCall(name, {}), name).toBeNull()
    }
  })

  it("code_refs классифицируется как read-only (Plan Mode / предвыборка)", () => {
    for (const name of ["code_refs", "hub__code_refs", "code_outline", "code_search"]) {
      expect(isReadOnlyTool(name), name).toBe(true)
      expect(isDangerousTool(name), name).toBe(false)
    }
    expect(isReadOnlyCall({ name: "hub__code_refs", arguments: { path: "/x", symbol: "f" } })).toBe(true)
    // Обёртка call_tool разворачивается: внутренний code_refs тоже read-only.
    expect(isReadOnlyCall({ name: "call_tool", arguments: { name: "hub__code_refs", arguments: { path: "/x" } } })).toBe(true)
  })

  it("SYSTEM: code_refs в карточке, поглощённые инструменты не публикуются", () => {
    expect(SYSTEM_TOOL_DEFAULTS.code_refs).toBe(true)
    expect(SYSTEM_TOOL_DEFAULTS).not.toHaveProperty("code_symbol")
    expect(SYSTEM_TOOL_DEFAULTS).not.toHaveProperty("code_impact")
    expect(resolveSystemToolEnabled("code_refs", undefined)).toBe(true)
    expect(resolveSystemToolEnabled("code_refs", { disabledTools: ["code_refs"] })).toBe(false)
  })

  it("капы результатов DEFAULT_TOOL_RESULT_LIMITS.hub для code_*", () => {
    expect(DEFAULT_TOOL_RESULT_LIMITS.hub.code_outline).toBe(10_000)
    expect(DEFAULT_TOOL_RESULT_LIMITS.hub.code_search).toBe(10_000)
    expect(DEFAULT_TOOL_RESULT_LIMITS.hub.code_refs).toBe(12_000)
  })

  it("ARCH7 7.6: code_symbol опубликован, code_impact — алиас code_refs(depth: 2) в стадии resolve (старые чаты)", () => {
    expect(NATIVE_TOOL_NAMES.has("code_refs")).toBe(true)
    expect(NATIVE_TOOL_NAMES.has("code_symbol")).toBe(true)
    expect(NATIVE_TOOL_NAMES.has("code_impact")).toBe(false)
    expect(TOOL_ALIASES.code_impact).toBe("code_refs")
    expect(aliasArguments("code_impact", "code_refs", { target: "#modal" })).toEqual({ depth: 2, target: "#modal" })
    expect(CODE_INDEX_TOOL_NAMES.has("code_refs")).toBe(true)
    const published = buildNativeTools().map(t => t.name)
    expect(published).toContain("code_refs")
    expect(published).toContain("code_symbol")
    expect(published).not.toContain("code_impact")
  })

  it("системный промпт направляет на индекс с первого хода", () => {
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain("code_outline")
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain("code_search")
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain("code_refs")
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain("grep_files")
  })

  it("CODE_TOOL_RE (ingest-дедуп/наблюдения) распознаёт code_refs и старые имена", () => {
    expect(CODE_TOOL_RE.test("code_refs")).toBe(true)
    expect(CODE_TOOL_RE.test("hub__code_refs")).toBe(true)
    expect(CODE_TOOL_RE.test("code_symbol")).toBe(true)
    expect(CODE_TOOL_RE.test("code_outline")).toBe(true)
    expect(CODE_TOOL_RE.test("code_search")).toBe(false)
  })
})
