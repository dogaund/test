/**
 * Diff-режим для скриншотов: повторный скриншот той же страницы сравнивается
 * с прошлым кадром попиксельно, и агент получает:
 *
 * 1. «Без изменений» (текстовый маркер) — если кадр идентичен (hash base64
 *    совпал) или различия на уровне jpeg-шума. Экономия — весь кадр.
 * 2. Обрезанный фрагмент — только значимый изменившийся участок с паддингом
 *    CROP_PADDING_PX по краям. Несколько очагов изменений накрываются одним
 *    объединяющим bounding box (он расширяется, а не режется на куски).
 *    К фрагменту прилагается подпись с координатами в полном кадре, чтобы
 *    модель не потеряла контекст и координатные действия (клики) не поехали.
 * 3. Полный кадр (fallback) — первый вызов, смена размеров окна (скролл/resize),
 *    ошибка декодирования или когда crop не окупается (>60% площади кадра).
 *
 * Токены изображения растут с площадью, поэтому фрагмент 400×300 вместо
 * 1440×900 — экономия в разы при полном сохранении смысла.
 */

import { createHash } from "node:crypto"
import { decode as decodeJpeg, encode as encodeJpeg } from "jpeg-js"
import { PNG } from "pngjs"
import { loadCacheFile, saveCacheDebounced } from "./cache-store"
import { BoundedCache } from "./bounded-cache"
import { imageDimsFromBase64 } from "./agent/image-dims"
import { DEFAULT_SCREENSHOT_TOOLS } from "./defaults/tool-classes"

/** Файл персистентного кэша базовых кадров скриншотов (в ~/.mcp-hub/cache/). */
const SCREENSHOT_CACHE_FILE = "screenshot-baselines.json"

/** Лениво: верхний уровень модуля не читает импорты (ARCH7 R8+ (в)). */
let screenshotTools: Set<string> | null = null

/** Паддинг вокруг изменившегося участка (обрезается по границам кадра). */
const CROP_PADDING_PX = 200
/** Допуск на канал (0–255): jpeg@60 даёт шум ±10–20 на переходах. */
const CHANNEL_TOLERANCE = 26
/** Меньше этого числа изменившихся пикселей — считаем кадр неизменным (шум кодека). */
const MIN_CHANGED_PIXELS = 40
/** Если crop занимает больше этой доли кадра — экономии нет, отдаём полный кадр. */
const MAX_CROP_AREA_RATIO = 0.6
/** Follow-up скриншоты считаем «той же сессией наблюдения» в течение 10 минут. */
const BASELINE_TTL_MS = 10 * 60 * 1000
/** RGBA-кадр 1440×900 ≈ 5 МБ; держим не больше 6 базовых кадров в памяти. */
const MAX_BASELINES = 6

// --- Детект вертикального сдвига (скролл) -----------------------------------
//
// Скролл на N пикселей сдвигает ВЕСЬ кадр по вертикали, поэтому попиксельное
// сравнение видит «изменилось всё» и раньше сваливалось в full frame. Здесь мы
// сопоставляем строки кадров по сигнатурам: если бо́льшая часть строк нового
// кадра совпадает со строками старого при постоянном смещении dy, это скролл, и
// агенту достаточно отдать только новую (открывшуюся) полосу.

/** Максимум колонок, сэмплируемых на строку для сигнатуры (устойчивость к jpeg-шуму + скорость). */
const ROW_SAMPLE_COLS = 48
/** Квантование канала при сигнатуре строки: 8 уровней (>>5) гасит шум кодека. */
const ROW_QUANT_SHIFT = 5
/** Доля совпавших строк, ниже которой это не скролл, а обычное изменение. */
const SHIFT_MIN_CONFIDENCE = 0.6
/** Сдвиг меньше этого (px) считаем дрожанием — не скролл. */
const MIN_SHIFT_PX = 8
/** Открывшаяся полоса больше этой доли высоты — экономии нет, отдаём полный кадр. */
const MAX_REVEAL_RATIO = 0.6
/** Сколько пикселей «старого» контента добавить к полосе для контекста шва. */
const SHIFT_CONTEXT_PX = 60

// --- Даунскейл полного кадра (ТЗ п.2) --------------------------------------
//
// Токены vision растут с площадью кадра, поэтому полный скриншот 1400×1000
// стоит дорого. Ресайз до max-ширины ~1024 + jpeg q70 почти не теряет
// читаемости UI, но режет стоимость в 2–4×. Применяется к кадрам, которые
// уходят агенту ЦЕЛИКОМ (первый вызов, resize, скролл-полоса не окупилась) —
// crop-фрагменты уже маленькие и кодируются jpeg@70 отдельно.

/** Дефолтная максимальная ширина полного кадра перед отправкой агенту. */
const SCREENSHOT_MAX_WIDTH = 1024
/** Дефолтное качество jpeg для полного кадра (баланс читаемости и размера). */
const SCREENSHOT_JPEG_QUALITY = 70

/** Регулируемые настройки обработки скриншотов (дашборд → PATCH /api/config). */
export interface ScreenshotOptions {
  /** Diff-режим: маркер «без изменений» / crop изменившейся области / скролл-полоса. */
  diffEnabled: boolean
  /** Максимальная ширина полного кадра (даунскейл). null = без уменьшения. */
  maxWidth: number | null
  /** Качество jpeg при перекодировании полного кадра. */
  jpegQuality: number
}

const DEFAULT_OPTIONS: ScreenshotOptions = {
  diffEnabled: true,
  maxWidth: SCREENSHOT_MAX_WIDTH,
  jpegQuality: SCREENSHOT_JPEG_QUALITY,
}

export function isScreenshotTool(server: string, tool: string): boolean {
  return (screenshotTools ??= new Set(DEFAULT_SCREENSHOT_TOOLS)).has(`${server}__${tool}`)
}

interface DecodedImage {
  width: number
  height: number
  /** RGBA, 4 байта на пиксель. */
  data: Uint8Array
}

interface ImageBaseline {
  hash: string
  image: DecodedImage
  at: number
  /** Исходный base64 кадра — нужен для персиста (декодированный RGBA не сериализуем компактно). */
  base64: string
  mimeType: string
}

/** Сериализуемая форма базового кадра: храним base64 источника, а не RGBA. */
interface PersistedBaseline {
  key: string
  hash: string
  at: number
  base64: string
  mimeType: string
}

export type ScreenshotOutcome =
  | { action: "full"; data?: string; mimeType?: string; note?: string }
  | { action: "unchanged"; note: string }
  | { action: "crop"; data: string; mimeType: string; note: string }

function hashBase64(data: string): string {
  return createHash("sha1").update(data).digest("hex")
}

function decodeImage(base64: string, mimeType: string): DecodedImage | null {
  try {
    const dimensions = imageDimsFromBase64(base64)
    // A small compressed file can expand into gigabytes. Fall back to the
    // original image rather than allocate an unbounded RGBA comparison buffer.
    if (!dimensions || dimensions.w * dimensions.h > 8 * 1024 ** 2) return null
    const buffer = Buffer.from(base64, "base64")
    if (mimeType.includes("png")) {
      const png = PNG.sync.read(buffer)
      return { width: png.width, height: png.height, data: png.data }
    }
    if (mimeType.includes("jpeg") || mimeType.includes("jpg")) {
      const jpg = decodeJpeg(buffer, { useTArray: true, maxMemoryUsageInMB: 128 })
      return { width: jpg.width, height: jpg.height, data: jpg.data }
    }
    return null
  } catch {
    return null
  }
}

interface ChangedRegion {
  minX: number
  minY: number
  maxX: number
  maxY: number
  changedPixels: number
}

/**
 * Попиксельное сравнение с допуском на jpeg-шум. Возвращает объединяющий
 * bounding box ВСЕХ изменившихся пикселей: несколько очагов изменений
 * расширяют один общий прямоугольник (по требованию — не режем на куски).
 */
function findChangedRegion(prev: DecodedImage, next: DecodedImage): ChangedRegion | null {
  const { width, height } = next
  const a = prev.data
  const b = next.data
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  let changedPixels = 0

  for (let y = 0; y < height; y++) {
    const row = y * width * 4
    for (let x = 0; x < width; x++) {
      const i = row + x * 4
      if (
        Math.abs(a[i] - b[i]) > CHANNEL_TOLERANCE ||
        Math.abs(a[i + 1] - b[i + 1]) > CHANNEL_TOLERANCE ||
        Math.abs(a[i + 2] - b[i + 2]) > CHANNEL_TOLERANCE
      ) {
        changedPixels++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX < 0) return null
  return { minX, minY, maxX, maxY, changedPixels }
}

interface RowSignatures {
  /** Числовая сигнатура каждой строки (квантованная выборка пикселей). */
  sig: number[]
  /** true, если строка «информативна» (есть контраст) — однотонные строки совпадают со всем и вносят шум в голосование. */
  informative: boolean[]
}

/**
 * Считает по строкам компактную сигнатуру: несколько равномерно взятых
 * колонок, квантованных до 8 уровней на канал. Однотонные строки помечаются
 * неинформативными, чтобы не искажать голосование за смещение.
 */
function computeRowSignatures(image: DecodedImage): RowSignatures {
  const { width, height, data } = image
  const step = Math.max(1, Math.floor(width / ROW_SAMPLE_COLS))
  const sig = new Array<number>(height)
  const informative = new Array<boolean>(height)
  for (let y = 0; y < height; y++) {
    const row = y * width * 4
    let h = 2166136261 // FNV-1a
    let min = 255
    let max = 0
    for (let x = 0; x < width; x += step) {
      const i = row + x * 4
      const r = data[i] >> ROW_QUANT_SHIFT
      const g = data[i + 1] >> ROW_QUANT_SHIFT
      const b = data[i + 2] >> ROW_QUANT_SHIFT
      const lum = data[i]
      if (lum < min) min = lum
      if (lum > max) max = lum
      h = (h ^ r) * 16777619
      h = (h ^ g) * 16777619
      h = (h ^ b) * 16777619
    }
    sig[y] = h >>> 0
    // Контраст в строке > порога квантования — строку можно использовать как якорь.
    informative[y] = max - min > (1 << ROW_QUANT_SHIFT)
  }
  return { sig, informative }
}

/**
 * Определяет вертикальный сдвиг между кадрами: голосованием по совпадающим
 * строкам ищет наиболее частое смещение dy (dy = prevY − nextY). Возвращает
 * сдвиг и уверенность (доля информативных строк, легших на этот dy), либо null.
 * Положительный shift = проскроллили вниз (новый контент внизу), отрицательный
 * = вверх (новый контент сверху).
 */
function detectVerticalShift(prev: DecodedImage, next: DecodedImage): { shift: number; confidence: number } | null {
  if (prev.width !== next.width || prev.height !== next.height) return null
  const height = next.height
  const prevSig = computeRowSignatures(prev)
  const nextSig = computeRowSignatures(next)

  // Индекс: сигнатура prev-строки → её позиции. Слишком частые сигнатуры
  // (повторяющийся фон) пропускаем — они голосуют за всё подряд.
  const index = new Map<number, number[]>()
  for (let y = 0; y < height; y++) {
    if (!prevSig.informative[y]) continue
    const list = index.get(prevSig.sig[y])
    if (list) list.push(y)
    else index.set(prevSig.sig[y], [y])
  }

  const votes = new Map<number, number>()
  let informativeNext = 0
  for (let y = 0; y < height; y++) {
    if (!nextSig.informative[y]) continue
    informativeNext++
    const matches = index.get(nextSig.sig[y])
    if (!matches || matches.length > 4) continue // неоднозначная сигнатура
    for (const py of matches) {
      const dy = py - y
      votes.set(dy, (votes.get(dy) ?? 0) + 1)
    }
  }
  if (informativeNext === 0) return null

  let bestShift = 0
  let bestVotes = 0
  for (const [dy, count] of votes) {
    if (count > bestVotes) {
      bestVotes = count
      bestShift = dy
    }
  }
  const confidence = bestVotes / informativeNext
  if (bestShift === 0 || Math.abs(bestShift) < MIN_SHIFT_PX || confidence < SHIFT_MIN_CONFIDENCE) return null
  return { shift: bestShift, confidence }
}

/**
 * Уменьшает кадр до max-ширины и кодирует в jpeg. Если ширина уже в пределах
 * лимита — просто перекодирует (например, PNG → jpeg тоже даёт выигрыш).
 * Nearest-neighbour достаточно для UI-скриншотов и стоит копейки. Возвращает
 * base64 + итоговые размеры, либо null при ошибке кодека.
 */
function downscaleToJpeg(
  image: DecodedImage,
  maxWidth: number,
  quality: number,
): { base64: string; width: number; height: number } | null {
  try {
    if (image.width <= maxWidth) {
      const encoded = encodeJpeg({ data: Buffer.from(image.data), width: image.width, height: image.height }, quality)
      return { base64: Buffer.from(encoded.data).toString("base64"), width: image.width, height: image.height }
    }
    const scale = maxWidth / image.width
    const w = maxWidth
    const h = Math.max(1, Math.round(image.height * scale))
    const out = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      const sy = Math.min(image.height - 1, Math.floor(y / scale))
      for (let x = 0; x < w; x++) {
        const sx = Math.min(image.width - 1, Math.floor(x / scale))
        const si = (sy * image.width + sx) * 4
        const di = (y * w + x) * 4
        out[di] = image.data[si]
        out[di + 1] = image.data[si + 1]
        out[di + 2] = image.data[si + 2]
        out[di + 3] = 255
      }
    }
    const encoded = encodeJpeg({ data: out, width: w, height: h }, quality)
    return { base64: Buffer.from(encoded.data).toString("base64"), width: w, height: h }
  } catch {
    return null
  }
}

/** Вырезает прямоугольник из RGBA-кадра и кодирует его в jpeg заданного качества. */
function cropAndEncode(image: DecodedImage, x: number, y: number, w: number, h: number, quality: number): string | null {
  try {
    const out = new Uint8Array(w * h * 4)
    for (let row = 0; row < h; row++) {
      const src = ((y + row) * image.width + x) * 4
      out.set(image.data.subarray(src, src + w * 4), row * w * 4)
    }
    const encoded = encodeJpeg({ data: out, width: w, height: h }, quality)
    return Buffer.from(encoded.data).toString("base64")
  } catch {
    return null
  }
}

export class ScreenshotDiff {
  private baselines = new BoundedCache<string, ImageBaseline>(MAX_BASELINES, 32 * 1024 ** 2,
    (base, key) => base.image.data.byteLength + (base.base64.length + key.length) * 2)
  /** Регулируемые настройки (diff on/off, даунскейл, качество jpeg) — задаются менеджером из конфига. */
  private options: ScreenshotOptions = { ...DEFAULT_OPTIONS }

  /** Применяет настройки из конфига (дашборд → PATCH /api/config → manager). */
  setOptions(options: Partial<ScreenshotOptions>): void {
    this.options = { ...this.options, ...options }
    // Diff выключили — базовые кадры больше не нужны и не должны «догонять» при повторном включении.
    if (options.diffEnabled === false) {
      this.baselines.clear()
      this.persist()
    }
  }

  getOptions(): ScreenshotOptions {
    return { ...this.options }
  }

  constructor(private persistent = true) {
    if (!persistent) return
    // Восстанавливаем базовые кадры прошлой сессии: декодируем base64 обратно
    // в RGBA, отбрасывая протухшие по TTL и битые записи.
    const saved = loadCacheFile<PersistedBaseline[]>(SCREENSHOT_CACHE_FILE)
    if (Array.isArray(saved)) {
      const now = Date.now()
      for (const entry of saved) {
        if (!entry || typeof entry.base64 !== "string" || typeof entry.at !== "number") continue
        if (now - entry.at > BASELINE_TTL_MS) continue
        const image = decodeImage(entry.base64, entry.mimeType)
        if (!image) continue
        this.baselines.set(entry.key, {
          hash: entry.hash,
          image,
          at: entry.at,
          base64: entry.base64,
          mimeType: entry.mimeType,
        })
      }
    }
  }

  /**
   * Сравнивает новый скриншот с прошлым кадром того же инструмента (те же
   * аргументы) и решает: полный кадр, маркер «без изменений» или crop-фрагмент.
   */
  process(server: string, tool: string, argsKey: string, base64: string, mimeType: string): ScreenshotOutcome {
    // Diff выключен: baseline-сравнение пропускается, но даунскейл полного
    // кадра (если включён) продолжает работать — это независимые оптимизации.
    if (!this.options.diffEnabled) return this.downscaleOnly(tool, base64, mimeType)

    const key = `${server}__${tool}::${argsKey}`
    const now = Date.now()
    const hash = hashBase64(base64)
    const prev = this.baselines.get(key)
    const prevValid = prev !== undefined && now - prev.at <= BASELINE_TTL_MS

    // Быстрый путь: побайтово тот же кадр — декодировать нечего.
    if (prevValid && prev.hash === hash) {
      prev.at = now
      prev.hash = hash
      const savedKb = Math.round((base64.length * 3) / 4 / 1024)
      return {
        action: "unchanged",
        note: `[Скриншот не изменился с прошлого вызова ${tool}: кадр идентичен (hash совпал), изображение ~${savedKb} КБ скрыто хабом. Страница выглядит так же, как на предыдущем скриншоте.]`,
      }
    }

    const next = decodeImage(base64, mimeType)
    if (!next) {
      // Неизвестный формат/ошибка декодирования — не вмешиваемся.
      this.baselines.delete(key)
      return { action: "full" }
    }

    const storeBaseline = () => {
      this.baselines.set(key, { hash, image: next, at: now, base64, mimeType })
      this.evict(key)
      this.persist()
    }

    // Первый вызов, устаревший baseline или смена размеров (resize/fullPage) — полный кадр.
    if (!prevValid || prev.image.width !== next.width || prev.image.height !== next.height) {
      storeBaseline()
      return this.buildFull(tool, next, base64, mimeType)
    }

    // Детект скролла: если кадр сдвинут по вертикали, попиксельный diff увидел бы
    // «изменилось всё» и упал бы в full frame. Вместо этого отдаём только
    // открывшуюся полосу — самый частый ложный fallback закрыт.
    const shiftResult = detectVerticalShift(prev.image, next)
    if (shiftResult) {
      const cropOutcome = this.buildScrollCrop(tool, prev.image, next, shiftResult.shift)
      if (cropOutcome) {
        storeBaseline()
        return cropOutcome
      }
      // Открывшаяся полоса больше порога — экономии нет, отдаём полный кадр.
      storeBaseline()
      return this.buildFull(tool, next, base64, mimeType)
    }

    const region = findChangedRegion(prev.image, next)
    storeBaseline()

    // Различия отсутствуют или на уровне шума кодека — кадр фактически тот же.
    if (!region || region.changedPixels < MIN_CHANGED_PIXELS) {
      const savedKb = Math.round((base64.length * 3) / 4 / 1024)
      return {
        action: "unchanged",
        note: `[Скриншот визуально не изменился с прошлого вызова ${tool} (различия на уровне шума кодека), изображение ~${savedKb} КБ скрыто хабом.]`,
      }
    }

    // Объединяющий bbox + паддинг, с клампом по границам кадра.
    const x = Math.max(0, region.minX - CROP_PADDING_PX)
    const y = Math.max(0, region.minY - CROP_PADDING_PX)
    const x2 = Math.min(next.width, region.maxX + 1 + CROP_PADDING_PX)
    const y2 = Math.min(next.height, region.maxY + 1 + CROP_PADDING_PX)
    const w = x2 - x
    const h = y2 - y

    // Crop почти с кадр размером — экономии нет, отдаём полный (уменьшенный) кадр.
    if (w * h > next.width * next.height * MAX_CROP_AREA_RATIO) {
      return this.buildFull(tool, next, base64, mimeType)
    }

    const cropped = cropAndEncode(next, x, y, w, h, this.options.jpegQuality)
    if (!cropped) return this.buildFull(tool, next, base64, mimeType)

    return {
      action: "crop",
      data: cropped,
      mimeType: "image/jpeg",
      note:
        `[Фрагмент скриншота: область (x=${x}, y=${y}, ${w}×${h}) из полного кадра ${next.width}×${next.height}. ` +
        `Показан только изменившийся участок (+${CROP_PADDING_PX}px паддинг); остальная часть страницы без изменений с прошлого вызова ${tool}. ` +
        `Координаты для кликов считайте по полному кадру: добавьте (${x}, ${y}) к координатам внутри фрагмента.]`,
    }
  }

  /**
   * Полный кадр, уходящий агенту целиком: уменьшаем до max-ширины и жмём в
   * jpeg q70 (ТЗ п.2). Если выигрыша нет (уже компактный jpeg нужного размера
   * или кодек не помог) — отдаём исходный кадр без изменений.
   */
  private buildFull(tool: string, image: DecodedImage, originalBase64: string, originalMime: string): ScreenshotOutcome {
    const { maxWidth, jpegQuality } = this.options
    // Даунскейл выключен (maxWidth=null) — кадр уходит как есть.
    if (maxWidth === null) return { action: "full" }
    const needResize = image.width > maxWidth
    const isPng = originalMime.includes("png")
    // Компактный jpeg подходящего размера — трогать нечего.
    if (!needResize && !isPng) return { action: "full" }

    const scaled = downscaleToJpeg(image, maxWidth, jpegQuality)
    if (!scaled || scaled.base64.length >= originalBase64.length) return { action: "full" }

    const origKb = Math.round((originalBase64.length * 3) / 4 / 1024)
    const newKb = Math.round((scaled.base64.length * 3) / 4 / 1024)
    const note = needResize
      ? `[Скриншот уменьшен хабом: ${image.width}×${image.height} → ${scaled.width}×${scaled.height}, jpeg q${jpegQuality} (~${newKb} КБ вместо ~${origKb} КБ). Читаемость UI сохранена. Внимание: пиксельные координаты в кадре масштабированы ×${(scaled.width / image.width).toFixed(3)} — для точных кликов используйте uid/ref из snapshot ${tool}, а не координаты по картинке.]`
      : `[Скриншот перекодирован хабом в jpeg q${jpegQuality} (~${newKb} КБ вместо ~${origKb} КБ), размеры ${scaled.width}×${scaled.height} без изменений.]`
    return { action: "full", data: scaled.base64, mimeType: "image/jpeg", note }
  }

  /**
   * Строит crop открывшейся при скролле полосы. shift>0 — проскроллили вниз
   * (новое снизу), shift<0 — вверх (новое сверху). К полосе добавляется
   * SHIFT_CONTEXT_PX «старого» контента для шва. Возвращает null, если полоса
   * больше MAX_REVEAL_RATIO кадра (тогда выгоднее полный кадр).
   */
  private buildScrollCrop(
    tool: string,
    prev: DecodedImage,
    next: DecodedImage,
    shift: number,
  ): ScreenshotOutcome | null {
    const height = next.height
    const reveal = Math.min(Math.abs(shift), height)
    if (reveal > height * MAX_REVEAL_RATIO) return null

    const direction = shift > 0 ? "вниз" : "вверх"
    let y: number
    let h: number
    if (shift > 0) {
      // Новый контент — снизу: строки [height-reveal, height). Добавляем контекст сверху.
      y = Math.max(0, height - reveal - SHIFT_CONTEXT_PX)
      h = height - y
    } else {
      // Новый контент — сверху: строки [0, reveal). Добавляем контекст снизу.
      y = 0
      h = Math.min(height, reveal + SHIFT_CONTEXT_PX)
    }

    const cropped = cropAndEncode(next, 0, y, next.width, h, this.options.jpegQuality)
    if (!cropped) return null

    return {
      action: "crop",
      data: cropped,
      mimeType: "image/jpeg",
      note:
        `[Скролл ${direction} на ~${Math.abs(shift)}px с прошлого вызова ${tool}: остальная часть кадра ${next.width}×${height} совпала со сдвигом. ` +
        `Показана только открывшаяся полоса (x=0, y=${y}, ${next.width}×${h}) + ${SHIFT_CONTEXT_PX}px контекста шва. ` +
        `Координаты для кликов считайте по полному кадру: прибавьте (0, ${y}) к координатам внутри фрагмента.]`,
    }
  }

  /** Сбрасывает базовые кадры сервера (например, при переподключении). */
  /**
   * Полный кадр без сравнения с baseline (и без его обновления): только
   * даунскейл/перекодирование. ARCH7 §2.3 (этап 7.4): внешний клиент без
   * экономии, зависящей от контекста (токен trusted), — кадр всегда целиком.
   */
  downscaleOnly(tool: string, base64: string, mimeType: string): ScreenshotOutcome {
    if (this.options.maxWidth === null) return { action: "full" }
    const image = decodeImage(base64, mimeType)
    if (!image) return { action: "full" }
    return this.buildFull(tool, image, base64, mimeType)
  }

  invalidateServer(server: string) {
    const prefix = `${server}__`
    let changed = false
    for (const key of this.baselines.keys()) {
      if (key.startsWith(prefix)) {
        this.baselines.delete(key)
        changed = true
      }
    }
    if (changed) this.persist()
  }

  /** Отложенно сериализует базовые кадры (base64 источника) на диск. */
  private persist() {
    if (!this.persistent) return
    saveCacheDebounced(SCREENSHOT_CACHE_FILE, () =>
      [...this.baselines.entries()].map(
        ([key, b]): PersistedBaseline => ({
          key,
          hash: b.hash,
          at: b.at,
          base64: b.base64,
          mimeType: b.mimeType,
        }),
      ),
    )
  }

  /** Ограничивает память: не больше MAX_BASELINES кадров, свежий не трогаем. */
  private evict(keep: string) {
    while (this.baselines.size > MAX_BASELINES) {
      let evicted = false
      for (const key of this.baselines.keys()) {
        if (key !== keep) {
          this.baselines.delete(key)
          evicted = true
          break
        }
      }
      if (!evicted) break
    }
  }
}
