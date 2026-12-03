import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
// Только типы (стираются при сборке): сам пакет грузится динамически при первом использовании.
import type { PretrainedConfig, Tensor as TensorClass } from "@huggingface/transformers"

/**
 * Уровень 2 каскада: семантический скоринг на статических эмбеддингах
 * Model2Vec (potion-multilingual-128M). Работает в Node без GPU и сетевых
 * вызовов в рантайме (модель скачивается один раз при первой загрузке).
 *
 * Ключевые свойства:
 * - ленивaя фоновая загрузка модели: не блокирует ни старт хаба, ни
 *   подключение серверов;
 * - эмбеддинги описаний тулов кэшируются по хэшу текста — пересчёт
 *   происходит только когда описание реально изменилось (реконнект с теми
 *   же описаниями не стоит ничего);
 * - отказоустойчивость: любая ошибка загрузки/инференса переводит скорер в
 *   состояние failed, поиск продолжает работать на уровнях 0–1.
 */

/**
 * ОБЯЗАТЕЛЬНО многоязычная модель: описания тулов и запросы в этом проекте русские.
 *
 * Была `potion-base-8M` — англоязычная, и на русском она давала АНТИрезультат:
 * кириллица распадается на байтовые огрызки («сохранить файл» → 12 токенов против
 * 2 у «weather forecast»), поэтому ЛЮБЫЕ два русских текста получали ~0.80 косинуса
 * независимо от смысла, а верная русско-английская пара — 0.157. Уровень 2 на ней
 * не улучшал поиск, а топил правильные лексические результаты уровней 0–1.
 *
 * Замер после замены (русский запрос «сохранить файл в хранилище»):
 * «upload file to blob storage» 0.502 против «прогноз погоды» 0.047 и
 * «создать пул-реквест» 0.090 — то есть работает и кросс-язычно.
 */
const MODEL_ID = "minishlab/potion-multilingual-128M"

/**
 * Куда кладём веса модели. Вне node_modules, чтобы переживать pnpm install;
 * можно переопределить через TRANSFORMERS_CACHE (например, на общий том в CI).
 */
export const SEMANTIC_CACHE_DIR =
  process.env.TRANSFORMERS_CACHE ?? path.join(process.cwd(), ".cache", "transformers")

/**
 * Каталог весов КОНКРЕТНОЙ модели внутри кэша transformers.js. Удаляем именно
 * его, а не SEMANTIC_CACHE_DIR целиком: в кэш может лечь что-то ещё (например,
 * веса другой модели), и снос всей папки затронул бы чужие файлы.
 */
export function semanticModelDir(): string {
  return path.join(SEMANTIC_CACHE_DIR, ...MODEL_ID.split("/"))
}

/** Сколько места занимают веса модели на диске. 0 = на диске ничего нет. */
export function semanticModelDiskBytes(): number {
  const walk = (dir: string): number => {
    let total = 0
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return 0
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        total += walk(full)
        continue
      }
      try {
        total += fs.statSync(full).size
      } catch {
        // файл исчез между readdir и stat — просто не считаем его
      }
    }
    return total
  }
  return walk(semanticModelDir())
}

/**
 * Удаляет веса модели с диска (~507 МБ, включая model.onnx).
 *
 * Вызывается только когда семантика выключена И галочка «хранить модель на
 * диске» снята: держать полгигабайта в кэше ради выключенной функции
 * бессмысленно. Обратное включение скачает веса заново из сети.
 *
 * Возвращает освобождённый объём в байтах (0 — если удалять было нечего).
 */
export function purgeSemanticModelFromDisk(): number {
  const bytes = semanticModelDiskBytes()
  if (bytes === 0) return 0
  try {
    fs.rmSync(semanticModelDir(), { recursive: true, force: true })
  } catch {
    return 0
  }
  return bytes
}

type ScorerState = "idle" | "loading" | "ready" | "failed"

/** Минимальный интерфейс логгера, чтобы не тянуть RingLogger сюда. */
export type SemanticLogger = (level: "info" | "warn", message: string) => void

interface Model2VecRuntime {
  model: (inputs: Record<string, unknown>) => Promise<{ embeddings: { tolist(): number[][] } }>
  /** С `return_tensor: false` токенизатор отдаёт массивы id синхронно (тип пакета: BatchEncoding<number[][]>). */
  tokenizer: (
    texts: string[],
    options: { add_special_tokens: boolean; return_tensor: false },
  ) => { input_ids: number[][] } | Promise<{ input_ids: number[][] }>
  makeTensor: (type: Extract<ConstructorParameters<typeof TensorClass>[0], string>, data: number[] | bigint[], dims: number[]) => unknown
  /**
   * Освобождение ONNX-сессий модели (`PreTrainedModel.dispose()`).
   * Обнулить ссылку недостаточно: сессии держат НЕ heap V8, а нативную память
   * onnxruntime, и до сборки мусора она осталась бы занятой.
   */
  dispose: () => Promise<void>
}

function hashText(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex")
}

function normalize(vec: number[]): Float32Array {
  let norm = 0
  for (const v of vec) norm += v * v
  norm = Math.sqrt(norm) || 1
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm
  return out
}

/** Косинус двух L2-нормализованных векторов = скалярное произведение. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) dot += a[i] * b[i]
  return dot
}

export class SemanticScorer {
  private state: ScorerState = "idle"
  private runtime: Model2VecRuntime | null = null
  private loadPromise: Promise<void> | null = null
  /** Счётчик выгрузок: отсекает результат загрузки, устаревший после unload(). */
  private epoch = 0
  /** hash(text) → L2-нормализованный эмбеддинг. */
  private cache = new Map<string, Float32Array>()
  private logger: SemanticLogger

  constructor(logger: SemanticLogger = () => {}) {
    this.logger = logger
  }

  getState(): ScorerState {
    return this.state
  }

  isReady(): boolean {
    return this.state === "ready"
  }

  /** Ленивая фоновая загрузка модели. Идемпотентна, никогда не бросает. */
  preload(): Promise<void> {
    if (this.loadPromise) return this.loadPromise
    this.loadPromise = this.load()
    return this.loadPromise
  }

  /**
   * Выгружает модель из памяти, оставляя кэш эмбеддингов. Замер на живом хабе:
   * RSS процесса падает с 2661 до 2175 МБ, то есть освобождается ~490 МБ.
   *
   * Кэш сохраняем намеренно: он ключуется хэшем текста и посчитан ТОЙ ЖЕ моделью,
   * поэтому после повторного включения описания тулов не пересчитываются. Весит он
   * копейки — один вектор на тул, против полугигабайта у весов.
   *
   * `loadPromise` обнуляется обязательно: preload() отдаёт закэшированный промис, и
   * без сброса повторное включение вернуло бы уже выполненный промис, модель НЕ
   * загрузилась бы, а лестница молча осталась бы на уровне 1 (L2 недоступен).
   */
  async unload(): Promise<void> {
    // Сдвигаем поколение до await: параллельно идущая load() увидит расхождение
    // и не вернёт модель в память.
    this.epoch++
    const runtime = this.runtime
    const pending = this.loadPromise
    this.runtime = null
    this.loadPromise = null
    this.state = "idle"
    // Ждём незавершённую загрузку: иначе она освободит память уже после нас.
    if (pending) await pending.catch(() => {})
    if (runtime) await runtime.dispose()
    this.logger("info", "Семантическая модель выгружена из памяти (кэш эмбеддингов сохранён)")
  }

  private async load(): Promise<void> {
    this.state = "loading"
    const started = Date.now()
    // Загрузка занимает секунды, и за это время галочку могут снять. Метка
    // поколения ловит такую гонку: без неё модель, догрузившаяся ПОСЛЕ выгрузки,
    // тихо вернулась бы в память — то есть выключенная семантика продолжала бы
    // занимать ~490 МБ.
    const epoch = this.epoch
    try {
      // Динамический импорт: тяжёлый пакет не попадает в бандл до первого использования
      const { AutoModel, AutoTokenizer, Tensor, env } = await import("@huggingface/transformers")
      // Веса (~489 МБ) кэшируются НЕ внутри node_modules, как по умолчанию, а в
      // .cache/transformers на уровне проекта. Иначе любой pnpm install стирал бы
      // кэш вместе с node_modules и модель качалась заново.
      env.cacheDir = SEMANTIC_CACHE_DIR
      // transformers.js принимает ЧАСТИЧНЫЙ конфиг (JSON), а типы пакета объявляют полный
      // класс PretrainedConfig: явное сужение Partial → полный тип вместо `as never`.
      const partialConfig: Partial<PretrainedConfig> = { model_type: "model2vec" }
      const model = await AutoModel.from_pretrained(MODEL_ID, {
        config: partialConfig as PretrainedConfig,
        dtype: "fp32",
      })
      const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID)
      const disposeModel = async () => {
        try {
          await model.dispose?.()
        } catch {
          // dispose ради освобождения памяти: его провал не должен ломать выгрузку
        }
      }
      if (epoch !== this.epoch) {
        // Семантику успели выключить, пока шла загрузка — сразу отдаём память.
        await disposeModel()
        this.state = "idle"
        return
      }
      this.runtime = {
        dispose: disposeModel,
        model,
        tokenizer: (texts, options) => tokenizer(texts, options),
        makeTensor: (type, data, dims) => new Tensor(type, data, dims),
      }
      this.state = "ready"
      this.logger("info", `Семантический поиск готов: ${MODEL_ID} загружена за ${Date.now() - started} мс`)
    } catch (err) {
      this.state = "failed"
      this.runtime = null
      const message = err instanceof Error ? err.message : String(err)
      this.logger("warn", `Семантический поиск недоступен (${message}) — работают уровни 0–1`)
    }
  }

  /** Эмбеддинг набора текстов. null при недоступной модели или ошибке. */
  private async embedTexts(texts: string[]): Promise<Float32Array[] | null> {
    if (this.state !== "ready" || !this.runtime) return null
    try {
      const { tokenizer, model, makeTensor } = this.runtime
      // Пустой после токенизации текст ронял бы offsets — подставляем заглушку
      const safe = texts.map((t) => (t.trim().length > 0 ? t : "tool"))
      const { input_ids } = await tokenizer(safe, { add_special_tokens: false, return_tensor: false })
      const ids = input_ids.map((seq) => (seq.length > 0 ? seq : [0]))
      const flat = ids.flat()
      const offsets: number[] = [0]
      for (let i = 0; i < ids.length - 1; i++) offsets.push(offsets[i] + ids[i].length)
      const out = await model({
        input_ids: makeTensor("int64", flat, [flat.length]),
        offsets: makeTensor("int64", offsets, [offsets.length]),
      })
      return out.embeddings.tolist().map(normalize)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.logger("warn", `Ошибка семантического скоринга (${message}) — fallback на уровни 0–1`)
      return null
    }
  }

  /** Эмбеддинг запроса (в рантайме считается ТОЛЬКО он — описания уже в кэше). */
  async embedQuery(query: string): Promise<Float32Array | null> {
    const vectors = await this.embedTexts([query])
    return vectors?.[0] ?? null
  }

  /**
   * Прогревает кэш эмбеддингов для набора текстов (описания тулов).
   * Считаются только отсутствующие в кэше — ключом служит хэш текста, поэтому
   * реконнект сервера с теми же описаниями не приводит к пересчёту.
   * Возвращает число реально посчитанных векторов.
   */
  async warmTexts(texts: string[]): Promise<number> {
    if (this.state === "idle" || this.state === "loading") await this.preload()
    if (this.state !== "ready") return 0
    const missing: Array<{ hash: string; text: string }> = []
    const seen = new Set<string>()
    for (const text of texts) {
      const hash = hashText(text)
      if (this.cache.has(hash) || seen.has(hash)) continue
      seen.add(hash)
      missing.push({ hash, text })
    }
    if (missing.length === 0) return 0
    const vectors = await this.embedTexts(missing.map((m) => m.text))
    if (!vectors) return 0
    missing.forEach((m, i) => this.cache.set(m.hash, vectors[i]))
    return missing.length
  }

  /** Кэшированный эмбеддинг текста (из warmTexts). undefined = не прогрет. */
  getCached(text: string): Float32Array | undefined {
    return this.cache.get(hashText(text))
  }

  /** Убирает из кэша эмбеддинги, чьих текстов больше нет среди активных. */
  prune(activeTexts: string[]): void {
    const keep = new Set(activeTexts.map(hashText))
    for (const key of this.cache.keys()) {
      if (!keep.has(key)) this.cache.delete(key)
    }
  }

  get cacheSize(): number {
    return this.cache.size
  }
}
