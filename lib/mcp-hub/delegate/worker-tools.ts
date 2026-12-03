import path from "node:path"
import type { ChatMessage, ToolCall } from "../protocol"
import type { HostToolResult } from "./host"
import type { RouterSubtask, RouterSubtaskResult } from "./types"
import { WORKER_LOG_IMAGE_MAX_CHARS, WORKER_LOG_IMAGE_MAX_COUNT } from "./types"
import type { WorkerSession } from "./worker"
import { classifyWriteCall, type SnapshotState } from "./file-edits"
import { processResultForVision } from "./vision"
import { noteRecordToolCall } from "../agent/core/task-state-note"
import { arrivalCap } from "../agent/context-policy"
import { CALL_WORKER_TOOL_NAME } from "./worker-prompt"
import { agentReaderAlias, isRecallToolName } from "../defaults/core-tools"
import { retrofitArtifacts } from "../agent/context-artifacts"
import { resultKind } from "../agent/context-result"
import { ingestToolResult } from "../agent/core/tool-result-ingestor"
import { captureFileReadsAsync } from "../agent/file-observations"
import { estimateTextTokens } from "../agent/token-estimate"
import { recallSource, findRecallSource } from "../agent/context-recall"
import { sourceId } from "../agent/summary-selection"
import { observeCall, loopGuardHintText, detectExitFailure, isWriteLikeCall } from "../agent/loop-guard"
import { POST_PATCH_CHECK_MAX_FILES, postPatchSyntaxNotes } from "../agent/post-patch-check"
import { codeIndexFor } from "../code-index/service"
import { isReadOnlyCall } from "../agent/classify"
import { effectiveCalls } from "../effective-calls"
import { browserPanelContext } from "../agent/browser-panel-context"
import { ToolCatalog } from "../agent/core/tool-catalog"
import { runPostToolBatchHooks } from "../pipeline/hooks"
import { toolAccessDenial, largeFileSkeletonGuard, extractSkeletonReadTargets, skeletonThreshold, type ToolAccessPlan } from "../agent/core/tool-guards"

/**
 * ARCH5 §3.3.2: фазы EXECUTE_TOOLS → INGEST_RESULTS дочернего воркера.
 * Общие с главным агентом части: матрица доступа (ToolCatalog +
 * toolAccessDenial), Skeleton Guard (largeFileSkeletonGuard /
 * extractSkeletonReadTargets), t=0-нормализация (ingestToolResult),
 * loop-guard v3, пост-патч синтаксис-заметки. Специфика роли: whitelist
 * задачи, vision-обработка, журнал правок (onFileEdit), recall архива воркера
 * и call_worker оркестратора.
 */

/** ARCH7 R8+ (в): создаётся при первом обращении — верхний уровень модуля не читает импорты. */
let catalogMemo: ToolCatalog | null = null
const catalog = (): ToolCatalog => catalogMemo ??= new ToolCatalog()

/** Единый план доступа роли «subagent»: делегирование вложенно запрещено. */
function workerAccessPlan(s: WorkerSession): ToolAccessPlan {
  return {
    turnCatalog: catalog(),
    turnVisibility: {
      poolMode: "worker", access: s.policy.access, hasUnresolvedRecovery: false,
      workerScoutAvailable: false, allowedServers: [], codeIndexEnabled: true, requestExclusions: new Set<string>(),
      // ARCH7 §2.6: правила заказчика (контекст воркера) — запрет голым именем режет схемы.
      ...(browserPanelContext.getStore()?.permissions ? { permissions: browserPanelContext.getStore()!.permissions } : {}),
    },
    tools: s.activeTools(),
    // whitelist задачи проверяется отдельным понятным модели сообщением.
    restrictToPublished: false,
    poolMode: "worker",
    workerScoutAvailable: false,
  }
}

/** Перехватит ли Skeleton Guard этот вызов (префетч не греет I/O зря). */
async function skeletonWillIntercept(s: WorkerSession, call: ToolCall): Promise<boolean> {
  const projectDir = browserPanelContext.getStore()?.projectDir
  const settings = s.runtime.codeIndex
  if (!projectDir || !settings.enabled || settings.skeletonReadThresholdLines <= 0) return false
  const targets = extractSkeletonReadTargets(call, settings.skeletonReadThresholdLines)
  if (!targets) return false
  for (const rp of targets.rawPaths) {
    const resolved = path.resolve(projectDir, rp)
    if (s.skeletonIntercepted.has(resolved)) continue
    if (!s.skeletonGuardCache.has(resolved)) {
      try {
        s.skeletonGuardCache.set(resolved, await codeIndexFor(projectDir, () => settings).outlineForSkeletonGuard(resolved, settings.skeletonReadThresholdLines))
      } catch {
        s.skeletonGuardCache.set(resolved, null)
      }
    }
    const cached = s.skeletonGuardCache.get(resolved)
    if (cached && cached.lineCount > skeletonThreshold(settings.skeletonReadThresholdLines, targets.fullRead)) return true
  }
  return false
}

/** ТЗ-c22 (B-15c): параллельный префетч НЕПРЕРЫВНОГО ПРЕФИКСА read-only вызовов
 *  (≤ 6 одновременно); порядок истории/журнала/loop-guard детерминирован. */
export async function prefetchWorkerReads(s: WorkerSession, calls: ToolCall[]): Promise<Map<string, HostToolResult>> {
  const prefix: ToolCall[] = []
  for (const call of calls) {
    const desc = s.tools.find(t => t.name === call.name)
    if (!desc) break
    if (!isReadOnlyCall({ name: call.name, arguments: call.arguments ?? {} }, desc.description)) break
    if (classifyWriteCall(call.name, call.arguments)) break
    if (/(?:^|__)(?:run_command|bash|exec_command|execute_command)$/.test(call.name)) break
    if (isRecallToolName(call.name) || call.name === CALL_WORKER_TOOL_NAME) break
    // Skeleton Guard может перехватить чтение — не греем I/O зря (тот же
    // арбитр extractSkeletonReadTargets, что у диспетчера и префетча агента).
    if (await skeletonWillIntercept(s, call)) break
    prefix.push(call)
  }
  const results = new Map<string, HostToolResult>()
  if (prefix.length < 2) return results
  const MAX_WORKER_PREFETCH = 6
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < prefix.length && !s.opts.signal.aborted) {
      const call = prefix[cursor++]
      try {
        results.set(call.id, await s.host.runTool(call.name, call.arguments))
      } catch (err) {
        results.set(call.id, { content: [{ type: "text", text: `Ошибка вызова ${call.name}: ${err instanceof Error ? err.message : String(err)}` }], isError: true })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_WORKER_PREFETCH, prefix.length) }, worker))
  return results
}

/** Один tool-call: whitelist + матрица доступа, Skeleton Guard, baseline, vision, ингест. */
export async function executeWorkerCall(s: WorkerSession, call: ToolCall, prefetched?: HostToolResult): Promise<void> {
  // Метрика деградации: агент повторил вызов с теми же аргументами, что уже
  // был ДО сжатия — прямой сигнал потери контекста из-за порезки.
  // Д69: намерение пишем ДО исполнения — иначе вызов, уронивший воркер или
  // упёршийся в таймаут, вообще не попадёт в журнал, и разбирать будет нечего.
  s.pushToolCallLog(call)
  const signature = `${call.name}:${JSON.stringify(call.arguments ?? {})}`
  if (s.compacted && s.toolCallSignatures.has(signature)) {
    s.contextMetrics.repeatToolCallAfterCompact++
  }
  s.toolCallSignatures.add(signature)

  // Локальный инструмент recall: обратимость сжатия без обращения к хосту.
  // ARCH7 7.6: recall и его прежнее имя context__recall (алиас) — локально.
  if (isRecallToolName(call.name)) {
    await executeWorkerRecall(s, call)
    return
  }

  // Инструмент оркестратора: раздать подзадачи воркерам.
  if (call.name === CALL_WORKER_TOOL_NAME) {
    await executeCallWorker(s, call)
    return
  }

  // Ось 1 (ARCH5 §3.1): whitelist задачи + ЕДИНАЯ матрица доступа ToolCatalog
  // (обёртка И каждый внутренний вызов call_tool/batch_call) — та же
  // toolAccessDenial, что у диспетчера и префетча главного агента.
  // 7.6b (§4.2): прежнее имя читателя fs разрешено, если в наборе есть его заменитель
  // read_file_range — конвейер исполнит вызов единым читателем.
  const sep = call.name.indexOf("__")
  const reader = sep === -1 ? undefined : agentReaderAlias(call.name.slice(0, sep), call.name.slice(sep + 2))
  const allowed = s.tools.some((t) => t.name === call.name || (reader !== undefined && t.name === reader))
  const denial = allowed ? toolAccessDenial(call, workerAccessPlan(s)) : null
  if (!allowed || denial) {
    // Вызов вне whitelist блокируется → сообщение в контекст воркера, не наружу (§5.3 п.3).
    const err = denial ?? `Инструмент "${call.name}" не разрешён для этой задачи. Разрешены: ${s.tools.map((t) => t.name).join(", ") || "нет"}.`
    s.messages.push({ role: "tool", content: err, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", err, call.name)
    s.host.logger.warn(`delegate: воркер попытался вызвать неразрешённый инструмент ${call.name}`)
    return
  }
  // ТЗ-c22 (B-15d) / ARCH5: Skeleton Guard — ОБЩАЯ реализация с агентом
  // (largeFileSkeletonGuard): полное или широкое чтение крупного файла один
  // раз на файл заменяется авто-оглавлением; повтор отдаёт полный текст.
  const projectDir = browserPanelContext.getStore()?.projectDir
  const codeIndexSettings = s.runtime.codeIndex
  if (projectDir && codeIndexSettings.enabled && codeIndexSettings.skeletonReadThresholdLines > 0) {
    const outline = await largeFileSkeletonGuard(call, { project: { dir: projectDir }, state: s, codeIndexSettings })
    if (outline) {
      s.messages.push({ role: "tool", content: outline, toolCallId: call.id, toolName: call.name })
      s.pushLog("tool", outline, call.name)
      return
    }
  }
  // ДЕ25: baseline снимается ДО вызова инструмента — после правки исходных
  // байтов уже не достать. Идемпотентно по (задача, файл): точка возврата
  // относится к ПЕРВОМУ касанию файла, повторные правки её не перетирают.
  const writePaths = classifyWriteCall(call.name,call.arguments)?.paths ?? []
  const snapshots=new Map<string,SnapshotState>()
  for(const target of writePaths) {
    let snapshot:SnapshotState='unavailable'
    if(s.opts.taskId && s.host.captureBaseline) {
      try {
        const base=s.host.captureBaseline(s.opts.taskId,call.name,call.arguments,target)
        if(base && base.path===target && base.local && (base.baselineRef!==null || !base.existedBefore))snapshot='captured'
      } catch(err) {
        s.host.logger.warn(`delegate: не удалось снять baseline для ${target}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    snapshots.set(target,snapshot)
  }
  try {
    // ТЗ-c22 (B-15c): результат префетча — без повторного вызова хоста.
    const result = prefetched ?? await s.host.runTool(call.name, call.arguments)
    const processed = processResultForVision(result.content, s.opts.visionMode, (label, text) =>
      s.host.storeArtifact(`${call.name}:${label}`, text),
    )
    Object.assign(s.artifacts, processed.artifacts)
    const text = processed.text || "(пустой результат)"
    s.toolResultChars += text.length
    s.toolResultTokens += estimateTextTokens(text)
    if (s.note) noteRecordToolCall(s.note, call.name, call.arguments, !!result.isError, text)
    for (const editedPath of writePaths) {
      s.opts.onFileEdit?.({
        tool: call.name,
        path: editedPath,
        ok: !result.isError,
        iteration: s.iterations,
        ts: Date.now(),
        snapshot:snapshots.get(editedPath) ?? 'unavailable',
      })
    }
    const payload = result.isError ? `ОШИБКА ИНСТРУМЕНТА: ${text}` : text + (writePaths.length ? `\n[Файлы изменены: ${writePaths.join(', ')}. Более ранние чтения исторические; для точной правки нужен актуальный фрагмент.]` : "")
    // ТЗ-c22 (B-15b): loop-guard v3 — та же семантика, что в session.ts:
    // разворот обёрток, exitFailed/write по всем внутренним вызовам,
    // подсказка дописывается в результат, стоп — после показанной подсказки.
    let guardedPayload = payload
    if (s.runtime.experiments.loopGuard) {
      const unwrappedCalls = effectiveCalls(call)
      const exitFailed = !result.isError && unwrappedCalls.some(inner => detectExitFailure(inner.name, text))
      const anyWrite = unwrappedCalls.some(inner => isWriteLikeCall(inner.name) || Boolean(classifyWriteCall(inner.name, inner.arguments)))
      const guardTool = unwrappedCalls.length === 1 ? unwrappedCalls[0].name : call.name
      const guardArgs = unwrappedCalls.length === 1 ? JSON.stringify(unwrappedCalls[0].arguments ?? {}) : JSON.stringify(call.arguments ?? {})
      const decision = observeCall(s.loopGuard, { tool: guardTool, args: guardArgs, isError: !!result.isError, exitFailed, write: anyWrite, resultText: text })
      if (decision.hint) guardedPayload = guardedPayload + "\n" + loopGuardHintText(decision.reason)
      if (decision.stop) s.loopGuardStopped = true
    }
    // ТЗ-c22 (B-15d): пост-патч синтаксис-заметка — сразу в ответ инструмента
    // (убирает лишний ход «прочитаю файл обратно, проверить сломал ли я его»).
    if (!result.isError && writePaths.length) {
      const notePaths = writePaths
      if (notePaths.length && projectDir && s.runtime.postPatchCheck) {
        try {
          const note = await postPatchSyntaxNotes(projectDir, notePaths.slice(0, POST_PATCH_CHECK_MAX_FILES))
          if (note) guardedPayload += `\n${note}`
        } catch { /* заметка не должна ронять правку */ }
      }
    }
    await pushWorkerToolResult(s, guardedPayload, call)
    const storedResult=s.messages.at(-1)
    if(storedResult?.role==='tool')storedResult.economyCallOutcomes=result.callOutcomes
    // Vision:full — изображения доезжают до модели настоящими image-блоками.
    // Отдельным user-ходом, а не в tool-сообщении: у Chat Completions контент
    // tool-роли — строка, а у Anthropic tool_result и так сольётся в user-ход.
    if (processed.images.length > 0) {
      // Держим только СВЕЖИЕ изображения: старые image-блоки вычищаются из
      // истории (текстовая пометка остаётся), иначе каждый скриншот
      // оплачивался бы входными токенами на всех последующих итерациях.
      const toolMessage=s.messages.at(-1)
      if(toolMessage?.role==='tool' && toolMessage.toolCallId===call.id)toolMessage.images=processed.images
      // Д69: кладём в журнал САМИ кадры, а не только их число. Иначе по логу
      // vision-задачи нельзя проверить, что модель вообще увидела, — а именно
      // это первый вопрос при разборе «модель ответила не про то».
      // Объём ограничен: лог держит до 200 записей в памяти, и без предела
      // серия скриншотов раздула бы процесс.
      const framesForLog = processed.images
        .slice(0, WORKER_LOG_IMAGE_MAX_COUNT)
        .filter((img) => img.data.length <= WORKER_LOG_IMAGE_MAX_CHARS)
      const dropped = processed.images.length - framesForLog.length
      s.opts.onLog?.({
        role: "user",
        text:
          `[приложено изображений: ${processed.images.length} (${call.name})]` +
          (dropped > 0 ? ` — в журнал не попало ${dropped} (слишком крупные или сверх лимита)` : ""),
        at: Date.now(),
        tool: call.name,
        images: framesForLog.length > 0 ? framesForLog : undefined,
      })
    }
  } catch (err) {
    const message = `Ошибка вызова ${call.name}: ${err instanceof Error ? err.message : String(err)}`
    if (s.note) noteRecordToolCall(s.note, call.name, call.arguments, true, message)
    // Упавший write тоже журналируем: инструмент мог успеть записать файл
    // частично, и заказчик обязан увидеть касание, а не только исключение.
    for (const editedPath of writePaths) {
      s.opts.onFileEdit?.({
        tool: call.name,
        path: editedPath,
        ok: false,
        iteration: s.iterations,
        ts: Date.now(),
        snapshot:snapshots.get(editedPath) ?? 'unavailable',
      })
    }
    s.messages.push({ role: "tool", content: message, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", message, call.name)
  }
}

/**
 * Роутер: call_worker — раздаёт подзадачи воркерам. Все отказы возвращаются
 * КАК РЕЗУЛЬТАТ ИНСТРУМЕНТА (модель может исправиться), а не падением задачи.
 */
async function executeCallWorker(s: WorkerSession, call: ToolCall): Promise<void> {
  const router = s.opts.router
  if (!router) {
    const msg = `Инструмент "${CALL_WORKER_TOOL_NAME}" недоступен для этой задачи.`
    s.messages.push({ role: "tool", content: msg, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", msg, call.name)
    return
  }
  if (s.workerCalls >= router.maxWorkerCalls) {
    const msg =
      `Предел обращений к воркерам исчерпан (${router.maxWorkerCalls}). ` +
      "Больше подзадач раздать нельзя — сформулируй итоговый ответ по уже полученным результатам."
    s.messages.push({ role: "tool", content: msg, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", msg, call.name)
    return
  }

  const rawList = Array.isArray(call.arguments?.subtasks) ? (call.arguments.subtasks as unknown[]) : []
  const subtasks: RouterSubtask[] = []
  for (const raw of rawList) {
    // Модели нередко присылают массив строк вместо массива объектов —
    // принимаем оба вида, вместо того чтобы отклонять вызов из-за формы.
    if (typeof raw === "string") {
      if (raw.trim()) subtasks.push({ task: raw.trim() })
      continue
    }
    if (!raw || typeof raw !== "object") continue
    const obj = raw as Record<string, unknown>
    const text = typeof obj.task === "string" ? obj.task.trim() : ""
    if (!text) continue
    const tools = Array.isArray(obj.tools)
      ? obj.tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : undefined
    subtasks.push({ task: text, tools: tools && tools.length > 0 ? tools : undefined })
  }

  if (subtasks.length === 0) {
    const msg =
      "Не удалось разобрать подзадачи: ожидается subtasks — непустой массив объектов вида " +
      '{"task":"что сделать"}. Повтори вызов с корректным списком либо ответь сам.'
    s.messages.push({ role: "tool", content: msg, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", msg, call.name)
    return
  }

  // Лишние подзадачи отсекаются, а не отклоняют вызов целиком: работа,
  // которую модель уже сформулировала, не теряется.
  let notice = ""
  let accepted = subtasks
  if (subtasks.length > router.maxSubtasksPerCall) {
    accepted = subtasks.slice(0, router.maxSubtasksPerCall)
    notice =
      `\n\nПринято ${accepted.length} подзадач из ${subtasks.length} (предел на один вызов — ` +
      `${router.maxSubtasksPerCall}). Остальные передай следующим вызовом, если они ещё нужны.`
  }

  s.workerCalls++
  s.pushLog("tool", `Раздача подзадач воркерам: ${accepted.length}`, call.name)

  let results: RouterSubtaskResult[]
  try {
    results = await router.runWorkers(accepted)
  } catch (err) {
    // Сбой самой раздачи не роняет оркестратора: он получает объяснение и
    // может закончить задачу своими силами.
    const detail = err instanceof Error ? err.message : String(err)
    const msg = `Не удалось выполнить подзадачи: ${detail}. Заверши задачу доступными средствами.`
    s.messages.push({ role: "tool", content: msg, toolCallId: call.id, toolName: call.name })
    s.pushLog("tool", msg, call.name)
    return
  }

  const rendered = results
    .map((r, i) => {
      const who = r.provider && r.model ? ` [${r.provider}/${r.model}]` : ""
      const head = `Подзадача ${i + 1}${who}: ${r.status === "done" ? "выполнена" : `НЕ выполнена (${r.status})`}`
      const body = r.status === "done" ? r.summary || "(пустой результат)" : r.error || "причина не указана"
      return `${head}\n${r.task}\n---\n${body}`
    })
    .join("\n\n")
  await pushWorkerToolResult(s, rendered + notice, call)
}

/** recall архива воркера: блок по id/подстроке, источник по sourceId, art_-артефакт. */
async function executeWorkerRecall(s: WorkerSession, call: ToolCall): Promise<void> {
  const arg = call.arguments ?? {}
  const query = typeof arg.id === 'string' ? arg.id : typeof arg.blockId === "string" && arg.blockId.trim() ? arg.blockId : String(arg.query ?? "")
  if (/^(?:art_)?[a-f0-9]{8,64}$/.test(query)) {
    try {
      let sources=s.messages
      if(!query.startsWith('art_') && !findRecallSource(sources,query)) {
        const archived=s.archive.search(`source:${query}`,1)[0]
        if(archived){const original=JSON.parse(archived.text) as ChatMessage|ChatMessage[];sources=[...sources,...(Array.isArray(original)?original:[original])]}
      }
      const source=query.startsWith('art_')?undefined:findRecallSource(sources,query)
      const artifactId=query.startsWith('art_')?query:source?.economyArtifactId
      const text=artifactId?await s.storage.read(artifactId):null
      const free=s.requestSnapshot().free
      // c15 (аудит c14, C14-3, дыра 3): 8-значные hex-идентификаторы из подвала
      // дайджеста консоли — это записи result-store МЕНЕДЖЕРА (полный вывод
      // команды, recallMode='agent'): раньше воркер мог прочитать их только из
      // собственного архива и получал гарантированный «источник недоступен».
      // Фолбэк host.readArtifact читает внешние записи result-store — тот же
      // механизм, что и в агентском recall (context-recall.ts).
      const readExternal=(id:string):string|null=>{
        if(id.startsWith('art_'))return text
        try{return typeof s.host.readArtifact==='function'?s.host.readArtifact(id)??null:null}catch{return null}
      }
      const content=recallSource(sources,{...arg,id:query},readExternal,free,s.contextPolicy.C)
      const repeats=(s.recallCounts.get(query)??0)+1
      s.recallCounts.set(query,repeats)
      const pinned=repeats>=2
      if(pinned)s.messages=s.messages.map(message=>sourceId(message)===query||message.economyRecallOf===query?{...message,economyPinned:true,economyRecallPinned:message.economyRecallPinned||!message.economyPinned}:message)
      s.messages.push({role:'tool',content,toolCallId:call.id,toolName:call.name,economyRecallOf:query,economyPinned:pinned,economyRecallPinned:pinned,images:arg.images===true&&s.opts.visionMode==='full'?source?.images:undefined})
      s.contextMetrics.recallCount++
      s.pushLog('tool',content,call.name)
    } catch(error) { s.messages.push({role:'tool',content:String(error),toolCallId:call.id,toolName:call.name,economyError:true}) }
    return
  }
  s.contextMetrics.recallCount++
  // Пустой архив отвечаем напрямую, МИНУЯ pushToolResult. Тот кладёт любой
  // результат в архив (archive.put), поэтому ответ «не найдено» сам делал
  // архив непустым — recall снова становился доступен, и модель уходила в
  // самоподдерживающийся цикл (dt_c10f1f55: 4 итерации, 426 с, пустой content).
  if (s.archive.size === 0) {
    const msg =
      "ОШИБКА: архив пуст: сжатия ещё не было, возвращать нечего. Не вызывай этот инструмент снова — " +
      "отвечай по имеющимся данным и общим знаниям."
    s.messages.push({ role: "tool", content: msg, toolCallId: call.id, toolName: call.name, economyError: true })
    s.pushLog("tool", msg, call.name)
    return
  }
  const offset = arg.offset ?? 0, limit = arg.limit ?? s.archive.get(query.trim())?.text.length ?? s.physicalBudget.snapshot(s.historyTokens()).free
  const block=s.archive.get(query.trim())
  if(block?.label.startsWith('image-result:') && Number.isSafeInteger(offset) && (offset as number)>=0 && Number.isSafeInteger(limit) && (limit as number)>=1) {
    try {
      const source=JSON.parse(block.text) as {content?:unknown;images?:unknown}
      const images=Array.isArray(source.images) ? source.images.filter((image):image is {mimeType:string;data:string}=>image && typeof image.mimeType==='string' && image.mimeType.startsWith('image/') && typeof image.data==='string') : []
      if(images.length && typeof source.content==='string') {
        const content=`[Исторические изображения из архива ${block.id}; для текущего состояния сделай новый снимок.]\n${source.content.slice(offset as number,(offset as number)+(limit as number))}`
        s.messages.push({role:'tool',content,images,toolCallId:call.id,toolName:call.name})
        s.pushLog('tool',content,call.name)
        return
      }
    } catch { /* a legacy or damaged block remains available as paginated text */ }
  }
  const text = !Number.isSafeInteger(offset) || (offset as number) < 0 || !Number.isSafeInteger(limit) || (limit as number) < 1
    ? "Некорректные offset/limit: нужны целые числа, offset ≥ 0, limit ≥ 1"
    : s.archive.recall(query,offset as number,limit as number)
  // Recall is already bounded and must not create a new archive of the same page.
  s.messages.push({role:"tool",content:text,toolCallId:call.id,toolName:call.name})
  s.pushLog("tool",text,call.name)
}

/**
 * Результат инструмента в историю: t=0-нормализация и дедуп против истории
 * воркера → типизированный кап поступления (строка профиля
 * CONTEXT_TABLE.worker.arrivalCaps, ≤ policy.C) → art_-хранилище + оригинал в
 * архив под source:<id>.
 */
async function pushWorkerToolResult(s: WorkerSession, text: string, call: ToolCall): Promise<void> {
  const policy=s.contextPolicy
  const maxBytes=Math.min((s.physicalBudget.capabilities.maxRequestBytes??16*1024**2)/8,2*1024**2)
  let isError=text.startsWith('ОШИБКА ИНСТРУМЕНТА:')
  // c15 (аудит c14, C14-4): порядок конвейера исправлен.
  // (1) Сначала безпотерьная t=0-нормализация и дедуп по СЫРОМУ тексту — ДО
  // retrofitArtifacts: в c14 тот вставлял в content случайный art_<UUID>,
  // из-за чего повторное чтение того же большого файла получало другой текст
  // и НЕ дедуплицировалось (SHA-256 по art_-маркеру), а безпотерьная чистка
  // применялась уже после обрезки. Дедуп — против ИСТОРИИ воркера (не чата).
  // (2) Затем типизированный arrival-кап: полный текст уезжает в art_-хранилище
  // воркера, сообщение несёт economySource + economyOriginals.
  // (3) Оригинал дублируется в архив воркера под source:<id> — recall
  // находит ПОЛНЫЙ текст дедуплицированного/усечённого результата (в c14
  // recall по такому sourceId внутри воркера не находил ничего — гарантированный
  // recallMiss, в отличие от session.ts:4395).
  let normalizedText=text
  let ingestSource:string|undefined
  let economyIngested:boolean|undefined
  // c21 (аудит, B4/P1): !isError убран из условия — tool-result-ingestor.ts
  // безопасно чистит ANSI/base64 и в ОШИБОЧНЫХ результатах (isError-ветка:
  // чистка без дедупа/наблюдений). Раньше падающие тесты/сборщик/линтер
  // тащили грязный вывод в узкое окно воркера (arrival-кап 4k–14k).
  if(text && text!=='(пустой результат)') {
    const outcome=ingestToolResult({history:s.messages,call,content:text,isError,deltaRead:s.runtime.experiments.deltaRead,hub:s.runtime.hub.ingest})
    normalizedText=outcome.content
    ingestSource=outcome.economySource
    economyIngested=outcome.economyIngested
    // ТЗ-АРХ-1 (§3.5.10): Hermes Anti-Reread Guard — жёсткий отказ на
    // 3-й полный повтор чтения неизменного файла (как в session.ts).
    if(outcome.hardRefusal)isError=true
  }
  const kind=resultKind(call.name,normalizedText)
  // list/json/text воркера — вид text (без распознавания браузера по имени инструмента, как у агента).
  const arrival=arrivalCap(policy,kind==='file'||kind==='command'||kind==='browser'?kind:'text',s.policy.context.arrivalCaps)
  const rawOriginal:ChatMessage={role:'tool',content:text,toolCallId:call.id,toolName:call.name,economyError:isError}
  const preCap:ChatMessage={
    role:'tool',
    content:normalizedText,
    toolCallId:call.id,
    toolName:call.name,
    economyError:isError,
    ...(ingestSource?{economySource:ingestSource}:{}),
    // Оригинал — ВСЕГДА, а не только при дедуп-указателе: ключ дедупа
    // (tool-result-ingestor → birthContent) берётся из economyOriginals[0], а не из
    // усечённого окна со случайным art_<UUID> — иначе повторное чтение файла
    // больше 14k токенов НИКОГДА не дедуплицируется (окно и UUID отличаются).
    economyOriginals:[rawOriginal],
    ...(economyIngested?{economyIngested}:{}),
  }
  const [born]=await retrofitArtifacts(s.artifactScope,[preCap],arrival,maxBytes)
  if(born.economyArtifactId)s.contextMetrics.toolResultsTruncated++
  // ТЗ-c22 (B-01): симметрично с session.ts:5088 — сырой оригинал кладётся
  // в архив и при ЧИСТОМ arrival-капе (без ingestSource): recall по sourceId
  // получает полный текст файла, а не усечённое окно со случайным art_<UUID>.
  if(ingestSource || born.economyArtifactId)s.archive.put('tool-result',`source:${ingestSource ?? sourceId(born)}`,JSON.stringify(rawOriginal))
  s.messages.push(await captureFileReadsAsync(born,call))
  s.pushLog('tool',born.content,call.name)
}

/** ARCH7 §2.6 (этап 7.6): хук PostToolBatch заказчика после пачки вызовов воркера (мягко). */
export async function appendWorkerBatchHooks(s: WorkerSession, calls: ToolCall[]): Promise<void> {
  const store = browserPanelContext.getStore()
  if (!store?.hooks?.PostToolBatch?.length || !calls.length) return
  const note = await runPostToolBatchHooks(store.hooks, calls.map(call => ({ name: call.name, arguments: call.arguments ?? {} })), store.projectDir, s.opts.signal).catch(() => null)
  if (!note) return
  const index = s.messages.findLastIndex(message => message.role === "tool")
  if (index >= 0) s.messages[index] = { ...s.messages[index], content: `${s.messages[index].content}\n${note}` }
}
