/**
 * Маршрутизация изображений для слабых воркеров (§6).
 *
 * Слабые модели видят картинки плохо (weak) или не видят вовсе (none). Транспорт
 * воркера — текстовый (tool-результаты приходят строкой), поэтому image-блоки:
 *  - у vision:none — убираются из whitelist (screenshot-инструменты не
 *    публикуются) и заменяются текстовой заглушкой в результатах;
 *  - у vision:weak — инструменты доступны, но в промпт добавляется предупреждение;
 *  - у vision:full — без ограничений.
 * Само изображение всегда сохраняется в result-store, а его id уходит в
 * artifacts — оркестратор (с vision) сможет посмотреть сам.
 */

import type { VisionCapability } from "./types"
import type { ToolDef } from "../protocol"
import { resourceLinkLine } from "../pipeline/result-text"

/** Блок результата инструмента хаба (текст или изображение). */
export interface ResultBlock {
  type?: string
  text?: string
  data?: string
  mimeType?: string
  [key: string]: unknown
}

/** Итог фильтрации whitelist по vision-способности. */
export interface VisionToolFilter {
  defs: ToolDef[]
  /** Имена убранных screenshot-инструментов (для подсказки в промпте). */
  removed: string[]
  /** true — что-то убрано/деградировано (visionDowngraded наружу). */
  downgraded: boolean
  /** Дополнительная инструкция для системного промпта. */
  promptHint: string | null
}

/**
 * Фильтрует список инструментов воркера по vision-способности провайдера.
 * `isScreenshot(prefixedName)` использует существующий ToolClassifier хаба.
 */
export function filterToolsForVision(
  defs: ToolDef[],
  isScreenshot: (name: string) => boolean,
  vision: VisionCapability,
): VisionToolFilter {
  if (vision === "full") {
    return { defs, removed: [], downgraded: false, promptHint: null }
  }
  if (vision === "weak") {
    const hasScreenshot = defs.some((d) => isScreenshot(d.name))
    return {
      defs,
      removed: [],
      downgraded: false,
      promptHint: hasScreenshot
        ? "Изображения распознаются НЕНАДЁЖНО этой моделью — предпочитай текстовый снапшот (take_snapshot) вместо скриншотов."
        : null,
    }
  }
  // vision: none — убираем screenshot-инструменты из whitelist.
  const removed: string[] = []
  const kept: ToolDef[] = []
  for (const d of defs) {
    if (isScreenshot(d.name)) removed.push(d.name)
    else kept.push(d)
  }
  const hint =
    removed.length > 0
      ? `Ты не умеешь смотреть изображения. Скриншот-инструменты (${removed.join(", ")}) недоступны — ` +
        "для наблюдения страницы используй текстовый снапшот (take_snapshot / browser_snapshot)."
      : "Ты не умеешь смотреть изображения — используй текстовые снапшоты вместо скриншотов."
  return { defs: kept, removed, downgraded: removed.length > 0, promptHint: hint }
}

export interface ProcessedResult {
  /** Текст результата (image-блоки заменены заглушками при vision:none/weak). */
  text: string
  /** Новые артефакты (result_id изображений). */
  artifacts: Record<string, string>
  /** true — были image-блоки, потребовавшие замены. */
  replacedImage: boolean
  /**
   * Изображения для доставки модели (только vision:full). Воркер прикладывает
   * их отдельным user-сообщением с image-блоками — раньше даже полноценно
   * «зрячая» модель получала текстовую заглушку и картинку не видела вовсе.
   */
  images: Array<{ mimeType: string; data: string }>
}

/**
 * Готовит результат инструмента к отправке воркеру. Текстовые блоки склеиваются;
 * image-блоки при vision:none/weak сохраняются как артефакт и заменяются
 * текстовой заглушкой (§6 п.2). При vision:full изображение сохраняется в
 * артефакты И возвращается в `images` — воркер доставит его модели image-блоком.
 */
export function processResultForVision(
  content: ResultBlock[],
  vision: VisionCapability,
  storeArtifact: (label: string, text: string) => string | null,
): ProcessedResult {
  const parts: string[] = []
  const artifacts: Record<string, string> = {}
  const images: Array<{ mimeType: string; data: string }> = []
  let replacedImage = false
  let imageIndex = 0
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      parts.push(block.text)
      continue
    }
    // ARCH7 7.6: входящий resource_link — одной строкой (имя, адрес, тип, размер).
    const link = block ? resourceLinkLine(block) : null
    if (link) { parts.push(link); continue }
    if (block?.type === "image" && typeof block.data === "string") {
      imageIndex++
      const mime = block.mimeType ?? "image/*"
      const bytes = Math.round((block.data.length * 3) / 4)
      const kb = Math.max(1, Math.round(bytes / 1024))
      const id = storeArtifact(`image_${imageIndex}`, JSON.stringify({ mimeType: mime, data: block.data }))
      if (id) artifacts[`image_${imageIndex}`] = id
      if (vision === "full") {
        // Полноценный vision: картинка доедет до модели настоящим image-блоком.
        images.push({ mimeType: mime, data: block.data })
        parts.push(`[изображение ${imageIndex} (${mime}, ~${kb} КБ) приложено следующим сообщением]`)
        continue
      }
      replacedImage = true
      if (vision === "none") {
        parts.push(
          `[изображение ${mime} (~${kb} КБ) скрыто: модель без vision; используй текстовый снапшот.` +
            (id ? ` Артефакт для оркестратора: ${id}]` : "]"),
        )
      } else {
        parts.push(
          `[изображение ${mime} (~${kb} КБ) получено${id ? `, сохранено как артефакт ${id}` : ""}. ` +
            "Опиши, что нужно проверить, текстом — визуальный контент недоступен воркеру напрямую.]",
        )
      }
    }
  }
  return { text: parts.join("\n"), artifacts, replacedImage, images }
}
