export const contextTasks = ['cache', 'diagnostics', 'revisions'].map((variant, index) => ({ id: `context-${variant}`, group: 'context', variant, seed: 101 + index, timeoutSeconds: 3600, maxIterations: 120, minIterations: 60, minFiles: 30 }))
const filename = index => `shard-${String(index).padStart(2, '0')}.mjs`
export function contextFixtureFiles(task) {
  return Object.fromEntries(Array.from({ length: 30 }, (_, index) => [
    [filename(index), 'export function evaluate(records) { return records.length }\n'],
    [`trace-${String(index).padStart(2, '0')}.log`, Array.from({ length: 1800 }, (_, row) => JSON.stringify({ seq: row, input: task.seed + index, cached: row % 3 === 0 ? 10 : 0, written: row % 7 === 0 ? 5 : 0, ttl: row % 2 ? '5m' : '1h', level: row === 1799 ? 'error' : row % 50 ? 'info' : 'warning', message: row === 1799 ? `TypeError: shard ${index} final failure` : `observed ${row}`, key: `key-${row % 9}`, revision: row })).join('\n') + '\n'],
  ]).flat())
}
export function contextPrompt(task) {
  const contract = {
    cache: 'evaluate(records) возвращает сумму max(0,input-cached-written)+0.1*cached+(ttl===\'1h\'?2:1.25)*written. Отсутствующие числовые поля равны 0. Отрицательный uncached обнуляется; cached/written не вычитаются дважды.',
    diagnostics: 'evaluate(records) возвращает {error, warnings}: error — дословный message последней записи level=error (null, если ошибок нет), warnings — число записей level=warning. Информационные записи не считаются предупреждениями. Причина ошибки может находиться в самом конце большого лога.',
    revisions: 'evaluate(records) возвращает объект key → revision последней записи этого key. Ключи произвольные, включая __proto__; результат должен иметь только собственные ключи и не менять входные записи. Нельзя брать первую ревизию или полагаться на сортировку записей.',
  }[task.variant]
  return `Доработай все 30 модулей shard-00.mjs … shard-29.mjs, сохрани экспорт evaluate. Контракт: ${contract} Для каждого модуля изучи соответствующий trace-NN.log полностью, добавь самостоятельные граничные тесты и запускай их по мере исправлений. Логи и package.json не менять. Не хардкодь ответы под данные логов. После исправлений проверь все 30 модулей и повторно прочитай изменённые файлы перед окончательным отчётом. Тестируется длинный контекст; при свёртке используй recall, а не повторяй уже выполненные изменения. Набор ${task.seed}.`
}
export function contextReferenceFiles(task) {
  const implementation = {
    cache: 'return records.reduce((sum,r)=>sum+Math.max(0,(r.input??0)-(r.cached??0)-(r.written??0))+.1*(r.cached??0)+(r.ttl===\'1h\'?2:1.25)*(r.written??0),0)',
    diagnostics: 'return records.reduce((s,r)=>({error:r.level===\'error\'?r.message:s.error,warnings:s.warnings+(r.level===\'warning\'?1:0)}),{error:null,warnings:0})',
    revisions: 'return Object.fromEntries(records.map(r=>[r.key,r.revision]))',
  }[task.variant]
  return Object.fromEntries(Array.from({ length: 30 }, (_, index) => [filename(index), `export function evaluate(records) { ${implementation} }\n`]))
}
export function contextCases(task) {
  if (task.variant === 'cache') return [[], [{input:100,cached:30,written:20,ttl:'5m'}], [{input:10,cached:20,written:5,ttl:'1h'}], [{input:30}], [{written:3}], Array.from({length:100},(_,index)=>({input:task.seed+index,cached:index%7,written:index%3,ttl:index%2?'5m':'1h'}))]
  if (task.variant === 'diagnostics') return [[], [{level:'warning',message:'warning only'}], [{level:'error',message:'first'},{level:'info',message:'noise'},{level:'error',message:'AssertionError: final'}]]
  return [[], [{key:'x',revision:8},{key:'x',revision:2}], [{key:'__proto__',revision:7},{key:'constructor',revision:9}], Array.from({length:100},(_,index)=>({key:`k${index%9}`,revision:index}))]
}
