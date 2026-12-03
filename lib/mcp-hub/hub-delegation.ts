/**
 * ARCH7 §2.5 (этап 7.5): мост хаба к подсистеме делегирования (hub__delegate /
 * hub__task_status / hub__delegate_explore, §5) — часть бывшего McpHubManager.
 *
 * Здесь: ленивая инициализация DelegateService и DelegateHost (воркер и Coding
 * Agent вызывают инструменты через тот же конвейер callFromEndpoint), снапшоты
 * файлов задач (ДЕ25), вотчер llm-providers.json и диспетчер meta-инструментов
 * делегирования. Настройки гейта по ОЗУ хост читает из снимка порта на каждый
 * запрос — пользователь меняет порог в UI без перезапуска хаба.
 */
import { watch, type FSWatcher } from "node:fs"
import path from "node:path"
import { buildNativeTools } from "./native-tools"
import { PROCESS_META_KEY, parseProcessOutcome, type ProcessOutcome } from "./process-outcome"
import { DelegateService } from "./delegate/service"
import { classifyWriteCall, type FileBaseline, type LineDiff, type RestoreResult } from "./delegate/file-edits"
import { SnapshotStore } from "./delegate/snapshot-store"
import type { DelegateHost, HostToolResult } from "./delegate/host"
import { buildExploreDelegateRequest, parseDelegateArgs } from "./delegate/meta"
import { providersConfigPath } from "./delegate/providers-config"
import type { DelegateResponse } from "./delegate/types"
import type { ToolDef } from "./protocol"
import { availableMemoryMb, processRssMb } from "./system-memory"
import { effectiveCalls } from "./effective-calls"
import { fileScope } from "./agent/file-observations"
import { browserPanelContext } from "./agent/browser-panel-context"
import { aliasTarget } from "./pipeline/aliases"
import { agentReaderAlias, hiddenByOverlap } from "./defaults/core-tools"
import type { HubCore } from "./hub-core"
import type { MemoryGuardSettings } from "./types"

/** Debounce вотчера llm-providers.json: fs.watch шлёт несколько событий на одно сохранение. */
const PROVIDERS_WATCH_DEBOUNCE_MS = 300

export class DelegateBridge {
  constructor(private readonly core: HubCore) {}

  /**
   * ДЕ25: baseline-снапшоты файлов, тронутых задачами делегирования. Живут
   * здесь, потому что хаб — единственное место, где сходятся чокпоинт вызова
   * инструментов (`runTool`) и знание разрешённых каталогов.
   */
  private readonly snapshots = new SnapshotStore()
  /** Подсистема делегирования подзадач слабым LLM-воркерам (hub__delegate). Ленивая инициализация. */
  service: DelegateService | null = null
  /** Host-адаптер, разделяемый делегатом и Coding Agent (см. getDelegateHost). */
  private host: DelegateHost | null = null
  /** Вотчер llm-providers.json: горячая перезагрузка реестра провайдеров (§8). */
  private providersWatcher: FSWatcher | null = null
  private providersReloadTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * Ленивая инициализация DelegateService. Строит DelegateHost-адаптер поверх
   * менеджера: воркер вызывает инструменты через ту же callFromEndpoint (со всей
   * чисткой/капом), screenshot-класс берётся из ToolClassifier, крупные выхлопы
   * кладутся в общий result-store как артефакты. При первом обращении заводит
   * вотчер llm-providers.json для горячей перезагрузки реестра.
   */
  getDelegateService(): DelegateService {
    if (this.service) return this.service
    const host: DelegateHost = {
      runTool: async (prefixedName, args, signal, context): Promise<HostToolResult> => {
        const invoke = () => this.core.callFromEndpoint(prefixedName, args, { signal })
        const res = (await (context ? browserPanelContext.run(context, invoke) : invoke())) as {
          content?: unknown
          isError?: boolean
          _meta?: {"mcp-hub/callOutcomes"?: HostToolResult['callOutcomes']; "mcp-hub/process"?: unknown}
        }
        const content = Array.isArray(res?.content) ? (res.content as HostToolResult["content"]) : []
        const raw=res?._meta?.['mcp-hub/callOutcomes']
        const callOutcomes=Array.isArray(raw) ? raw.filter(item=>item && typeof item.ok==='boolean' && typeof item.call?.name==='string' && item.call.arguments && typeof item.call.arguments==='object' && !Array.isArray(item.call.arguments)) : undefined
        // ТЗ V39-02: прямой вызов — _meta процесса; развёрнутый (batch/call_tool) —
        // process каждого шага. Один формат для агента и воркера.
        const processes = [parseProcessOutcome(res?._meta?.[PROCESS_META_KEY]), ...(callOutcomes ?? []).map(item => parseProcessOutcome(item.process))].filter((p): p is ProcessOutcome => p !== null)
        return { content, isError: res?.isError === true,callOutcomes, ...(processes.length ? { processes } : {}) }
      },
      resolveToolDefs: (names): ToolDef[] => {
        if (names.length === 0) return []
        // ARCH7 §4 (этап 7.6): старые имена whitelist (fs__read_text_file, code_impact,
        // context__recall) — через TOOL_ALIASES; дубль функции ядра — по TOOL_OVERLAPS ниже.
        const wanted = new Set(names.map((n) => this.core.directory.canonicalToolName(aliasTarget(n))))
        // 7.6b (§4.2): читатель filesystem-сервера в whitelist — воркер получает единый
        // читатель read_file_range (вызов старого имени конвейер и так переносит на него).
        for (const n of names) {
          const sep = n.indexOf("__")
          if (sep !== -1 && agentReaderAlias(this.core.directory.resolvePrefix(n.slice(0, sep)), n.slice(sep + 2))) wanted.add("read_file_range")
        }
        const defs: ToolDef[] = []
        // Нативные инструменты хаба (grep_files / read_file_range) тоже можно
        // делегировать воркеру — их схемы берём из buildNativeTools (Д49).
        for (const t of buildNativeTools()) {
          if (wanted.has(t.name)) {
            defs.push({ name: t.name, description: t.description ?? "", inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object" } })
          }
        }
        for (const t of this.core.directory.getAggregatedTools()) {
          if (wanted.has(this.core.directory.canonicalToolName(t.prefixedName))) {
            defs.push({
              name: t.prefixedName,
              description: t.description ?? "",
              inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: "object" },
            })
          }
        }
        // Один инструмент на функцию (§4.1): дубль скрыт, если его заменитель ядра в наборе.
        const nativeNames = new Set(defs.filter(d => !d.name.includes("__")).map(d => d.name))
        return defs.filter((d) => {
          const sep = d.name.indexOf("__")
          return sep === -1 || !hiddenByOverlap(this.core.directory.resolvePrefix(d.name.slice(0, sep)), d.name.slice(sep + 2), bare => nativeNames.has(bare))
        })
      },
      isScreenshotTool: (prefixedName): boolean => {
        const sep = prefixedName.indexOf("__")
        if (sep === -1) return false
        const server = this.core.directory.resolvePrefix(prefixedName.slice(0, sep))
        return this.core.directory.classifier().isScreenshot(server, prefixedName.slice(sep + 2))
      },
      // ДЕ25. Снапшот снимается ПЕРЕД правкой (воркер зовёт captureBaseline до
      // runTool), откат и дифф — после. Все три метода терпимы к нелокальным
      // путям: возвращают null/unavailable вместо исключения, потому что
      // журналировать правку через удалённый сервер мы обязаны и в этом случае.
      captureBaseline: (taskId, toolName, args, targetPath): FileBaseline | null => {
        let first: FileBaseline | null = null
        for (const call of effectiveCalls({ name: toolName, arguments: args })) {
          const write = classifyWriteCall(call.name, call.arguments)
          if (!write || write.rollback !== "snapshot") continue
          const scope = fileScope(call)
          for (const target of write.paths) {
            if(targetPath!==undefined && target!==targetPath)continue
            const local = scope.local ? this.core.builtins.resolveLocalFilePath(path.resolve(scope.cwd, target)) : null
            const captured = this.snapshots.capture(taskId, target, local)
            first ??= captured
          }
        }
        return first
      },
      restoreBaseline: (taskId, filePath): RestoreResult =>
        this.snapshots.restore(taskId, filePath, this.core.builtins.resolveLocalFilePath(filePath)),
      currentDiff: (taskId, filePath): LineDiff | null =>
        this.snapshots.diffAgainstBaseline(taskId, filePath, this.core.builtins.resolveLocalFilePath(filePath)),
      evictSnapshots: (taskId): void => this.snapshots.evict(taskId),
      storeArtifact: (label, text, chatId): string | null => this.core.resultStore.store(`delegate:${label}`, text, chatId ?? browserPanelContext.getStore()?.chatId),
      readArtifact: (id, chatId): string | null => {
        // Читаем содержимое целиком (кусками, т.к. read ограничен размером чанка).
        let text = ""
        let offset: number | null = 0
        while (offset !== null) {
          const chunk = this.core.resultStore.read(id, offset, undefined, chatId ?? browserPanelContext.getStore()?.chatId)
          if (!chunk) return text || null
          text += chunk.text
          offset = chunk.nextOffset
        }
        return text
      },
      // Читаем настройки из конфига КАЖДЫЙ раз, а не копируем при создании хоста:
      // пользователь меняет порог в UI без перезапуска хаба, и закэшированное
      // значение продолжало бы гейтить по старым цифрам.
      memoryGuard: (): MemoryGuardSettings => this.core.settings().memoryGuard,
      memoryUsage: (): { availableMb: number; rssMb: number } => ({
        availableMb: availableMemoryMb(),
        rssMb: processRssMb(),
      }),
      logger: {
        info: (m) => this.core.logger.info(null, m),
        warn: (m) => this.core.logger.warn(null, m),
        error: (m) => this.core.logger.error(null, m),
      },
    }
    this.host = host
    this.service = new DelegateService(host, this.core.usageStats)
    this.startProvidersWatcher()
    return this.service
  }

  /**
   * Host-адаптер для Coding Agent: тот же объект, что получает DelegateService,
   * — у агента идентичная делегату дисциплина вызова инструментов (чистка
   * результатов, артефакты, baseline/откат файлов). Ленивая инициализация
   * через getDelegateService, чтобы адаптер существовал в одном экземпляре.
   */
  getDelegateHost(): DelegateHost {
    this.getDelegateService()
    if (!this.host) throw new Error("delegate host не инициализирован")
    return this.host
  }

  /** Следит за llm-providers.json и перезагружает реестр провайдеров без рестарта (§8). */
  startProvidersWatcher() {
    if (this.providersWatcher) return
    const file = providersConfigPath()
    try {
      this.providersWatcher = watch(file, { persistent: false }, (event) => {
        if (event === "rename") this.rearmProvidersWatcher()
        if (this.providersReloadTimer) clearTimeout(this.providersReloadTimer)
        this.providersReloadTimer = setTimeout(() => {
          this.providersReloadTimer = null
          this.service?.notifyConfigChanged()
          // Состав провайдеров мог измениться — hub__delegate мог появиться/исчезнуть.
          this.core.directory.invalidateToolsRevision()
        }, PROVIDERS_WATCH_DEBOUNCE_MS)
        this.providersReloadTimer.unref?.()
      })
      this.providersWatcher.on("error", () => this.rearmProvidersWatcher())
    } catch {
      // файла ещё нет — вотчер поднимется при следующем обращении
    }
  }

  rearmProvidersWatcher() {
    if (this.providersWatcher) {
      try {
        this.providersWatcher.close()
      } catch {
        // ignore
      }
      this.providersWatcher = null
    }
    setTimeout(() => this.startProvidersWatcher(), PROVIDERS_WATCH_DEBOUNCE_MS)
  }

  /** Форматирует компактный отчёт делегирования в MCP-результат для оркестратора. */
  formatDelegateResult(res: DelegateResponse): {
    content: Array<{ type: "text"; text: string }>
    isError?: boolean
  } {
    const isError = res.status === "failed"
    const text = JSON.stringify(res, null, 2)
    return isError ? { content: [{ type: "text" as const, text }], isError: true } : { content: [{ type: "text" as const, text }] }
  }

  /**
   * Диспетчер meta-инструментов делегирования (hub__delegate / hub__task_status).
   * Публичный: это ВНУТРЕННИЙ путь делегирования, не привязанный к флагу
   * delegateExternalEnabled. Внешний эндпоинт /api/mcp ходит сюда только через
   * callFromEndpoint({ external: true }) и уважает флаг; будущий агент-роутер
   * может дергать этот метод напрямую независимо от настройки внешнего доступа.
   */
  async callDelegateTool(name: string, args: Record<string, unknown>) {
    const service = this.getDelegateService()
    if (name === "task_status") {
      const taskId = typeof args.task_id === "string" ? args.task_id : ""
      if (!taskId) throw new Error('hub__task_status: требуется параметр "task_id"')
      // Д14: в свежем процессе пул задач (§9) может быть ещё не поднят с диска —
      // без ожидания загрузки агент получил бы «задача не найдена» вместо
      // обещанного §9 статуса failed/hub_restarted.
      await service.ensureTasksLoaded()
      const res = service.getTaskStatus(taskId)
      if (!res) {
        return {
          content: [{ type: "text" as const, text: `[Задача "${taskId}" не найдена: неверный id или устарела после рестарта.]` }],
          isError: true,
        }
      }
      this.core.logger.info(null, `hub__task_status(${taskId}): ${res.status}`)
      return this.formatDelegateResult(res)
    }
    if (name === "delegate_explore") {
      // S5 (полная версия): read-only субагент разведки. Контекст проекта
      // (каталог и разрешённые серверы) берётся из ALS: вызов из Coding Agent
      // идёт внутри browserPanelContext.run({...}); внешний /api/mcp получает
      // undefined и пресет целиком (все серверы хаба).
      const store = browserPanelContext.getStore()
      const request = buildExploreDelegateRequest(args, {
        projectDir: store?.projectDir,
        allowedServers: store?.allowedServers,
      })
      this.core.logger.info(
        null,
        `hub__delegate_explore: "${request.task.slice(0, 60).replaceAll("\n", " ")}" (read-only, tools=${request.tools?.length ?? 0})`,
      )
      const res = await service.callDelegate(request)
      this.core.logger.info(null, `hub__delegate_explore → ${res.status} (task ${res.task_id || "—"}, провайдер ${res.provider ?? "нет"})`)
      return this.formatDelegateResult(res)
    }
    // name === "delegate"
    const request = parseDelegateArgs(args)
    this.core.logger.info(
      null,
      `hub__delegate: "${request.task.slice(0, 60)}"${request.async ? " [async]" : ""}, tools=${request.tools?.length ?? 0}, steps=${request.steps?.length ?? 0}`,
    )
    const res = await service.callDelegate(request)
    this.core.logger.info(null, `hub__delegate → ${res.status} (task ${res.task_id || "—"}, провайдер ${res.provider ?? "нет"})`)
    return this.formatDelegateResult(res)
  }

  /** Останавливает вотчер llm-providers.json (dispose хаба). */
  stopWatcher(): void {
    if (this.providersReloadTimer) {
      clearTimeout(this.providersReloadTimer)
      this.providersReloadTimer = null
    }
    if (this.providersWatcher) {
      try {
        this.providersWatcher.close()
      } catch {
        // ignore
      }
      this.providersWatcher = null
    }
  }
}
