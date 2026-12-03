import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"

/**
 * ТЗ V39-01 (P0): квитанция наблюдаемого эффекта записи.
 *
 * Доказательство изменения — НЕ успешный вызов класса write и не текст
 * модели, а факт на диске: хэш файла до и после вызова. `changed` вычисляется
 * хабом по байтам, а приёмка дополнительно сверяет `afterSha` с текущим
 * содержимым диска (откат/внешнее изменение после правки делает квитанцию
 * недействительной — см. goal-decision.ts).
 */
export interface EffectReceipt {
  /** Абсолютный нормализованный путь (слэши `/`). */
  path: string
  /** sha256 содержимого до вызова; null — файла не было. */
  beforeSha: string | null
  /** sha256 содержимого после вызова; null — файла нет (удалён). */
  afterSha: string | null
  changed: boolean
  /** Снимка «до» нет (делегат): changed подтверждён диффом хаба. */
  beforeUnknown?: true
  /** "tool" — запись самим агентом; "delegate" — правка воркера, подтверждённая родителем по диску. */
  source: "tool" | "delegate"
  at: number
}

/** Потолок файла для хэширования (крупнее — квитанция не строится). */
const EFFECT_HASH_MAX_BYTES = 8 * 1024 ** 2

function normalizeFsPath(p: string): string {
  return path.resolve(p).replace(/\\/g, "/")
}

/**
 * sha256 файла: строка — содержимое; null — файла нет; undefined — состояние
 * НЕИЗВЕСТНО (ошибка чтения, каталог, слишком крупный). Неизвестность не
 * трактуется ни как «изменено», ни как «не изменено».
 */
export function hashFileSync(absPath: string): string | null | undefined {
  try {
    const st = fs.statSync(absPath)
    if (!st.isFile() || st.size > EFFECT_HASH_MAX_BYTES) return undefined
    return createHash("sha256").update(fs.readFileSync(absPath)).digest("hex")
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? null : undefined
  }
}

/** Снимок «до» для путей пишущего вызова. */
export function snapshotBefore(projectDir: string, relPaths: readonly string[]): Map<string, string | null | undefined> {
  const out = new Map<string, string | null | undefined>()
  for (const rel of relPaths.slice(0, 32)) {
    const abs = normalizeFsPath(path.resolve(projectDir, rel))
    if (!out.has(abs)) out.set(abs, hashFileSync(abs))
  }
  return out
}

/** Квитанции по снимку «до» и текущему диску. Неизвестные состояния пропускаются. */
export function receiptsAfter(before: ReadonlyMap<string, string | null | undefined>, source: EffectReceipt["source"], now = Date.now()): EffectReceipt[] {
  const out: EffectReceipt[] = []
  for (const [abs, beforeSha] of before) {
    if (beforeSha === undefined) continue
    const afterSha = hashFileSync(abs)
    if (afterSha === undefined) continue
    out.push({ path: abs, beforeSha, afterSha, changed: beforeSha !== afterSha, source, at: now })
  }
  return out
}

/**
 * Правки делегата: родитель подтверждает их сам. Воркер отчитывается списком
 * fileEdits, но `hunks`/`bytes*` в отчёте считает ХАБ (currentDiff baseline ↔
 * диск), а не модель воркера. Квитанция строится, только если файл сейчас
 * читается с диска; `changed` = статус applied И непустой дифф хаба.
 * Снимка «до» у родителя нет — beforeSha=null с пометкой beforeUnknown.
 */
export function delegateReceipts(projectDir: string, result: string, now = Date.now()): EffectReceipt[] {
  if (!result.includes('"fileEdits"')) return []
  let edits: Array<{ path?: string; status?: string; hunks?: unknown[]; bytesBaseline?: number; bytesFinal?: number }> = []
  try {
    const parsed = JSON.parse(result) as { fileEdits?: typeof edits }
    edits = Array.isArray(parsed?.fileEdits) ? parsed.fileEdits : []
  } catch { return [] }
  const out: EffectReceipt[] = []
  for (const edit of edits.slice(0, 64)) {
    if (typeof edit?.path !== "string") continue
    const abs = normalizeFsPath(path.resolve(projectDir, edit.path))
    const afterSha = hashFileSync(abs)
    if (afterSha === undefined) continue
    const hubDiff = (Array.isArray(edit.hunks) && edit.hunks.length > 0) || (typeof edit.bytesBaseline === "number" && typeof edit.bytesFinal === "number" && edit.bytesBaseline !== edit.bytesFinal)
    out.push({ path: abs, beforeSha: null, beforeUnknown: true, afterSha, changed: edit.status === "applied" && hubDiff, source: "delegate", at: now })
  }
  return out
}
