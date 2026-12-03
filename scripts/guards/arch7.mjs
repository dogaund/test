/**
 * ARCH7 §5, §8.4 (этап 7.0): гарды контрактов.
 *
 *  R8+ (в) top-level-no-import-reads — во всём lib/** верхний уровень модуля не
 *          читает привязки, импортированные из модулей проекта (относительный
 *          путь или «@/»): только литералы, Object.freeze литералов, объявления
 *          функций и классов без `extends` импортированного значения, ленивые
 *          геттеры/функции. Встроенные модули node, npm-пакеты и JSON — листья,
 *          в цикл импорта не входят и TDZ не дают. config.ts, manager.ts и
 *          code-index — без исключений (исключений нет вообще).
 *  R24-no-unsafe-cast   — `as never` / `<never>` / `as unknown as T`: 0 в lib, app,
 *          scripts, bench. В tests — только с пометкой `contract-cast:` (в самом
 *          выражении или строкой выше), и общее число не больше baseline
 *          (scripts/guards/baselines/contract-casts.json; число может только
 *          уменьшаться — уменьшение фиксируется правкой baseline).
 *  R25-layers           — слои protocol ← defaults ← config ← (hub, agent, delegate,
 *          code-index) по рёбрам-значениям (рёбра только типов и ленивые
 *          import() не считаются): protocol не импортирует ничего; defaults —
 *          только protocol/defaults; замыкание config.ts не достигает agent/,
 *          delegate/, code-index/; agent/ не импортирует delegate/service. Новые
 *          циклы запрещены: ребро внутри компоненты сильной связности, которого
 *          нет в baseline (scripts/guards/baselines/import-cycles.json), —
 *          нарушение; исчезнувшие рёбра — предупреждение «сократите baseline».
 *  R26-single-pipeline  — `client.callTool(` — только в стадии execute конвейера
 *          ToolCallPipeline (lib/mcp-hub/pipeline/stages/execute.ts, ровно одно
 *          вхождение; этап 7.2). Там же бюджеты §8.4: pipeline.ts ≤ 600 строк,
 *          каждая стадия ≤ 250; менеджер хаба вызывает инструменты только через
 *          конвейер (toolPipeline().run).
 *  R27-import-isolation — тест tests/contracts/import-each-module.test.ts есть,
 *          перечисляет lib/** сам (обход каталога) и не исключает модулей
 *          сверх списка ISOLATION_EXCLUDED с причинами.
 *  R28-mock-original (§5.6) — в tests/** вызов `vi.mock(<модуль>, factory)`, где
 *          модуль резолвится (resolveSpec: относительный путь или «@/») в lib/**,
 *          обязан вызывать importOriginal в теле фабрики: первый параметр
 *          фабрики (любое имя — `importOriginal`, `original`), деструктуризация
 *          `{ importOriginal }` или `importOriginal` из замыкания. Объявленный, но
 *          не вызванный параметр — нарушение. `vi.mock(<модуль>)` без фабрики
 *          (автомок из реального модуля) разрешён. Исключений нет.
 *
 *  R31-no-tool-alias-in-schema (этап 7.2) — имена из TOOL_ALIASES
 *          (lib/mcp-hub/pipeline/aliases.ts) не публикуются: ни свойство
 *          `name: "<алиас>"` в объектах lib/** (определения схем), ни ключ
 *          SYSTEM_TOOL_DEFAULTS. Алиас работает только в стадии resolve.
 *  R32-external-driver (этап 7.4) — /api/mcp — третий водитель конвейера:
 *          адаптер lib/mcp-hub/external-endpoint.ts есть и не длиннее 300 строк
 *          (§2.5); маршрут app/api/mcp/route.ts работает через адаптер
 *          (externalEndpoint) и не сверяет Bearer сам (один общий токен —
 *          timingSafeEqualStrings / auth.token — запрещён: токены только списком
 *          с профилями, §2.3); водитель lib/mcp-hub/external/driver.ts не
 *          импортирует менеджер хаба (вызов — только через порт конвейера).
 *  R33-hub-split (этап 7.5) — McpHubManager разделён (§2.5): manager.ts не
 *          существует; части хаба (HUB_PART_BUDGETS) есть и укладываются в бюджеты
 *          строк; фасад hub.ts без сеттеров-зеркал (set* — только команды
 *          HUB_COMMAND_SETTERS); у классов частей хаба нет полей-зеркал настроек
 *          (HUB_MIRROR_FIELDS); части читают настройки только через порт
 *          (core.settings()) — не импортируют settings-snapshot; во всём lib/**,
 *          app/**, components/**, hooks/**, scripts/**, bench/** (TS-файлы) нет
 *          прямых вызовов и импортов readSettings/readConfig/
 *          experimentEnabled вне settings-snapshot.ts и мест их определения
 *          (config.ts, agent/experiments.ts).
 *  R29-schema-budget (этап 7.6) — снимок схем ядра + системный промпт
 *          (scripts/guards/baselines/core-schemas.json) на каждой из 4 политик
 *          (quality/economy × normal/plan): total ≤ 3000 токенов и visible ≤ 20
 *          (§4.1, §8.4); снимок свежий — sha256 исходников ядра (sources, список
 *          CORE_SCHEMA_SOURCES обязателен целиком) совпадает с записанным
 *          (переводы строк нормализованы). Перезапись — pnpm guard:schemas.
 *  R34-core-tools (этап 7.6) — реестр ядра на месте: TOOL_OVERLAPS
 *          (lib/mcp-hub/defaults/core-tools.ts) не пуст, каждый заменитель —
 *          инструмент ядра; агенту инструменты отдаёт getAgentTools (ядро §4.2,
 *          lib/mcp-hub/tool-core-set.ts), а не прежний гибрид HYBRID_CORE_TOOLS.
 *  R30-no-dead-experiment (этап 7.1) — каждое имя EXPERIMENT_NAMES
 *          (lib/mcp-hub/defaults/experiments.ts) читается в lib/** строковым
 *          литералом вне реестра, и у каждого есть строка решения в
 *          REPORT-ARCH7-AB.md (`| \`имя\` | … | решение |`). Удалённая методика
 *          (REMOVED_EXPERIMENTS) не может остаться в EXPERIMENT_NAMES.
 *  R35-economy-preset (этап 7.6b, ARCH6 §4.4) — настройки экономии свёрнуты в
 *          пресет: вид настроек lib/mcp-hub/agent/core/policy/settings-view.ts
 *          (economySettingsView, applyEconomyPatch) есть; тонких ручек
 *          ECONOMY_KNOBS (defaults/economy-presets.ts) не больше 6; роуты app/**
 *          не зовут resolveTokenEconomy (пресет и переопределения — через settings-view).
 *  R30c-test-only-export (этап 7.6b) — экспорт значения lib/**, который
 *          упоминают только tests/** и verify-scripts/**, обязан быть в
 *          scripts/guards/baselines/test-only-exports.json с причиной (перевод
 *          теста на публичный вход ломает его изоляцию); новый — нарушение,
 *          исчезнувший — предупреждение «сократите baseline».
 *  R30b-no-unused-export (этап 7.1, ARCH6 §6 / прил. A.1) — экспорт значения
 *          (функция, класс, const, enum) из lib/mcp-hub/{agent,delegate,code-index}
 *          упоминается хотя бы в одном другом файле lib/app/components/hooks/
 *          scripts/bench/tests/verify-scripts или корневом; иначе — убрать
 *          `export` (используется только внутри) или удалить. Остальной lib/** —
 *          предупреждение со счётчиком.
 *
 * Те же слои и baseline циклов независимо проверяет dependency-cruiser
 * (scripts/guards/depcruise.mjs): обёртка сверяет его граф с графом R25.
 *
 * Негативный контроль: scripts/guards/negative-control.mjs (pnpm guard:negative).
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export const BASELINE_DIR = "scripts/guards/baselines"
export const ISOLATION_TEST = "tests/contracts/import-each-module.test.ts"
/** Точки, где допустим client.callTool( (до этапа 7.2), и число вхождений. */
export const CALL_TOOL_SITES = { "lib/mcp-hub/pipeline/stages/execute.ts": 1 }
/** ARCH7 §8.4: бюджеты конвейера — ToolCallPipeline ≤ 600 строк, каждая стадия ≤ 250. */
export const PIPELINE_FILE = "lib/mcp-hub/pipeline/pipeline.ts"
export const PIPELINE_STAGES_DIR = "lib/mcp-hub/pipeline/stages/"
export const PIPELINE_BUDGET = 600
export const PIPELINE_STAGE_BUDGET = 250
export const EXPERIMENTS_FILE = "lib/mcp-hub/defaults/experiments.ts"
export const ALIASES_FILE = "lib/mcp-hub/pipeline/aliases.ts"
export const AB_REPORT = "REPORT-ARCH7-AB.md"
/** ARCH7 7.6b (R30c): экспорты lib/**, которые упоминают только тесты, — с причиной (число может только уменьшаться). */
export const TEST_ONLY_EXPORTS_FILE = `${BASELINE_DIR}/test-only-exports.json`
/** ARCH7 7.6b (R35, ARCH6 §4.4): вид настроек экономии для роутов UI и реестр пресетов. */
export const ECONOMY_SETTINGS_VIEW_FILE = "lib/mcp-hub/agent/core/policy/settings-view.ts"
export const ECONOMY_PRESETS_FILE = "lib/mcp-hub/defaults/economy-presets.ts"
export const ECONOMY_KNOBS_MAX = 6
/** ARCH7 §2.5 (этап 7.4): адаптер /api/mcp к ExternalMcpDriver и его бюджет. */
export const EXTERNAL_ENDPOINT_FILE = "lib/mcp-hub/external-endpoint.ts"
export const EXTERNAL_ENDPOINT_BUDGET = 300
export const EXTERNAL_ROUTE_FILE = "app/api/mcp/route.ts"
export const EXTERNAL_DRIVER_FILE = "lib/mcp-hub/external/driver.ts"
/**
 * ARCH7 §2.5, §8.2 строка 7.5: части хаба после разделения McpHubManager и их
 * бюджеты строк. Пять частей — бюджеты ТЗ; фасад hub.ts и вспомогательные hub-* —
 * бюджеты этапа 7.5 (факт + небольшой запас), чтобы фасад не разрастался в новый
 * manager.ts, а части — в новые «бога-объекты».
 */
export const HUB_REMOVED_FILE = "lib/mcp-hub/manager.ts"
export const HUB_FACADE_FILE = "lib/mcp-hub/hub.ts"
export const HUB_PART_BUDGETS = {
  "lib/mcp-hub/server-lifecycle.ts": 900,
  "lib/mcp-hub/server-health.ts": 600,
  "lib/mcp-hub/tool-directory.ts": 700,
  "lib/mcp-hub/external-endpoint.ts": 300,
  "lib/mcp-hub/hub-snapshot.ts": 400,
  "lib/mcp-hub/hub.ts": 280,
  "lib/mcp-hub/hub-core.ts": 120,
  // ARCH7 7.6: инструменты кодового индекса вынесены в hub-code-index-tools.ts (720 → ~470).
  "lib/mcp-hub/hub-builtin-tools.ts": 520,
  "lib/mcp-hub/hub-code-index-tools.ts": 320,
  "lib/mcp-hub/hub-sources.ts": 360,
  "lib/mcp-hub/hub-delegation.ts": 320,
  "lib/mcp-hub/hub-result-shaping.ts": 300,
  "lib/mcp-hub/hub-settings-reactions.ts": 260,
  "lib/mcp-hub/hub-presets.ts": 160,
  "lib/mcp-hub/hub-pipeline-port.ts": 120,
  "lib/mcp-hub/search/tool-search.ts": 200,
}
/** ARCH7 R29 (этап 7.6): снимок схем ядра, бюджеты и исходники, от которых он зависит. */
export const CORE_SCHEMAS_FILE = `${BASELINE_DIR}/core-schemas.json`
export const CORE_SCHEMA_BUDGET = 3000
export const CORE_VISIBLE_BUDGET = 20
export const CORE_SCHEMA_POLICIES = ["quality/normal", "quality/plan", "economy/normal", "economy/plan"]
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
]
export const CORE_TOOLS_FILE = "lib/mcp-hub/defaults/core-tools.ts"
export const CORE_SET_FILE = "lib/mcp-hub/tool-core-set.ts"
/** Инструменты ядра, которыми может быть заменитель в TOOL_OVERLAPS (§4.2). */
const CORE_REPLACEMENTS = ["grep_files", "read_file_range", "code_search", "code_outline", "code_refs", "code_symbol", "apply_patch", "run_command", "batch_call", "recall"]

/** Единственный читатель настроек и места определения сырых читателей (R33). */
export const SETTINGS_READER_ALLOWED = ["lib/mcp-hub/agent/core/policy/settings-snapshot.ts", "lib/mcp-hub/config.ts", "lib/mcp-hub/agent/experiments.ts"]
export const RAW_SETTINGS_READERS = ["readSettings", "readConfig", "experimentEnabled"]
/** Команды хаба, которые пишут настройки с проверкой по живому реестру серверов (не зеркала). */
export const HUB_COMMAND_SETTERS = ["setServerEnabled", "setToolSettings", "setToolOverride"]
/** Имена удалённых зеркал: полем в части хаба им быть нельзя — значение читается из снимка. */
export const HUB_MIRROR_FIELDS = ["allowedDirectories", "dirsEnforced", "allowedOrigins", "originsEnforced", "bashEnabled", "auth", "toolSettings",
  "descriptionMode", "schemaMode", "toolExposureMode", "serverAliases", "activePreset", "lazyStart", "idleShutdownMs", "delegateExternalEnabled",
  "screenshotDiffEnabled", "screenshotMaxWidth", "screenshotJpegQuality", "observationTools", "searchSettings", "memoryGuardSettings",
  "maxResultChars", "cleanResults", "listMaxRows", "agentMaxIterations", "logSinceAuto", "toolListShortenUnchanged", "noiseFilter", "dedupResults"]
/** Каталоги, где неиспользуемый экспорт — нарушение (ARCH6 §6: цель 0); в остальном lib/** — предупреждение. */
export const STRICT_EXPORT_DIRS = ["lib/mcp-hub/agent/", "lib/mcp-hub/delegate/", "lib/mcp-hub/code-index/"]
/** Решение по методике в отчёте A/B: принять / оставить / заморозить / удалить. */
const DECISION_RE = /(?:принят|оставить|оставлен|заморож|удал[её]н|удалить|слит)/i

const CODE_EXT = /\.(?:ts|tsx|mts)$/

/** Рёбра времени выполнения lib/** (статические импорты и реэкспорты, без `import type`/`export type` и `import()`). */
function valueGraphOf(libFiles, importsOfFile, resolveSpec) {
  const graph = new Map()
  for (const rel of libFiles) {
    const edges = []
    for (const imp of importsOfFile(rel)) {
      if (imp.typeOnly) continue
      const target = resolveSpec(rel, imp.spec)
      if (target && target.startsWith("lib/") && CODE_EXT.test(target)) edges.push(target)
    }
    graph.set(rel, [...new Set(edges)])
  }
  return graph
}

/** Граф для сверки с dependency-cruiser (scripts/guards/depcruise.mjs). */
export function libValueGraph({ root, ts }) {
  let graph
  checkArch7({ root, ts, note: () => {}, warn: () => {}, onGraph: g => { graph = g } })
  return graph
}

export function checkArch7({ root, ts, note, warn, onGraph }) {
  const read = rel => fs.readFileSync(path.join(root, rel), "utf8")
  const exists = rel => fs.existsSync(path.join(root, rel))
  const walk = (dir, acc = []) => {
    if (!fs.existsSync(dir)) return acc
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (["node_modules", ".next", ".git", ".cache"].includes(entry.name)) continue
        walk(full, acc)
      } else if (CODE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts")) acc.push(path.relative(root, full).split(path.sep).join("/"))
    }
    return acc
  }
  const files = dir => walk(path.join(root, dir))
  const parsed = new Map()
  const parse = rel => {
    if (!parsed.has(rel)) parsed.set(rel, ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS))
    return parsed.get(rel)
  }
  const lineOf = (sf, node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

  /* --- разрешение импортов проекта ------------------------------------- */
  const resolveSpec = (fromRel, spec) => {
    let base
    if (spec.startsWith("@/")) base = spec.slice(2)
    else if (spec.startsWith(".")) base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec))
    else return null
    const stripped = base.replace(/\.(?:js|ts)$/, "")
    for (const cand of [base, `${stripped}.ts`, `${stripped}.tsx`, `${stripped}.mts`, `${stripped}/index.ts`, `${stripped}/index.tsx`]) {
      if (fs.existsSync(path.join(root, cand)) && fs.statSync(path.join(root, cand)).isFile()) return cand
    }
    return null
  }
  const importsOf = sf => {
    const out = []
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const c = st.importClause
        const names = []
        if (c?.name) names.push({ local: c.name.text, type: c.isTypeOnly })
        if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) names.push({ local: c.namedBindings.name.text, type: c.isTypeOnly })
        if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) for (const el of c.namedBindings.elements) names.push({ local: el.name.text, type: c.isTypeOnly || el.isTypeOnly })
        // verbatimModuleSyntax: стирается только `import type …`; `import { type A }`
        // остаётся в выводе как `import {} from …` — ребро времени выполнения.
        const typeOnly = !!c && c.isTypeOnly
        out.push({ spec: st.moduleSpecifier.text, typeOnly, names })
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        out.push({ spec: st.moduleSpecifier.text, typeOnly: st.isTypeOnly, names: [] })
      }
    }
    return out
  }

  const libFiles = files("lib")

  /* --- R8+ (в): верхний уровень не читает импорты проекта ---------------- */
  for (const rel of libFiles) {
    const sf = parse(rel)
    const locals = new Set()
    for (const imp of importsOf(sf)) {
      const target = resolveSpec(rel, imp.spec)
      if (!target || target.endsWith(".json")) continue
      for (const n of imp.names) if (!n.type) locals.add(n.local)
    }
    if (!locals.size) continue
    const refs = (node, acc) => {
      if (!node) return
      if (ts.isFunctionLike(node)) return // тело исполняется позже
      if (ts.isTypeNode(node)) return
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression?.(node)) return refs(node.expression, acc)
      if (ts.isPropertyAccessExpression(node)) return refs(node.expression, acc)
      if (ts.isPropertyAssignment(node)) { if (ts.isComputedPropertyName(node.name)) refs(node.name.expression, acc); return refs(node.initializer, acc) }
      if (ts.isShorthandPropertyAssignment(node)) { if (locals.has(node.name.text)) acc.push(node.name.text); return }
      if (ts.isIdentifier(node)) { if (locals.has(node.text)) acc.push(node.text); return }
      ts.forEachChild(node, child => refs(child, acc))
    }
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isFunctionDeclaration(st) || ts.isModuleDeclaration(st)) continue
      const acc = []
      if (ts.isClassDeclaration(st)) {
        for (const h of st.heritageClauses ?? []) if (h.token === ts.SyntaxKind.ExtendsKeyword) for (const t of h.types) refs(t.expression, acc)
        for (const m of st.members) {
          const isStatic = (ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static) !== 0
          if (ts.isPropertyDeclaration(m) && isStatic) refs(m.initializer, acc)
          if (ts.isClassStaticBlockDeclaration?.(m)) ts.forEachChild(m.body, child => refs(child, acc))
          if (m.name && ts.isComputedPropertyName(m.name)) refs(m.name.expression, acc)
        }
      } else refs(st, acc)
      if (acc.length) note("R8+-top-level-import-read", rel, lineOf(sf, st), `верхний уровень модуля читает импорт(ы) ${[...new Set(acc)].join(", ")} — сделайте значение ленивым (функция/геттер) или объявите литералом (ARCH7 §5.1, TDZ при цикле)`)
    }
  }

  /* --- R24: приведения, прячущие контракт ------------------------------- */
  const unsafeCasts = sf => {
    const out = []
    const visit = node => {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        let inner = node.expression
        while (ts.isParenthesizedExpression(inner)) inner = inner.expression
        if (node.type.kind === ts.SyntaxKind.NeverKeyword) out.push({ node, kind: "as never" })
        else if ((ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) out.push({ node, kind: "as unknown as" })
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return out
  }
  for (const dir of ["lib", "app", "scripts", "bench"]) {
    for (const rel of files(dir)) {
      const sf = parse(rel)
      for (const c of unsafeCasts(sf)) note("R24-no-unsafe-cast", rel, lineOf(sf, c.node), `\`${c.kind}\` прячет нарушение контракта — аннотация типа, satisfies, стенд tests/helpers/builders.ts или защитник (ARCH7 §5.2)`)
    }
  }
  {
    let total = 0
    const perFile = {}
    for (const rel of [...files("tests"), ...files("verify-scripts")]) {
      const sf = parse(rel)
      const lines = sf.getFullText().split("\n")
      for (const c of unsafeCasts(sf)) {
        total++
        perFile[rel] = (perFile[rel] ?? 0) + 1
        const startLine = sf.getLineAndCharacterOfPosition(c.node.getStart(sf)).line
        const marked = c.node.getText(sf).includes("contract-cast:") || /\/\/\s*contract-cast:\s*\S/.test(lines[startLine] ?? "") || /\/\/\s*contract-cast:\s*\S/.test(lines[startLine - 1] ?? "")
        if (!marked) note("R24-no-unsafe-cast", rel, startLine + 1, `\`${c.kind}\` в тесте без пометки \`contract-cast: <причина>\` (ARCH7 §5.2)`)
      }
    }
    const baselineFile = `${BASELINE_DIR}/contract-casts.json`
    if (!exists(baselineFile)) note("R24-no-unsafe-cast", baselineFile, 0, "нет baseline счётчика contract-cast")
    else {
      const baseline = JSON.parse(read(baselineFile)).max
      if (total > baseline) note("R24-no-unsafe-cast", baselineFile, 0, `приведений contract-cast в тестах ${total} > baseline ${baseline}: счётчик может только уменьшаться — используйте стенды tests/helpers/builders.ts`)
      else if (total < baseline) warn(`[R24-no-unsafe-cast] приведений contract-cast ${total} < baseline ${baseline}: уменьшите ${baselineFile}`)
    }
  }

  /* --- R25: слои и новые циклы ------------------------------------------ */
  const graph = valueGraphOf(libFiles, rel => importsOf(parse(rel)), resolveSpec)
  onGraph?.(graph)
  {
    const P = "lib/mcp-hub/"
    for (const rel of libFiles) {
      const sf = parse(rel)
      for (const imp of importsOf(sf)) {
        const target = resolveSpec(rel, imp.spec)
        if (!target || !target.startsWith("lib/")) continue
        if (rel.startsWith(`${P}protocol/`) && !target.startsWith(`${P}protocol/`)) note("R25-layers", rel, 0, `protocol/ — нижний слой, импорт ${target} запрещён (даже только типов)`)
        if (imp.typeOnly) continue
        if (rel.startsWith(`${P}defaults/`) && !target.startsWith(`${P}defaults/`) && !target.startsWith(`${P}protocol/`)) note("R25-layers", rel, 0, `defaults/ импортирует значение из ${target}: допустимы только protocol/ и defaults/`)
        if (rel.startsWith(`${P}agent/`) && target === `${P}delegate/service.ts`) note("R25-layers", rel, 0, "agent/ не импортирует delegate/service (зависимость агента от делегата, ARCH7 §5.1)")
      }
    }
    // Замыкание config.ts по рёбрам-значениям.
    const start = `${P}config.ts`
    const seen = new Set()
    const stack = [start]
    while (stack.length) for (const next of graph.get(stack.pop()) ?? []) if (!seen.has(next)) { seen.add(next); stack.push(next) }
    for (const reached of seen) {
      if (/^lib\/mcp-hub\/(?:agent|delegate|code-index)\//.test(reached)) note("R25-layers", start, 0, `замыкание импортов config.ts достигает ${reached}: config — слой ниже agent/delegate/code-index (ARCH7 §2.5)`)
    }
    // Циклы: рёбра внутри компонент сильной связности (Тарьян, итеративно).
    let index = 0
    const idx = new Map(), low = new Map(), onStack = new Set(), st = [], comps = []
    for (const v0 of graph.keys()) {
      if (idx.has(v0)) continue
      const work = [[v0, 0]]
      idx.set(v0, index); low.set(v0, index); index++; st.push(v0); onStack.add(v0)
      while (work.length) {
        const frame = work[work.length - 1]
        const [v, i] = frame
        const succ = graph.get(v) ?? []
        if (i < succ.length) {
          frame[1]++
          const w = succ[i]
          if (!graph.has(w)) continue
          if (!idx.has(w)) { idx.set(w, index); low.set(w, index); index++; st.push(w); onStack.add(w); work.push([w, 0]) }
          else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)))
        } else {
          work.pop()
          if (work.length) { const parent = work[work.length - 1][0]; low.set(parent, Math.min(low.get(parent), low.get(v))) }
          if (low.get(v) === idx.get(v)) {
            const comp = []
            let w
            do { w = st.pop(); onStack.delete(w); comp.push(w) } while (w !== v)
            if (comp.length > 1 || (graph.get(v) ?? []).includes(v)) comps.push(new Set(comp))
          }
        }
      }
    }
    const cycleEdges = new Set()
    for (const comp of comps) for (const v of comp) for (const w of graph.get(v) ?? []) if (comp.has(w)) cycleEdges.add(`${v} -> ${w}`)
    const baselineFile = `${BASELINE_DIR}/import-cycles.json`
    const baseline = new Set(exists(baselineFile) ? JSON.parse(read(baselineFile)).edges : [])
    if (!exists(baselineFile)) note("R25-layers", baselineFile, 0, "нет baseline циклов импорта")
    for (const edge of [...cycleEdges].sort()) if (!baseline.has(edge)) note("R25-layers", edge.split(" -> ")[0], 0, `новый цикл импорта: ребро ${edge} замыкает цикл (рёбра типов и import() не считаются; ARCH7 §5.1)`)
    const gone = [...baseline].filter(edge => !cycleEdges.has(edge))
    if (gone.length) warn(`[R25-layers] ${gone.length} рёбер baseline циклов больше не в цикле — сократите ${baselineFile}`)
  }

  /* --- R26: client.callTool( — одна точка исполнения --------------------- */
  {
    const counts = {}
    for (const rel of [...libFiles, ...files("app")]) {
      const sf = parse(rel)
      const visit = node => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "callTool") {
          const target = node.expression.expression
          const name = ts.isIdentifier(target) ? target.text : ts.isPropertyAccessExpression(target) ? target.name.text : ""
          if (name === "client") {
            counts[rel] = (counts[rel] ?? 0) + 1
            if (!(rel in CALL_TOOL_SITES)) note("R26-single-pipeline", rel, lineOf(sf, node), "client.callTool( вне точки исполнения вызова — только стадия execute конвейера (ARCH7 §2.2)")
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    for (const [rel, n] of Object.entries(CALL_TOOL_SITES)) if ((counts[rel] ?? 0) > n) note("R26-single-pipeline", rel, 0, `client.callTool( встречается ${counts[rel]} раз, допустимо ${n}`)
    if (!exists(PIPELINE_FILE)) note("R26-single-pipeline", PIPELINE_FILE, 0, "нет конвейера ToolCallPipeline (ARCH7 §2.2)")
    else if (read(PIPELINE_FILE).split("\n").length > PIPELINE_BUDGET) note("R26-single-pipeline", PIPELINE_FILE, 0, `ToolCallPipeline длиннее ${PIPELINE_BUDGET} строк (ARCH7 §8.4)`)
    for (const rel of libFiles.filter(f => f.startsWith(PIPELINE_STAGES_DIR))) {
      const lines = read(rel).split("\n").length
      if (lines > PIPELINE_STAGE_BUDGET) note("R26-single-pipeline", rel, 0, `стадия конвейера длиннее ${PIPELINE_STAGE_BUDGET} строк (${lines}; ARCH7 §8.4)`)
    }
    // Менеджер хаба исполняет инструменты только через конвейер: прямые вызовы
    // исполнителей серверов в обход toolPipeline() запрещены.
    if (exists(HUB_FACADE_FILE)) {
      const text = read(HUB_FACADE_FILE)
      if (!/this\.toolPipeline\(\)\.run\(/.test(text)) note("R26-single-pipeline", HUB_FACADE_FILE, 0, "callFromEndpoint/callTool обязаны идти через toolPipeline().run (ARCH7 §2.2)")
    }
  }

  /* --- R31: алиасы имён не попадают в схемы ------------------------------- */
  if (!exists(ALIASES_FILE)) note("R31-no-tool-alias-in-schema", ALIASES_FILE, 0, "нет реестра TOOL_ALIASES (ARCH7 §4)")
  else {
    const aliases = new Set()
    const visitAliases = node => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "TOOL_ALIASES") {
        const find = n => { if (ts.isObjectLiteralExpression(n)) { for (const p of n.properties) if (ts.isPropertyAssignment(p)) aliases.add(ts.isStringLiteral(p.name) ? p.name.text : p.name.getText()) } else ts.forEachChild(n, find) }
        find(node)
      }
      ts.forEachChild(node, visitAliases)
    }
    visitAliases(parse(ALIASES_FILE))
    if (!aliases.size) note("R31-no-tool-alias-in-schema", ALIASES_FILE, 0, "TOOL_ALIASES пуст или не разобран")
    for (const rel of libFiles) {
      if (rel === ALIASES_FILE) continue
      const sf = parse(rel)
      const visit = node => {
        if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
          const key = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null
          const parentVar = node.parent.parent && ts.isVariableDeclaration(node.parent.parent) && ts.isIdentifier(node.parent.parent.name) ? node.parent.parent.name.text : null
          if (key === "name" && ts.isStringLiteral(node.initializer) && aliases.has(node.initializer.text)) note("R31-no-tool-alias-in-schema", rel, lineOf(sf, node), `инструмент публикуется под алиасом «${node.initializer.text}» — используйте каноническое имя из TOOL_ALIASES`)
          if (parentVar === "SYSTEM_TOOL_DEFAULTS" && key && aliases.has(key)) note("R31-no-tool-alias-in-schema", rel, lineOf(sf, node), `галочка SYSTEM под алиасом «${key}» — каноническое имя, старые галочки читаются через LEGACY_SYSTEM_NAMES`)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }

  /* --- R32: внешний водитель и адаптер /api/mcp (этап 7.4) -------------- */
  if (!exists(EXTERNAL_ENDPOINT_FILE)) note("R32-external-driver", EXTERNAL_ENDPOINT_FILE, 0, "нет адаптера /api/mcp к ExternalMcpDriver (ARCH7 §2.5)")
  else {
    const lines = read(EXTERNAL_ENDPOINT_FILE).split("\n").length
    if (lines > EXTERNAL_ENDPOINT_BUDGET) note("R32-external-driver", EXTERNAL_ENDPOINT_FILE, 0, `external-endpoint длиннее ${EXTERNAL_ENDPOINT_BUDGET} строк (${lines}; ARCH7 §2.5)`)
  }
  if (!exists(EXTERNAL_DRIVER_FILE)) note("R32-external-driver", EXTERNAL_DRIVER_FILE, 0, "нет ExternalMcpDriver (ARCH7 §2.1)")
  else {
    for (const imp of importsOf(parse(EXTERNAL_DRIVER_FILE))) {
      const target = resolveSpec(EXTERNAL_DRIVER_FILE, imp.spec)
      if (target === HUB_REMOVED_FILE || (target && target !== EXTERNAL_ENDPOINT_FILE && target in HUB_PART_BUDGETS)) note("R32-external-driver", EXTERNAL_DRIVER_FILE, 0, `водитель не импортирует хаб (${target}): вызов идёт через порт конвейера (ExternalHubPort)`)
    }
  }
  if (exists(EXTERNAL_ROUTE_FILE)) {
    const route = read(EXTERNAL_ROUTE_FILE)
    if (!/\bexternalEndpoint\(/.test(route)) note("R32-external-driver", EXTERNAL_ROUTE_FILE, 0, "маршрут /api/mcp обязан работать через адаптер externalEndpoint (lib/mcp-hub/external-endpoint.ts)")
    if (/\btimingSafeEqualStrings\b|\bauth\.token\b/.test(route)) note("R32-external-driver", EXTERNAL_ROUTE_FILE, 0, "маршрут сверяет один общий Bearer — токены только списком с профилями через адаптер (ARCH7 §2.3)")
  }

  /* --- R33: разделение хаба (этап 7.5) ---------------------------------- */
  {
    const RULE = "R33-hub-split"
    if (exists(HUB_REMOVED_FILE)) note(RULE, HUB_REMOVED_FILE, 0, "manager.ts упразднён (ARCH7 §2.5): части хаба — server-lifecycle / server-health / tool-directory / external-endpoint / hub-snapshot, корень композиции — hub.ts")
    for (const [rel, budget] of Object.entries(HUB_PART_BUDGETS)) {
      if (!exists(rel)) { note(RULE, rel, 0, "нет части хаба (ARCH7 §2.5)"); continue }
      const lines = read(rel).split("\n").length
      if (lines > budget) note(RULE, rel, lines, `часть хаба ${lines} строк > бюджета ${budget} (ARCH7 §2.5)`)
    }
    const partFiles = Object.keys(HUB_PART_BUDGETS).filter(exists)
    // Фасад без сеттеров-зеркал; части без полей-зеркал настроек.
    for (const rel of partFiles) {
      const sf = parse(rel)
      const visit = node => {
        if (ts.isClassDeclaration(node)) {
          for (const m of node.members) {
            const name = m.name && (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name)) ? m.name.text.replace(/^#/, "") : null
            if (!name) continue
            if (rel === HUB_FACADE_FILE && ts.isMethodDeclaration(m) && /^set[A-Z]/.test(name) && !HUB_COMMAND_SETTERS.includes(name)) note(RULE, rel, lineOf(sf, m), `сеттер-зеркало ${name} в фасаде хаба — пишите настройку функцией config.ts и вызывайте applySettingsChange (ARCH7 §2.5)`)
            if ((ts.isPropertyDeclaration(m) || ts.isGetAccessorDeclaration(m)) && HUB_MIRROR_FIELDS.includes(name)) note(RULE, rel, lineOf(sf, m), `поле-зеркало настройки «${name}» — читайте значение из снимка порта (core.settings()), ARCH7 §2.5`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      for (const imp of importsOf(sf)) {
        if (resolveSpec(rel, imp.spec) === SETTINGS_READER_ALLOWED[0]) note(RULE, rel, 0, "часть хаба читает настройки в обход порта — только core.settings() / SettingsPort (lib/mcp-hub/settings-port.ts)")
      }
    }
    // 0 прямых readSettings/readConfig/experimentEnabled вне единственного читателя:
    // lib/**, app/**, components/**, hooks/**, а также scripts/** и bench/** (бенч
    // экономии читает методики тем же читателем, что и хаб).
    for (const rel of [...libFiles, ...["app", "components", "hooks", "scripts", "bench"].flatMap(files)]) {
      if (SETTINGS_READER_ALLOWED.includes(rel)) continue
      const sf = parse(rel)
      for (const imp of importsOf(sf)) {
        for (const n of imp.names) if (RAW_SETTINGS_READERS.includes(n.local) && !n.type) note(RULE, rel, 0, `импорт ${n.local} вне agent/core/policy/settings-snapshot.ts — читайте через readHubConfig/readHubUserSettings/readExperiment или порт хаба (ARCH7 §8.2, 7.5)`)
      }
      const visit = node => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && RAW_SETTINGS_READERS.includes(node.expression.text)) note(RULE, rel, lineOf(sf, node), `прямой ${node.expression.text}() вне agent/core/policy/settings-snapshot.ts (ARCH7 §8.2, критерий 7.5)`)
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }

  /* --- R29: схемы ядра + системный промпт в бюджете (этап 7.6) ---------- */
  {
    const RULE = "R29-schema-budget"
    if (!exists(CORE_SCHEMAS_FILE)) note(RULE, CORE_SCHEMAS_FILE, 0, "нет снимка схем ядра — pnpm guard:schemas (ARCH7 §8.4)")
    else {
      let snap = null
      try { snap = JSON.parse(read(CORE_SCHEMAS_FILE)) } catch { note(RULE, CORE_SCHEMAS_FILE, 0, "снимок схем ядра не разбирается как JSON") }
      if (snap) {
        for (const key of CORE_SCHEMA_POLICIES) {
          const row = snap.policies?.[key]
          if (!row) { note(RULE, CORE_SCHEMAS_FILE, 0, `в снимке нет политики ${key}`); continue }
          if (!(Number(row.total) <= CORE_SCHEMA_BUDGET)) note(RULE, CORE_SCHEMAS_FILE, 0, `${key}: схемы ядра + системный промпт ${row.total} токенов > ${CORE_SCHEMA_BUDGET} (ARCH7 §4.1)`)
          if (!(Number(row.visible) <= CORE_VISIBLE_BUDGET)) note(RULE, CORE_SCHEMAS_FILE, 0, `${key}: видимых инструментов ${row.visible} > ${CORE_VISIBLE_BUDGET} (ARCH7 §4.1)`)
          if (Array.isArray(row.tools) && row.tools.length !== Number(row.visible)) note(RULE, CORE_SCHEMAS_FILE, 0, `${key}: visible ${row.visible} не совпадает со списком инструментов (${row.tools.length})`)
          if (Number(row.total) !== Number(row.schemaTokens) + Number(row.promptTokens)) note(RULE, CORE_SCHEMAS_FILE, 0, `${key}: total ≠ schemaTokens + promptTokens`)
        }
        const sources = Array.isArray(snap.sources) ? snap.sources : []
        for (const rel of CORE_SCHEMA_SOURCES) if (!sources.includes(rel)) note(RULE, CORE_SCHEMAS_FILE, 0, `снимок не учитывает исходник ${rel}`)
        const missing = sources.filter(rel => !exists(rel))
        if (missing.length) note(RULE, CORE_SCHEMAS_FILE, 0, `исходники снимка отсутствуют: ${missing.join(", ")}`)
        else {
          const hash = crypto.createHash("sha256")
          for (const rel of sources) hash.update(`${rel}\u0000${read(rel).replace(/\r\n/g, "\n")}\u0001`)
          if (hash.digest("hex") !== snap.sourcesHash) note(RULE, CORE_SCHEMAS_FILE, 0, "снимок схем ядра устарел: исходники изменились — перезапишите pnpm guard:schemas и проверьте бюджет (ARCH7 R29)")
        }
      }
    }
  }

  /* --- R34: реестр ядра инструментов (этап 7.6) ------------------------- */
  {
    const RULE = "R34-core-tools"
    if (!exists(CORE_TOOLS_FILE)) note(RULE, CORE_TOOLS_FILE, 0, "нет реестра ядра инструментов (ARCH7 §4)")
    else {
      const sf = parse(CORE_TOOLS_FILE)
      const overlaps = []
      const visit = node => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "TOOL_OVERLAPS") {
          const find = n => { if (ts.isObjectLiteralExpression(n)) { for (const p of n.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) overlaps.push([ts.isStringLiteral(p.name) ? p.name.text : p.name.getText(), p.initializer.text]) } else ts.forEachChild(n, find) }
          find(node)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      if (!overlaps.length) note(RULE, CORE_TOOLS_FILE, 0, "TOOL_OVERLAPS пуст: дубли функций ядра не скрываются (ARCH7 §4.1)")
      for (const [hidden, by] of overlaps) if (!CORE_REPLACEMENTS.includes(by)) note(RULE, CORE_TOOLS_FILE, 0, `TOOL_OVERLAPS: «${hidden}» скрывается инструментом «${by}», который не входит в ядро §4.2`)
    }
    if (!exists(CORE_SET_FILE)) note(RULE, CORE_SET_FILE, 0, "нет сборки ядра инструментов агента (ARCH7 §4.2)")
    const directory = "lib/mcp-hub/tool-directory.ts"
    if (exists(directory)) {
      const text = read(directory)
      if (!/buildAgentCoreSet\(/.test(text)) note(RULE, directory, 0, "выдача агенту обязана идти через buildAgentCoreSet (ядро §4.2)")
      if (/forAgent\s*&&\s*lazy\)\s*return\s+this\.hybridSet\(/.test(text)) note(RULE, directory, 0, "агенту отдаётся прежний гибрид HYBRID_CORE_TOOLS вместо ядра §4.2")
    }
    const wiring = "lib/mcp-hub/agent/wiring.ts"
    if (exists(wiring) && !/getAgentTools\(/.test(read(wiring))) note(RULE, wiring, 0, "listTools агента — manager.getAgentTools (ядро §4.2)")
  }

  /* --- R35: настройки экономии — пресет и ≤ 6 ручек (этап 7.6b, ARCH6 §4.4) - */
  {
    const RULE = "R35-economy-preset"
    if (!exists(ECONOMY_SETTINGS_VIEW_FILE)) note(RULE, ECONOMY_SETTINGS_VIEW_FILE, 0, "нет вида настроек экономии для роутов UI (ARCH6 §4.4: policy/settings-view.ts)")
    else {
      const text = read(ECONOMY_SETTINGS_VIEW_FILE)
      for (const fn of ["economySettingsView", "applyEconomyPatch"]) if (!new RegExp(`export function ${fn}\\b`).test(text)) note(RULE, ECONOMY_SETTINGS_VIEW_FILE, 0, `нет экспорта ${fn} (вид и правка настроек экономии для роутов UI)`)
    }
    if (!exists(ECONOMY_PRESETS_FILE)) note(RULE, ECONOMY_PRESETS_FILE, 0, "нет реестра пресетов экономии (ARCH6 §4.4)")
    else {
      let knobs = null
      const visit = node => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "ECONOMY_KNOBS") {
          const find = n => { if (ts.isArrayLiteralExpression(n)) { knobs = n.elements.length; return } ts.forEachChild(n, find) }
          find(node)
        }
        ts.forEachChild(node, visit)
      }
      visit(parse(ECONOMY_PRESETS_FILE))
      if (knobs === null) note(RULE, ECONOMY_PRESETS_FILE, 0, "не найден массив ECONOMY_KNOBS")
      else if (knobs > ECONOMY_KNOBS_MAX) note(RULE, ECONOMY_PRESETS_FILE, 0, `тонких ручек экономии ${knobs} > ${ECONOMY_KNOBS_MAX} (ARCH6 §4.4: пресет и не более 6 ручек)`)
    }
    // Роуты UI работают с пресетом через settings-view, а не через резолвер профиля.
    for (const rel of files("app")) {
      const sf = parse(rel)
      const visit = node => {
        if (ts.isIdentifier(node) && node.text === "resolveTokenEconomy") note(RULE, rel, lineOf(sf, node), "роут UI зовёт resolveTokenEconomy — используйте economySettingsView / economyProfileOf / applyEconomyPatch (agent/core/policy/settings-view.ts, ARCH6 §4.4)")
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }

  /* --- R30: нет мёртвых методик ----------------------------------------- */
  if (!exists(EXPERIMENTS_FILE)) note("R30-no-dead-experiment", EXPERIMENTS_FILE, 0, "нет реестра методик")
  else {
    const sf = parse(EXPERIMENTS_FILE)
    const arrayOf = name => {
      for (const st of sf.statements) {
        if (!ts.isVariableStatement(st)) continue
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer) continue
          let init = d.initializer
          while (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init) || ts.isParenthesizedExpression(init)) init = init.expression
          if (ts.isArrayLiteralExpression(init)) return init.elements.flatMap(e => ts.isStringLiteral(e) ? [e.text] : ts.isObjectLiteralExpression(e) ? e.properties.flatMap(p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "name" && ts.isStringLiteral(p.initializer) ? [p.initializer.text] : []) : [])
        }
      }
      return null
    }
    const names = arrayOf("EXPERIMENT_NAMES")
    const removed = arrayOf("REMOVED_EXPERIMENTS") ?? []
    if (!names) note("R30-no-dead-experiment", EXPERIMENTS_FILE, 0, "не найден массив EXPERIMENT_NAMES")
    else {
      // Строковые литералы lib/** вне реестра (комментарии не считаются).
      const used = new Set()
      for (const rel of libFiles) {
        if (rel === EXPERIMENTS_FILE) continue
        const visit = node => { if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) used.add(node.text); ts.forEachChild(node, visit) }
        visit(parse(rel))
      }
      const report = exists(AB_REPORT) ? read(AB_REPORT).split("\n") : null
      if (!report) note("R30-no-dead-experiment", AB_REPORT, 0, "нет отчёта A/B с решением по каждой методике (ARCH7 §8.2, этап 7.7; строки решений заводятся с этапа 7.1)")
      const decided = name => report?.some(line => line.trimStart().startsWith("|") && line.includes("`" + name + "`") && DECISION_RE.test(line))
      for (const name of names) {
        if (!used.has(name)) note("R30-no-dead-experiment", EXPERIMENTS_FILE, 0, `методика «${name}» нигде в lib/** не читается (experimentEnabled/readExperiment) — удалите её из EXPERIMENT_NAMES (ARCH7 §3.1)`)
        if (report && !decided(name)) note("R30-no-dead-experiment", AB_REPORT, 0, `нет строки решения по методике «${name}» (\`| \`${name}\` | … | принять/заморозить/удалить |\`)`)
        if (removed.includes(name)) note("R30-no-dead-experiment", EXPERIMENTS_FILE, 0, `методика «${name}» помечена удалённой (REMOVED_EXPERIMENTS), но осталась в EXPERIMENT_NAMES`)
      }
      for (const name of removed) if (report && !decided(name)) note("R30-no-dead-experiment", AB_REPORT, 0, `нет строки решения по удалённой методике «${name}»`)
    }
  }

  /* --- R30b: нет неиспользуемых экспортов -------------------------------- */
  {
    // Упоминания имён по всем исходникам: идентификаторы и слова внутри строк
    // (сканер TypeScript, комментарии пропускаются); не-TS файлы — словами.
    const mentions = new Map() // имя → Set(файлов)
    const add = (word, rel) => { let set = mentions.get(word); if (!set) mentions.set(word, set = new Set()); set.add(rel) }
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true)
    const corpusDirs = ["lib", "app", "components", "hooks", "scripts", "bench", "tests", "verify-scripts"]
    const textFiles = dir => {
      const acc = []
      const stack = [path.join(root, dir)]
      while (stack.length) {
        const cur = stack.pop()
        if (!fs.existsSync(cur)) continue
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name)
          if (entry.isDirectory()) { if (!["node_modules", ".next", ".git", ".cache"].includes(entry.name)) stack.push(full) }
          else if (/\.(?:ts|tsx|mts|cts|mjs|cjs|js|json|sh)$/.test(entry.name)) acc.push(path.relative(root, full).split(path.sep).join("/"))
        }
      }
      return acc
    }
    const corpus = [...corpusDirs.flatMap(textFiles), ...fs.readdirSync(root).filter(f => /\.(?:ts|mts|mjs|cjs|js|json)$/.test(f) && fs.statSync(path.join(root, f)).isFile())]
    for (const rel of corpus) {
      // Мутации негативного контроля перечисляют имена-приманки — не упоминание;
      // baseline гардов (в том числе список экспортов только для тестов, R30c) — тоже.
      if (rel === "scripts/guards/negative-controls.json" || rel.startsWith(`${BASELINE_DIR}/`)) continue
      const text = read(rel)
      if (/\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/.test(rel)) {
        scanner.setText(text)
        scanner.setLanguageVariant(rel.endsWith(".tsx") ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard)
        for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
          if (kind === ts.SyntaxKind.Identifier) add(scanner.getTokenValue(), rel)
          else if (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral || kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle || kind === ts.SyntaxKind.TemplateTail) for (const w of scanner.getTokenValue().match(/[A-Za-z_$][\w$]*/g) ?? []) add(w, rel)
        }
      } else for (const w of new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? [])) add(w, rel)
    }
    let soft = 0
    // R30c (этап 7.6b): экспорт, который упоминают ТОЛЬКО тесты, — в baseline с причиной.
    const isTestFile = f => f.startsWith("tests/") || f.startsWith("verify-scripts/")
    const testOnlyAllowed = exists(TEST_ONLY_EXPORTS_FILE) ? (JSON.parse(read(TEST_ONLY_EXPORTS_FILE)).exports ?? {}) : null
    if (!testOnlyAllowed) note("R30c-test-only-export", TEST_ONLY_EXPORTS_FILE, 0, "нет baseline экспортов только для тестов (ARCH7 7.6b)")
    const testOnlySeen = new Set()
    for (const rel of libFiles) {
      const sf = parse(rel)
      const exported = []
      const isExported = n => (ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export) !== 0
      for (const st of sf.statements) {
        if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name && isExported(st)) exported.push({ name: st.name.text, node: st })
        else if (ts.isEnumDeclaration(st) && isExported(st)) exported.push({ name: st.name.text, node: st })
        else if (ts.isVariableStatement(st) && isExported(st)) for (const d of st.declarationList.declarations) { if (ts.isIdentifier(d.name)) exported.push({ name: d.name.text, node: st }) }
        else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) if (!el.isTypeOnly) exported.push({ name: el.name.text, node: st })
      }
      for (const { name, node } of exported) {
        const others = [...(mentions.get(name) ?? [])].filter(f => f !== rel)
        if (others.length && others.every(isTestFile) && testOnlyAllowed) {
          const key = `${rel}#${name}`
          testOnlySeen.add(key)
          if (!Object.prototype.hasOwnProperty.call(testOnlyAllowed, key)) note("R30c-test-only-export", rel, lineOf(sf, node), `экспорт «${name}» используют только тесты — переведите тест на публичный вызов и снимите export, либо (если это ломает изоляцию теста) внесите в ${TEST_ONLY_EXPORTS_FILE} с причиной`)
          else if (typeof testOnlyAllowed[key] !== "string" || testOnlyAllowed[key].trim().length < 8) note("R30c-test-only-export", TEST_ONLY_EXPORTS_FILE, 0, `у записи «${key}» нет причины`)
        }
        if (others.length) continue
        if (STRICT_EXPORT_DIRS.some(dir => rel.startsWith(dir))) note("R30b-no-unused-export", rel, lineOf(sf, node), `экспорт «${name}» никто не импортирует — уберите export (используется только внутри) или удалите (ARCH6 §6, прил. A.1)`)
        else soft++
      }
    }
    if (soft) warn(`[R30b-no-unused-export] ${soft} неиспользуемых экспортов вне agent/delegate/code-index (lib/**) — кандидаты на удаление`)
    if (testOnlyAllowed) {
      const stale = Object.keys(testOnlyAllowed).filter(key => !testOnlySeen.has(key))
      if (stale.length) warn(`[R30c-test-only-export] ${stale.length} записей baseline больше не экспорты только для тестов — сократите ${TEST_ONLY_EXPORTS_FILE}: ${stale.slice(0, 5).join(", ")}`)
    }
  }

  /* --- R27: тест изолированного импорта покрывает lib/** ------------------ */
  if (!exists(ISOLATION_TEST)) note("R27-import-isolation", ISOLATION_TEST, 0, "нет теста изолированного импорта каждого модуля lib/** (ARCH7 §5.1)")
  else {
    const text = read(ISOLATION_TEST)
    if (!/readdirSync\(/.test(text) || !/path\.join\(\s*ROOT\s*,\s*["'`]lib["'`]\s*\)/.test(text)) note("R27-import-isolation", ISOLATION_TEST, 0, "тест должен перечислять модули сам — обход каталога lib/ (readdirSync от path.join(ROOT, \"lib\")), без ручного списка")
    if (!/vi\.resetModules\(\)/.test(text)) note("R27-import-isolation", ISOLATION_TEST, 0, "каждый модуль импортируется в свежем реестре: vi.resetModules() перед import")
    const block = /ISOLATION_EXCLUDED[^=]*=\s*(?:new Map(?:<[^>]*>)?\()?\[([\s\S]*?)\]\)?\s*\n/.exec(text)
    const excluded = block ? [...block[1].matchAll(/\[\s*["'`]([^"'`]+)["'`]\s*,\s*["'`]([^"'`]{8,})["'`]\s*\]/g)] : []
    const allowed = JSON.parse(exists(`${BASELINE_DIR}/import-isolation-excluded.json`) ? read(`${BASELINE_DIR}/import-isolation-excluded.json`) : "[]")
    for (const [, file] of excluded) {
      if (!allowed.includes(file)) note("R27-import-isolation", ISOLATION_TEST, 0, `исключение ${file} не зафиксировано в ${BASELINE_DIR}/import-isolation-excluded.json`)
      if (!exists(file)) note("R27-import-isolation", ISOLATION_TEST, 0, `исключён несуществующий модуль ${file}`)
    }
  }

  /* --- R28: vi.mock модулей lib/** — только с importOriginal (§5.6) ------- */
  const unwrap = node => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node))) node = node.expression
    return node
  }
  const isViMock = node => {
    const callee = unwrap(node.expression)
    return ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "vi" && callee.name.text === "mock"
  }
  const mockSpecOf = arg => {
    const node = unwrap(arg)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    // vi.mock(import("…"), factory) — тот же модуль, типизированная форма vitest.
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) return node.arguments[0].text
    return null
  }
  /** Имена, под которыми фабрика получает importOriginal: первый параметр (любое имя) или `{ importOriginal: x }`. */
  const importOriginalNames = factory => {
    const names = new Set(["importOriginal"]) // в т.ч. из замыкания
    const first = factory.parameters[0]
    if (first && ts.isIdentifier(first.name)) names.add(first.name.text)
    if (first && ts.isObjectBindingPattern(first.name)) {
      for (const el of first.name.elements) {
        const key = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : null
        if (key === "importOriginal" && ts.isIdentifier(el.name)) names.add(el.name.text)
      }
    }
    return names
  }
  const callsAny = (body, names) => {
    let found = false
    const visit = node => {
      if (found) return
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression)
        if (ts.isIdentifier(callee) && names.has(callee.text)) { found = true; return }
      }
      ts.forEachChild(node, visit)
    }
    visit(body)
    return found
  }
  for (const rel of files("tests")) {
    const sf = parse(rel)
    const visit = node => {
      if (ts.isCallExpression(node) && isViMock(node) && node.arguments.length >= 2) {
        const spec = mockSpecOf(node.arguments[0])
        const target = spec && resolveSpec(rel, spec)
        if (target && target.startsWith("lib/")) {
          const factory = unwrap(node.arguments[1])
          if (!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) note("R28-mock-original", rel, lineOf(sf, node), `vi.mock(${spec}) — фабрика модуля lib/** должна быть функцией-литералом с importOriginal (ARCH7 §5.6)`)
          else if (!callsAny(factory.body, importOriginalNames(factory))) note("R28-mock-original", rel, lineOf(sf, node), `vi.mock фабрика модуля lib/** без importOriginal — частичный мок расходится с реальным модулем (ARCH7 §5.6): ${spec} → ${target}; верните { ...(await importOriginal<typeof import("${spec}")>()), … }`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
}
