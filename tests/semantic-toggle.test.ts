/**
 * Д70: галочка семантики — выключение выгружает модель Model2Vec из памяти,
 * включение загружает её обратно, и лестница поиска обязана пережить любое
 * число переключений.
 *
 * Зачем тесты: модель занимает ~490 МБ RSS (замер на живом хабе: 2661 → 2175 МБ
 * после выключения), а next-server в песочнице уже
 * получал OOM-kill. Но освобождение памяти нельзя купить ценой поиска — главный
 * риск здесь не утечка, а МОЛЧАЛИВАЯ деградация: после выключения и повторного
 * включения уровень 2 мог бы не вернуться, и поиск навсегда остался бы на BM25,
 * ничем об этом не сообщив. Именно это и проверяется ниже.
 */
import { describe, it, expect, vi } from "vitest"
import { CascadeSearch } from "../lib/mcp-hub/search/cascade"
import { SemanticScorer } from "../lib/mcp-hub/search/semantic"
import { resolveSearchSettings } from "../lib/mcp-hub/config"
import type { AggregatedTool } from "../lib/mcp-hub/meta-tools"
import type { SearchSettings } from "../lib/mcp-hub/types"

function tool(server: string, name: string, description: string): AggregatedTool {
  return {
    name,
    description,
    inputSchema: { type: "object" },
    server,
    prefixedName: `${server}__${name}`,
  } as AggregatedTool
}

/** Корпус, на котором BM25 заведомо не уверен: запрос ниже описаний по словам. */
const TOOLS: AggregatedTool[] = [
  tool("blob", "upload", "Загрузить файл в объектное хранилище Vercel Blob"),
  tool("weather", "forecast", "Прогноз погоды на неделю по городу"),
  tool("github", "create_pr", "Создать пул-реквест в репозитории"),
]

function settings(partial?: Partial<SearchSettings>): SearchSettings {
  // ARCH7 7.6b: умолчания — через публичный resolveSearchSettings() (копия, hybridWeights тоже копия).
  return { ...resolveSearchSettings(), ...partial }
}

/**
 * Подставной скорер: настоящая модель грузится секунды и занимает ~490 МБ, что
 * недопустимо в тестах. Наследуемся от реального класса, чтобы проверять именно
 * контракт, которым пользуется каскад (isReady / embedQuery / unload).
 */
class FakeScorer extends SemanticScorer {
  loads = 0
  unloads = 0
  private ready = false

  override isReady(): boolean {
    return this.ready
  }

  override preload(): Promise<void> {
    this.loads++
    this.ready = true
    return Promise.resolve()
  }

  override async unload(): Promise<void> {
    this.unloads++
    this.ready = false
  }

  override async embedQuery(): Promise<Float32Array | null> {
    return this.ready ? new Float32Array([1, 0, 0]) : null
  }

  override async warmTexts(texts: string[]): Promise<number> {
    return this.ready ? texts.length : 0
  }

  // Каскад берёт векторы описаний именно через getCached (метода embeddingFor в
  // классе нет — на нём и споткнулась проверка типов). Возвращаем один и тот же
  // вектор: тест проверяет ФАКТ выхода на уровень 2, а не качество ранжирования.
  override getCached(): Float32Array | undefined {
    return this.ready ? new Float32Array([1, 0, 0]) : undefined
  }
}

describe("Д70 галочка семантики: лестница переживает переключения", () => {
  it("при включённой галочке и готовой модели поиск доходит до уровня 2", async () => {
    const scorer = new FakeScorer()
    await scorer.preload()
    const cascade = new CascadeSearch({ settings: settings(), aliasResolver: () => [], semantic: scorer })
    cascade.rebuild(TOOLS)

    const res = await cascade.search("сохранить документ в облако", 3)

    expect(res.level).toBe(2)
    expect(res.semanticUsed).toBe(true)
  })

  it("при выключенной галочке уровень 2 не запускается, но поиск работает", async () => {
    const scorer = new FakeScorer()
    await scorer.preload() // модель ЗАГРУЖЕНА, и всё равно не должна использоваться
    const cascade = new CascadeSearch({
      settings: settings({ semanticEnabled: false }),
      aliasResolver: () => [],
      semantic: scorer,
    })
    cascade.rebuild(TOOLS)
    const spy = vi.spyOn(scorer, "embedQuery")

    const res = await cascade.search("сохранить документ в облако", 3)

    // Лестница деградирует до уровня 1, а не ломается: результаты есть.
    expect(res.level).toBe(1)
    expect(res.semanticUsed).toBe(false)
    expect(res.results.length).toBeGreaterThan(0)
    // Ключевое: эмбеддинг запроса не считался — иначе «выключено» было бы обманом.
    expect(spy).not.toHaveBeenCalled()
  })

  it("выключение → включение возвращает уровень 2 (модель грузится заново)", async () => {
    const scorer = new FakeScorer()
    const live = settings()
    const cascade = new CascadeSearch({ settings: live, aliasResolver: () => [], semantic: scorer })
    cascade.rebuild(TOOLS)
    await scorer.preload()

    // 1. Выключаем: настройки каскада + выгрузка модели (как делает менеджер).
    cascade.updateSettings(settings({ semanticEnabled: false }))
    await scorer.unload()
    const off = await cascade.search("сохранить документ в облако", 3)
    expect(off.level).toBe(1)
    expect(scorer.isReady()).toBe(false)

    // 2. Включаем обратно: preload() обязателен, иначе isReady() навсегда false.
    cascade.updateSettings(settings({ semanticEnabled: true }))
    await scorer.preload()
    const on = await cascade.search("сохранить документ в облако", 3)

    // Именно эта проверка ловит молчаливую деградацию после переключения.
    expect(on.level).toBe(2)
    expect(on.semanticUsed).toBe(true)
    expect(scorer.unloads).toBe(1)
  })

  it("многократное переключение не ломает поиск и не копит загрузки впустую", async () => {
    const scorer = new FakeScorer()
    const cascade = new CascadeSearch({ settings: settings(), aliasResolver: () => [], semantic: scorer })
    cascade.rebuild(TOOLS)

    for (let i = 0; i < 3; i++) {
      cascade.updateSettings(settings({ semanticEnabled: false }))
      await scorer.unload()
      const off = await cascade.search("сохранить документ в облако", 3)
      expect(off.results.length).toBeGreaterThan(0)
      expect(off.level).toBe(1)

      cascade.updateSettings(settings({ semanticEnabled: true }))
      await scorer.preload()
      const on = await cascade.search("сохранить документ в облако", 3)
      expect(on.level).toBe(2)
    }

    // Каждому включению соответствует ровно одна загрузка: если бы preload()
    // не вызывался повторно, счётчик отстал бы, а уровень 2 не вернулся.
    expect(scorer.loads).toBe(3)
    expect(scorer.unloads).toBe(3)
  })

  it("выключенная галочка при НЕзагруженной модели не пытается её грузить", async () => {
    const scorer = new FakeScorer()
    const cascade = new CascadeSearch({
      settings: settings({ semanticEnabled: false }),
      aliasResolver: () => [],
      semantic: scorer,
    })
    cascade.rebuild(TOOLS)

    const res = await cascade.search("сохранить документ в облако", 3)

    // Сценарий «хаб поднялся с выключенной семантикой»: 490 МБ не тратятся вовсе.
    expect(res.level).toBe(1)
    expect(scorer.loads).toBe(0)
  })
})

describe("Д70 unload() у настоящего SemanticScorer", () => {
  it("сбрасывает состояние и позволяет повторную загрузку", async () => {
    // Настоящий класс, но БЕЗ загрузки весов: проверяем сам контракт выгрузки.
    const scorer = new SemanticScorer()
    expect(scorer.getState()).toBe("idle")
    expect(scorer.isReady()).toBe(false)

    await scorer.unload()

    // unload() на незагруженной модели безопасен (галочку могли снять до старта).
    expect(scorer.getState()).toBe("idle")
    expect(scorer.isReady()).toBe(false)
  })

  it("после unload() повторный preload() ЗАПУСКАЕТ загрузку заново", async () => {
    // Дыра, которую закрывает этот тест: preload() кэширует промис в loadPromise.
    // Если unload() его не обнулит, повторное включение вернёт уже выполненный
    // промис — модель не загрузится, isReady() останется false, и уровень 2
    // молча не вернётся. Подставной скорер это не поймал бы: он подменяет
    // preload() целиком, поэтому проверяем НАСТОЯЩИЙ класс.
    const scorer = new SemanticScorer()
    let attempts = 0
    // Считаем фактические попытки загрузки, не трогая веса модели: приватный
    // load() заменён на дешёвую заглушку через прототип.
    const proto = scorer as unknown /* contract-cast: частичный стенд «proto»: заполнены только поля, нужные сценарию */ as { load: () => Promise<void> }
    proto.load = async () => {
      attempts++
    }

    await scorer.preload()
    expect(attempts).toBe(1)
    // Повтор без выгрузки не грузит второй раз — идемпотентность сохранена.
    await scorer.preload()
    expect(attempts).toBe(1)

    await scorer.unload()
    await scorer.preload()

    // Вот главное: после выгрузки загрузка происходит НОВАЯ.
    expect(attempts).toBe(2)
  })
})
