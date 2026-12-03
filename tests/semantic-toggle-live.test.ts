import { describe, expect, it } from "vitest"
import { CascadeSearch } from "@/lib/mcp-hub/search/cascade"
import { SemanticScorer, semanticModelDiskBytes } from "@/lib/mcp-hub/search/semantic"
import { resolveSearchSettings } from "@/lib/mcp-hub/config"
import type { AggregatedTool } from "@/lib/mcp-hub/meta-tools"

/**
 * Проверка галочки на НАСТОЯЩЕЙ модели Model2Vec (без подставных классов).
 *
 * Зачем отдельно от semantic-toggle.test.ts: там лестница проверяется на фейке,
 * то есть договорённость «isReady() → уровень 2» соблюдена по построению. Здесь
 * же грузятся реальные веса с диска, поэтому тест ловит то, что фейк увидеть не
 * может: сломанную выгрузку ONNX-сессий и невозвращение уровня 2 после
 * повторного включения.
 *
 * Тест намеренно тяжёлый (загрузка ~4 с, ~490 МБ), поэтому выполняется ТОЛЬКО
 * при явном opt-in (MCP_SEMANTIC_LIVE_TESTS=1) и с заранее подготовленными
 * весами (pnpm warm:semantic) — профиль «Интеграция / nightly».
 */
// Каскад индексирует поля prefixedName/server/description (не name/serverName —
// на этом расхождении тест падал с ошибкой чтения undefined).
const tools: AggregatedTool[] = [
  {
    prefixedName: "browser__screenshot",
    name: "screenshot",
    server: "browser",
    description: "Сделать снимок экрана страницы в браузере",
    inputSchema: {},
  } as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as AggregatedTool,
  {
    prefixedName: "fs__read_file",
    name: "read_file",
    server: "fs",
    description: "Прочитать файл с диска по указанному пути",
    inputSchema: {},
  } as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as AggregatedTool,
  {
    prefixedName: "git__commit",
    name: "commit",
    server: "git",
    description: "Зафиксировать изменения в репозитории",
    inputSchema: {},
  } as unknown /* contract-cast: частичный объект стенда: заполнены только поля, которые читает сценарий */ as AggregatedTool,
]

/** Запрос без общих слов с описаниями: лексика уровня 1 его не покрывает. */
const FUZZY_QUERY = "запечатлеть вид веб-страницы"

async function levelFor(scorer: SemanticScorer, enabled: boolean) {
  // Конструктор принимает объект опций, а не позиционные аргументы: при
  // позиционном вызове настройки уходили в никуда и падал доступ к synonyms.
  const cascade = new CascadeSearch({
    settings: resolveSearchSettings({ semanticEnabled: enabled }),
    aliasResolver: () => [],
    semantic: scorer,
  })
  cascade.rebuild(tools)
  if (enabled) await scorer.warmTexts(cascade.semanticTexts())
  // limit обязателен: у search() два параметра.
  return cascade.search(FUZZY_QUERY, 5)
}

// Аудит тестов ARCH4 (§4): реальная модель — ЯВНЫЙ opt-in
// (MCP_SEMANTIC_LIVE_TESTS=1) с ЗАРАНЕЕ подготовленными весами. Без весов на
// диске — явный skip с причиной: обязательный прогон не должен ни грузить
// ~490 МБ, ни тем более скачивать их из сети.
const SEMANTIC_LIVE = process.env.MCP_SEMANTIC_LIVE_TESTS === "1"

describe.skipIf(!SEMANTIC_LIVE)("галочка семантики: реальная модель (opt-in, подготовленные веса)", () => {
  it("цикл ВКЛ → ВЫКЛ → ВКЛ возвращает уровень 2 (проверка повторного включения)", async ctx => {
    if (semanticModelDiskBytes() === 0) {
      ctx.skip("веса модели не подготовлены (кэш пуст) — прогон с сетевой загрузкой запрещён; выполните pnpm warm:semantic заранее")
    }
    const scorer = new SemanticScorer()

    await scorer.preload()
    expect(scorer.isReady()).toBe(true)
    const on = await levelFor(scorer, true)
    expect(on.level).toBe(2)

    // Выключение: лестница обязана продолжить работать на уровне 1 —
    // молчаливая деградация в ноль результатов недопустима.
    // (Замер фактического освобождения RSS — ОТДЕЛЬНЫЙ изолированный процесс:
    // этот тест подтверждает isReady и уровень выдачи, а не падение RSS.)
    await scorer.unload()
    expect(scorer.isReady()).toBe(false)
    const off = await levelFor(scorer, false)
    expect(off.level).toBeLessThan(2)
    expect(off.results.length).toBeGreaterThan(0)

    // Повторное включение: главная проверка. Если unload() не сбросил
    // закэшированный loadPromise, preload() вернёт готовый промис, модель не
    // загрузится и уровень 2 не вернётся уже никогда.
    await scorer.preload()
    expect(scorer.isReady()).toBe(true)
    const again = await levelFor(scorer, true)
    expect(again.level).toBe(2)
  }, 180_000)
})
