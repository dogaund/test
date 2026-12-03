import type { AggregatedTool } from "../meta-tools"
import type { SearchSettings } from "../types"
import { tokenize, tokenizeName } from "./tokenize"
import { buildSynonymMap, expandTerms, type SynonymMap } from "./synonyms"
import { cosineSimilarity, type SemanticScorer } from "./semantic"

/**
 * Каскадный поиск тулов: L0 (точное/префиксное имя) → L1 (BM25 по имени +
 * куратированному описанию + синонимы) → L2 (семантика Model2Vec). Тяжёлые
 * уровни включаются ТОЛЬКО при промахе дешёвых, поэтому в типовом случае
 * накладные расходы близки к нулю.
 */

/** Каким уровнем каскада получен ответ. */
export type CascadeLevel = 0 | 1 | 2

export interface CascadeResultTool {
  tool: AggregatedTool
  score: number
}

export interface CascadeSearchResult {
  results: CascadeResultTool[]
  /** Уровень, давший финальный ответ (для метрик). */
  level: CascadeLevel
  /** Скор топ-результата. */
  topScore: number
  /** Латентность каждого запущенного уровня, мс (для метрик). */
  latencyMs: { l0: number; l1: number; l2: number }
  /** true — уровень 2 был запущен (модель эмбеддила запрос). */
  semanticUsed: boolean
}

/** Алиас-запись имени для L0: полное имя тула + курируемые алиасы. */
export type AliasResolver = (tool: AggregatedTool) => string[]

interface IndexedTool {
  tool: AggregatedTool
  /** Токены имени (snake_case разбит) + сервер. */
  nameTokens: string[]
  /** Токены описания. */
  descTokens: string[]
  /** Полный набор токенов документа (для BM25 длины/частот). */
  docTokens: string[]
  termFreq: Map<string, number>
  docLen: number
  /** Нормализованное имя целиком для точного совпадения (L0). */
  normName: string
  /** Множество токенов имени (для «все токены имени совпали»). */
  nameTokenSet: Set<string>
  /** Текст, по которому считался семантический эмбеддинг. */
  semanticText: string
}

/** BM25-параметры (стандартные значения). */
const BM25_K1 = 1.5
const BM25_B = 0.75

export class CascadeSearch {
  private index: IndexedTool[] = []
  private synonyms: SynonymMap
  private idf = new Map<string, number>()
  private avgDocLen = 1
  private settings: SearchSettings
  private aliasResolver: AliasResolver
  private semantic: SemanticScorer | null

  constructor(options: {
    settings: SearchSettings
    aliasResolver: AliasResolver
    semantic?: SemanticScorer | null
  }) {
    this.settings = options.settings
    this.aliasResolver = options.aliasResolver
    this.semantic = options.semantic ?? null
    this.synonyms = buildSynonymMap(options.settings.synonyms ?? [])
  }

  /** Текст, который индексируется/эмбеддится для одного тула. */
  private static semanticTextFor(tool: AggregatedTool): string {
    const name = tool.prefixedName.replace(/^[^_]+__/, "").replaceAll("_", " ")
    return `${name}. ${tool.description ?? ""}`.trim()
  }

  /**
   * (Пере)строит лексический индекс по текущему набору тулов. Вызывается при
   * (ре)коннекте сервера. Семантический прогрев — отдельным шагом (async).
   */
  rebuild(tools: AggregatedTool[]): void {
    this.index = tools.map((tool) => {
      const nameTokens = tokenizeName(tool.prefixedName.replace(/^[^_]+__/, ""))
      const serverToken = tokenizeName(tool.server)
      const descTokens = tokenize(tool.description ?? "")
      const docTokens = [...nameTokens, ...nameTokens, ...serverToken, ...descTokens]
      const termFreq = new Map<string, number>()
      for (const t of docTokens) termFreq.set(t, (termFreq.get(t) ?? 0) + 1)
      return {
        tool,
        nameTokens,
        descTokens,
        docTokens,
        termFreq,
        docLen: docTokens.length,
        normName: tool.prefixedName
          .replace(/^[^_]+__/, "")
          .toLowerCase()
          .replace(/[_\-.\s]+/g, ""),
        nameTokenSet: new Set(nameTokens),
        semanticText: CascadeSearch.semanticTextFor(tool),
      }
    })
    this.computeIdf()
  }

  private computeIdf(): void {
    const n = this.index.length || 1
    const df = new Map<string, number>()
    let totalLen = 0
    for (const doc of this.index) {
      totalLen += doc.docLen
      for (const term of new Set(doc.docTokens)) {
        df.set(term, (df.get(term) ?? 0) + 1)
      }
    }
    this.avgDocLen = totalLen / n || 1
    this.idf.clear()
    for (const [term, freq] of df) {
      // BM25 IDF со сглаживанием; clamp >= 0, чтобы очень частые термы не уходили в минус
      const value = Math.log(1 + (n - freq + 0.5) / (freq + 0.5))
      this.idf.set(term, Math.max(0, value))
    }
  }

  /** Тексты, которые нужно прогреть/держать в семантическом кэше. */
  semanticTexts(): string[] {
    return this.index.map((d) => d.semanticText)
  }

  updateSettings(settings: SearchSettings): void {
    this.settings = settings
    this.synonyms = buildSynonymMap(settings.synonyms ?? [])
  }

  /** Основной вход: каскадный поиск. */
  async search(rawQuery: string, limit: number): Promise<CascadeSearchResult> {
    const capped = Math.max(1, Math.min(Math.floor(limit) || 5, 10))
    const latencyMs = { l0: 0, l1: 0, l2: 0 }

    // ─── Уровень 0: точное / префиксное совпадение имени ───────────────
    const t0 = performance.now()
    const l0 = this.levelExact(rawQuery)
    latencyMs.l0 = performance.now() - t0
    if (l0.length > 0) {
      return {
        results: l0.slice(0, capped),
        level: 0,
        topScore: l0[0]?.score ?? 1,
        latencyMs,
        semanticUsed: false,
      }
    }

    // ─── Уровень 1: BM25 по имени + описанию + синонимы ────────────────
    const t1 = performance.now()
    const l1 = this.levelBm25(rawQuery)
    latencyMs.l1 = performance.now() - t1
    const topL1 = l1[0]?.score ?? 0
    const confident = topL1 >= this.settings.lexicalConfidenceThreshold && l1.length > 0
    const semanticAvailable = this.settings.semanticEnabled && this.semantic?.isReady()

    if (confident || !semanticAvailable) {
      return {
        results: l1.slice(0, capped),
        level: 1,
        topScore: topL1,
        latencyMs,
        semanticUsed: false,
      }
    }

    // ─── Уровень 2: гибрид BM25 + семантика ────────────────────────────
    const t2 = performance.now()
    const l2 = await this.levelSemantic(rawQuery, l1)
    latencyMs.l2 = performance.now() - t2
    if (l2) {
      return {
        results: l2.slice(0, capped),
        level: 2,
        topScore: l2[0]?.score ?? 0,
        latencyMs,
        semanticUsed: true,
      }
    }

    // Семантика отвалилась в рантайме — отдаём лучший лексический результат
    return {
      results: l1.slice(0, capped),
      level: 1,
      topScore: topL1,
      latencyMs,
      semanticUsed: false,
    }
  }

  // ── L0 ──────────────────────────────────────────────────────────────
  private levelExact(rawQuery: string): CascadeResultTool[] {
    const normQuery = rawQuery.toLowerCase().replace(/[_\-.\s]+/g, "")
    if (!normQuery) return []
    const queryTokens = new Set(tokenizeName(rawQuery))
    const hits: CascadeResultTool[] = []
    for (const doc of this.index) {
      // Полное имя или курируемый алиас
      const names = [doc.normName, ...this.aliasResolver(doc.tool).map((a) => a.toLowerCase().replace(/[_\-.\s]+/g, ""))]
      if (names.includes(normQuery)) {
        hits.push({ tool: doc.tool, score: 1.0 })
        continue
      }
      // Все токены имени присутствуют в запросе (и запрос непустой)
      if (
        doc.nameTokenSet.size > 0 &&
        queryTokens.size >= doc.nameTokenSet.size &&
        [...doc.nameTokenSet].every((t) => queryTokens.has(t))
      ) {
        hits.push({ tool: doc.tool, score: 1.0 })
      }
    }
    return hits
  }

  /** IDF «редкого» терма — штраф за слова запроса, отсутствующие в корпусе. */
  private rareIdf(): number {
    const n = this.index.length || 1
    return Math.log(1 + (n + 0.5) / 0.5)
  }

  // ── L1 ──────────────────────────────────────────────────────────────
  /**
   * Возвращает ВСЕ тулы с положительным скором, нормированным в [0,1] по
   * ТЕОРЕТИЧЕСКОМУ максимуму запроса (Σ weight·idf·(k1+1)), а не по лучшему
   * документу. Иначе топ-скор всегда был бы 1.0 и порог уверенности не мог бы
   * передать управление семантике. Слова запроса, которых нет в корпусе,
   * получают IDF «редкого» терма — они снижают уверенность лексики (значит,
   * запрос содержит понятия, которые лексика не знает, и семантика может помочь).
   */
  private levelBm25(rawQuery: string): CascadeResultTool[] {
    const queryTokens = tokenize(rawQuery)
    if (queryTokens.length === 0) return []
    const expanded = expandTerms(queryTokens, this.synonyms)

    // Верхняя граница скора запроса: per-term вклад BM25 ограничен idf·(k1+1).
    // Синонимические расширения (weight<1), отсутствующие в корпусе, максимум
    // не増еличивают — иначе большой словарь синонимов занижал бы уверенность.
    let maxPossible = 0
    for (const { term, weight } of expanded) {
      const idf = this.idf.get(term) ?? (weight >= 1 ? this.rareIdf() : 0)
      maxPossible += weight * idf * (BM25_K1 + 1)
    }
    if (maxPossible <= 0) return []

    const scored: CascadeResultTool[] = []
    for (const doc of this.index) {
      let score = 0
      for (const { term, weight } of expanded) {
        const tf = doc.termFreq.get(term)
        if (!tf) continue
        const idf = this.idf.get(term) ?? 0
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (doc.docLen / this.avgDocLen))
        score += weight * idf * ((tf * (BM25_K1 + 1)) / denom)
      }
      if (score > 0) {
        scored.push({ tool: doc.tool, score: Math.min(1, score / maxPossible) })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    return scored
  }

  // ── L2 ──────────────────────────────────────────────────────────────
  private async levelSemantic(
    rawQuery: string,
    lexical: CascadeResultTool[],
  ): Promise<CascadeResultTool[] | null> {
    const scorer = this.semantic
    if (!scorer) return null
    const queryVec = await scorer.embedQuery(rawQuery)
    if (!queryVec) return null

    const lexById = new Map(lexical.map((r) => [r.tool.prefixedName, r.score]))
    const { lexical: wLex, vector: wVec } = this.settings.hybridWeights
    const scored: CascadeResultTool[] = []
    for (const doc of this.index) {
      const vec = scorer.getCached(doc.semanticText)
      const cosine = vec ? Math.max(0, cosineSimilarity(queryVec, vec)) : 0
      const bm25 = lexById.get(doc.tool.prefixedName) ?? 0
      const score = wLex * bm25 + wVec * cosine
      if (score > 0) scored.push({ tool: doc.tool, score })
    }
    if (scored.length === 0) return null
    scored.sort((a, b) => b.score - a.score)
    return scored
  }
}
