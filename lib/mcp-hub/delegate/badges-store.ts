/**
 * Переносимое хранилище бейджей (TZ-badges-persistence §3.3).
 *
 * ЗАЧЕМ. Бейдж — вердикт о СПОСОБНОСТЯХ модели, а не рантайм-метрика машины.
 * Раньше он жил только в `.mcp-hub-cache/delegate-state.db`, а этот каталог
 * умышленно в .gitignore («кэш у каждой копии свой»), поэтому при переносе
 * проекта бейджи обязаны были теряться — часы замеров сгорали. Здесь они лежат
 * в ТРЕКАЕМОМ `.mcp-hub/badges.json`, рядом с уже переносимым settings.json.
 *
 * РОЛИ. Этот файл — переносимая правда для вердиктов; БД остаётся рантайм-кэшем
 * и единственной точкой записи для всего остального (метрики, breaker'ы, квоты).
 * Второго источника правды не возникает: конфликт решается по метке времени
 * (§4), слияние живёт в rotation.importBadges.
 *
 * ФОРМАТ. Ключ пары СТРУКТУРНЫЙ (раздельные providerId и model), а не склейка
 * через «/»: имена моделей сами содержат слэш (`openai/gpt-oss-20b`,
 * `nvidia/nemotron-3-ultra-550b-a55b`), и составной ключ разбирался бы
 * неоднозначно. Рантайм-разделитель \u0000 в JSON тоже недопустим — нечитаем и
 * ломает диффы.
 *
 * ОСИ хранятся ДОСЛОВНО как непрозрачный объект: фактически там не только
 * {p,k,r}, но и знаменатели pDen/kDen/rDen и языковая разбивка
 * kRu/kRuDen/kEn/kEnDen, которую показывает UI. Схема с фиксированными полями
 * теряла бы данные, поэтому незнакомые поля переносятся без потерь.
 *
 * keyId НЕ ПИШЕТСЯ НИКОГДА: бейдж — свойство пары, а не ключа (setBadge
 * проставляет одинаково всем ключам пары), а файл трекается — ничего
 * связанного с ключами в нём быть не должно. Секретов в файле нет по
 * построению: только id провайдера, имя модели, вердикт, числа и метка времени.
 *
 * Запись атомарная (tmp + rename) с debounce 1 с — как в ClassStatsStore.
 */

import fs from "node:fs"
import path from "node:path"
import { getHubHome } from "../cache-dir"

const FILE_NAME = "badges.json"
const SCHEMA_VERSION = 1
const DEBOUNCE_MS = 1_000

/**
 * Допустимые вердикты — рантайм-сторож против мусора в трекаемом файле
 * (его правят руками и мержат в git). Зеркалит union BenchBadge из rotation.ts;
 * при добавлении нового бейджа пополнить и здесь.
 */
const VALID_BADGES = new Set(["reference", "capable", "basic", "weak", "dead"])

/** Запись файла: пара провайдер×модель + вердикт + оси + момент присвоения. */
export interface BadgeRecord {
  providerId: string
  model: string
  badge: string
  /** Оси как непрозрачный объект: незнакомые поля сохраняются дословно. */
  axes: Record<string, unknown> | null
  at: number
}

/** Внутренний ключ карты (в файл НЕ попадает — там раздельные поля). */
function mapKey(providerId: string, model: string): string {
  return `${providerId}\u0000${model}`
}

function file(): string {
  return path.join(getHubHome(), FILE_NAME)
}

export class BadgesStore {
  private pairs = new Map<string, BadgeRecord>()
  private loaded = false
  private writeTimer: NodeJS.Timeout | null = null

  /** Синхронно поднимает файл при первом обращении. Битый JSON → пусто. */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    let raw: string
    try {
      raw = fs.readFileSync(file(), "utf8")
    } catch {
      return // файла нет — первый запуск либо копия без бейджей
    }
    try {
      const parsed = JSON.parse(raw) as { pairs?: unknown } | null
      const list = Array.isArray(parsed?.pairs) ? parsed!.pairs : []
      for (const item of list) {
        const rec = this.sanitize(item)
        if (rec) this.pairs.set(mapKey(rec.providerId, rec.model), rec)
      }
    } catch {
      // Битый/обрезанный файл не должен ронять хаб: стартуем на данных БД,
      // а первая же запись перезапишет файл корректным содержимым.
    }
  }

  /** Проверяет запись из файла. Мусор → null (запись отбрасывается). */
  private sanitize(item: unknown): BadgeRecord | null {
    if (!item || typeof item !== "object") return null
    const o = item as Record<string, unknown>
    const providerId = typeof o.providerId === "string" ? o.providerId.trim() : ""
    const model = typeof o.model === "string" ? o.model.trim() : ""
    const badge = typeof o.badge === "string" ? o.badge.trim() : ""
    if (!providerId || !model || !VALID_BADGES.has(badge)) return null
    const at = Number(o.at)
    const axes: Record<string, unknown> | null =
      o.axes && typeof o.axes === "object" && !Array.isArray(o.axes) ? { ...o.axes } : null
    return { providerId, model, badge, axes, at: Number.isFinite(at) && at > 0 ? at : 0 }
  }

  /** Все записи (для слияния при старте). */
  list(): BadgeRecord[] {
    this.ensureLoaded()
    return [...this.pairs.values()].map((r) => ({ ...r, axes: r.axes ? { ...r.axes } : null }))
  }

  /** Запись/обновление вердикта пары. */
  set(rec: BadgeRecord): void {
    this.ensureLoaded()
    if (!VALID_BADGES.has(rec.badge)) return
    this.pairs.set(mapKey(rec.providerId, rec.model), {
      providerId: rec.providerId,
      model: rec.model,
      badge: rec.badge,
      axes: rec.axes ? { ...rec.axes } : null,
      at: rec.at,
    })
    this.scheduleWrite()
  }

  /**
   * Снятие бейджа: запись удаляется целиком. `badge: null` в файле не хранится —
   * отсутствие записи и есть «пара не бенчена» (§3.3 п.5).
   */
  delete(providerId: string, model: string): void {
    this.ensureLoaded()
    if (this.pairs.delete(mapKey(providerId, model))) this.scheduleWrite()
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      this.flush()
    }, DEBOUNCE_MS)
    this.writeTimer.unref?.()
  }

  /** Синхронно и атомарно сбрасывает вердикты на диск. */
  flush(): void {
    // Подхватываем файл до записи: иначе ни разу не загруженный стор затрёт
    // уже накопленные на диске вердикты (тот же регресс, что лечили в
    // ClassStatsStore.flush).
    this.ensureLoaded()
    // Стабильный порядок — читаемые диффы вместо перестановок (§3.3 п.4).
    const pairs = [...this.pairs.values()].sort(
      (a, b) => a.providerId.localeCompare(b.providerId) || a.model.localeCompare(b.model),
    )
    const out = { schemaVersion: SCHEMA_VERSION, updatedAt: Date.now(), pairs }
    try {
      const target = file()
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, "utf8")
      fs.renameSync(tmp, target)
    } catch {
      // Не критично: вердикты остаются в БД, файл допишется при следующей правке.
    }
  }
}
