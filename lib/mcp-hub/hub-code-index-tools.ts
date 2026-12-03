/**
 * ARCH7 §2.5, §4.2 (этап 7.6): инструменты кодового индекса — исполнители
 * стадии execute (code_outline / code_search / code_refs(depth) / code_symbol /
 * repo_map), TTL-кэш внешнего контура и инвалидация индекса после записей.
 * Вынесено из hub-builtin-tools.ts (720 строк на 7.5 — долг разбора на 7.6).
 */
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { stableArgsKey } from "./result-cache"
import { codeIndexFor } from "./code-index/service"
import { routeByExtension, projectIsPureWebNode, EXTERNAL_CODE_MCP } from "./code-index/hybrid-code-router"
import { isPathAllowed } from "./path-guard"
import { consumerProfileOf } from "./pipeline/profile"
import { countResultChars } from "./pipeline/result-text"
import { browserPanelContext } from "./agent/browser-panel-context"
import type { HubCore } from "./hub-core"

/**
 * ТЗ-АРХ-2 (P1 / B-07) / ТЗ-АРХ-3 (§3.2.4, тест 12): ЧИСТАЯ функция ключа
 * TTL-кэша code-index. projectRoot — часть ключа: два проекта с одинаковыми
 * относительными путями и совпавшим mtimeMs:size больше не делят один
 * элемент кэша (раньше ответ чужого проекта мог отдаваться параллельной
 * ветке delegate_explore другого проекта).
 */
export function codeIndexCacheKeyFor(name: string, args: Record<string, unknown>, argPath: string, projectRoot: string): string | null {
  if (!argPath) return null
  // Графовые запросы: результат зависит от рёбер/символов ДРУГИХ файлов —
  // mtime-ключ по одному пути даёт устаревшие ответы (B-07).
  if (name === "code_refs" || name === "repo_map") return null
  try {
    const resolved = path.resolve(projectRoot, argPath)
    const fileStat = fs.statSync(resolved)
    if (name === "code_outline" && fileStat.isDirectory()) return null
    // ТЗ-АРХ-4-АУДИТ (P2-02): файловый outline с секцией импортёров (дефолт
    // includeImports=true) зависит от рёбер ДРУГИХ файлов — mtime собственного
    // файла не замечает их правок (устаревшие imported_by из TTL-кэша).
    if (name === "code_outline" && args.includeImports !== false) return null
    return `hub__${name}::${projectRoot}::${stableArgsKey(args)}::${fileStat.mtimeMs}:${fileStat.size}`
  } catch {
    return null
  }
}
export class CodeIndexTools {
  constructor(private readonly core: HubCore) {}

  /**
   * ТЗ «Гибридный кодовый индекс», Точка 6.2: TTL-кэш кодовых запросов внешнего
   * контура с ключом (tool, args, mtime:size) — параллельные ветки
   * delegate_explore получают мгновенный ответ, пока файл не менялся.
   *
   * ТЗ-АРХ-1 §3.15.6 (фикс B-07): argPath резолвится строго относительно
   * projectRoot (не process.cwd() — при нескольких открытых проектах ключ
   * строился по чужому файлу и кэш протекал между проектами), а файловый
   * mtime-кэш ОТКЛЮЧЁН для графовых и директорных запросов: code_refs /
   * code_impact / repo_map и code_outline на директории зависят от графа ВСЕГО
   * проекта — mtime одного файла не инвалидирует их результаты.
   */
  codeIndexCacheKey(name: string, args: Record<string, unknown>, argPath: string, projectRoot: string): string | null {
    if (consumerProfileOf(browserPanelContext.getStore()).kind === "chat") return null // чат — без кэша (индекс и так локален)
    return codeIndexCacheKeyFor(name, args, argPath, projectRoot)
  }

  /**
   * ТЗ-c18 v2 (этап B), ARCH7 §4.2: исполнение code_outline / code_search /
   * code_refs(depth) / code_symbol / repo_map (code_impact — алиас code_refs). Корень индекса — каталог проекта чата из
   * контекста панели (как у grep_files/apply_patch); пути проходят path-guard.
   * Выдача — только НОВЫЕ tool-сообщения: system-prompt и история не меняются
   * (инвариант Zero-Rewrite / Prompt-Cache).
   */
  async call(
    name: string,
    args: Record<string, unknown>,
    panelProjectDir: string | undefined,
    guardDirs: string[],
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
    const s = this.core.settings()
    const settings = s.codeIndex
    if (!settings.enabled) {
      return { content: [{ type: "text", text: "[Кодовый индекс выключен в настройках хаба (Поведение агента → Гибридный кодовый индекс). Пользуйся grep_files/read_file_range.]" }] }
    }
    const root = panelProjectDir ?? guardDirs[0] ?? process.cwd()
    let projectRoot: string
    try {
      projectRoot = await fsPromises.realpath(root)
    } catch {
      projectRoot = path.resolve(root)
    }
    const service = codeIndexFor(projectRoot, () => settings)
    const argPath = typeof args.path === "string" ? args.path : ""
    const resolveGuarded = (raw: string): string => {
      const resolved = path.resolve(projectRoot, raw)
      if (guardDirs.length > 0 && !isPathAllowed(resolved, guardDirs)) {
        throw new Error(`Доступ запрещён: путь "${raw}" вне разрешённых директорий`)
      }
      return resolved
    }
    // Точка 6.2: TTL-кэш внешнего контура (mtime в ключе — правка инвалидирует).
    // B-07: ключ строится от projectRoot, а не process.cwd().
    const cacheKey = this.codeIndexCacheKey(name, args, argPath, projectRoot)
    if (cacheKey) {
      const cached = this.core.ttlCache.get(cacheKey)
      if (cached !== undefined) {
        const hit = cached as { content: Array<{ type: "text"; text: string }> }
        this.core.usageStats.record("hub", name, { rawChars: countResultChars(hit), sentChars: countResultChars(hit), cacheHit: true })
        this.core.logger.info(null, `${name}: ответ из TTL-кэша хаба (файл не менялся)`)
        return hit
      }
    }
    let text: string
    try {
      if (name === "code_outline") {
        if (!argPath) throw new Error('code_outline: требуется параметр "path"')
        const resolved = resolveGuarded(argPath)
        // ТЗ §2.1: гибридная маршрутизация по расширению — не-веб языки либо
        // направляются во внешний codebase-memory-mcp (его инструменты уже в
        // наборе модели), либо детерминированная подсказка БЕЗ PreExecutionError.
        const externalServer = s.config.mcpServers[EXTERNAL_CODE_MCP]
        let decision = routeByExtension(argPath, {
          externalCodeMcpEnabled: !!externalServer && externalServer.enabled !== false,
          lazyExternalMcp: settings.hybridLazyExternalMcp,
        })
        // §2.3 hybridLazyExternalMcp: на чистом Web/Node-проекте внешний контур
        // не поднимается и не предлагается — 0 МБ дочерних процессов.
        if (decision.contour === "external" && settings.hybridLazyExternalMcp && projectIsPureWebNode(projectRoot)) {
          decision = { contour: "hint", message: "[Проект — чистый Web/Node: внешний анализатор кода не поднимается (экономия ~184 МБ ОЗУ). Используй grep_files/read_file_range.]" }
        }
        if (decision.contour === "hint" && !fs.existsSync(resolved)) {
          text = decision.message ?? ""
        } else if (decision.contour === "external" && !fs.existsSync(resolved)) {
          text = decision.message ?? ""
        } else {
          // ТЗ-c18 v2 §6.1 (аудит c19, P2): параметры схемы прокидываются в сервис
          // (раньше молча отбрасывались): exportedOnly/maxDepth/maxFiles/includeImports.
          text = (await service.getOutline(resolved, {
            exportedOnly: args.exportedOnly === true,
            maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : undefined,
            maxFiles: typeof args.maxFiles === "number" ? args.maxFiles : undefined,
            includeImports: typeof args.includeImports === "boolean" ? args.includeImports : undefined,
          })) ?? decision.message ?? `[Файл не индексируется встроенным ядром (поддержка: .html/.htm/.ejs/.hbs/.vue/.svelte/.css/.scss/.less/.js/.mjs/.cjs/.jsx/.ts/.tsx/.md/.py). Для .go/.rs и других языков используй grep_files или подключи пресет codebase-memory-mcp]`
        }
      } else if (name === "repo_map") {
        // Аудит c22 (P1-6): getRepoMap() подключён как инструмент repo_map —
        // раньше метод был мёртвым кодом (юнит-тест есть, вызовов в рантайме
        // 0). Кэшируемая карта репозитория ~1-2k токенов: центральные модули
        // по взвешенной центральности + ключевые экспорты (Claude Code/Aider
        // Cursor practice). Результат живёт в истории хода (стабильный префикс).
        text = (await service.getRepoMap({
          maxTokens: typeof args.maxTokens === "number" ? args.maxTokens : undefined,
          focusPaths: typeof args.focusPath === "string" && args.focusPath ? [args.focusPath] : undefined,
        })) ?? "[карта репозитория недоступна: индекс ещё строится или проект пуст]"
      } else if (name === "code_search") {
        const query = typeof args.query === "string" ? args.query : ""
        if (!query) throw new Error('code_search: требуется параметр "query"')
        if (argPath) resolveGuarded(argPath)
        // ТЗ-c18 v2 §6.2 (аудит c19, P2): path и exportedOnly доходят до сервиса.
        text = await service.searchSymbols(query, {
          lang: typeof args.lang === "string" ? args.lang : undefined,
          kind: typeof args.kind === "string" ? args.kind : undefined,
          hasInlineStyle: args.hasInlineStyle === true,
          hasInlineHandler: args.hasInlineHandler === true,
          path: argPath || undefined,
          exportedOnly: args.exportedOnly === true,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        })
      } else if (name === "code_refs") {
        const symbol = typeof args.symbol === "string" ? args.symbol : ""
        const target = typeof args.target === "string" ? args.target : ""
        if (!argPath && !symbol && !target) throw new Error('code_refs: нужен хотя бы один из параметров path/symbol/target')
        let resolvedPath: string | undefined
        let routedHint = ""
        if (argPath) {
          resolvedPath = resolveGuarded(argPath)
          // Гибридная маршрутизация (как у code_outline): .go/.rs не адресуются
          // встроенным ядром — детерминированная подсказка без PreExecutionError.
          const externalServer = s.config.mcpServers[EXTERNAL_CODE_MCP]
          const decision = routeByExtension(argPath, {
            externalCodeMcpEnabled: !!externalServer && externalServer.enabled !== false,
            lazyExternalMcp: settings.hybridLazyExternalMcp,
          })
          // ТЗ-АРХ-4-АУДИТ (P2-02): external-контур — тот же честный
          // редирект: раньше external игнорировался, встроенный getRefs
          // возвращал null, и модель видела ЛОЖНОЕ «символ не найден»
          // для языка, который встроенное ядро не индексирует вовсе.
          if (decision.contour === "hint" || decision.contour === "external") routedHint = decision.message ?? ""
        }
        // ТЗ-c18 v2 §6.3 (аудит c19, P2): direction/depth/includeLexical/maxNodes
        // прокидываются; {symbol} без path — глобальный поиск определений (P1).
        const direction = args.direction === "dependents" || args.direction === "dependencies" || args.direction === "both" ? args.direction : undefined
        text = routedHint || ((await service.getRefs(resolvedPath, {
          symbol: symbol || undefined,
          target: target || undefined,
          direction,
          depth: typeof args.depth === "number" ? args.depth : undefined,
          includeBody: typeof args.includeBody === "boolean" ? args.includeBody : undefined,
          includeLexical: args.includeLexical === true,
          maxRefs: typeof args.maxRefs === "number" ? args.maxRefs : undefined,
          maxNodes: typeof args.maxNodes === "number" ? args.maxNodes : undefined,
        })) ?? (symbol
          ? `[Символ "${symbol}" не найден в ${argPath ?? "индексе"}. Проверь имя через code_outline/code_search.]`
          : target
            ? `[Цель "${target}" не найдена в графе зависимостей.]`
            : `[Файл "${argPath}" не найден в индексе (первая индексация могла не завершиться).]`))
      } else {
        // code_symbol (ARCH7 §4.2): точное тело символа; code_impact — алиас code_refs(depth: 2) в resolve.
        const symbol = typeof args.symbol === "string" ? args.symbol : ""
        if (!argPath || !symbol) throw new Error('code_symbol: требуются параметры "path" и "symbol"')
        const resolved = resolveGuarded(argPath)
        text = (await service.getSymbolSnippet(resolved, symbol)) ?? `[Символ "${symbol}" не найден в ${argPath}. Проверь имя через code_outline/code_search.]`
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.core.logger.warn(null, `${name}: ${message}`)
      // ТЗ-АРХ-1 §3.7.2 (фикс B-07): исключение ALWAYS отдаётся как
      // { isError: true, content: [...] } — раньше «фальшивый успех» не
      // срабатывал на consecToolFails/loopGuard и обманывал Zero-Probe.
      const result = { content: [{ type: "text" as const, text: `ОШИБКА ИНСТРУМЕНТА: ${message}` }], isError: true as const }
      // Ошибку режет только хаб внешнему клиенту (чату и воркеру — как есть).
      return consumerProfileOf(browserPanelContext.getStore()).caps === "consumer" ? result : this.core.shaping.truncateResult("hub", name, this.core.shaping.cleanResult(result))
    }
    // ТЗ V39-04: глобальные графовые/поисковые результаты при неполном
    // покрытии индекса помечаются (и пустые, и непустые) и дополняются
    // ОГРАНИЧЕННЫМ лексическим fallback по файлам — источнику истины.
    let coverageIncomplete = false
    if (["repo_map", "code_search", "code_refs"].includes(name)) {
      try {
        const svc = service
        const note = svc.coverageNote()
        if (note) {
          coverageIncomplete = true
          const needle = typeof args.query === "string" && args.query ? args.query : typeof args.symbol === "string" && args.symbol ? args.symbol : typeof args.target === "string" ? args.target : ""
          const fallback = needle && name !== "repo_map" ? svc.lexicalFallback(needle) : { hits: [], truncated: false }
          const fallbackText = fallback.hits.length
            ? `\n[лексический fallback по файлам (≤${fallback.hits.length} совпадений${fallback.truncated ? ", обход ограничен" : ""}):]\n${fallback.hits.join("\n")}`
            : needle && name !== "repo_map" ? `\n[лексический fallback: совпадений «${needle}» в ограниченном обходе нет${fallback.truncated ? " (обход ограничен — используй grep_files/read_file_range)" : ""}]` : ""
          if (!text.includes(note)) text = `${text}\n${note}`
          text += fallbackText
        }
      } catch { /* индекс недоступен — пометку дать нечем, результат как есть */ }
    }
    const result = { content: [{ type: "text" as const, text }] }
    this.core.logger.info(null, `${name}: ${argPath || String(args.query ?? args.target ?? "")} → ${text.length} символов`)
    // c15-паттерн: агентскому чату — как есть (агентский art_ сам хранит полное),
    // воркеру — только чистка, внешнему контуру — чистка + символный кап.
    const processed = this.core.shaping.processBuiltinResult(name, result)
    // Точка 6.2: в TTL-кэш ложится ОБРАБОТАННЫЙ результат (как у read_file_range).
    // ТЗ V39-04: результат неполного покрытия не кэшируется.
    if (cacheKey && !coverageIncomplete) this.core.ttlCache.set(cacheKey, processed, 5 * 60_000)
    return processed
  }

  /**
   * c19 (аудит, P1 §5.1 #4): мгновенная инвалидация индекса кода после пишущих
   * инструментов внешнего контура. Контур Coding Agent не дублируем — session.ts
   * сам делает reindexFilesNow после вызова (те же пути, тот же сервис).
   * Относительные пути резолвятся от каталога проекта контура (как сам патч).
   */
  markFilesDirty(paths: string[]): void {
    if (!paths.length) return
    try {
      const s = this.core.settings()
      const settings = s.codeIndex
      if (!settings.enabled) return
      const base = browserPanelContext.getStore()?.projectDir ?? s.allowedDirectories[0] ?? process.cwd()
      const absolute = paths.map(p => (path.isAbsolute(p) ? p : path.resolve(base, p))).slice(0, 12)
      void fsPromises.realpath(base)
        .then(root => codeIndexFor(root, () => settings).reindexFilesNow(absolute))
        .catch(() => { /* индекс не должен ронять вызов */ })
    } catch { /* ignore */ }
  }

  /**
   * c19 (аудит, P1 §5.1 #4): консольная команда могла переписать любые файлы —
   * сбрасываем троттлинг скана (bumpDirtyEpoch), следующий запрос к индексу
   * делает полный stat-diff вместо ожидания 30-секундного lastScanAt.
   */
  markDirtyAll(): void {
    try {
      const s = this.core.settings()
      const settings = s.codeIndex
      if (!settings.enabled) return
      const base = browserPanelContext.getStore()?.projectDir ?? s.allowedDirectories[0] ?? process.cwd()
      void fsPromises.realpath(base)
        .then(root => codeIndexFor(root, () => settings).bumpDirtyEpoch())
        .catch(() => { /* ignore */ })
    } catch { /* ignore */ }
  }
}
