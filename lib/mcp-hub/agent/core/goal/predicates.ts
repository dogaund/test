import type { ToolCallRecord } from "../../types"
import { isMetaRecord, delegateRecordHasAppliedEdits } from "../records"

/**
 * ARCH6 §3: чистые предикаты машины цели (классификация ответа модели и
 * прогресса хода). Без состояния, без IO.
 */

/** Голой отрицательный ответ на пробу без работы: «no», «нет», «not yet»
 *  и близкие короткие формы. ТЗ-АРХ-1 (красный тест CLASSIFY_REPLY):
 *  1) \b — ASCII-граница и НЕ срабатывает после кириллицы: голое «нет»
 *     вообще не распознавалось (A-09 не срабатывал на русских ответах);
 *  2) длина ≤ 80 одна не отличала «нет, не готово» от развёрнутого
 *     «Нет, к сожалению функция X не реализована, потому что…».
 *  Голый ответ = не более 3 слов, ВСЕ из негативного словаря, первое —
 *  само отрицание. Развёрнутые объяснения — содержательный ответ (проба). */
const NEGATIVE_WORDS = new Set(["no", "nope", "not", "yet", "done", "finished", "нет", "не", "ну", "всё", "все", "готово", "закончено"])
export function isBareNegativeReply(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (t.length > 80) return false
  const words = t.split(/[\s.,!?…;:–—-]+/).filter(Boolean)
  if (words.length === 0 || words.length > 3) return false
  if (!/^(no|nope|not|нет|не)$/i.test(words[0]!)) return false
  return words.every(word => NEGATIVE_WORDS.has(word))
}

/** Короткое подтверждение завершённости в ответ на проверку. */
export function isDoneReply(text: string): boolean {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!…)\s]+$/u, "")
  return t === "yes" || t === "да" || t === "готово" || t === "done" || t === "всё готово" || t === "все готово"
}

/**
 * Инвариант §3.10.2: realProgress = успешный не-мета вызов ИЛИ реальный
 * fileDiff (включая делегированные правки воркера). Пустой tasks__advance —
 * мета-инструмент и сам по себе НЕ даёт realProgress.
 *
 * ТЗ-АРХ-2 (P1 / B-08a): функция переименована в hasRealWork — это
 * ВНУТРИХОДОВОЙ гейт (ZERO_PROBE_ACCEPT и приёмка «yes»); межходовой прогресс
 * ContinuationFSM считается отдельным предикатом interTurnProgressRecords
 * (см. ниже).
 */
export function hasRealWork(records: readonly ToolCallRecord[]): boolean {
  return records.some(r => !r.isError && (
    !isMetaRecord(r.name, r.args)
    || (r.fileDiff ?? "").trim().length > 0
    || delegateRecordHasAppliedEdits(r)
  ))
}

/**
 * ТЗ-АРХ-2 (P1 / B-08a): МЕЖХОДОВОЙ прогресс для ContinuationFSM (stagnant /
 * progressKey) — строго уже hasRealWork: чтения без правок прогрессом НЕ
 * считаются (модель, застрявшая в persistMode и читающая новый файл на каждом
 * авто-пинке без правок и без закрытия шагов, раньше сбрасывала stagnant
 * вплоть до MAX_PERSIST_KICKS).
 *
 * Прогрессом считаются записи:
 *  - с непустым fileDiff ИЛИ делегированными применёнными правками;
 *  - успешный tasks__advance — ТОЛЬКО если в этом же ходе есть hasRealWork
 *    (пустой tasks__advance без реальной работы прогрессом НЕ считается);
 *  - в planMode (продолжение после transient-сбоя): успешные не-мета вызовы
 *    (уникальные чтения) — правки в режиме плана запрещены.
 *
 * Возвращённые записи — основа и для булева прогресса (длина > 0), и для
 * progressKey (хеш имя+аргументы+результат) в finishRun.
 */
export function interTurnProgressRecords(records: readonly ToolCallRecord[], planTurn = false): ToolCallRecord[] {
  const real = hasRealWork(records)
  return records.filter(r => {
    if (!r.isError) {
      if ((r.fileDiff ?? "").trim().length > 0 || delegateRecordHasAppliedEdits(r)) return true
      if (isTasksAdvanceRecord(r)) return real
      if (planTurn && !isMetaRecord(r.name, r.args)) return true
    }
    return false
  })
}

function isTasksAdvanceRecord(record: ToolCallRecord): boolean {
  return record.name === "tasks__advance" || toolServerOf(record.name) === "tasks" && /(?:^|__)advance$/.test(record.name)
}

function toolServerOf(name: string): string {
  return name.includes("__") ? name.slice(0, name.lastIndexOf("__")) : ""
}
