/**
 * Прогрев весов модели уровня 2 семантического поиска.
 *
 * Зачем отдельный скрипт, а не postinstall: веса ~489 МБ. Тянуть их на каждом
 * `pnpm install` — минуты ожидания и трафик там, где семантика может вообще не
 * понадобиться. Поэтому загрузка ленивая (при первом поиске), а этот скрипт даёт
 * прогреть кэш заранее — например, при подготовке новой машины или в CI.
 *
 * Кэш кладётся в .cache/transformers (вне node_modules), поэтому переживает
 * `pnpm install`. Путь можно переопределить через TRANSFORMERS_CACHE.
 *
 * Запуск: pnpm warm:semantic
 */
import path from "node:path"

const MODEL_ID = "minishlab/potion-multilingual-128M"
const cacheDir = process.env.TRANSFORMERS_CACHE ?? path.join(process.cwd(), ".cache", "transformers")

const started = Date.now()
console.log(`Прогрев ${MODEL_ID}`)
console.log(`Кэш: ${cacheDir}`)

try {
  const { AutoModel, AutoTokenizer, Tensor, env } = await import("@huggingface/transformers")
  env.cacheDir = cacheDir

  const model = await AutoModel.from_pretrained(MODEL_ID, {
    config: { model_type: "model2vec" },
    dtype: "fp32",
  })
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID)

  // Контрольный прогон: проверяем, что модель не только скачалась, но и считает.
  const { input_ids } = await tokenizer(["сохранить файл в хранилище"], {
    add_special_tokens: false,
    return_tensor: false,
  })
  const ids = input_ids.map((seq) => (seq.length > 0 ? seq : [0]))
  const flat = ids.flat()
  const out = await model({
    input_ids: new Tensor("int64", flat, [flat.length]),
    offsets: new Tensor("int64", [0], [1]),
  })
  const dims = out.embeddings.tolist()[0].length

  console.log(`ГОТОВО за ${Date.now() - started} мс, размерность ${dims}`)
} catch (err) {
  // Ненулевой код: скрипт запускают осознанно, и молчаливый успех при провале
  // скрыл бы проблему — ровно так уровень 2 однажды и оказался мёртвым.
  console.error(`ПРОВАЛ: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
