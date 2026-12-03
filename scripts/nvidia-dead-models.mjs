/**
 * Сверка конфигурированных моделей nvidia с живым каталогом /v1/models.
 * Ключ читается из llm-providers.json и НИКУДА не печатается.
 * Выход: список мёртвых (410/отсутствующих) моделей для отключения.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const cfg = JSON.parse(readFileSync('llm-providers.json', 'utf8'))
const nv = cfg.providers.find(p => p.id === 'nvidia')
const key = nv.keys[0].apiKey
if (!key) throw new Error('нет ключа nvidia')

const res = await fetch('https://integrate.api.nvidia.com/v1/models', {
  headers: { authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(20000),
})
if (!res.ok) throw new Error(`каталог недоступен: HTTP ${res.status}`)
const live = new Set((await res.json()).data.map(m => m.id))
console.log('живых моделей в каталоге:', live.size)

const dead = []
const alive = []
for (const m of nv.models) {
  if (m.enabled === false) continue
  if (live.has(m.id)) alive.push(m.id)
  else dead.push(m.id)
}
console.log('конфигурировано включённых:', alive.length + dead.length)
console.log('живых среди них:', alive.length)
console.log('МЁРТВЫХ (нет в каталоге):', dead.length)
for (const d of dead) console.log('  ✗', d)

// Отчёт для следующих шагов
writeFileSync('reports/nvidia-dead-models.json', JSON.stringify({ checkedAt: new Date().toISOString(), liveCatalog: live.size, dead, alive }, null, 2))
console.log('отчёт: reports/nvidia-dead-models.json')
