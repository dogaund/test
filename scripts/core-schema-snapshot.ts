/**
 * ARCH7 §4.1, §8.4 R29 (этап 7.6): снимок схем ядра инструментов.
 *
 * Для каждой из 4 политик чата (контекст quality/economy × доступ normal/plan)
 * строится набор хода так же, как его строит сессия: сессионные инструменты +
 * ядро хаба (tool-core-set.ts) на эталонном составе серверов (filesystem + git,
 * кодовый индекс включён, консоль выключена, режим worker) → ToolCatalog
 * (матрица видимости и сжатие схем) → текст системного сообщения
 * (buildAgentSystemText). Мера — оценка токенов хаба (estimateTextTokens для
 * промпта, estimateToolTokens для схем).
 *
 * Снимок лежит в scripts/guards/baselines/core-schemas.json. Гард R29
 * (scripts/guards/arch7.mjs) статически проверяет по нему бюджеты (≤ 3K токенов,
 * ≤ 20 видимых) и свежесть: sha256 исходников ядра (sources) должен совпасть.
 * Перезапись снимка: `pnpm guard:schemas` (tests/contracts/core-tools.test.ts
 * в режиме MCP_HUB_CORE_SCHEMAS=write); сверка — тот же тест без переменной.
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { ToolDef } from "../lib/mcp-hub/protocol"
import type { AggregatedTool, ExposedTool } from "../lib/mcp-hub/meta-tools"
import { buildNativeTools } from "../lib/mcp-hub/native-tools"
import { buildBatchCallTool } from "../lib/mcp-hub/batch-call"
import { buildAgentCoreSet, formatDeferredGroups } from "../lib/mcp-hub/tool-core-set"
import { curatedDescription } from "../lib/mcp-hub/presets"
import { estimateToolTokens } from "../lib/mcp-hub/tokens"
import { estimateTextTokens } from "../lib/mcp-hub/agent/token-estimate"
import { ToolCatalog } from "../lib/mcp-hub/agent/core/tool-catalog"
import { sessionSchemaTools } from "../lib/mcp-hub/agent/core/session-schema-tools"
import { buildAgentSystemText } from "../lib/mcp-hub/agent/request-builder"
import { buildPolicy } from "../lib/mcp-hub/agent/core/policy/build"
import { modeOf } from "../lib/mcp-hub/agent/core/policy/mode"
import type { ExperimentFlags } from "../lib/mcp-hub/agent/core/policy/settings-snapshot"
import type { AgentProject } from "../lib/mcp-hub/agent/types"
import { DEFAULT_CODE_INDEX_SETTINGS } from "../lib/mcp-hub/types"
import { CORE_PROMPT_BUDGET_TOKENS, CORE_VISIBLE_MAX } from "../lib/mcp-hub/defaults/core-tools"

/** Исходники, от которых зависит снимок (порядок фиксирован; гард сверяет хэш). */
export const CORE_SCHEMA_SOURCES = [
  "lib/mcp-hub/defaults/core-tools.ts",
  "lib/mcp-hub/tool-core-set.ts",
  "lib/mcp-hub/native-tools.ts",
  "lib/mcp-hub/apply-patch-tool.ts",
  "lib/mcp-hub/batch-call.ts",
  "lib/mcp-hub/meta-tools.ts",
  "lib/mcp-hub/presets.ts",
  "lib/mcp-hub/agent/system-prompt.ts",
  "lib/mcp-hub/agent/request-builder.ts",
  "lib/mcp-hub/agent/core/tool-catalog.ts",
  "lib/mcp-hub/agent/core/session-tool-defs.ts",
  "lib/mcp-hub/agent/core/session-schema-tools.ts",
  "lib/mcp-hub/agent/notes.ts",
  "lib/mcp-hub/agent/context-recall.ts",
  "scripts/core-schema-snapshot.ts",
] as const

/** sha256 исходников (переводы строк нормализованы: Windows-checkout даёт тот же хэш). */
export function coreSchemaSourcesHash(root: string, sources: readonly string[] = CORE_SCHEMA_SOURCES): string {
  const hash = createHash("sha256")
  for (const rel of sources) hash.update(`${rel}\u0000${fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n")}\u0001`)
  return hash.digest("hex")
}

/** Эталонные серверы ядра: имена инструментов официальных filesystem/git и схемы прямых. */
const FIXTURE: Record<string, Array<{ name: string; inputSchema: Record<string, unknown> }>> = {
  filesystem: [
    { name: "read_text_file", inputSchema: { type: "object", properties: { path: { type: "string" }, head: { type: "number" }, tail: { type: "number" } }, required: ["path"] } },
    { name: "read_file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "read_media_file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "read_multiple_files", inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } }, required: ["paths"] } },
    { name: "write_file", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
    { name: "edit_file", inputSchema: { type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } }, required: ["oldText", "newText"] } }, dryRun: { type: "boolean" } }, required: ["path", "edits"] } },
    { name: "create_directory", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "list_directory", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "list_directory_with_sizes", inputSchema: { type: "object", properties: { path: { type: "string" }, sortBy: { type: "string", enum: ["name", "size"] } }, required: ["path"] } },
    { name: "directory_tree", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "move_file", inputSchema: { type: "object", properties: { source: { type: "string" }, destination: { type: "string" } }, required: ["source", "destination"] } },
    { name: "search_files", inputSchema: { type: "object", properties: { path: { type: "string" }, pattern: { type: "string" }, excludePatterns: { type: "array", items: { type: "string" } } }, required: ["path", "pattern"] } },
    { name: "get_file_info", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "list_allowed_directories", inputSchema: { type: "object", properties: {} } },
  ],
  git: [
    { name: "git_status", inputSchema: { type: "object", properties: { repo_path: { type: "string" } }, required: ["repo_path"] } },
    { name: "git_diff_unstaged", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, context_lines: { type: "integer" } }, required: ["repo_path"] } },
    { name: "git_diff_staged", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, context_lines: { type: "integer" } }, required: ["repo_path"] } },
    { name: "git_diff", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, target: { type: "string" }, context_lines: { type: "integer" } }, required: ["repo_path", "target"] } },
    { name: "git_commit", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, message: { type: "string" } }, required: ["repo_path", "message"] } },
    { name: "git_add", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["repo_path", "files"] } },
    { name: "git_reset", inputSchema: { type: "object", properties: { repo_path: { type: "string" } }, required: ["repo_path"] } },
    { name: "git_log", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, max_count: { type: "integer" } }, required: ["repo_path"] } },
    { name: "git_create_branch", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, branch_name: { type: "string" } }, required: ["repo_path", "branch_name"] } },
    { name: "git_checkout", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, branch_name: { type: "string" } }, required: ["repo_path", "branch_name"] } },
    { name: "git_show", inputSchema: { type: "object", properties: { repo_path: { type: "string" }, revision: { type: "string" } }, required: ["repo_path", "revision"] } },
    { name: "git_branch", inputSchema: { type: "object", properties: { repo_path: { type: "string" } }, required: ["repo_path"] } },
  ],
}
/** Короткие префиксы, как при включённых алиасах серверов. */
const PREFIX: Record<string, string> = { filesystem: "fs", git: "git" }

/** Флаги методик по умолчанию (DEFAULT_EXPERIMENTS 7.6; методики 7.6b X4/X7/X10 выключены). */
const DEFAULT_FLAGS: ExperimentFlags = Object.freeze({ loopGuard: true, exploreScout: false, phaseCheckpoint: false, deltaRead: true, lazyTools: true, maskBatches: true, ttlContinuation: true, repoMapState: false, phaseEffort: false, scriptTools: false, structuralGrep: false, relevanceRetrieval: false, cheapModelSummary: false, mergeRepeatReads: false, truncateExpand: false })

export const CORE_SCHEMA_POLICIES = ["quality/normal", "quality/plan", "economy/normal", "economy/plan"] as const

export interface CoreSchemaPolicyRow {
  tools: string[]
  visible: number
  schemaTokens: number
  promptTokens: number
  total: number
}

export interface CoreSchemaSnapshot {
  _comment: string
  budget: { totalTokens: number; visibleTools: number }
  fixture: string
  sources: string[]
  sourcesHash: string
  policies: Record<string, CoreSchemaPolicyRow>
}

function aggregated(): AggregatedTool[] {
  const out: AggregatedTool[] = []
  for (const [server, tools] of Object.entries(FIXTURE)) {
    for (const tool of tools) out.push({ name: tool.name, description: curatedDescription(server, tool.name) ?? tool.name, inputSchema: tool.inputSchema, server, prefixedName: `${PREFIX[server]}__${tool.name}` })
  }
  return out.sort((a, b) => (a.prefixedName < b.prefixedName ? -1 : 1))
}

const asToolDef = (tool: ExposedTool): ToolDef => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })

/** Снимок по текущему коду (детерминирован). */
export function buildCoreSchemaSnapshot(root: string): CoreSchemaSnapshot {
  const native = [...buildNativeTools().filter(t => t.name !== "phase_checkpoint" && t.name !== "rollback_edits"), buildBatchCallTool()]
  const core = buildAgentCoreSet({
    aggregated: aggregated(),
    native,
    prefixOf: server => PREFIX[server] ?? server,
    lazy: DEFAULT_FLAGS.lazyTools,
    threshold: true,
    playwrightPanel: false,
    estimate: tool => estimateToolTokens(tool.prefixedName, tool.description ?? "", tool.inputSchema),
    metaEnabled: () => true,
  })
  const catalogText = formatDeferredGroups(core.deferred) ?? undefined
  // S16 (фикс непортируемости R29, ТЗ §3): фикстура проекта — СИНТЕТИЧЕСКИЙ
  // фиксированный путь, а не реальный root распаковки архива. Реальный путь
  // попадал в системный промпт дважды: строкой «Папка проекта: …» (токены
  // зависели от длины пути) и — при любом .git выше корня распаковки — сбором
  // AGENTS.md этого корня через collectProjectInstructions (repoRoot ищет .git
  // вверх от project.dir). Итого total перезаписанного core-schemas.json
  // отличался у каждого исполнителя на своей машине/пути. Фиксированный путь
  // делает снимок детерминированным: промпт не содержит ни пути распаковки,
  // ни чужих AGENTS.md — снимок строится для каталога проекта без AGENTS.md.
  const FIXTURE_PROJECT_DIR = "/fixture-root/.r29-fixture-project"
  const project: Pick<AgentProject, "dir" | "settings"> = { dir: FIXTURE_PROJECT_DIR, settings: { poolMode: "worker", confirmMode: "dangerous", toolServers: [] } }
  const policies: Record<string, CoreSchemaPolicyRow> = {}
  for (const key of CORE_SCHEMA_POLICIES) {
    const [context, access] = key.split("/") as ["quality" | "economy", "normal" | "plan"]
    const policy = buildPolicy(modeOf(null, { context, access }), { experiments: DEFAULT_FLAGS, codeIndex: { ...DEFAULT_CODE_INDEX_SETTINGS, enabled: true }, prompt: { agentSystemPrompt: null, agentsGlobalFile: null } })
    const sessionTools: ToolDef[] = sessionSchemaTools(false)
    const tools = new ToolCatalog().buildSchemasForTurn([...sessionTools, ...core.tools.map(asToolDef)], {
      poolMode: "worker", access: policy.access, hasUnresolvedRecovery: false, workerScoutAvailable: false, allowedServers: [], codeIndexEnabled: true, requestExclusions: new Set<string>(),
    })
    const prompt = buildAgentSystemText(project, policy, false, tools, catalogText)
    const schemaTokens = tools.reduce((sum, tool) => sum + estimateToolTokens(tool.name, tool.description ?? "", (tool.inputSchema ?? { type: "object" }) as Record<string, unknown>), 0)
    const promptTokens = estimateTextTokens(prompt)
    policies[key] = { tools: tools.map(t => t.name), visible: tools.length, schemaTokens, promptTokens, total: schemaTokens + promptTokens }
  }
  return {
    _comment: "ARCH7 R29 (этап 7.6): снимок схем ядра + системный промпт на 4 политиках. Перезапись: pnpm guard:schemas. Не править руками — гард R29 сверяет sourcesHash.",
    budget: { totalTokens: CORE_PROMPT_BUDGET_TOKENS, visibleTools: CORE_VISIBLE_MAX },
    fixture: "filesystem(fs) + git; кодовый индекс вкл; консоль выкл; режим worker; методики по умолчанию 7.6",
    sources: [...CORE_SCHEMA_SOURCES],
    sourcesHash: coreSchemaSourcesHash(root),
    policies,
  }
}
