/**
 * ТЗ(13) H8, починка отчёта воркера (условие начала роутинга).
 *
 * Живой провал сверки bench-r: воркер РЕШАЕТ задачу (объект с требуемыми ключами
 * есть в его выводе), но финальный отчёт теряет его — summary содержит заголовок
 * («Steps to migrate…») или прозаический пересказ вместо требуемого JSON. Гейты
 * и оркестратор ждут объект с ключами из текста задачи.
 *
 * Механика: из текста задачи извлекаются требуемые формы JSON (примеры вида
 * {"assumption": "…", "fix": "…"}). Если summary отчёта не содержит объект с
 * такими ключами — он ДОСЛОВНО переносится из сообщения воркера, где он уже
 * был. Без LLM, без придумывания: переносится только реально существующий текст.
 */

/** Один сбалансированный {...}: парсящийся — с объектом, нет — только границы (примеры с многоточиями). */
function scanJsonObjects(text: string): Array<{ start: number; end: number; raw: string; obj?: Record<string, unknown> }> {
  const found: Array<{ start: number; end: number; raw: string; obj?: Record<string, unknown> }> = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue
    let depth = 0, inStr = false, esc = false
    for (let j = i; j < text.length; j++) {
      const ch = text[j]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          const raw = text.slice(i, j + 1)
          try {
            const obj = JSON.parse(raw)
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) found.push({ start: i, end: j + 1, raw, obj })
          } catch {
            // невалидный JSON (многоточия в примере) — всё же кандидат на требуемую форму
            found.push({ start: i, end: j + 1, raw })
          }
          break
        }
      }
    }
  }
  return found
}

/** Конверт нашего собственного отчёта — не «требуемая форма» из задачи. */
function isReportEnvelope(obj: Record<string, unknown>): boolean {
  if (!('summary' in obj) || !Array.isArray(obj.steps)) return false
  return obj.steps.every(st => st && typeof st === 'object' && ('status' in st || 'id' in st))
}

/**
 * Ключи верхнего уровня из сырого среза {...}, даже если это НЕ валидный JSON:
 * примеры в текстах задач содержат многоточия («{"steps": [{...}, ...]}»).
 * Берём строки глубины 1, за которыми следует ':'.
 */
function lenientTopLevelKeys(raw: string): string[] {
  const keys: string[] = []
  let depth = 0, inStr = false, esc = false, buf = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (inStr) {
      if (esc) { buf += ch; esc = false }
      else if (ch === '\\') { buf += ch; esc = true }
      else if (ch === '"') {
        inStr = false
        let j = i + 1
        while (j < raw.length && /\s/.test(raw[j])) j++
        if (raw[j] === ':' && depth === 1) keys.push(buf)
      } else buf += ch
      continue
    }
    if (ch === '"') { inStr = true; buf = ''; continue }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
  }
  return keys
}

/**
 * Требуемые формы JSON из текста задачи: список наборов ключей.
 * Примеры {...} со строковыми ключами; конверт {summary, steps} и пустые
 * объекты пропускаются; невалидный JSON с многоточиями tolerated —
 * ключи извлекаются лениво.
 */
export function requiredJsonShapes(taskText: string): string[][] {
  const shapes: string[][] = []
  const objects = scanJsonObjects(String(taskText ?? ''))
  objects.forEach(({ start, end, raw, obj }, index) => {
    const parsed = obj !== undefined
    const keys = parsed ? Object.keys(obj).filter(key => typeof key === 'string') : lenientTopLevelKeys(raw)
    if (parsed && isReportEnvelope(obj as Record<string, unknown>)) return
    // вложенный объект примера (элемент массива) — не отдельная требуемая форма
    if (objects.some((other, otherIndex) => otherIndex !== index && other.start < start && other.end > end)) return
    if (!keys.length) return
    if (!shapes.some(shape => shape.length === keys.length && shape.every(k => keys.includes(k)))) shapes.push(keys)
  })
  return shapes
}

/** Есть ли в тексте ВАЛИДНЫЙ JSON-объект со ВСЕМИ ключами набора (сырой срез вернём). */
export function findJsonWithKeys(text: string, keys: string[]): string | null {
  for (const { raw, obj } of scanJsonObjects(String(text ?? ''))) {
    if (!obj) continue
    if (isReportEnvelope(obj)) continue
    if (keys.every(key => key in obj)) return raw
  }
  return null
}

/**
 * Дословный перенос: первый объект с требуемыми ключами из истории сообщений
 * воркера (роль assistant, включая финальный отчёт), отсутствующий в отчёте.
 */
export function salvageFromHistory(messages: Array<{ role: string; content: string }>, keys: string[], alreadyPresent: string): string | null {
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const hit = findJsonWithKeys(message.content, keys)
    if (hit && !alreadyPresent.includes(hit)) return hit
  }
  return null
}

/** Результат проверки формат-контракта задачи для финального отчёта воркера. */
export type ReportContract =
  | { kind: 'carried'; summary: string; carriedFrom: string }
  | { kind: 'missing'; missing: string[][] }

/**
 * Итоговая проверка отчёта: требуемые задачей формы JSON либо уже представлены
 * в отчёте (null — контракта нет или выполнен), либо восполняются дословным
 * переносом из истории воркера (carried), либо отсутствуют вовсе (missing).
 */
export function enforceReportContract(taskText: string, assistantMessages: Array<{ role: string; content: string }>, summary: string, report: Record<string, unknown>): ReportContract | null {
  const shapes = requiredJsonShapes(taskText)
  if (!shapes.length) return null
  const reportText = `${summary}\n${JSON.stringify(report)}`
  const missing = shapes.filter(keys => findJsonWithKeys(reportText, keys) === null)
  if (!missing.length) return null
  let result = summary
  let carriedFrom = ''
  for (const keys of missing) {
    const salvaged = salvageFromHistory(assistantMessages, keys, reportText)
    if (salvaged) {
      result = `${result}\n${salvaged}`
      carriedFrom += (carriedFrom ? ',' : '') + keys.join(',')
    }
  }
  if (!carriedFrom) return { kind: 'missing', missing }
  return { kind: 'carried', summary: result, carriedFrom }
}
