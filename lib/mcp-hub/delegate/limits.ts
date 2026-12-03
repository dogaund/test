/**
 * Единый источник правды для приоритета источников лимитов и вычисления
 * «эффективного» лимита. РАНЬШЕ этот порядок был продублирован независимо в
 * rotation.ts (запись), service.ts (проекция), llm-providers-card.tsx и
 * rotation-pools-card.tsx (рендер) — и они разошлись. Теперь ВСЕ считают отсюда.
 *
 * Чистый модуль без побочных эффектов и без server-only зависимостей —
 * импортируется и на сервере, и в клиентских компонентах.
 */

/** Откуда взялся лимит размерности. */
export type LimitSource = "429" | "headers" | "declared"

/**
 * Приоритет источников (от высшего к низшему):
 *   declared (ручной ввод оператора) > headers (заголовки сервера) > 429 (обучение).
 *
 * Ручной ввод максимально приоритетен: оператор вписывает лимит осознанно, и
 * ошибки связи/мисклассификация заголовков (напр. суточный requests, принятый
 * за минутный RPM) не должны его перетирать и деградировать модель.
 */
export const SOURCE_PRIORITY: readonly LimitSource[] = ["declared", "headers", "429"] as const

/** Последнее значение каждого источника (в дополнение к победившему). */
export type BySource = Partial<Record<LimitSource, { limit: number; updatedAt: number }>>

/** Результат разрешения приоритета: победивший источник и его лимит. */
export interface ResolvedLimit {
  limit: number
  source: LimitSource
  /** Ручной 0 (declared): ось безлимитна. limit при этом = 0. */
  unlimited: boolean
}

/**
 * Разрешает эффективный лимит размерности из значений всех источников по
 * SOURCE_PRIORITY. Возвращает null, если ни один источник не даёт применимого
 * значения (ничего не известно).
 *
 * Правила применимости источника:
 *  - declared: 0 → безлимит (unlimited, limit=0); >0 → реальный ручной лимит;
 *    <0 → игнор.
 *  - headers / 429: только limit>0 (0 = «ещё не пойман», не применяется).
 */
export function resolveEffective(bySource: BySource | undefined): ResolvedLimit | null {
  if (!bySource) return null
  for (const source of SOURCE_PRIORITY) {
    const entry = bySource[source]
    if (!entry) continue
    const limit = entry.limit
    if (source === "declared") {
      if (limit === 0) return { limit: 0, source: "declared", unlimited: true }
      if (limit > 0) return { limit, source: "declared", unlimited: false }
      continue
    }
    if (limit > 0) return { limit, source, unlimited: false }
  }
  return null
}
