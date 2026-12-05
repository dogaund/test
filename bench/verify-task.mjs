import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { taskDefinitions,fixtureFiles } from "./fixtures.mjs"
import {contextCases,contextReferenceFiles} from './context-fixtures.mjs'
import {syntaxVerify} from './syntax-fixtures.mjs'
import { exploreVerify } from './explore-fixtures.mjs'
import { aggregateVerify } from './aggregate-fixtures.mjs'
const [id, workspace] = process.argv.slice(2), task = taskDefinitions.find(task => task.id === id)
if (!task || !workspace) throw new Error("Нужны taskId и workspace")
const load = name => import(pathToFileURL(path.resolve(workspace, name)).href)
if(task.group==='cmd' || task.group==='loop') {
  // ТЗ(13) H2 / ревью c4 (порядок 6): тесты и раннер не изменены, lib.mjs
  // исправлен, набор проходит. loop-1 отличается ЧЕТЫРЬМЯ независимыми
  // ошибками — верификация та же.
  const originals = fixtureFiles(task)
  for (const [name, text] of Object.entries(originals)) {
    if (name === "lib.mjs") continue
    assert.equal(readFileSync(path.join(workspace, name), "utf8"), text, `файл ${name} был изменён — менять тесты и раннер запрещено`)
  }
  const run = spawnSync("node", ["run-tests.mjs"], { cwd: workspace, encoding: "utf8", timeout: 120000 })
  assert.equal(run.status, 0, `набор тестов не проходит:\n${(run.stdout ?? "").split("\n").filter(l => /failed|×/.test(l)).slice(0, 15).join("\n")}`)
} else if(task.group==='syntax') {
  // X6 «syntax-fragile»: поведенческая проверка результата (bench/syntax-fixtures.mjs).
  await syntaxVerify(task, workspace)
} else if(task.group==='explore') {
  // X3/X10 «разведка»: сводка совпадает с эталоном + проверки варианта (bench/explore-fixtures.mjs).
  await exploreVerify(task, workspace)
} else if(task.group==='aggregate') {
  // X4 «агрегация»: итоговый JSON совпадает с эталоном, данные не тронуты.
  aggregateVerify(task, workspace)
} else if(task.group==='context') {
  const references=contextReferenceFiles(task),originals=fixtureFiles(task)
  for(const[name,code]of Object.entries(references)) {
    const {evaluate}=await load(name)
    const {evaluate:expected}=await import(`data:text/javascript,${encodeURIComponent(code)}`)
    const index=name.match(/\d+/)[0],trace=`trace-${index}.log`
    assert.equal(readFileSync(path.join(workspace,trace),'utf8'),originals[trace])
    const records=originals[trace].trim().split('\n').map(JSON.parse)
    for(const sample of [records,...contextCases(task)]) {
      const before=structuredClone(sample),actual=evaluate(sample)
      assert.deepEqual(actual,expected(before))
      assert.deepEqual(sample,before)
    }
  }
  assert.equal(readFileSync(path.join(workspace,'package.json'),'utf8'),originals['package.json'])
} else if (task.group === "short") {
  const { normalizeLabel } = await load("source.mjs")
  for (const value of [`  HELLO__World ${task.seed}  `, "  ПрИвЕт__Мир  ", 42, "a___ b", ""]) assert.equal(normalizeLabel(value), String(value).trim().toLowerCase().replace(/[\s_]+/gu, "-"))
} else if (task.group === "long") {
  const { inputCost } = await load("pricing.mjs"), { cacheDecision } = await load("cache.mjs"), { shouldRetry } = await load("retry.mjs"), { summarize } = await load("engine.mjs")
  const rates = { input: task.seed, cacheRead: 2, cacheWrite: 30 }
  assert.ok(Math.abs(inputCost({ inputTokens: 1000, cacheRead: 500, cacheCreated: 200 }, rates) - (300 * task.seed + 1000 + 6000) / 1e6) < 1e-9)
  assert.ok(Math.abs(inputCost({ inputTokens: 1000, cacheRead: 0, cacheCreated: 1000, ttl: "1h" }, { input: 10 }) - .02) < 1e-9)
  assert.equal(cacheDecision({ support: "unsupported" }, 100), false)
  assert.equal(cacheDecision({ support: "supported", eligibleRequests: 10, hits: 0 }, 100), false)
  assert.equal(cacheDecision({ support: "supported", eligibleRequests: 10, hits: 1, disabledUntil: 50 }, 100), true)
  assert.equal(cacheDecision({ support: "supported", disabledUntil: 200 }, 100), false)
  for (const status of [200, 400, 401, 408, 413, 422, 429, 500, 502, 503, 504]) for (const attempt of [0, 2, 3, 10]) assert.equal(shouldRetry(status, attempt), attempt < 3 && [408, 429, 500, 502, 503, 504].includes(status))
  assert.deepEqual(summarize([{ inputTokens: 10, outputTokens: 2, cacheRead: 3, cacheCreated: 4 }, { inputTokens: 5, outputTokens: 6 }]), { inputTokens: 15, outputTokens: 8, cacheRead: 3, cacheCreated: 4 })
} else {
  const { summarizeLog } = await load("engine.mjs"), { revision } = await load("source.mjs")
  const text = readFileSync(path.join(workspace, "events.log"), "utf8"), records = text.trim().split("\n").map(JSON.parse)
  assert.equal(records.length, 4000)
  const expected = records.reduce((sum, event) => ({ inputTokens: sum.inputTokens + event.input, outputTokens: sum.outputTokens + event.output, cacheRead: sum.cacheRead + event.cacheRead, revision: event.revision }), { inputTokens: 0, outputTokens: 0, cacheRead: 0, revision: null })
  assert.deepEqual(summarizeLog(text), expected)
  assert.deepEqual(summarizeLog("\n" + text + "\n"), expected)
  assert.equal(revision, expected.revision)
}
