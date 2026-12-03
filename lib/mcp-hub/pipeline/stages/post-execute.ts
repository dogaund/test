/**
 * ARCH7 §2.2, стадии 8 `post`, 9 `ingest`, 10 `record` (для server-целей).
 *
 * post — повтор edit_file с допуском по пробелам и нормализацией плоской
 * формы аргументов; пометка записанных файлов в кодовом индексе — для ВСЕХ
 * потребителей одинаково (до этапа — только «не агент»); журнал отказа
 * инструмента с исходным текстом ошибки.
 * ingest — чистка результата по профилю: чат чистит сам при поступлении
 * (ToolResultIngestor), хаб — только перекодирует скриншоты; воркеру и
 * внешнему клиенту хаб чистит (ANSI/шум/since/dedup/скриншоты), а режет по
 * размеру (списки, общий кап с указателем recall) — только внешнему.
 * Необязательные шаги dedup и screenshot — с мягким отказом (§5.5).
 * Экономия, зависящая от контекста клиента (dedup/diff, неизменный и обрезанный
 * скриншот), — только при profile.contextEconomy (этап 7.4: trusted — без неё);
 * дайджест снимка страницы — при profile.snapshotDigest (7.6b: guarded/read-only с economy).
 * record — TTL-кэш, время вызова лог-инструмента, статистика, журнал.
 */
import { classifyWriteCall } from "../../delegate/file-edits"
import { explainKnownCause } from "../../spawn-diagnostics"
import { EDIT_ARRAY_VALIDATION_RE, EDIT_NOT_FOUND_RE, normalizeEditArgsForRetry } from "../../edit-tolerance"
import { filterConsoleNoise, filterLogSince } from "../../result-cleanup"
import { DEFAULT_SCREENSHOT_MAX_WIDTH } from "../../config"
import { isPageSnapshotTool, snapshotDigest } from "../../snapshot-digest"
import { countResultChars, extractErrorText, isErrorResult } from "../result-text"
import { softStage } from "../telemetry"
import { finishCall } from "../call-journal"
import { NEXT, type HubPipelinePort, type PipelineStage, type PipelineState, type StageResult } from "../types"

const SHELL_LIKE_RE = /^(?:exec_command|run_command|execute_command|bash|shell_command|run_shell_command|shell)$/i

const serverOf = (state: PipelineState) => (state.target?.kind === "server" && state.result !== undefined && !state.earlyResult ? state.target : null)

export const postStage: PipelineStage = {
  id: "post",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = serverOf(state)
    if (!target) return NEXT
    const { server, tool } = target
    const signal = state.request.signal
    const invoke = state.invoke!
    let result = state.result
    // Ревью c4 (P1) + ТЗ-3 (B2): edit_file — допуск по пробелам; плоская форма
    // {oldText,newText} сначала нормализуется в edits[0] и повторяется.
    if (tool === "edit_file" && isErrorResult(result)) {
      const failedText = extractErrorText(result)
      if (failedText && EDIT_NOT_FOUND_RE.test(failedText)) {
        const retried = await port.retryEditWithWhitespaceTolerance(server, state.callArgs, invoke, signal)
        if (retried) result = retried
      } else if (failedText && EDIT_ARRAY_VALIDATION_RE.test(failedText)) {
        const normalized = normalizeEditArgsForRetry(state.callArgs)
        if (normalized) {
          port.logger.info(server, "edit_file: плоская форма аргументов нормализована в edits[0] — повторяю вызов")
          signal?.throwIfAborted()
          const retried = await invoke(normalized)
          if (isErrorResult(retried)) {
            const retryText = extractErrorText(retried)
            if (retryText && EDIT_NOT_FOUND_RE.test(retryText)) {
              const corrected = await port.retryEditWithWhitespaceTolerance(server, normalized, invoke, signal)
              if (corrected) result = corrected
            }
          } else {
            result = retried
          }
        }
      }
    }
    state.result = result
    state.rawChars = countResultChars(result)
    if (!isErrorResult(result)) {
      // c19 (P1 §5.1 #4): успешная запись немедленно инвалидирует индекс (для всех потребителей).
      const writtenPaths = classifyWriteCall(state.name, state.callArgs)?.paths ?? []
      if (writtenPaths.length) port.markCodeIndexFilesDirty(writtenPaths)
    } else {
      // Д66: отказ инструмента пишется в журнал с исходным текстом (до чистки и капов).
      const blocks = (result as { content?: Array<Record<string, unknown>> })?.content
      const first = Array.isArray(blocks) ? blocks.find(b => b?.type === "text") : undefined
      const text = typeof first?.text === "string" ? first.text.trim().replace(/\s+/g, " ") : ""
      const detail = text ? text.slice(0, 300) : "без текста ошибки"
      const known = text ? explainKnownCause(text) : null
      port.logger.warn(server, `${tool}: инструмент вернул ошибку — ${detail}${known ? ` | ${known}` : ""}`)
    }
    if (state.request.diag) {
      state.request.diag.raw = result
      state.request.diag.rawChars = state.rawChars
    }
    return NEXT
  },
}

function screenshots(state: PipelineState, port: HubPipelinePort, server: string, tool: string, suffix: string, label: string): void {
  const settings = port.settings()
  if (!(settings.screenshots || settings.screenshotMaxWidth !== null) || !port.classifier.isScreenshot(server, tool)) return
  // ARCH7 §2.3: без экономии, зависящей от контекста клиента, кадр не сравнивается с прошлым (только даунскейл).
  const diff = state.profile.contextEconomy
  const outcome = softStage("screenshot", { result: state.result, unchangedHit: false, cropHit: false, downscaleHit: false }, () =>
    diff ? port.processScreenshots(server, tool, `${state.argsKey}${suffix}`, state.result) : port.processScreenshots(server, tool, `${state.argsKey}${suffix}`, state.result, { diff: false }))
  state.result = outcome.result
  if (outcome.unchangedHit) { state.dedupHit = true; port.logger.info(server, `${tool}: скриншот не изменился — отдан маркер вместо изображения`) }
  if (outcome.cropHit) { state.diffHit = true; port.logger.info(server, `${tool}: отдан crop-фрагмент изменившейся области вместо полного кадра`) }
  if (outcome.downscaleHit) {
    port.logger.info(server, `${tool}: ${label} уменьшен до ~${settings.screenshotMaxWidth ?? DEFAULT_SCREENSHOT_MAX_WIDTH}px / jpeg q${settings.screenshotJpegQuality} для экономии vision-токенов`)
  }
}

export const ingestStage: PipelineStage = {
  id: "ingest",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = serverOf(state)
    if (!target) return NEXT
    const { server, tool } = target
    const profile = state.profile
    const settings = port.settings()
    state.dedupHit = false
    state.diffHit = false
    if (profile.cleanup === "consumer") {
      // Чат: безпотерьная чистка и дедуп — в сессии при поступлении (одна чистка,
      // по живому окну; ARCH7 §2.2). Хаб кормит TTL-кэш ПОЛНЫМ ответом и
      // перекодирует скриншоты (изоляция baseline по чату, B-04).
      if (state.ttlUsable) { port.ttlCache.set(state.cacheKey!, state.result, state.ttl!); state.ttlUsable = false }
      screenshots(state, port, server, tool, profile.observationScope, "полный кадр агента")
      return NEXT
    }
    // Порядок важен: чистка (бесплатно) → шум консоли → since → dedup/diff → кап.
    let processed = port.cleanResult(state.result)
    if (settings.noiseFilter && (port.classifier.isConsole(server, tool) || SHELL_LIKE_RE.test(tool))) {
      processed = port.mapTextBlocks(processed, text => {
        const filtered = filterConsoleNoise(text)
        port.usageStats.recordRule("noiseFilter", text.length, filtered.length)
        return filtered
      })
    }
    if (state.isLogTool && (state.sinceMs ?? 0) > 0) {
      let sinceHid = false
      processed = port.mapTextBlocks(processed, text => {
        const r = filterLogSince(text, state.sinceMs!)
        if (r.hidden > 0) { sinceHid = true; port.usageStats.recordRule("sinceFilter", text.length, r.text.length) }
        return r.text
      })
      if (sinceHid) port.logger.info(server, `${tool}: since-фильтр скрыл записи старее предыдущего вызова`)
    }
    // ARCH7 §2.3 (этап 7.4): маркер «не изменилось» и diff ссылаются на прошлую
    // выдачу — для внешнего клиента без экономии контекста (trusted) выключены.
    if (profile.contextEconomy && settings.dedupResults && port.classifier.isObservation(server, tool)) {
      processed = softStage("dedup", processed, () => port.mapTextBlocks(processed, (text, blockIndex) => {
        const outcome = port.dedup.process(server, tool, `${state.argsKey}${profile.observationScope}#${blockIndex}`, text)
        if (outcome.action === "unchanged") { state.dedupHit = true; port.usageStats.recordRule("dedup", text.length, outcome.text.length) }
        if (outcome.action === "diff") { state.diffHit = true; port.usageStats.recordRule("diff", text.length, outcome.text.length) }
        return outcome.text
      }))
      if (state.dedupHit) port.logger.info(server, `${tool}: результат не изменился — отдан маркер вместо повтора`)
      if (state.diffHit) port.logger.info(server, `${tool}: отдан diff вместо полного результата`)
    }
    state.result = processed
    screenshots(state, port, server, tool, profile.observationScope, "полный кадр")
    processed = state.result
    // ARCH7 §3.4 п.1, §2.3 (этап 7.6b): снимок страницы внешнему клиенту guarded/read-only
    // с economy — оглавление, полный снимок в хранилище хаба (trusted — целиком, как до этапа).
    if (profile.snapshotDigest && isPageSnapshotTool(tool)) {
      processed = softStage("snapshot-digest", processed, () => port.mapTextBlocks(processed, text => {
        const id = port.archiveText(server, tool, text)
        const digest = id ? snapshotDigest(text, id) : null
        if (!digest) return text
        port.usageStats.recordRule("snapshotDigest", text.length, digest.length)
        return digest
      }))
    }
    // Схлопывание списков и общий кап — только если режет хаб (у чата и воркера
    // свой контур: капы поступления политики + art_/recall).
    if (profile.caps === "hub" && settings.listMaxRows && settings.listMaxRows > 0 && port.classifier.isList(server, tool)) {
      processed = port.applyListCap(server, tool, processed)
    }
    const beforeTruncate = countResultChars(processed)
    if (profile.caps === "hub") processed = port.truncateResult(server, tool, processed)
    const cleanedChars = countResultChars(processed)
    port.usageStats.recordRule("truncate", beforeTruncate, cleanedChars)
    const diag = state.request.diag
    if (diag) {
      diag.cleaned = processed
      diag.cleanedChars = cleanedChars
      diag.dedupHit = state.dedupHit
      diag.diffHit = state.diffHit
      diag.truncated = beforeTruncate !== cleanedChars
      diag.cleanEnabled = settings.cleanResults
    }
    state.result = processed
    return NEXT
  },
}

export const recordStage: PipelineStage = {
  id: "record",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = serverOf(state)
    if (target) {
      const { server, tool } = target
      if (state.ttlUsable && !state.dedupHit && !state.diffHit) port.ttlCache.set(state.cacheKey!, state.result, state.ttl!)
      // Время этого вызова — неявный since следующего вызова того же лог-инструмента.
      if (state.isLogTool && state.profile.autoSince && port.settings().logSinceAuto) port.lastToolCallAt.set(`${server}__${tool}${state.profile.dedupScope}`, state.callStartedAt!)
      port.usageStats.record(server, tool, { rawChars: state.rawChars ?? 0, sentChars: countResultChars(state.result), dedupHit: !!state.dedupHit, diffHit: !!state.diffHit })
    }
    finishCall(state.journalId, isErrorResult(state.result) ? "error" : "ok")
    return NEXT
  },
}
