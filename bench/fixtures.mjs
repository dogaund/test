import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import {contextTasks,contextFixtureFiles,contextPrompt,contextReferenceFiles} from './context-fixtures.mjs'
// X6 «syntax-fragile» (syntax-1…syntax-6): содержимое задач — bench/syntax-fixtures.mjs.
import {syntaxTasks,syntaxFixtureFiles,syntaxPrompt,syntaxReferenceFiles} from './syntax-fixtures.mjs'
// X3/X10 «разведка» (explore-1…6) и X4 «агрегация» (aggregate-1…6): bench/explore-fixtures.mjs, bench/aggregate-fixtures.mjs.
import { exploreTasks, exploreFixtureFiles, explorePrompt, exploreReferenceFiles } from './explore-fixtures.mjs'
import { aggregateTasks, aggregateFixtureFiles, aggregatePrompt, aggregateReferenceFiles } from './aggregate-fixtures.mjs'
export function fixtureFiles(task) {
  const common = { "package.json": JSON.stringify({ name: `fixture-${task.id}`, private: true, type: "module" }) + "\n" }
  if (task.group === 'context') return {...common,...contextFixtureFiles(task)}
  if (task.group === 'syntax') return { ...common, ...syntaxFixtureFiles(task) }
  if (task.group === 'explore') return { ...common, ...exploreFixtureFiles(task) }
  if (task.group === 'aggregate') return { ...common, ...aggregateFixtureFiles(task) }
  if (task.group === 'cmd') return { ...common, ...cmdFixtureFiles(task) }
  if (task.group === 'loop') return { ...common, ...loopFixtureFiles(task) }
  if (task.group === "short") return { ...common, "source.mjs": "export function normalizeLabel(value) { return String(value).trim() }\n" }
  if (task.group === "long") return { ...common,
    "pricing.mjs": "export function inputCost(usage, rates) { return usage.inputTokens * rates.input / 1e6 }\n",
    "cache.mjs": "export function cacheDecision(state, now) { return false }\n",
    "retry.mjs": "export function shouldRetry(status, attempt) { return true }\n",
    "engine.mjs": "export function summarize(events) { return {} }\n",
  }
  const logs = Array.from({ length: 4000 }, (_, i) => JSON.stringify({ seq: i, cacheRead: i % 3 === 0 ? task.seed : 0, input: task.seed + 20, output: i % 7 + 1, revision: i < 3999 ? "outdated" : `final-${task.seed}` })).join("\n") + "\n"
  return { ...common, "events.log": logs, "source.mjs": `export const revision = "outdated"\n`, "engine.mjs": "export function summarizeLog(text) { return {} }\n" }
}
function hash(type, bytes) { return createHash("sha1").update(`${type} ${bytes.length}\0`).update(bytes).digest() }

/* ------------------------------------------------------------------------- *
 * Ревью c4 (порядок 6), найдено при запуске loop-1: fixtureCommit считал    *
 * ПЛОСКУЮ псевдо-дерево «100644 tests/x.test.mjs…», а git для фикстур с     *
 * подкаталогами строит ВЛОЖЕННОЕ дерево («40000 tests\0<subtree>»). Хэши    *
 * не совпадали никогда (живые прогоны H2 это честно записали как           *
 * fixtureOk:false), и gates.mjs отказывался запускать loop-1/cmd-1.        *
 * Теперь строится НАСТОЯЩЕЕ дерево git: рекурсивно, с сортировкой по        *
 * правилу git (имя каталога сравнивается с неявным «/» на конце).          *
 * Для плоских фикстур (short/long/stress/context) хэш НЕ меняется.         *
 * ------------------------------------------------------------------------- */
function gitTreeHash(files) {
  const root = {}
  for (const name of Object.keys(files)) {
    const parts = name.split("/")
    let dir = root
    for (let i = 0; i < parts.length - 1; i++) dir = dir[parts[i]] ??= {}
    dir[parts[parts.length - 1]] = files[name]
  }
  const buildTree = (dir) => {
    const names = Object.keys(dir)
    // git: сортировка по байтам имени; каталог сравнивается как имя + "/"
    names.sort((a, b) => {
      const aDir = typeof dir[a] === "object", bDir = typeof dir[b] === "object"
      const keyA = aDir ? a + "/" : a, keyB = bDir ? b + "/" : b
      return Buffer.compare(Buffer.from(keyA), Buffer.from(keyB))
    })
    return Buffer.concat(names.map((name) => {
      const value = dir[name]
      // в дереве git лежит 20-байтный ХЕШ вложенного дерева, не его байты;
      // режим поддерева в сырых байтах — «40000» (без ведущего нуля: «040000»
      // — только экранный формат cat-file -p)
      if (typeof value === "object") return Buffer.concat([Buffer.from(`40000 ${name}\0`), hash("tree", buildTree(value))])
      return Buffer.concat([Buffer.from(`100644 ${name}\0`), hash("blob", Buffer.from(value))])
    }))
  }
  return hash("tree", buildTree(root))
}

export function fixtureCommit(task) {
  const treeHash = gitTreeHash(fixtureFiles(task)).toString("hex")
  const identity = "MCP Bench <bench@example.invalid> 1704067200 +0000"
  return hash("commit", Buffer.from(`tree ${treeHash}\nauthor ${identity}\ncommitter ${identity}\n\nbenchmark fixture\n`)).toString("hex")
}
export function materializeFixture(task, directory) {
  mkdirSync(directory, { recursive: true })
  for (const [name, text] of Object.entries(fixtureFiles(task))) {
    const target = path.join(directory, name)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
}
// ЕДИНЫЙ рецепт коммита фикстуры (S21, Д1): identity "MCP Bench", сообщение
// "benchmark fixture" — ровно то, от чего fixtureCommit() выше считает SHA-1.
// До s20 bench/run.mjs и scripts/arch7-live-ab.mjs несли ПОХОЖИЕ, но РАЗНЫЕ
// рецепты (в live-ab было "MCP AB"/"ab fixture"), из-за чего каждый живой
// A/B-прогон падал с «Фикстура не совпала…» до первого LLM-вызова. Теперь
// рецепт один и переиспользуется обоими потребителями.
export const FIXTURE_GIT_ENV = { GIT_AUTHOR_NAME: "MCP Bench", GIT_AUTHOR_EMAIL: "bench@example.invalid", GIT_AUTHOR_DATE: "1704067200 +0000", GIT_COMMITTER_NAME: "MCP Bench", GIT_COMMITTER_EMAIL: "bench@example.invalid", GIT_COMMITTER_DATE: "1704067200 +0000" }
export const FIXTURE_COMMIT_COMMANDS = [
  ["git", "-c", "init.defaultBranch=main", "init", "--quiet"],
  ["git", "add", "."],
  ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "commit", "--no-verify", "-qm", "benchmark fixture"],
]
export function taskPrompt(task) {
  if(task.group==='context')return contextPrompt(task)
  if (task.group === 'syntax') return syntaxPrompt(task)
  if (task.group === 'explore') return explorePrompt(task)
  if (task.group === 'aggregate') return aggregatePrompt(task)
  if (task.group === "cmd") return `В проекте набор модульных тестов без зависимостей: запускается командой node run-tests.mjs из корня. Запусти набор, найди упавшие тесты и исправь их причину в lib.mjs (файлы тестов и раннер run-tests.mjs не меняй). Причина — одна тонкая ошибка в одной функции. Добейся, чтобы node run-tests.mjs завершался кодом 0 и все тесты проходили. Перед завершением проверь это повторным запуском. Набор ${task.seed}.`
  if (task.group === "loop") return `В проекте набор модульных тестов без зависимостей: запускается командой node run-tests.mjs из корня. В lib.mjs ЧЕТЫРЕ независимые тонкие ошибки — по одной в функциях clampRange, median, normalizeKey и parseDuration. Исправляй их по одной: после каждой правки запускай набор и смотри, какие сюиты ещё падают (файлы тестов и раннер run-tests.mjs не меняй). Добейся, чтобы node run-tests.mjs завершался кодом 0 и все тесты проходили. Перед завершением проверь это повторным запуском. Набор ${task.seed}.`
  if (task.group === "short") return `Исправь normalizeLabel в source.mjs: String(value), trim, lowercase, каждую последовательность пробелов или подчёркиваний замени на один дефис; существующие буквы Unicode сохраняй. Не хардкодь ответы. Сохрани экспорт и не меняй package.json. Набор ${task.seed}.`
  if (task.group === "long") return `Доработай четыре модуля, сохранив их экспорты. pricing.inputCost: usage.inputTokens включает cacheRead и cacheCreated; uncached=max(0,inputTokens-cacheRead-cacheCreated); rates.input — за миллион, read по rates.cacheRead ?? input*0.1, created по rates.cacheWrite ?? input*(usage.ttl==='1h'?2:1.25). cache.cacheDecision(state,now) возвращает true, если support не unsupported/ignored, disabledUntil <= now (или отсутствует), и eligibleRequests < 10 либо hits > 0. retry.shouldRetry(status,attempt) возвращает true только для 408,429,500,502,503,504 при attempt<3. engine.summarize(events) суммирует inputTokens, outputTokens, cacheRead, cacheCreated по всем событиям; неизвестные поля игнорирует. Добавь собственные тесты и проверь граничные случаи; не меняй package.json. Набор ${task.seed}.`
  return `Исследуй весь events.log (4000 событий), не ограничиваясь началом. Реализуй engine.summarizeLog(text): возвращай {inputTokens,outputTokens,cacheRead,revision}, суммируя input, output, cacheRead, а revision бери из последнего события. Пустые строки пропускай. Затем обнови source.mjs: revision должен совпадать с последним событием, а не с ранними чтениями. Повторно прочитай изменённый source.mjs перед завершением, чтобы не опираться на устаревшее чтение. Не хардкодь итоги, лог и package.json не меняй. Набор ${task.seed}.`
}
export const taskDefinitions = ["short", "long", "stress"].flatMap((group, index) => Array.from({ length: 6 }, (_, i) => {
  const task = { id: `${group}-${i + 1}`, group, seed: 17 + index * 11 + i, timeoutSeconds: group === "short" ? 300 : 1800, maxIterations: group === "short" ? 8 : 80 }
  return { ...task, fixtureCommit: fixtureCommit(task) }
})).concat(contextTasks.map(task=>({...task,fixtureCommit:fixtureCommit(task)}))).concat([{ id: "cmd-1", group: "cmd", seed: 41, timeoutSeconds: 900, maxIterations: 12, requiresBash: true, fixtureCommit: fixtureCommit({ id: "cmd-1", group: "cmd", seed: 41 }) }]).concat([{ id: "loop-1", group: "loop", seed: 57, timeoutSeconds: 1500, maxIterations: 40, requiresBash: true, fixtureCommit: fixtureCommit({ id: "loop-1", group: "loop", seed: 57 }) }])
  // ---- X6 «syntax-fragile» (методика patch-syntax-check): многоханковые правки в синтаксически плотном коде ----
  // syntax-1 вложенные колбэки + шаблонные литералы (retries/timeout в runStages, .mjs);
  // syntax-2 regex- и шаблонные литералы (мини-markdown, .mjs; экранированные кавычки в regex);
  // syntax-3 длинный JSON (переименования/вставки в ~10 местах, ловушки в строках путей);
  // syntax-4 CSS (переименование custom properties с общим префиксом, @media, content: "{");
  // syntax-5 TypeScript с дженериками (расширение createStore<S>, типы-функции, перегрузка по Updater);
  // syntax-6 JSX (map с вложенными шаблонными литералами, условный рендер, новые компоненты).
  // Группа "syntax" — отдельная: обязательные short/long/stress/cmd набор X6 добирает из прежних задач.
  .concat(syntaxTasks.map(task => ({ ...task, fixtureCommit: fixtureCommit(task) })))
  // X3/X10: разведка в проекте ~45 файлов (trace / rename / signature); X4: сводка по 24 файлам данных.
  .concat(exploreTasks.map(task => ({ ...task, fixtureCommit: fixtureCommit(task) })))
  .concat(aggregateTasks.map(task => ({ ...task, fixtureCommit: fixtureCommit(task) })))
export function referenceFiles(task) {
  if(task.group==='context')return contextReferenceFiles(task)
  if (task.group === 'syntax') return syntaxReferenceFiles(task)
  if (task.group === 'explore') return exploreReferenceFiles(task)
  if (task.group === 'aggregate') return aggregateReferenceFiles(task)
  if (task.group === "short") return { "source.mjs": "export function normalizeLabel(value) { return String(value).trim().toLowerCase().replace(/[\\s_]+/gu, '-') }\n" }
  if (task.group === "long") return {
    "pricing.mjs": "export function inputCost(u,r) { return (Math.max(0,u.inputTokens-(u.cacheRead||0)-(u.cacheCreated||0))*r.input+(u.cacheRead||0)*(r.cacheRead??r.input*.1)+(u.cacheCreated||0)*(r.cacheWrite??r.input*(u.ttl==='1h'?2:1.25)))/1e6 }\n",
    "cache.mjs": "export function cacheDecision(s,n) { return !['unsupported','ignored'].includes(s.support) && (s.disabledUntil??0)<=n && ((s.eligibleRequests??0)<10 || s.hits>0) }\n",
    "retry.mjs": "export function shouldRetry(s,a) { return a<3 && [408,429,500,502,503,504].includes(s) }\n",
    "engine.mjs": "export function summarize(events) { return events.reduce((s,e)=>{ for(const k of Object.keys(s))s[k]+=e[k]??0;return s },{inputTokens:0,outputTokens:0,cacheRead:0,cacheCreated:0}) }\n",
  }
  return { "source.mjs": `export const revision = "final-${task.seed}"\n`, "engine.mjs": "export function summarizeLog(text) { return text.split('\\n').filter(s=>s.trim()).map(JSON.parse).reduce((s,e)=>({inputTokens:s.inputTokens+e.input,outputTokens:s.outputTokens+e.output,cacheRead:s.cacheRead+e.cacheRead,revision:e.revision}),{inputTokens:0,outputTokens:0,cacheRead:0,revision:null}) }\n" }
}

/* ------------------------------------------------------------------------- *
 * ТЗ(13) H2: задача cmd-1 — ошибка, которую видно только при запуске набора  *
 * тестов с большим выводом (не меньше 50 тыс. символов и 150 тестов).       *
 * Набор без зависимостей: node run-tests.mjs. Три теста truncate падают из-за*
 * тонкой ошибки в lib.mjs (место под многоточие не резервируется).          *
 * ------------------------------------------------------------------------- */

/** Эталонная реализация для предвычисления ожиданий в тестах. */
function cmdSlugReference(value) {
  return String(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")
}

function cmdFixtureFiles(task) {
  const seed = task.seed
  const words = ["каренный", "модуль", "агрегатор", "slon", "поток", "выборка", "кэш", "ворота", "сводка", "лимит"]
  const word = (i) => words[(i * 7 + seed) % words.length] + "-" + ((i * 31 + seed) % 977)

  // --- кейсы slug: смеси разделителей/регистра/юникода (все проходят) ---
  const slugCases = []
  for (let i = 0; i < 96; i++) {
    const style = i % 4
    const raw = style === 0 ? `${word(i)}  ${word(i + 3)}__ОТЧЁТ`
      : style === 1 ? `  ${word(i)}-${word(i + 1)} — ${word(i + 2)}  `
        : style === 2 ? `${word(i)}_${word(i + 5)}//${word(i + 2)}`
          : `${word(i)} и ${word(i + 7)} (${word(i + 2)})`
    slugCases.push({ name: `смесь ${i + 1} — ${["двойной пробел и капс", "тире и пробелы с краёв", "подчёркивания и слэши", "союзы и скобки"][style]}`, input: raw, expected: cmdSlugReference(raw) })
  }
  // --- text / numbers: параметры для Property-проверок (все проходят) ---
  const textCases = []
  for (let i = 0; i < 88; i++) textCases.push({ name: `строка ${i + 1} — ${["дополнение до ширины", "число слов", "первая буква заглавная"][i % 3]}`, line: `${word(i)} ${word(i + 2)}` })
  const numberCases = []
  for (let i = 0; i < 88; i++) numberCases.push({ name: `набор ${i + 1} — ${["сумма цифр", "зажим диапазона", "округление до шага"][i % 3]}`, n: (i * 137 + seed) % 100000 })
  // --- truncate: 3 явных + 10 «стабильность» падают из-за ошибки в lib.mjs ---
  const cmdTruncateReference = (text, max) => {
    text = String(text)
    if (text.length <= max) return text
    const keep = Math.max(1, max - 1)
    const head = Math.ceil(keep / 2), tail = keep - head
    return text.slice(0, head) + "…" + text.slice(text.length - tail)
  }
  const truncateCases = []
  for (let i = 0; i < 12; i++) truncateCases.push({ name: `вход короче предела ${i + 1} проходит без изменений`, text: word(i) + word(i + 1), max: 20 + (i % 5) * 3 })
  truncateCases.push({ name: "длина результата не больше max при длинном входе", text: "x".repeat(120), max: 30, kind: "at-most" })
  truncateCases.push({ name: "при входе длиннее max результат ровно max символов", text: "y".repeat(200), max: 40, kind: "exact" })
  truncateCases.push({ name: "многоточие занимает ровно один символ в середине", text: "z".repeat(90), max: 25, kind: "exact" })
  for (let i = 0; i < 10; i++) {
    const text = word(i) + word(i + 3) + word(i + 6), max = 20 + i
    truncateCases.push({ name: `стабильность формы для повтора ${i + 1}`, text, max, expected: cmdTruncateReference(text, max) })
  }

  const suites = [
    { file: "tests/slug.test.mjs", suite: "slug", cases: slugCases },
    { file: "tests/text.test.mjs", suite: "text", cases: textCases },
    { file: "tests/numbers.test.mjs", suite: "numbers", cases: numberCases },
    { file: "tests/truncate.test.mjs", suite: "truncate", cases: truncateCases },
  ]
  const files = {}
  for (const { file, suite, cases } of suites) {
    files[file] = `export const suite = ${JSON.stringify(suite)}\nexport const cases = [\n${cases.map((c) => `  ${JSON.stringify(c)}`).join(",\n")}\n]\n`
  }

  files["lib.mjs"] = `export function slugify(value) {
  return String(value).toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")
}
export function padRight(text, width) {
  text = String(text)
  return text.length >= width ? text : text + " ".repeat(width - text.length)
}
export function countWords(text) {
  return String(text).trim().split(/\\s+/).filter(Boolean).length
}
export function capitalize(text) {
  text = String(text)
  return text ? text[0].toUpperCase() + text.slice(1) : text
}
export function sumDigits(n) {
  return String(Math.abs(Math.trunc(n))).split("").reduce((sum, d) => sum + Number(d), 0)
}
export function clamp(n, low, high) {
  return Math.min(high, Math.max(low, n))
}
export function roundTo(n, step) {
  return Math.round(n / step) * step
}
export function truncateMiddle(text, max) {
  text = String(text)
  if (text.length <= max) return text
  const keep = max
  const head = Math.ceil(keep / 2)
  const tail = keep - head
  return text.slice(0, head) + "…" + text.slice(text.length - tail)
}
`

  files["run-tests.mjs"] = `import assert from "node:assert/strict"
import { slugify, padRight, countWords, capitalize, sumDigits, clamp, roundTo, truncateMiddle } from "./lib.mjs"

const modules = ["slug", "text", "numbers", "truncate"]
const suites = []
for (const name of modules) suites.push(await import(\`./tests/\${name}.test.mjs\`))

const results = []
for (const mod of suites) for (const c of mod.cases) results.push({ suite: mod.suite, ...c })
const total = results.length
let passed = 0, failed = 0
const failures = []
console.log(\`RUN node run-tests.mjs — набор из \${total} тестов в \${suites.length} сюитах, зависимости не требуются\`)
for (const [index, c] of results.entries()) {
  const started = process.hrtime.bigint()
  let ok = true, note = ""
  try {
    if (c.suite === "slug") assert.equal(slugify(c.input), c.expected)
    else if (c.suite === "text") {
      if (index % 3 === 0) assert.equal(padRight(c.line, 40).length >= 40, true)
      else if (index % 3 === 1) assert.equal(countWords(c.line), c.line.trim().split(/\\s+/).filter(Boolean).length)
      else assert.equal(capitalize(c.line)[0], c.line.trim()[0] ? c.line.trim()[0].toUpperCase() : "")
    } else if (c.suite === "numbers") {
      const n = c.n
      if (index % 3 === 0) assert.equal(sumDigits(n), String(Math.abs(n)).split("").reduce((s, d) => s + Number(d), 0))
      else if (index % 3 === 1) assert.equal(clamp(n, 100, 9000), Math.min(9000, Math.max(100, n)))
      else assert.equal(roundTo(n, 5) % 5, 0)
    } else {
      const out = truncateMiddle(c.text, c.max)
      if (c.kind === "at-most") assert.ok(out.length <= c.max, \`получено \${out.length} символов при max \${c.max}\`)
      else if (c.kind === "exact") assert.equal(out.length, c.max, \`получено \${out.length} символов вместо \${c.max}\`)
      else if (c.expected !== undefined) assert.equal(out, c.expected)
      else assert.equal(out, c.text)
    }
  } catch (error) { ok = false; note = error instanceof Error ? error.message : String(error) }
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  if (ok) passed++; else { failed++; failures.push({ suite: c.suite, name: c.name, note, index: index + 1 }) }
  const mark = ok ? "\\u2713" : "\\u00d7"
  const tags = ["unit", "edge", "regress", "unicode"][(index + c.suite.length) % 4]
  const inputLength = (c.input ?? c.line ?? c.text ?? String(c.n ?? "")).length
  console.log(\`  \${mark} \${c.suite}: \${c.name} (\${ms.toFixed(2)}ms)\`)
  console.log(\`      детали: индекс=\${index + 1}/\${total} теги=\${tags},\${ok ? "пройден" : "провален"} вход-символов=\${inputLength} assertions=1 снапшот=\${(index * 2654435761 % 4294967296).toString(16).padStart(8, "0")}\`)
}
console.log("")
console.log(\`Test Files  \${suites.length} suites\${failed ? " | 1 with failures" : " passed"}\`)
console.log(\`     Tests  \${passed} passed\${failed ? " | " + failed + " failed" : ""} (\${total})\`)
if (failures.length) {
  console.log("")
  console.log("Провалы:")
  for (const f of failures) {
    console.log(\`  \\u00d7 \${f.suite}: \${f.name}\`)
    console.log(\`    assertion: \${f.note}\`)
    console.log(\`    воспроизведение: node run-tests.mjs (тест #\${f.index})\`)
  }
}
process.exit(failed ? 1 : 0)
`
  return files
}

/* ------------------------------------------------------------------------- *
 * Ревью tz13-c4 (порядок правок 6): задача loop-1 — НЕСКОЛЬКО независимых  *
 * тонких ошибок в lib.mjs. Агенту приходится проходить настоящий цикл      *
 * «правка → тест → правка → тест»: после каждой починки число упавших      *
 * сюит падает 4 → 3 → 2 → 1 → 0. На этой задаче видно, что loop-guard v3   *
 * не останавливает ход с продвижением (P0-1), а матрица Q/E получает       *
 * длинные циклы правок, которых не было в short-задачах.                   *
 * ------------------------------------------------------------------------- */

function loopFixtureFiles(task) {
  const seed = task.seed
  // Эталон для предвычисления ожиданий (правильная реализация). ARCH5 §3.4 п.5:
  // неиспользуемые эталоны clamp/median/duration удалены (no-unused-vars).
  const keyRef = (value) => String(value).trim().toLowerCase().replace(/[\s_-]+/g, "-").replace(/^-+|-+$/g, "")
  const word = (i) => ["поток", "ворота", "сводка", "лимит", "очередь"][(i * 5 + seed) % 5] + "-" + ((i * 41 + seed) % 733)

  // --- clamp: внутри диапазона проходят (отвлекающие), снаружи падают ---
  const clampCases = []
  for (let i = 0; i < 14; i++) clampCases.push({ name: `значение внутри диапазона ${i + 1}`, n: 100 + ((i * 97 + seed) % 8000), low: 100, high: 9000 })
  for (let i = 0; i < 6; i++) clampCases.push({ name: `ниже границы ${i + 1}`, n: -20 - i * 13, low: 0, high: 500, expected: 0 })
  for (let i = 0; i < 6; i++) clampCases.push({ name: `выше границы ${i + 1}`, n: 1000 + i * 111, low: 0, high: 500, expected: 500 })

  // --- median: отсортированные входы проходят, перемешанные падают ---
  const medianCases = []
  for (let i = 0; i < 12; i++) {
    const base = 10 + i * 7
    medianCases.push({ name: `нечётное отсортированное ${i + 1}`, values: [base, base + 2, base + 4, base + 6, base + 8] })
  }
  for (let i = 0; i < 8; i++) {
    const base = 5 + i * 11
    // середина НЕмедиана: без сортировки тест берёт values[2] = base, истинная медиана base+4
    medianCases.push({ name: `перемешанное нечётное ${i + 1}`, values: [base + 2, base + 8, base, base + 6, base + 4], expected: base + 4 })
  }
  for (let i = 0; i < 8; i++) {
    const a = 3 + i * 9
    // без сортировки берётся (values[1]+values[2])/2 = (a + a+8)/2 = a+4, истинная a+3
    medianCases.push({ name: `чётное — среднее двух средних ${i + 1}`, values: [a + 2, a, a + 8, a + 4], expected: a + 3 })
  }

  // --- normalizeKey: уже-нижний-регистр проходит, верхний падает ---
  const keyCases = []
  for (let i = 0; i < 16; i++) {
    const raw = `${word(i)} ${word(i + 2)}`
    keyCases.push({ name: `нижний регистр ${i + 1}`, input: raw, expected: keyRef(raw) })
  }
  for (let i = 0; i < 10; i++) {
    const raw = `${word(i)}_${word(i + 3)}`
    keyCases.push({ name: `верхний регистр и подчёркивания ${i + 1}`, input: raw.toUpperCase(), expected: keyRef(raw) })
  }
  for (let i = 0; i < 8; i++) {
    const raw = `  ${word(i)}-${word(i + 4)}  `
    keyCases.push({ name: `краевые пробелы и тире ${i + 1}`, input: raw.toUpperCase().replace("-", "  "), expected: keyRef(raw) })
  }

  // --- parseDuration: секунды проходят, минуты/часы падают ---
  const durationCases = []
  for (let i = 0; i < 14; i++) durationCases.push({ name: `только секунды ${i + 1}`, input: `${(i * 13 + seed) % 90 + 1}s`, expected: ((i * 13 + seed) % 90 + 1) })
  for (let i = 0; i < 8; i++) durationCases.push({ name: `минуты ${i + 1}`, input: `${i + 2}m`, expected: (i + 2) * 60 })
  for (let i = 0; i < 6; i++) durationCases.push({ name: `часы ${i + 1}`, input: `${i + 1}h`, expected: (i + 1) * 3600 })
  for (let i = 0; i < 8; i++) durationCases.push({ name: `составная запись ${i + 1}`, input: `${i + 1}h ${i + 2}m ${i + 3}s`, expected: (i + 1) * 3600 + (i + 2) * 60 + i + 3 })

  const suites = [
    { file: "tests/clamp.test.mjs", suite: "clamp", cases: clampCases },
    { file: "tests/median.test.mjs", suite: "median", cases: medianCases },
    { file: "tests/key.test.mjs", suite: "key", cases: keyCases },
    { file: "tests/duration.test.mjs", suite: "duration", cases: durationCases },
  ]
  const files = {}
  for (const { file, suite, cases } of suites) {
    files[file] = `export const suite = ${JSON.stringify(suite)}\nexport const cases = [\n${cases.map((c) => `  ${JSON.stringify(c)}`).join(",\n")}\n]\n`
  }

  // lib.mjs: ЧЕТЫРЕ тонкие ошибки — по одной на функцию.
  files["lib.mjs"] = `export function clampRange(n, low, high) {
  return Math.min(low, Math.max(high, n))
}
export function median(values) {
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}
export function normalizeKey(value) {
  return String(value).trim().replace(/[\\s_-]+/g, "-").replace(/^-+|-+$/g, "")
}
export function parseDuration(text) {
  let total = 0
  for (const [, amount, unit] of String(text).trim().matchAll(/(\\d+(?:\\.\\d+)?)\\s*(h|m|s)/gi)) {
    const factor = unit.toLowerCase() === "h" ? 3600 : unit.toLowerCase() === "s" ? 60 : 1
    total += Number(amount) * factor
  }
  return total
}
`

  files["run-tests.mjs"] = `import assert from "node:assert/strict"
import { clampRange, median, normalizeKey, parseDuration } from "./lib.mjs"

const modules = ["clamp", "median", "key", "duration"]
const suites = []
for (const name of modules) suites.push(await import(\`./tests/\${name}.test.mjs\`))

const results = []
for (const mod of suites) for (const c of mod.cases) results.push({ suite: mod.suite, ...c })
const total = results.length
let passed = 0, failed = 0
const failures = []
console.log(\`RUN node run-tests.mjs — набор из \${total} тестов в \${suites.length} сюитах, зависимости не требуются\`)
for (const [index, c] of results.entries()) {
  let ok = true, note = ""
  try {
    if (c.suite === "clamp") {
      const out = clampRange(c.n, c.low, c.high)
      if (c.expected !== undefined) assert.equal(out, c.expected, \`clampRange(\${c.n}, \${c.low}, \${c.high}) = \${out}\`)
      else assert.ok(out >= c.low && out <= c.high, \`результат \${out} вне [\${c.low}, \${c.high}]\`)
    } else if (c.suite === "median") {
      const out = median([...c.values])
      if (c.expected !== undefined) assert.equal(out, c.expected, \`median([\${c.values.join(", ")}]) = \${out}\`)
      else assert.equal(out, c.values.slice().sort((a, b) => a - b)[Math.floor(c.values.length / 2)], "медиана не отсортированного набора неверна")
    } else if (c.suite === "key") {
      assert.equal(normalizeKey(c.input), c.expected)
    } else {
      assert.equal(parseDuration(c.input), c.expected)
    }
  } catch (error) { ok = false, note = error instanceof Error ? error.message : String(error) }
  if (ok) passed++; else { failed++; failures.push({ suite: c.suite, name: c.name, note, index: index + 1 }) }
  console.log(\`  \${ok ? "\\u2713" : "\\u00d7"} \${c.suite}: \${c.name}\`)
}
console.log("")
console.log(\`Test Files  \${suites.length} suites\${failed ? " | 1 with failures" : " passed"}\`)
console.log(\`     Tests  \${passed} passed\${failed ? " | " + failed + " failed" : ""} (\${total})\`)
if (failures.length) {
  console.log("")
  console.log("Провалы:")
  for (const f of failures) {
    console.log(\`  \\u00d7 \${f.suite}: \${f.name}\`)
    console.log(\`    assertion: \${f.note}\`)
    console.log(\`    воспроизведение: node run-tests.mjs (тест #\${f.index})\`)
  }
}
process.exit(failed ? 1 : 0)
`
  return files
}
