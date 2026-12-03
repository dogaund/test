/**
 * ARCH6 этап 0: запись и сверка эталонных протоколов (golden).
 *
 * Эталон снимается на сборке ДО рефакторинга (ARCH5) и сверяется после
 * каждого этапа ARCH6. Протокол — то, что видит внешний мир: запросы к модели
 * (роли, тексты, инструменты, эфемерное состояние), вызовы инструментов,
 * события хода и итоговые поля чата. Внутренние структуры не пишутся, поэтому
 * эталон переживает перестройку ядра.
 *
 * Режим задаёт MCP_HUB_GOLDEN:
 *  - "record" — перезаписать эталон;
 *  - "verify" — сверить, отсутствие эталона = провал;
 *  - не задан (обычный `pnpm test`) — сверить, если эталон есть; иначе пропуск
 *    с причиной (эталон пишется только явной командой, никогда случайно).
 *
 * Нормализация убирает недетерминизм: uuid, временные метки, длительности,
 * каталоги временных проектов. Тексты хранятся как длина + sha256 + начало,
 * чтобы эталон был читаемым и ловил любую байтовую разницу.
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { expect } from "vitest"

export type GoldenMode = "record" | "verify" | "auto"

export const goldenMode = (): GoldenMode => {
  const raw = process.env.MCP_HUB_GOLDEN
  return raw === "record" || raw === "verify" ? raw : "auto"
}

const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "__golden__")

export const goldenFile = (name: string) => path.join(GOLDEN_DIR, `${name}.json`)

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g
const EPOCH = /\b1\d{12}\b/g
const DURATION = /\b\d+(?:[.,]\d+)?\s?(?:мс|ms|сек|мин|min|с|s)(?![\p{L}\p{N}])/gu
const HEX_ID = /\b(?:run|claim|req|art|goal|msg|call)_[0-9a-z]{4,}\b/gi

/**
 * ARCH7 7.3: хэш-идентификаторы источников (sourceId — 16 hex, полный SHA-256 —
 * 64 hex) считаются в том числе от случайного messageId сообщения чата, поэтому
 * между прогонами различаются. Каждый такой идентификатор заменяется меткой
 * по порядку первого появления в протоколе (<H1>, <H2>, …): ссылки внутри
 * протокола остаются сопоставимыми, а случайность уходит. Прежде такие
 * значения (`economySource`, `[recall:…]`) попадали в эталон как есть, и
 * повторный прогон той же сборки расходился с собственным эталоном.
 */
const SOURCE_HASH = /\b(?:[0-9a-f]{64}|[0-9a-f]{16})\b/g

/** Каталоги временных проектов и домашний каталог хаба тестов → метки. */
export function makeScrubber(dirs: readonly string[]): (text: string) => string {
  // Корень репозитория (cwd прогонщика) заменяется меткой так же, как и
  // временные каталоги: сервис кодового индекса пишет свой projectRoot в
  // economyFileSnapshots, и без этой замены эталон, снятый по одному пути
  // распаковки, не сверялся по другому — непереносимость того же класса,
  // что устранил фикс R29 для core-schemas (найдено при записи эталонов
  // s19: turn-*-read.json расходились на projectRoot).
  const sorted = [...dirs, process.cwd()].filter(Boolean).sort((a, b) => b.length - a.length)
  const hashes = new Map<string, string>()
  const hashLabel = (hash: string) => {
    let label = hashes.get(hash)
    if (!label) hashes.set(hash, label = `<H${hashes.size + 1}>`)
    return label
  }
  return (text: string) => {
    let out = text
    for (const dir of sorted) out = out.split(dir).join("<DIR>").split(dir.replace(/\\/g, "/")).join("<DIR>")
    const home = process.env.MCP_HUB_HOME
    if (home) out = out.split(home).join("<HUB>")
    return out.replace(UUID, "<UUID>").replace(ISO, "<ISO>").replace(EPOCH, "<EPOCH>").replace(DURATION, "<DUR>").replace(HEX_ID, "<ID>").replace(SOURCE_HASH, hashLabel)
  }
}

export interface TextDigest { len: number; sha: string; head: string }

export function digest(text: string, scrub: (t: string) => string): TextDigest {
  const clean = scrub(text)
  return { len: clean.length, sha: crypto.createHash("sha256").update(clean).digest("hex").slice(0, 16), head: clean.slice(0, 80) }
}

/** Текст сообщения модели в любом формате content. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) return content.map(part => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : "")).join("")
  return content == null ? "" : JSON.stringify(content)
}

const VOLATILE_KEY = /^(?:at|id|runId|claimId|requestId|messageId|goalId|eventId|createdAt|updatedAt|startedAt|finishedAt|acceptedAt|decidedAt|sourceMessageAt|since|nextAt|deadlineAt|durationMs|turnDurationMs|ttftMs|genMs|elapsedMs|timing|requestIds|activeRunId|usageLedger|tokenUsage|costUsd|cost|legacySourceOrigin|lastCommittedClaim|lastClaim)$/

/** Структурная нормализация: волатильные ключи убираются, строки чистятся. */
export function normalize(value: unknown, scrub: (t: string) => string): unknown {
  if (typeof value === "string") return scrub(value)
  // Метки времени в числах (эпоха в мс) — недетерминизм, не поведение.
  if (typeof value === "number" && value >= 1e12 && value < 1e14) return "<EPOCH>"
  if (Array.isArray(value)) return value.map(v => normalize(v, scrub))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_KEY.test(key)) continue
      const v = (value as Record<string, unknown>)[key]
      if (v === undefined) continue
      out[key] = normalize(v, scrub)
    }
    return out
  }
  return value
}

/** Первая расходящаяся точка двух JSON-значений — для читаемого провала. */
export function firstDiff(a: unknown, b: unknown, at = "$"): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDiff(a[i], b[i], `${at}[${i}]`)
      if (d) return d
    }
    return `${at}: длина ${a.length} ≠ ${b.length}`
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = [...new Set([...Object.keys(a as object), ...Object.keys(b as object)])].sort()
    for (const key of keys) {
      const d = firstDiff((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${at}.${key}`)
      if (d) return d
    }
  }
  return `${at}: эталон ${JSON.stringify(b)?.slice(0, 300)} ≠ факт ${JSON.stringify(a)?.slice(0, 300)}`
}

/**
 * Сверить (или записать) протокол. Возвращает false, если эталона нет и режим
 * `auto` — вызывающий тест помечает себя пропущенным с причиной.
 */
export function matchGolden(name: string, actual: unknown): boolean {
  const file = goldenFile(name)
  const mode = goldenMode()
  const text = JSON.stringify(actual, null, 2) + "\n"
  if (mode === "record") {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true })
    fs.writeFileSync(file, text)
    expect(fs.existsSync(file)).toBe(true)
    return true
  }
  if (!fs.existsSync(file)) {
    if (mode === "verify") throw new Error(`нет эталона ${path.relative(process.cwd(), file)}: снимите его на базовой сборке (node scripts/arch6-golden.mjs record)`)
    return false
  }
  const expected = JSON.parse(fs.readFileSync(file, "utf8"))
  const parsed = JSON.parse(text)
  const diff = firstDiff(parsed, expected)
  expect(diff, `протокол ${name} разошёлся с эталоном`).toBeNull()
  return true
}

/* ------------------------------------------------------------------------- *
 * Семантический вид цели — ОДИНАКОВ для формата ≤ v41 (семь полей чата) и
 * v42 (запись chat.goal): эталон, снятый до миграции, сравнивается со
 * сборкой после неё по смыслу, а не по раскладке полей.
 * ------------------------------------------------------------------------- */

export interface GoalSummary {
  status: "idle" | "waiting" | "blocked" | "stopped" | "done"
  retry: boolean
  reason: string | null
  kicks: number
  failures: number
  stagnant: number
  decision: string | null
  accepted: boolean
  specKind: string | null
  resolution: string | null
}

type AnyChat = Record<string, unknown> & { goal?: unknown }
const GOAL_KEYS = ["goal", "goalDecision", "continuation", "persistKicks", "persistSatisfied", "persistUserResolution", "lastCommittedClaim"]

export function goalSummary(chat: AnyChat | null | undefined): GoalSummary {
  const c = (chat ?? {}) as AnyChat
  const g = c.goal as Record<string, unknown> | undefined
  if (g && g.v === 2) {
    const phase = g.phase as Record<string, unknown>
    const st = String(phase.status)
    const decision = g.decision as Record<string, unknown> | undefined
    return {
      status: st === "waiting_retry" || st === "waiting_continue" ? "waiting" : st as GoalSummary["status"],
      retry: st === "waiting_retry",
      reason: st === "idle" || st === "done" ? null : String(phase.reason ?? ""),
      kicks: Number(phase.kicks ?? 0),
      failures: st === "idle" || st === "done" ? 0 : Number(phase.failures ?? 0),
      stagnant: st === "idle" || st === "done" ? 0 : Number(phase.stagnant ?? 0),
      decision: decision ? String(decision.status) : null,
      accepted: decision?.acceptedAt !== undefined,
      specKind: (g.spec as Record<string, unknown> | undefined)?.kind as string ?? null,
      resolution: (g.resolution as Record<string, unknown> | undefined)?.decision as string ?? null,
    }
  }
  const cont = c.continuation as Record<string, unknown> | undefined
  const decision = c.goalDecision as Record<string, unknown> | undefined
  const resolution = c.persistUserResolution as Record<string, unknown> | undefined
  const accepted = decision?.acceptedAt !== undefined && (decision.status === "verified" || decision.status === "partial")
  const done = !cont && (accepted || resolution?.decision === "satisfied" || (c.persistSatisfied === true && decision?.acceptedAt === undefined))
  return {
    status: cont ? String(cont.status) as GoalSummary["status"] : done ? "done" : "idle",
    retry: !!cont && cont.status === "waiting" && cont.resumeAfterError === true,
    reason: cont ? String(cont.reason ?? "") : null,
    kicks: Number(c.persistKicks ?? 0),
    failures: cont ? Number(cont.failures ?? 0) : 0,
    stagnant: cont ? Number(cont.stagnant ?? 0) : 0,
    decision: decision ? String(decision.status) : null,
    accepted: decision?.acceptedAt !== undefined || (c.persistSatisfied === true && (!decision || decision.status === "verified" || decision.status === "partial")),
    specKind: (g as Record<string, unknown> | undefined)?.kind as string ?? null,
    resolution: resolution?.decision as string ?? null,
  }
}

/** Чат без полей цели (любого формата) + семантический вид цели. */
export function withGoalSummary(chat: AnyChat): Record<string, unknown> {
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(chat)) if (!GOAL_KEYS.includes(key)) rest[key] = value
  return { ...rest, goalSummary: goalSummary(chat) }
}
