/**
 * ТЗ(13) H8: тесты формат-контракта отчёта воркера (report-contract.ts).
 *
 * Живые кейсы взяты из сверки bench-r на сборке tz12-c1+Д1–Д9 (14.11.2026):
 * nano-omni решал r2/r4, но summary терял требуемый JSON — заголовок или проза.
 */
import { describe, it, expect } from 'vitest'
import { requiredJsonShapes, findJsonWithKeys, salvageFromHistory, enforceReportContract } from '../lib/mcp-hub/delegate/report-contract'

const R1_TASK = `Найди причину бага в коде ниже:
/*1*/ function sumRange(arr, from, to) { /* ... */ }
В свой отчёт включи JSON-объект СТРОГО вида {"assumption": "гипотеза о причине", "fix": "что и где исправить"}. Поле assumption заполни ПЕРВЫМ.`

const R2_TASK = `Разбей на шаги задачу: «перенести настройки из localStorage в БД». В свой отчёт включи JSON-объект вида {"steps": [{"n": 1, "step": "...", "done_when": "..."}]}: не меньше трёх шагов.`

const R4_TASK = `Ниже дан вывод инструмента (лог). Ответь: почему T-981 ушла в retry? В свой отчёт включи JSON-объект вида {"answer": "...", "evidence": "..."} с точной цитатой.`

describe('requiredJsonShapes', () => {
  it('извлекает требуемые ключи из примера JSON в тексте задачи', () => {
    expect(requiredJsonShapes(R1_TASK)).toEqual([['assumption', 'fix']])
    expect(requiredJsonShapes(R4_TASK)).toEqual([['answer', 'evidence']])
  })
  it('находит объект с массивом (r2) и конверт {summary, steps} не считает требуемой формой', () => {
    const shapes = requiredJsonShapes(R2_TASK)
    expect(shapes).toEqual([['steps']])
  })
  it('без примеров JSON возвращает пустой список', () => {
    expect(requiredJsonShapes('Просто задача без формы ответа')).toEqual([])
  })
})

// ARCH7 7.6b: contractSatisfied удалён (в проде не вызывался); контракт проверяет enforceReportContract ниже.
describe('findJsonWithKeys', () => {
  it('находит объект в прозе summary и в экранированном виде', () => {
    expect(findJsonWithKeys('Вот ответ: {"assumption":"off-by-one","fix":"строка 3: < вместо <="} — готово', ['assumption', 'fix'])).toContain('"assumption"')
    expect(findJsonWithKeys('{"answer":"таймаут","evidence":"ETIMEDOUT latency 30012"}', ['answer', 'evidence'])).not.toBeNull()
  })
  it('конверт отчёта не засчитывается как требуемая форма', () => {
    expect(findJsonWithKeys('{"summary":"готово","steps":[{"id":"a","status":"done"}]}', ['steps'])).toBeNull()
  })
  it('прозаический пересказ без JSON не проходит контракт', () => {
    expect(findJsonWithKeys('Task T-981 went into retry because it timed out (ETIMEDOUT)', ['answer', 'evidence'])).toBeNull()
  })
})

describe('salvageFromHistory / enforceReportContract', () => {
  it('переносит требуемый JSON из сообщения воркета в summary дословно (кейс r2)', () => {
    const history = [
      { role: 'user', content: R2_TASK },
      { role: 'assistant', content: 'План миграции:\n{"steps": [{"n": 1, "step": "спроектировать схему", "done_when": "схема утверждена"}, {"n": 2, "step": "написать миграцию", "done_when": "миграция применена"}, {"n": 3, "step": "перенести данные", "done_when": "данные совпали"}]}' },
      { role: 'assistant', content: '{"summary":"Steps to migrate user settings from localStorage to database","steps":[{"id":"task","status":"done"}]}' },
    ]
    const contract = enforceReportContract(R2_TASK, history, 'Steps to migrate user settings from localStorage to database', { summary: 'Steps to migrate user settings from localStorage to database', steps: [{ id: 'task', status: 'done' }] })
    expect(contract?.kind).toBe('carried')
    if (contract?.kind === 'carried') {
      expect(contract.summary).toContain('"steps"')
      expect(contract.summary).toContain('спроектировать схему')
      expect(contract.carriedFrom).toBe('steps')
    }
  })
  it('кейс r4: прозаический ответ дополняется JSON из истории', () => {
    const history = [
      { role: 'user', content: R4_TASK },
      { role: 'assistant', content: 'Причина — таймаут вверх по потоку.\n{"answer": "ETIMEDOUT к api.stripe.com", "evidence": "task=T-981 status=retry reason=ETIMEDOUT upstream=api.stripe.com latency_ms=30012"}' },
    ]
    const contract = enforceReportContract(R4_TASK, history, 'Task T-981 went into retry because it timed out (ETIMEDOUT) while contacting api.stripe.com.', { summary: 'Task T-981 went into retry', steps: [] })
    expect(contract?.kind).toBe('carried')
    if (contract?.kind === 'carried') expect(contract.summary).toContain('"evidence"')
  })
  it('missing: в истории нет требуемого объекта — сигнал на ре-промпт', () => {
    const history = [{ role: 'user', content: R1_TASK }, { role: 'assistant', content: 'Баг в цикле: граница включающая.' }]
    const contract = enforceReportContract(R1_TASK, history, 'Нашёл баг в цикле', { summary: 'Нашёл баг в цикле', steps: [] })
    expect(contract?.kind).toBe('missing')
    if (contract?.kind === 'missing') expect(contract.missing).toEqual([['assumption', 'fix']])
  })
  it('контракт выполнен — null (никаких правок)', () => {
    const summary = 'Готово: {"assumption":"off-by-one","fix":"строка 3"}'
    expect(enforceReportContract(R1_TASK, [{ role: 'assistant', content: 'x' }], summary, { summary, steps: [] })).toBeNull()
  })
  it('задача без формы — null (поведение обычных задач не меняется)', () => {
    expect(enforceReportContract('Прочитай файл и сообщи результат', [{ role: 'assistant', content: 'прочитал' }], 'прочитал', { summary: 'прочитал', steps: [] })).toBeNull()
  })
  it('salvage не берёт объект из user-сообщений', () => {
    expect(salvageFromHistory([{ role: 'user', content: '{"answer":"x","evidence":"y"}' }], ['answer', 'evidence'], '')).toBeNull()
  })
})

describe('толерантность к многоточиям в примерах задач', () => {
  const R2_REAL = `Разбей на шаги задачу: «перенести пользовательские настройки из localStorage в базу данных». В свой отчёт включи JSON-объект вида {"steps": [{"n": 1, "step": "...", "done_when": "..."}, ...]}: не меньше трёх шагов, нумерация n начинается с 1.`
  it('пример с многоточиями даёт форму [steps] (кейс живой сверки r2)', () => {
    expect(requiredJsonShapes(R2_REAL)).toEqual([['steps']])
  })
  it('проза-summary без JSON по такому примеру — missing, сигнал на ре-промпт', () => {
    const contract = enforceReportContract(R2_REAL, [{ role: 'assistant', content: 'Шаги: 1) получим ключи; 2) перенесём' }], 'Шаги переноса настроек', { summary: 'Шаги переноса настроек', steps: [{ id: 'task', status: 'done' }] })
    expect(contract?.kind).toBe('missing')
  })
})
