/**
 * ARCH7 §2.5 (этап 7.5): движок поиска инструментов каталога хаба
 * (tool-directory.ts) — каскад L0 exact → L1 BM25+синонимы → L2 семантика и
 * жизненный цикл семантической модели (фоновая загрузка, выгрузка, снос весов).
 * Вынесен из McpHubManager без изменения поведения; настроек не хранит — их
 * передаёт каталог из снимка порта.
 */
import { CascadeSearch, type CascadeSearchResult } from "./cascade"
import { purgeSemanticModelFromDisk, semanticModelDiskBytes, SemanticScorer } from "./semantic"
import type { AggregatedTool } from "../meta-tools"
import type { RingLogger } from "../logger"
import type { UsageStats } from "../usage-stats"
import type { SearchSettings } from "../types"
import { resolveSearchSettings } from "../config"

type SemanticStateValue = Parameters<UsageStats["setSemanticState"]>[0]

export interface ToolSearchDeps {
  readonly logger: RingLogger
  readonly usageStats: UsageStats
  /** Альтернативные имена тула для L0 (алиас и полное имя сервера). */
  aliasResolver(tool: AggregatedTool): string[]
  /** Модель догрузилась после подключения серверов — каталог переиндексирует корпус. */
  onModelReady(): void
}

export class ToolSearchEngine {
  /** Уровень 2 каскада: статические эмбеддинги Model2Vec с ленивой фоновой загрузкой. */
  private readonly semanticScorer: SemanticScorer
  /** Каскадный поиск тулов: L0 exact → L1 BM25+синонимы → L2 семантика. */
  private readonly cascade: CascadeSearch
  /** Ключ настроек каскада, уже применённых (updateSettings только при смене). */
  private settingsKey: string | null = null

  constructor(private readonly deps: ToolSearchDeps) {
    this.semanticScorer = new SemanticScorer((level, message) =>
      level === "warn" ? deps.logger.warn(null, message) : deps.logger.info(null, message),
    )
    this.cascade = new CascadeSearch({
      settings: resolveSearchSettings(null),
      aliasResolver: (tool) => deps.aliasResolver(tool),
      semantic: this.semanticScorer,
    })
  }

  /** Настройки каскада из снимка (синонимы, пороги, веса) — только при смене. */
  sync(search: SearchSettings): void {
    const key = JSON.stringify(search)
    if (this.settingsKey === key) return
    this.settingsKey = key
    this.cascade.updateSettings(search)
  }

  /** Поиск по корпусу (лимит — с запасом под фильтр проекта). */
  search(query: string, limit: number, search: SearchSettings): Promise<CascadeSearchResult> {
    this.sync(search)
    return this.cascade.search(query, limit)
  }

  /** Состояние модели для метрик и резервного копирования (выключенная семантика — disabled). */
  state(search?: SearchSettings): SemanticStateValue {
    if (search && !search.semanticEnabled) return "disabled"
    return this.semanticScorer.getState()
  }

  /** Выгрузка модели (dispose хаба). */
  unload(): Promise<void> {
    return this.semanticScorer.unload()
  }

  /**
   * Перестраивает лексический индекс каскада по набору тулов и прогревает
   * семантический кэш В ФОНЕ (кэш эмбеддингов ключуется хэшем текста: реконнект
   * с теми же описаниями ничего не пересчитывает, ТЗ п.8).
   */
  reindex(tools: AggregatedTool[], search: SearchSettings): void {
    this.sync(search)
    this.cascade.rebuild(tools)
    if (!search.semanticEnabled) {
      this.deps.usageStats.setSemanticState("disabled")
      return
    }
    this.deps.usageStats.setSemanticState(this.semanticScorer.getState())
    const texts = this.cascade.semanticTexts()
    void this.semanticScorer
      // preload() здесь обязателен, а не только на старте хаба: модель могла быть
      // выгружена снятой галочкой либо не грузиться вовсе (хаб поднялся с
      // выключенной семантикой). Без него warmTexts() не посчитал бы ничего —
      // isReady() остался бы false, и уровень 2 не включился бы уже никогда.
      // Вызов идемпотентен и не бросает, поэтому безопасен на каждом обновлении корпуса.
      .preload()
      .then(() => this.semanticScorer.warmTexts(texts))
      .then((computed) => {
        // Выкидываем эмбеддинги тулов, которых больше нет (по СВЕЖЕМУ списку)
        this.semanticScorer.prune(this.cascade.semanticTexts())
        if (computed > 0) {
          this.deps.logger.info(
            null,
            `Семантический кэш прогрет: +${computed} эмбеддингов (всего ${this.semanticScorer.cacheSize})`,
          )
        }
        this.deps.usageStats.setSemanticState(this.semanticScorer.getState())
        // Повторное включение семантики докачивает удалённые веса — размер на
        // диске меняется именно здесь, а не только на старте хаба.
        this.deps.usageStats.setSemanticDiskBytes(semanticModelDiskBytes())
      })
      .catch(() => {})
  }

  /**
   * Первая загрузка модели эмбеддингов — лениво, в фоне; НЕ блокирует ни старт
   * хаба, ни подключение серверов (ТЗ п.6). Вызывается при регистрации серверов.
   */
  warmUp(search: SearchSettings): void {
    if (search.semanticEnabled) {
      void this.semanticScorer
        .preload()
        .then(() => {
          this.deps.usageStats.setSemanticState(this.semanticScorer.getState())
          // Первая загрузка могла скачать веса — обновляем размер на диске.
          this.deps.usageStats.setSemanticDiskBytes(semanticModelDiskBytes())
          // Модель могла загрузиться ПОСЛЕ подключения серверов — догреваем кэш.
          this.deps.onModelReady()
        })
        // preload() сам не бросает, но колбэк выше (setSemanticState /
        // refreshSearchIndex по свежему набору тулов) — может. Без catch это
        // unhandled rejection на старте: хаб падал бы целиком из-за
        // необязательного уровня 2 поиска.
        .catch((err) => {
          this.deps.logger.warn(null, `Прогрев семантического поиска не удался: ${err instanceof Error ? err.message : String(err)}`)
        })
    } else {
      this.deps.usageStats.setSemanticState("disabled")
      // Хаб мог подняться с выключенной семантикой, а веса — остаться от прошлого
      // запуска (например, галочку сняли до появления этой настройки). Чистим на
      // старте, иначе 507 МБ висели бы на диске до следующего переключения.
      this.purgeIfNeeded(search)
    }
    this.deps.usageStats.setSemanticDiskBytes(semanticModelDiskBytes())
  }

  /**
   * Новые настройки поиска (ТЗ п.5): выгрузка модели при снятой галочке и снос
   * весов с диска. `current` — свежие настройки на момент сноса (после выгрузки).
   */
  settingsChanged(wasSemanticEnabled: boolean, search: SearchSettings, current: () => SearchSettings): void {
    this.sync(search)
    if (wasSemanticEnabled && !search.semanticEnabled) {
      // Галочку сняли — освобождаем ~490 МБ. Без этого «выключенная» семантика
      // продолжала бы держать веса в памяти процесса до перезапуска хаба.
      // Диск чистим ТОЛЬКО после unload(): пока живы ONNX-сессии, снос файлов
      // под ними бессмыслен и на части ФС просто не пройдёт.
      void this.semanticScorer
        .unload()
        .catch(() => {})
        .then(() => this.purgeIfNeeded(current()))
    } else if (!search.semanticEnabled) {
      // Семантика уже была выключена, а сняли именно галочку хранения на диске —
      // сносим веса сразу, не дожидаясь следующего переключения семантики.
      this.purgeIfNeeded(search)
    }
  }

  /**
   * Сносит веса модели с диска, если семантика выключена и хранить их не просили.
   * Сам факт «семантика включена» защищает от удаления работающей модели, поэтому
   * метод безопасно звать из любой точки.
   */
  purgeIfNeeded(search: SearchSettings): void {
    if (search.semanticEnabled || search.semanticKeepModelOnDisk) return
    const freed = purgeSemanticModelFromDisk()
    this.deps.usageStats.setSemanticDiskBytes(semanticModelDiskBytes())
    if (freed > 0) {
      this.deps.logger.info(
        null,
        `Веса семантической модели удалены с диска: освобождено ${(freed / 1024 / 1024).toFixed(0)} МБ (повторное включение скачает их заново)`,
      )
    }
  }
}
