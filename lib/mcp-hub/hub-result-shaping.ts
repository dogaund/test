/**
 * ARCH7 §2.5 (этап 7.5): обработка результатов инструментов хаба — часть
 * бывшего McpHubManager, исполнитель стадии ingest конвейера (HubPipelinePort).
 *
 * Здесь: бесплатная чистка текстовых блоков (ANSI, повторы, минификация JSON),
 * схлопывание длинных списков, кап размера с указателем recall, diff и
 * даунскейл скриншотов, обработка результата встроенного инструмента по профилю
 * потребителя. Значения настроек (cleanResults, listMaxRows, лимиты, опции
 * скриншотов) читаются из снимка порта на каждый вызов.
 */
import { cleanResultTextDetailed, planListCap } from "./result-cleanup"
import { paginationNotice, paginationOmitted, snapHead } from "./result-store"
import { DEFAULT_TOOL_RESULT_LIMITS } from "./presets"
import { consumerProfileOf } from "./pipeline/profile"
import { browserPanelContext } from "./agent/browser-panel-context"
import type { HubCore } from "./hub-core"
import type { HubSettingsSnapshot } from "./settings-port"

export class ResultShaping {
  constructor(private readonly core: HubCore) {}

  /** Опции скриншотов, уже применённые к ScreenshotDiff (ключ из снимка). */
  private screenshotKey: string | null = null

  /**
   * Опции скриншотов из снимка (diff, даунскейл, качество jpeg) — только при
   * смене: выключение diff сбрасывает базовые кадры (ScreenshotDiff.setOptions).
   */
  syncScreenshotOptions(s: HubSettingsSnapshot): void {
    const key = `${s.screenshotDiff}|${s.screenshotMaxWidth}|${s.screenshotJpegQuality}`
    if (this.screenshotKey === key) return
    this.screenshotKey = key
    this.core.screenshotDiff.setOptions({ diffEnabled: s.screenshotDiff, maxWidth: s.screenshotMaxWidth, jpegQuality: s.screenshotJpegQuality })
  }

  /**
   * Обработка результата встроенного инструмента по профилю потребителя:
   * чату — как есть (сессия чистит и хранит полное в art_), воркеру — только
   * безпотерьная чистка (режет он сам), внешнему клиенту — чистка + кап с recall.
   */
  processBuiltinResult<T>(name: string, result: T): T {
    const profile = consumerProfileOf(browserPanelContext.getStore())
    if (profile.cleanup === "consumer") return result
    return profile.caps === "consumer" ? this.cleanResult(result) : this.truncateResult("hub", name, this.cleanResult(result))
  }

  /**
   * Diff скриншотов (image-блоки результата): идентичный кадр заменяется
   * текстовым маркером «без изменений», частично изменившийся — crop-фрагментом
   * значимой области с подписью-координатами. Полный кадр проходит как есть.
   */
  processScreenshots<T>(
    server: string,
    tool: string,
    argsKey: string,
    result: T,
    opts?: { diff: boolean },
  ): { result: T; unchangedHit: boolean; cropHit: boolean; downscaleHit: boolean } {
    const record = result as T & { content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> }
    if (!Array.isArray(record.content)) return { result, unchangedHit: false, cropHit: false, downscaleHit: false }
    this.syncScreenshotOptions(this.core.settings())
    let unchangedHit = false
    let cropHit = false
    let downscaleHit = false
    let changed = false

    const content = record.content.flatMap((block, i) => {
      if (block?.type !== "image" || typeof block.data !== "string" || block.data.length === 0) return [block]
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "image/jpeg"
      const outcome = opts?.diff === false ? this.core.screenshotDiff.downscaleOnly(tool, block.data, mimeType) : this.core.screenshotDiff.process(server, tool, `${argsKey}#${i}`, block.data, mimeType)
      if (outcome.action === "unchanged") {
        unchangedHit = true
        changed = true
        // Идентичный кадр → текстовый маркер: «байт до/после» по правилу dedup (ТЗ п.6).
        this.core.usageStats.recordRule("dedup", block.data.length, outcome.note.length)
        return [{ type: "text", text: outcome.note }]
      }
      if (outcome.action === "crop") {
        cropHit = true
        changed = true
        // Частично изменившийся кадр → crop-фрагмент: правило diff (ТЗ п.6).
        this.core.usageStats.recordRule("diff", block.data.length, outcome.note.length + outcome.data.length)
        return [
          { type: "text", text: outcome.note },
          { ...block, data: outcome.data, mimeType: outcome.mimeType },
        ]
      }
      // Полный кадр, уменьшенный/перекодированный хабом (ТЗ п.2): заменяем данные
      // и приписываем поясняющий текстовый блок.
      if (outcome.action === "full" && typeof outcome.data === "string") {
        downscaleHit = true
        changed = true
        const replaced = { ...block, data: outcome.data, mimeType: outcome.mimeType ?? "image/jpeg" }
        return outcome.note ? [{ type: "text", text: outcome.note }, replaced] : [replaced]
      }
      return [block]
    })

    return { result: changed ? { ...record, content } : result, unchangedHit, cropHit, downscaleHit }
  }

  /**
   * Агрессивно схлопывает длинные однотипные списки (ТЗ доп. п.1): TSV-таблицу
   * или корневой JSON-массив объектов сжимает до «схема + первые N строк», а
   * полный текст кладёт в хранилище с указателем recall для дочитки
   * хвоста. Применяется только к list-классифицированным инструментам.
   */
  /** ARCH7 7.6b: полный текст (снимок страницы для дайджеста) в хранилище; id для recall или null. */
  archiveText(server: string, tool: string, text: string): string | null {
    return this.core.resultStore.store(`${server}__${tool}`, text, browserPanelContext.getStore()?.chatId)
  }

  applyListCap<T>(server: string, tool: string, result: T): T {
    const maxRows = this.core.settings().listMaxRows
    if (!maxRows || maxRows <= 0) return result
    const toolKey = `${server}__${tool}`
    return this.mapTextBlocks(result, (text) => {
      const plan = planListCap(text, maxRows)
      if (!plan) return text
      const id = this.core.resultStore.store(toolKey, text, browserPanelContext.getStore()?.chatId)
      // Хранилище не приняло (слишком большой блок) — не рискуем терять данные,
      // отдаём исходный текст, общий кап при необходимости подхватит пагинацию.
      if (!id) return text
      const marker =
        `\n\n[…ещё ${plan.hiddenRows.toLocaleString("ru-RU")} похожих ${plan.unit} ` +
        `(всего ${plan.totalRows.toLocaleString("ru-RU")}) скрыты хабом. ` +
        `Полный список сохранён (данные НЕ потеряны). ` +
        `Дочитать: recall {id:"${id}", offset:0}.]`
      const capped = plan.head + marker
      this.core.usageStats.recordRule("listCap", text.length, capped.length)
      this.core.logger.info(
        server,
        `${tool}: список сжат — показаны ${plan.shownRows} из ${plan.totalRows} ${plan.unit}, хвост в recall`,
      )
      return capped
    })
  }

  /** Применяет fn к каждому текстовому блоку результата, не трогая остальные (изображения и т.п.). */
  mapTextBlocks<T>(result: T, fn: (text: string, blockIndex: number) => string): T {
    const record = result as T & { content?: Array<{ type?: string; text?: string }> }
    if (!Array.isArray(record.content)) return result
    let changed = false
    const content = record.content.map((block, i) => {
      if (block?.type !== "text" || typeof block.text !== "string") return block
      const next = fn(block.text, i)
      if (next === block.text) return block
      changed = true
      return { ...block, text: next }
    })
    return changed ? { ...record, content } : result
  }

  /**
   * Free per-call cleanup of every text block: strips ANSI codes, trims
   * trailing whitespace, collapses repeated log lines and minifies
   * pretty-printed JSON (lossless, −30–50%). Runs BEFORE the size cap.
   */
  cleanResult<T>(result: T): T {
    if (!this.core.settings().cleanResults) return result
    const record = result as T & { content?: Array<{ type?: string; text?: string }> }
    if (!Array.isArray(record.content)) return result
    let changed = false
    const content = record.content.map((block) => {
      if (block?.type !== "text" || typeof block.text !== "string") return block
      const { text: cleaned, savings } = cleanResultTextDetailed(block.text)
      // Побайтовая экономия по каждому правилу чистки (ТЗ п.6): «до» — вход
      // правила, «после» — вход минус то, что оно убрало.
      this.core.usageStats.recordRule("ansi", block.text.length, block.text.length - savings.ansi)
      const afterAnsi = block.text.length - savings.ansi
      this.core.usageStats.recordRule("base64", afterAnsi, afterAnsi - savings.base64)
      const afterBase64 = afterAnsi - savings.base64
      this.core.usageStats.recordRule("stacktrace", afterBase64, afterBase64 - savings.stacktrace)
      const afterStacks = afterBase64 - savings.stacktrace
      this.core.usageStats.recordRule("tsv", afterStacks, afterStacks - savings.tsv)
      this.core.usageStats.recordRule("minify", afterStacks, afterStacks - savings.minify)
      this.core.usageStats.recordRule("collapse", afterStacks, afterStacks - savings.collapse)
      if (cleaned === block.text) return block
      changed = true
      return { ...block, text: cleaned }
    })
    return changed ? { ...record, content } : result
  }

  /**
   * Effective result-size cap for one tool (ТЗ п.1):
   *   per-tool override > per-server maxResultChars (mcp-servers.json) >
   *   curated default (while the global limit is on) > global limit.
   * null = unlimited. Per-server limit reflects that filesystem (large files)
   * and browser (noisy logs) have very different result profiles.
   */
  getEffectiveResultLimit(server: string, tool: string, s: HubSettingsSnapshot = this.core.settings()): number | null {
    const override = s.toolSettings[server]?.resultLimits?.[tool]
    if (override !== undefined) return override && override > 0 ? override : null
    // Per-server лимит из конфига переопределяет и курируемые дефолты, и глобальный.
    const serverLimit = this.core.servers.get(server)?.state.config.maxResultChars
    if (serverLimit !== undefined) return serverLimit && serverLimit > 0 ? serverLimit : null
    const global = s.maxResultChars && s.maxResultChars > 0 ? s.maxResultChars : null
    if (global === null) return null
    const curated = DEFAULT_TOOL_RESULT_LIMITS[server]?.[tool]
    return curated ?? global
  }

  /**
   * Caps the total text size of a tool result so a single call (huge file,
   * directory tree, codebase graph) cannot flood the model's context.
   * The limit is per-tool aware: user override > curated default (snapshot,
   * console-log tools are capped tighter; file reads looser) > global cap.
   * The budget is shared across all text blocks; non-text blocks pass through.
   */
  truncateResult<T>(server: string, tool: string, result: T): T {
    const limit = this.getEffectiveResultLimit(server, tool)
    if (!limit || limit <= 0) return result
    const record = result as T & { content?: Array<{ type?: string; text?: string }> }
    if (!Array.isArray(record.content)) return result

    const total = record.content.reduce(
      (sum, block) => sum + (block?.type === "text" && typeof block.text === "string" ? block.text.length : 0),
      0,
    )
    if (total <= limit) return result

    const toolKey = `${server}__${tool}`
    let remaining = limit
    const content = record.content.map((block) => {
      if (block?.type !== "text" || typeof block.text !== "string") return block
      // Блок целиком не помещается в остаток бюджета: не теряем его — кладём в
      // хранилище и оставляем указатель на recall (ТЗ п.1).
      if (remaining <= 0) {
        const id = this.core.resultStore.store(toolKey, block.text, browserPanelContext.getStore()?.chatId)
        return { ...block, text: id ? paginationOmitted(id, block.text.length) : "" }
      }
      if (block.text.length <= remaining) {
        remaining -= block.text.length
        return block
      }
      const kept = remaining
      remaining = 0
      // Полный текст в хранилище, в ответ — первый кусок + указатель продолжения.
      const id = this.core.resultStore.store(toolKey, block.text, browserPanelContext.getStore()?.chatId)
      if (!id) {
        // Слишком большой для хранилища — деградируем до простого head-усечения.
        const head = snapHead(block.text, kept)
        return {
          ...block,
          text:
            head +
            `\n\n[Обрезано хабом: показано ${head.length.toLocaleString("ru-RU")} из ${block.text.length.toLocaleString("ru-RU")} символов (результат слишком велик для пагинации — запросите данные частями/фильтром).]`,
        }
      }
      const head = snapHead(block.text, kept)
      const trimmedStart = block.text.trimStart()
      const looksLikeJson = trimmedStart.startsWith("{") || trimmedStart.startsWith("[")
      return { ...block, text: head + paginationNotice(id, head.length, block.text.length, looksLikeJson) }
    })

    this.core.logger.warn(
      server,
      `Ответ ${tool} обрезан: ${total.toLocaleString("ru-RU")} → ${limit.toLocaleString("ru-RU")} символов (остаток сохранён для recall)`,
    )
    return { ...record, content }
  }
}
