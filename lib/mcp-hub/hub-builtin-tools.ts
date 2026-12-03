/**
 * ARCH7 §2.5 (этап 7.5): встроенные инструменты хаба — часть бывшего
 * McpHubManager, исполнители стадии execute конвейера (HubPipelinePort).
 *
 * Здесь: grep_files / read_file_range (единый читатель, §4.2) / apply_patch (с
 * проверкой синтаксиса до записи, §4.2) / rollback_edits / recall, консоль
 * run_command, batch_call и повтор edit_file с допуском по пробелам.
 * Инструменты кодового индекса (code_*, repo_map) — hub-code-index-tools.ts
 * (этап 7.6). Разрешённые каталоги и галочка их применения читаются из снимка
 * порта на каждый вызов.
 */
import fs from "node:fs"
import fsPromises from "node:fs/promises"
import { stat } from "node:fs/promises"
import path from "node:path"
import { stableArgsKey } from "./result-cache"
import { DEFAULT_READ_CHUNK, recallPatternText } from "./result-store"
import { type BatchStepOutcome, combineBatchResults, parseBatchArgs } from "./batch-call"
import { CODE_INDEX_TOOL_NAMES, grepFiles, readFileRange } from "./native-tools"
import { codeIndexFor } from "./code-index/service"
import { APPLY_PATCH_TOOL_NAME, applyPatch, formatPatchRanges, type PatchIO } from "./apply-patch-tool"
import { applyBatch, type AtomicWriteOp } from "./fs/atomic-writer"
import { BASH_TOOL_NAME, runCommandDetailed } from "./bash-tool"
import { PROCESS_META_KEY, parseProcessOutcome } from "./process-outcome"
import { findDisallowedPath } from "./path-guard"
import { CodeIndexTools } from "./hub-code-index-tools"
import { ExperimentTools } from "./experiment-tools"
import { patchSyntaxRegressions } from "./patch-syntax-gate"
import { runPostToolBatchHooks } from "./pipeline/hooks"
import { READ_WINDOW_ALTERNATIVE, READ_WINDOW_DEFAULT } from "./defaults/core-tools"
import { buildCorrectedEditArgs, singleEditArgs, whitespaceTolerantMatch } from "./edit-tolerance"
import { ResourceGate } from "./resource-gate"
import { consumerProfileOf } from "./pipeline/profile"
import { countResultChars } from "./pipeline/result-text"
import { browserPanelContext } from "./agent/browser-panel-context"
import type { HubCore } from "./hub-core"

export class BuiltinTools {
  /** Инструменты кодового индекса (этап 7.6: вынесены из этого модуля). */
  private readonly codeIndex: CodeIndexTools
  /** Экспериментальные инструменты агента X4/X10 (этап 7.6b, за методиками). */
  private readonly experiments: ExperimentTools

  constructor(private readonly core: HubCore) {
    this.codeIndex = new CodeIndexTools(core)
    this.experiments = new ExperimentTools(core)
  }

  /** Тяжёлые операции хаба (консоль): не больше двух одновременно. */
  readonly heavyOperations = new ResourceGate(2)

  /**
   * Executes a hub-native tool (grep_files / read_file_range) in-process.
   * Same post-processing as downstream calls: cleanup, then per-tool size cap
   * (curated under the pseudo-server "hub" in DEFAULT_TOOL_RESULT_LIMITS).
   */
  async callNativeTool(name: string, args: Record<string, unknown>) {
    // ТЗ-4 (аудит c6, N-01): база относительных путей встроенных инструментов —
    // каталог ПРОЕКТА чата из контекста панели (browserPanelContext.projectDir),
    // а не process.cwd()/allowedDirectories[0]. Внешний /api/mcp без контекста
    // проекта сохраняет прежнее поведение (cwd процесса хаба).
    const panelProjectDir = browserPanelContext.getStore()?.projectDir
    const s = this.core.settings()
    if (this.experiments.handles(name)) return this.experiments.runScript(args)
    // ТЗ-3 (B11): пакетные правки файлов —Codex V4A / unified diff, атомарно.
    // Ошибки разбора/границ/совпадения ханков — PreExecutionError ДО записи:
    // журнал действий снимает запись, recovery не блокируется.
    if (name === APPLY_PATCH_TOOL_NAME) {
      // ТЗ-АРХ-1 §3.8: запись — через единый AtomicFileWriter.applyBatch
      // (временные .hubtmp-*, in-memory снимки, откат #1..#(k-1) при I/O-ошибке
      // на #k). План applyPatch по-прежнему считается ДО первой записи: все
      // проверки путей/ханков бросают PreExecutionError раньше записи; CRLF
      // обрабатывается планировщиком (стиль EOL файла сохраняется).
      const staged: AtomicWriteOp[] = []
      const stagingIo: PatchIO = {
        read: p => fs.readFileSync(p, "utf8"),
        exists: p => fs.existsSync(p),
        realpath: p => fs.realpathSync(p),
        write: (p, content) => { staged.push({ path: p, content }) },
        remove: p => { staged.push({ path: p, remove: true }) },
      }
      const outcome = applyPatch(args, { allowedDirectories: s.allowedDirectories, dirsEnforced: s.dirsEnforced, defaultCwd: panelProjectDir, io: stagingIo })
      // ARCH7 §4.2 (X6, методика patch-syntax-check): разбор новых текстов в памяти
      // ДО записи — новая синтаксическая ошибка оставляет файлы как были.
      if (this.core.experiment("patch-syntax-check")) patchSyntaxRegressions(staged, stagingIo)
      applyBatch(staged)
      // ARCH7 7.1: диапазоны правки в новом файле — одной строкой (бывшая методика post-patch-status).
      const lines = outcome.files.map(file => {
        const ranges = formatPatchRanges(file.ranges)
        return `- ${file.path}: ${file.action === "moved" ? "обновлён и перемещён" : file.action === "added" ? "создан" : file.action === "deleted" ? "удалён" : "обновлён"} (${file.hunks} ханк(ов))${ranges ? `; ${ranges}` : ""}`
      })
      const head = `Патч применён атомарно: ${outcome.files.length} файл(ов).`
      this.core.logger.info(null, `apply_patch: ${outcome.files.length} файл(ов) — ${outcome.files.map(f => `${f.path}:${f.action}`).join(", ")}`)
      // c19 (P1 §5.1 #4) + ARCH7 §2.2 (стадия post): мгновенная инвалидация
      // индекса после патча — для всех потребителей одинаково (у чата сессия
      // дополнительно переиндексирует файл синхронно).
      this.markCodeIndexFilesDirty(outcome.files.map(file => file.path))
      const result = { content: [{ type: "text" as const, text: [head, ...lines].join("\n") }] }
      this.core.usageStats.record("hub", name, { rawChars: countResultChars(result), sentChars: countResultChars(result) })
      return result
    }
    // ДЕ25: откат правок делегированной задачи по требованию заказчика-модели.
    // Идёт через тот же сервис-метод, что и REST-кнопка в UI, поэтому поведение
    // и идемпотентность у обеих поверхностей одинаковые.
    if (name === "rollback_edits") {
      const taskId = typeof args.taskId === "string" ? args.taskId : ""
      if (!taskId) throw new Error('rollback_edits: требуется параметр "taskId"')
      const service = this.core.delegation.getDelegateService()
      // Пул мог быть ещё не поднят с диска (свежий процесс): без ожидания
      // откат сообщал бы «задача не найдена» вместо реальной работы.
      await service.ensureTasksLoaded()
      const outcome = service.rollbackTask(taskId)
      if (!outcome) {
        this.core.logger.warn(null, `rollback_edits(${taskId}): задача не найдена в пуле`)
        return {
          content: [
            {
              type: "text" as const,
              text: `Task "${taskId}" is not in the pool anymore, so its baseline snapshots are gone. Rollback unavailable.`,
            },
          ],
          isError: true,
        }
      }
      const lines = outcome.files.map((f) => `- ${f.path}: ${f.result}`)
      const head = outcome.alreadyRolledBack
        ? `Task "${taskId}": edits were already rolled back, nothing to undo.`
        : outcome.files.length === 0
          ? `Task "${taskId}": no file edits were recorded.`
          : `Task "${taskId}": restored ${outcome.restored} of ${outcome.files.length} file(s) to their pre-task state.`
      this.core.logger.info(null, `rollback_edits(${taskId}): восстановлено ${outcome.restored}/${outcome.files.length}`)
      // ТЗ «Гибридный кодовый индекс», Точка 1: откат = запись файлов — индекс
      // обновляется немедленно (фоново), чтобы чтения графа видели старые тела.
      if (s.codeIndex.enabled) {
        const rolledBack = outcome.files.filter((f) => f.result === "restored").map((f) => f.path)
        if (rolledBack.length) {
          const serviceRoot = panelProjectDir ?? s.allowedDirectories[0] ?? process.cwd()
          try {
            const root = await fsPromises.realpath(serviceRoot)
            void codeIndexFor(root, () => this.core.settings().codeIndex).reindexFilesNow(rolledBack).catch(() => {})
          } catch { /* индекс обновится по statSync-проверке при чтении */ }
        }
      }
      return { content: [{ type: "text" as const, text: [head, ...lines].join("\n") }] }
    }
    // Пагинация: отдаём кусок ранее обрезанного результата из хранилища —
    // без повторного вызова исходного инструмента (ТЗ п.1).
    if (name === "recall") {
      const id = typeof args.id === "string" ? args.id : ""
      if (!id) throw new Error('recall: требуется параметр "id" (из маркера обрезки)')
      // ARCH7 7.6b: recall {id, pattern} — строки по подстроке (дайджест снимка страницы внешнему клиенту).
      if (typeof args.pattern === "string" && args.pattern) {
        const full = this.core.resultStore.readAll(id, browserPanelContext.getStore()?.chatId)
        if (full) return { content: [{ type: "text" as const, text: recallPatternText(full.text, args.pattern.slice(0, 500), typeof args.limit === "number" ? Math.max(1, Math.min(200, Math.floor(args.limit))) : undefined) }] }
      }
      const offset = typeof args.offset === "number" ? args.offset : 0
      const limit = typeof args.limit === "number" ? args.limit : DEFAULT_READ_CHUNK
      const chunk = this.core.resultStore.read(id, offset, limit, browserPanelContext.getStore()?.chatId)
      if (!chunk) {
        this.core.logger.warn(null, `recall: результат id="${id}" не найден (устарел или неверный id)`)
        return {
          content: [
            {
              type: "text" as const,
              text: `[Результат id="${id}" недоступен в текущем чате: id неверный, чат удалён или истёк TTL внешнего результата. Не повторяй действие с побочными эффектами ради восстановления; чтение можно безопасно повторить.]`,
            },
          ],
        }
      }
      const footer =
        chunk.nextOffset === null
          ? `\n\n[Конец результата ${chunk.tool} (символы ${chunk.offset}–${chunk.offset + chunk.text.length} из ${chunk.total}).]`
          : `\n\n[Показаны символы ${chunk.offset}–${chunk.offset + chunk.text.length} из ${chunk.total}. Дальше: recall {id:"${id}", offset:${chunk.nextOffset}}.]`
      this.core.logger.info(null, `recall(${id}): отдан кусок ${chunk.offset}–${chunk.offset + chunk.text.length}/${chunk.total}`)
      const result = { content: [{ type: "text" as const, text: chunk.text + footer }] }
      this.core.usageStats.record("hub", name, { rawChars: chunk.text.length, sentChars: countResultChars(result) })
      return result
    }

    // ТЗ «Гибридный кодовый индекс»: символьная навигация Contour 1.
    // Исполняется в контексте проекта чата (browserPanelContext.projectDir),
    // путь проходит path-guard, чтение — из readonly SQLite/overlay.
    if (CODE_INDEX_TOOL_NAMES.has(name)) {
      const outcome = await this.codeIndex.call(name, args, panelProjectDir, s.dirsEnforced ? s.allowedDirectories : [])
      this.core.usageStats.record("hub", name, { rawChars: countResultChars(outcome), sentChars: countResultChars(outcome) })
      return outcome
    }

    // TTL-кэш для read_file_range с mtime в ключе: правка файла инвалидирует
    // кэш автоматически, а повторное чтение того же диапазона — мгновенно.
    let cacheKey: string | null = null
    const builtinProfile = consumerProfileOf(browserPanelContext.getStore())
    if (builtinProfile.kind !== "chat" && name === "read_file_range" && typeof args.path === "string") {
      try {
        const fileStat = await stat(path.resolve(args.path))
        // c15 (аудит c14, C14-3, дыра 3): вариант чистки зависит от потребителя
        // (воркеру — без капа, внешнему контуру — с усечением), поэтому признак
        // воркера входит в ключ: кэш не протекает между контурами.
        cacheKey = `hub__read_file_range::${stableArgsKey(args)}::${fileStat.mtimeMs}:${fileStat.size}${builtinProfile.kind === "worker" ? "#worker" : ""}`
        const cached = this.core.ttlCache.get(cacheKey)
        if (cached !== undefined) {
          const chars = countResultChars(cached)
          this.core.usageStats.record("hub", name, { rawChars: chars, sentChars: chars, cacheHit: true })
          this.core.logger.info(null, `read_file_range: ответ из TTL-кэша хаба (файл не менялся)`)
          return cached
        }
      } catch {
        cacheKey = null // файл недоступен — пусть readFileRange вернёт свою ошибку
      }
    }

    this.core.logger.info(null, `Вызов встроенного инструмента: ${name}`)
    try {
      // Снятая галочка директорий = проверка путей выключена. Встроенные инструменты
      // трактуют ПУСТОЙ список как «ограничений нет», поэтому передаём именно его.
      const guardDirs = s.dirsEnforced ? s.allowedDirectories : []
      // ARCH7 §4.2: единый читатель — без диапазона файл целиком (≤ 400 строк;
      // крупнее — целиком внешнему клиенту и при включённом индексе, где скелет
      // уже отдал Skeleton Guard водителя), окно 120 строк (X5: 200).
      // X10 (structural-grep): mode "ast" — сопоставитель по AST или честный отказ.
      const structural = name === "grep_files" ? this.experiments.structuralMatcher(args) : undefined
      if (typeof structural === "string") return { content: [{ type: "text" as const, text: structural }] }
      const text =
        name === "grep_files"
          ? await grepFiles(args, guardDirs, panelProjectDir, structural)
          : await readFileRange(args, guardDirs, panelProjectDir, {
            fullRead: builtinProfile.kind === "external" || s.codeIndex.enabled ? "whole" : "window",
            window: this.core.experiment("read-window-200") ? READ_WINDOW_ALTERNATIVE : READ_WINDOW_DEFAULT,
          })
      const result = { content: [{ type: "text" as const, text }] }
      // c15 (аудит c14, C14-3, дыра 3): воркеру — только безпотерьная чистка,
      // без символного капа: файл срезается токеновым лимитом воркера (14k) с
      // собственным art_-указателем, а не символным потолком менеджера с чужим
      // read_result, которого у воркера нет.
      const processed = this.core.shaping.processBuiltinResult(name, result)
      if (cacheKey) this.core.ttlCache.set(cacheKey, processed, 5 * 60_000)
      this.core.usageStats.record("hub", name, { rawChars: text.length, sentChars: countResultChars(processed) })
      return processed
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.core.logger.error(null, `Ошибка вызова ${name}: ${message}`)
      throw err
    }
  }

  /**
   * Выполняет команду в оболочке хоста. Кэширования здесь нет намеренно: команда
   * может менять состояние машины, и отдавать «прошлый ответ» было бы неверно.
   */
  async callBashTool(args: Record<string, unknown>, signal?: AbortSignal) {
    const command = typeof args.command === "string" ? args.command : ""
    // c15 (аудит c14, C14-3, дыра 3): см. callNativeTool — воркер режет и
    // дочитывает вывод сам (art_ + recall), менеджер не капит.
    const profile = consumerProfileOf(browserPanelContext.getStore())
    const s = this.core.settings()
    this.core.logger.info(null, `Вызов консоли: ${command.slice(0, 120)}`)
    try {
      const { text, process: processOutcome } = await this.heavyOperations.run(() => runCommandDetailed(args, {
        allowedDirectories: s.allowedDirectories,
        dirsEnforced: s.dirsEnforced,
        signal,
        // c17 (аудит c16, D-06): cwd по умолчанию — каталог ПРОЕКТА из контекста
        // панели (как у grep_files/read_file_range/apply_patch), а не
        // allowedDirectories[0]: при нескольких открытых проектах хаба
        // команда без явного args.cwd исполнялась в чужом проекте.
        defaultCwd: browserPanelContext.getStore()?.projectDir,
        // ТЗ(13) H2: полный вывод больших команд уходит в result-store чата
        // (или во временное хранилище вне чата), в контекст — дайджест.
        filterStore: full => this.core.resultStore.store(`hub__${BASH_TOOL_NAME}`, full, browserPanelContext.getStore()?.chatId),
        // ТЗ-3 (B1, дефект D-01): в агентском чате у модели НЕТ read_result
        // (toolsForTurn его вырезает) — подвал дайджеста обязан вести на
        // recall. Внешний контур /api/mcp сохраняет прежний текст.
        // c15 (аудит c14, C14-3, дыра 3): воркер — тот же случай: read_result у
        // него нет, а recall читает полный вывод через readArtifact.
        recallMode: profile.recallArchive === "session" ? "agent" : "mcp",
      }), signal)
      // ТЗ V39-02: исход процесса — СТРУКТУРОЙ в _meta, до дайджеста/обрезки и
      // независимо от isError MCP (вызов инструмента успешен, даже если
      // процесс завершился ненулевым кодом).
      const result = { content: [{ type: "text" as const, text }], _meta: { [PROCESS_META_KEY]: processOutcome } }
      // c19 (аудит, P1 §5.1 #4): успешная консольная команда могла переписать
      // любые файлы проекта (prettier/eslint --fix/git checkout) — сбрасываем
      // троттлинг скана индекса (bumpDirtyEpoch): следующий запрос к индексу
      // делает полный stat-diff, а не ждёт 30-секундный lastScanAt. Контур
      // агента не дублируем — его команды закрываются statSync-проверками чтений.
      // ТЗ V39-04: команды агента больше НЕ пропускаются — пути эффекта
      // команды неизвестны, поэтому инвалидируется весь релевантный проект
      // (statSync-проверки чтений не чинили глобальную выдачу поиска).
      this.markCodeIndexDirtyAll()
      // c15 (аудит c14, C14-3, дыра 3): воркеру — дайджест с чисткой, но БЕЗ
      // символного капа менеджера: токеновый лимит команд (4k) и recall воркер
      // делает сам (art_ + recall).
      const processed = this.core.shaping.processBuiltinResult(BASH_TOOL_NAME, result)
      this.core.usageStats.record("hub", BASH_TOOL_NAME, {
        rawChars: text.length,
        sentChars: countResultChars(processed),
      })
      return processed
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.core.logger.error(null, `Ошибка вызова ${BASH_TOOL_NAME}: ${message}`)
      throw err
    }
  }

  /**
   * batch_call executor: runs a list of tool calls hub-side and returns ONE
   * combined result — turning N model turns of a known chain into 1.
   * Sequential mode preserves order (mandatory for stateful targets like a
   * browser page); parallel mode is for independent read-only calls.
   * Each step is dispatched through callFromEndpoint, so it gets the exact
   * same routing, default-args injection, cleanup and per-tool size caps as a
   * standalone call. Nested batch_call is rejected by parseBatchArgs.
   */
  async callBatch(args: Record<string, unknown>, opts?: { external?: boolean; signal?: AbortSignal }) {
    const { calls, mode, stopOnError } = parseBatchArgs(args)
    this.core.logger.info(null, `batch_call: ${calls.length} шаг(ов), режим ${mode}`)

    const runStep = async (step: { name: string; arguments?: Record<string, unknown> }): Promise<BatchStepOutcome> => {
      try {
        const result = (await this.core.callFromEndpoint(step.name, step.arguments, opts)) as {
          content?: unknown
          isError?: boolean
          _meta?: Record<string, unknown>
        }
        const content = Array.isArray(result?.content) ? result.content : []
        const stepProcess = parseProcessOutcome(result?._meta?.[PROCESS_META_KEY]) ?? undefined
        if (result?.isError) {
          const firstText = content.find((b: Record<string, unknown>) => b?.type === "text") as
            | { text?: string }
            | undefined
          return { name: step.name, status: "error", content, error: firstText?.text?.slice(0, 200), ...(stepProcess ? { process: stepProcess } : {}) }
        }
        return { name: step.name, status: "ok", content, ...(stepProcess ? { process: stepProcess } : {}) }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { name: step.name, status: "error", content: [], error: message }
      }
    }

    let outcomes: BatchStepOutcome[]
    if (mode === "parallel") {
      outcomes = await Promise.all(calls.map(runStep))
    } else {
      outcomes = []
      let failed = false
      for (const step of calls) {
        if (failed && stopOnError) {
          outcomes.push({ name: step.name, status: "skipped", content: [] })
          continue
        }
        const outcome = await runStep(step)
        if (outcome.status === "error") failed = true
        outcomes.push(outcome)
      }
    }

    const errors = outcomes.filter((o) => o.status === "error").length
    this.core.logger.info(
      null,
      errors === 0
        ? `batch_call: все ${calls.length} шаг(ов) выполнены`
        : `batch_call: ${errors} шаг(ов) с ошибкой из ${calls.length}`,
    )
    const combined = combineBatchResults(outcomes)
    // ARCH7 §2.6 (7.6): у внешнего клиента пачка — это batch_call; хук PostToolBatch
    // проекта — один прогон после неё (чат и воркер гоняют его после своей пачки ответа).
    const profile = consumerProfileOf(browserPanelContext.getStore())
    const hookNote = profile.kind === "external" ? await runPostToolBatchHooks(profile.hooks, calls, profile.projectDir, opts?.signal).catch(() => null) : null
    const content = hookNote ? [...combined.content, { type: "text" as const, text: hookNote }] : combined.content
    return {...combined,content,_meta:{"mcp-hub/callOutcomes":outcomes.map((outcome,index)=>({call:{name:calls[index].name,arguments:calls[index].arguments ?? {}},ok:outcome.status==='ok',...(outcome.process ? {process:outcome.process} : {})}))}}
  }

  /** Инвалидация индекса после пишущих инструментов (hub-code-index-tools.ts). */
  markCodeIndexFilesDirty(paths: string[]): void {
    this.codeIndex.markFilesDirty(paths)
  }

  /** Консольная команда могла переписать любые файлы — полный stat-diff при следующем запросе к индексу. */
  markCodeIndexDirtyAll(): void {
    this.codeIndex.markDirtyAll()
  }

  /**
   * Ревью c4 (P1, «правка файлов»): повтор edit_file с допуском по пробелам.
   *
   * Читает целевой файл (путь уже прошёл guard разрешённых директорий в
   * callTool), находит единственное совпадение oldText с точностью до
   * пробельных серий и повторяет вызов с ТОЧНЫМ текстом из файла. Одна
   * попытка; при неоднозначности/отсутствии совпадения возвращает null —
   * вызывающий оставляет исходную ошибку сервера.
   */
  async retryEditWithWhitespaceTolerance(
    serverName: string,
    callArgs: Record<string, unknown> | undefined,
    invoke: (overrideArgs?: Record<string, unknown>) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    try {
      const s = this.core.settings()
      const edit = singleEditArgs(callArgs)
      if (!edit) return null
      // ТЗ-3 (B2): основной резолвер — resolveLocalFilePath (file://-URI,
      // Windows-буквы дисков, проверка границ findDisallowedPath);
      // относительные пути перебираем по allowedDirectories.
      const bases = s.allowedDirectories.length ? s.allowedDirectories : [process.cwd()]
      const candidates: string[] = []
      const direct = this.resolveLocalFilePath(edit.path)
      if (direct) candidates.push(direct)
      if (path.isAbsolute(edit.path)) {
        const resolved = path.resolve(edit.path)
        if (!candidates.includes(resolved)) candidates.push(resolved)
      } else {
        for (const base of bases) {
          const resolved = path.resolve(base, edit.path)
          if (!candidates.includes(resolved)) candidates.push(resolved)
        }
      }
      let fileText: string | null = null
      for (const candidate of candidates) {
        try {
          if (!s.dirsEnforced || findDisallowedPath({ path: candidate }, s.allowedDirectories, s.dirsEnforced) === null) {
            const stat = fs.statSync(candidate)
            if (stat.isFile() && stat.size <= 8 * 1024 * 1024) { fileText = fs.readFileSync(candidate, "utf8"); break }
          }
        } catch { /* следующий кандидат */ }
      }
      if (fileText === null) return null
      const corrected = whitespaceTolerantMatch(fileText, edit.oldText)
      if (corrected === null || corrected === edit.oldText) return null
      // ТЗ-3 (B2): повтор собирается через buildCorrectedEditArgs — исправленный
      // oldText подставляется в тот ключ и на тот уровень (верхний уровень или
      // edits[0]), откуда был прочитан; dryRun и прочие поля сохраняются.
      const correctedArgs = buildCorrectedEditArgs(callArgs, corrected)
      if (!correctedArgs) return null
      this.core.logger.info(serverName, `edit_file: допуск по пробелам — oldText скорректирован под файл (${edit.oldText.length} → ${corrected.length} символов), повторяю вызов`)
      signal?.throwIfAborted()
      const result = await invoke(correctedArgs)
      this.core.logger.info(serverName, "edit_file: правка применена с допуском по пробелам")
      return result
    } catch (error) {
      this.core.logger.warn(serverName, `edit_file: допуск по пробелам не сработал — ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * ДЕ25: путь из аргументов инструмента → абсолютный путь локального файла,
   * либо null, если файл не наш.
   *
   * null возвращается для удалённых MCP-серверов (путь относится к ЧУЖОЙ ФС) и
   * для путей вне разрешённых каталогов. Проверку прав переиспользуем ту же
   * (`findDisallowedPath`), которой закрыт обычный вызов инструмента, — иначе
   * снапшот мог бы прочитать файл, читать который хабу не разрешено.
   */
  resolveLocalFilePath(raw: string): string | null {
    const value = raw.trim()
    if (!value) return null
    let candidate = value
    if (/^file:\/\//i.test(candidate)) {
      try {
        candidate = decodeURIComponent(new URL(candidate).pathname)
        if (/^\/[a-zA-Z]:/.test(candidate)) candidate = candidate.slice(1)
      } catch {
        return null
      }
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      // http(s)/прочие схемы — это не файл на нашем диске.
      return null
    }
    // ТЗ-4 (аудит c6, N-02): относительные пути (в т.ч. из заголовков apply_patch)
    // резолвятся от каталога ПРОЕКТА чата, а не от cwd процесса: иначе дифф/откат
    // по пути «a.ts» искали файл в корне хаба и возвращали null/unavailable.
    const abs = path.resolve(browserPanelContext.getStore()?.projectDir ?? process.cwd(), candidate)
    const s = this.core.settings()
    if (findDisallowedPath(abs, s.allowedDirectories, s.dirsEnforced) !== null) return null
    return abs
  }
}
