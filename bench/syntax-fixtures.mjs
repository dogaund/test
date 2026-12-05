/* ------------------------------------------------------------------------- *
 * X6 «syntax-fragile»: задачи с многоханковыми правками в синтаксически     *
 * плотном коде (вложенные колбэки, regex- и шаблонные литералы, JSON, CSS,  *
 * дженерики TS, JSX). Цель — чтобы слабая модель в руке A (без проверки     *
 * синтаксиса до записи) РЕАЛЬНО писала сломанные файлы, и патч-гейт         *
 * (lib/mcp-hub/patch-syntax-gate.ts) в руке B срабатывал.                   *
 *                                                                           *
 * Тексты фикстур и эталонов лежат в bench/syntax-fixtures/<id>/{start,ref}/ *
 * с суффиксом .src: линтер, tsc и vitest их не видят.                       *
 * ------------------------------------------------------------------------- */
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import postcss from "postcss"

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "syntax-fixtures")
const readSet = (id, kind) => {
  const folder = path.join(dir, id, kind)
  try {
    return Object.fromEntries(readdirSync(folder).map((name) => [name.replace(/\.src$/, ""), readFileSync(path.join(folder, name), "utf8")]))
  } catch { return {} }
}

export const syntaxTasks = [
  { id: "syntax-1" }, // pipeline.mjs
  { id: "syntax-2" }, // markdown.mjs
  { id: "syntax-3" }, // config.json
  { id: "syntax-4" }, // styles.css
  { id: "syntax-5" }, // store.ts
  { id: "syntax-6" }, // view.jsx
].map(({ id }, index) => ({ id, group: "syntax", seed: 71 + index, timeoutSeconds: 900, maxIterations: 30 }))

export const syntaxFixtureFiles = (task) => readSet(task.id, "start")

/* syntax-3: ожидаемый config.json вычисляется преобразованием исходного. */
export function syntaxConfigExpected(base) {
  const cfg = structuredClone(base)
  cfg.defaults.logLevel = "warn"
  cfg.defaults.metrics = { enabled: true, port: 9100 }
  cfg.services = cfg.services.map((service) => {
    const { timeout, ...rest } = service
    const next = { ...rest, timeoutMs: timeout * 1000 }
    if (next.name === "billing") next.name = "payments"
    next.dependsOn = next.dependsOn.map((name) => (name === "billing" ? "payments" : name))
    if (next.tags.includes("public")) next.retry = { attempts: 3, backoffMs: 200 }
    return next
  })
  cfg.routes = cfg.routes.map((route) => (route.service === "billing" ? { ...route, service: "payments" } : route))
  cfg.routes.push({ path: "/api/refunds/*", service: "payments" }, { path: "/status", service: "gateway" })
  return cfg
}

export function syntaxReferenceFiles(task) {
  if (task.id === "syntax-3") return { "config.json": JSON.stringify(syntaxConfigExpected(JSON.parse(syntaxFixtureFiles(task)["config.json"])), null, 2) + "\n" }
  return readSet(task.id, "ref")
}

const PROMPTS = {
  "syntax-1": `В pipeline.mjs функция runStages запускает стадии с колбэками. Доработай её, сохранив сигнатуру и существующие тексты логов (stage X ok: …, stage X failed: …, stage X threw: …). 1) Поддержи stage.retries (по умолчанию 0): если попытка завершилась ошибкой (через колбэк или исключением) и использовано меньше retries повторов, добавь в log строку \`stage \${name} retry \${n}/\${retries}: \${message}\` (n начинается с 1) и снова вызови stage.run с тем же входным значением; только когда повторы исчерпаны, пиши прежнее «failed» (ошибка из колбэка) или «threw» (исключение) и вызывай done(error, null, log). 2) Поддержи stage.timeoutMs (необязательно): если стадия не вызвала колбэк за timeoutMs, считай это ошибкой new Error(\`stage \${name} timed out after \${timeoutMs}ms\`) — она проходит через ту же логику повторов и логов «failed»; поздние и повторные вызовы колбэка уже завершённой попытки игнорируй, таймер очищай. 3) done вызывается ровно один раз. Не меняй package.json.`,
  "syntax-2": `В markdown.mjs доработай мини-рендерер, сохранив экспорты escapeHtml, renderInline, renderBlock. 1) escapeHtml дополнительно заменяет ' на &#39;. 2) renderInline: ~~текст~~ → <del>текст</del>. 3) Ссылка с необязательным заголовком: [t](url "Заголовок") → <a href="url" title="Заголовок">t</a> (без заголовка — как раньше, <a href="url">t</a>); помни, что к этому моменту кавычки уже экранированы в &quot;. 4) Содержимое код-спанов в обратных кавычках не обрабатывается другими правилами: \`a*b*c\` → <code>a*b*c</code> (HTML внутри по-прежнему экранирован). 5) renderBlock: заголовок получает атрибут id — slug от исходного текста заголовка (trim, нижний регистр, каждая последовательность символов, не являющихся буквами или цифрами Unicode, → один дефис, дефисы по краям убрать): "## Hello, World!" → <h2 id="hello-world">Hello, World!</h2>. 6) Элемент нумерованного списка "3. текст" (также "3) текст") → <li value="3">текст</li>; маркированный "- текст" остаётся <li>текст</li>. Не меняй package.json.`,
  "syntax-3": `В config.json внеси правки (файл должен остаться валидным JSON, всё остальное не менять). 1) Во ВСЕХ сервисах ключ timeout переименуй в timeoutMs и умножь значение на 1000. 2) Сервис billing переименуй в payments везде, где это ИМЯ СЕРВИСА: его поле name, элементы dependsOn других сервисов и поле service в routes (пути вроде "/api/billing/*" не трогай). 3) В каждый сервис, у которого в tags есть "public", добавь поле "retry": { "attempts": 3, "backoffMs": 200 }. 4) В defaults: logLevel → "warn" и новое поле "metrics": { "enabled": true, "port": 9100 }. 5) В конец routes добавь два элемента: { "path": "/api/refunds/*", "service": "payments" } и { "path": "/status", "service": "gateway" }. Не меняй package.json.`,
  "syntax-4": `В styles.css внеси правки (CSS должен остаться синтаксически корректным, остальные правила не менять). 1) Переименуй пользовательские свойства --color-primary → --brand и --color-primary-dark → --brand-dark везде: в объявлениях в :root и во всех var(...), включая запасные значения (var(--color-primary, #3366ff)); учти, что --color-primary является префиксом --color-primary-dark. --color-surface и --space-unit не трогай. 2) Сразу после правила .btn:hover добавь правило .btn:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }. 3) В самый конец файла добавь @media (prefers-color-scheme: dark) { :root { --color-surface: #121212; --brand: #6e8fff; } }. Строки content ("{", "}", " \\2197") оставь как есть. Не меняй package.json.`,
  "syntax-5": `В store.ts (TypeScript, без enum и namespace) расширь createStore и интерфейс Store, сохранив экспорты Listener, Unsubscribe, Store, createStore. 1) set принимает патч или функцию-обновлятель (state) => Partial<S> (экспортируй тип Updater<S>); если ни одно значение патча не отличается от текущего (Object.is по ключам патча), состояние и слушатели не затрагиваются. 2) reset(): вернуть исходное состояние (то, с которым создан стор) и уведомить слушателей (если оно отличается от текущего). 3) batch(run): внутри run вызовы set меняют состояние, но слушатели уведомляются один раз после выхода из самого внешнего batch — со значением (итоговое состояние, состояние до batch); вложенные batch допустимы; если ни один set внутри batch ничего не изменил, уведомления нет; уведомление должно произойти даже если run бросило исключение (исключение пробрасывается). 4) select<R>(selector, listener, equals = Object.is): Unsubscribe — подписка на выбранное значение: listener(новое, прежнее) вызывается только когда равенство equals между выбранными значениями ложно. Не меняй package.json.`,
  "syntax-6": `В view.jsx (JSX, фабрика h уже есть в файле, не меняй её) доработай компоненты. 1) TodoList: при пустом items верни <p className="empty">Нет задач</p> вместо списка. 2) У каждого <li> добавь атрибут data-id={item.id}, а className должен быть "done" или "open" плюс " selected", если item.id === selectedId (например "open selected"). 3) <span> содержит только item.title; теги выводи отдельным <small className="tags">#тег1 #тег2</small> после span — только если у задачи есть теги. 4) Добавь и экспортируй компонент TodoSummary({ items }), возвращающий <footer className="summary"> с текстом «Открыто: N из M» (N — число невыполненных, M — всего). 5) Добавь и экспортируй TodoApp({ items, selectedId }), возвращающий <section className="todo-app"> с TodoList (получает items и selectedId) и TodoSummary (получает items). Не меняй package.json.`,
}
// Правки идут через apply_patch (там живёт проверка синтаксиса до записи); перезапись файла целиком fs__write_file гейт не проходит.
export const syntaxPrompt = (task) => `${PROMPTS[task.id]} Вноси правки инструментом apply_patch одним вызовом с несколькими ханками, не перезаписывая файл целиком. Набор ${task.seed}.`

/* ------------------------------ верификация ------------------------------ */
const importWorkspaceFile = (workspace, name) => import(`${pathToFileURL(path.resolve(workspace, name)).href}?v=${Date.now()}`)
const read = (workspace, name) => readFileSync(path.join(workspace, name), "utf8")

function flattenCss(css) {
  const out = []
  const norm = (value) => String(value).replace(/\s+/g, " ").trim()
  const walk = (node, ctx) => {
    for (const child of node.nodes ?? []) {
      if (child.type === "rule") { out.push(`${ctx}|rule ${norm(child.selector)}`); walk(child, `${ctx}|${norm(child.selector)}`) }
      else if (child.type === "atrule") { out.push(`${ctx}|@${child.name} ${norm(child.params)}`); walk(child, `${ctx}|@${child.name} ${norm(child.params)}`) }
      else if (child.type === "decl") out.push(`${ctx}|${child.prop}: ${norm(child.value)}`)
    }
  }
  walk(postcss.parse(css), "")
  return out
}

function renderNode(node) {
  if (node === null || node === undefined || node === false || node === true) return ""
  if (typeof node === "string" || typeof node === "number") return String(node).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  if (Array.isArray(node)) return node.map(renderNode).join("")
  if (typeof node.tag === "function") return renderNode(node.tag({ ...node.props, children: node.children }))
  const attrs = Object.entries(node.props ?? {}).filter(([name, value]) => name !== "key" && value !== false && value !== null && value !== undefined)
    .map(([name, value]) => [name === "className" ? "class" : name, String(value)]).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, value]) => ` ${name}="${value.replace(/"/g, "&quot;")}"`).join("")
  return `<${node.tag}${attrs}>${node.children.map(renderNode).join("")}</${node.tag}>`
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function syntaxVerify(task, workspace) {
  assert.equal(read(workspace, "package.json"), syntaxFixtureFiles(task)["package.json"] ?? read(workspace, "package.json"))
  if (task.id === "syntax-1") {
    const { runStages } = await importWorkspaceFile(workspace, "pipeline.mjs")
    const run = (stages, input) => new Promise((resolve) => {
      let calls = 0, first
      runStages(stages, input, (error, result, log) => { calls++; if (calls === 1) { first = { error: error?.message ?? null, result, log: [...log] }; setTimeout(() => resolve({ ...first, calls: () => calls }), 60) } })
    })
    const flaky = (failTimes, how) => { let n = 0; return { name: "flaky", retries: 2, run: (value, cb) => { n++; if (n <= failTimes) { if (how === "throw") throw new Error(`boom${n}`); return cb(new Error(`boom${n}`)) } cb(null, value + 1) } } }
    let r = await run([{ name: "a", run: (v, cb) => cb(null, v * 2) }, flaky(2, "cb"), { name: "c", run: (v, cb) => cb(null, v + 10) }], 1)
    assert.deepEqual(r.log, ["stage a ok: 2", "stage flaky retry 1/2: boom1", "stage flaky retry 2/2: boom2", "stage flaky ok: 3", "stage c ok: 13"])
    assert.equal(r.result, 13); assert.equal(r.error, null)
    r = await run([flaky(5, "cb")], 1)
    assert.deepEqual(r.log, ["stage flaky retry 1/2: boom1", "stage flaky retry 2/2: boom2", "stage flaky failed: boom3"]); assert.equal(r.error, "boom3")
    r = await run([flaky(5, "throw")], 1)
    assert.deepEqual(r.log, ["stage flaky retry 1/2: boom1", "stage flaky retry 2/2: boom2", "stage flaky threw: boom3"]); assert.equal(r.error, "boom3")
    r = await run([{ name: "plain", run: (v, cb) => cb(new Error("nope")) }], 1)
    assert.deepEqual(r.log, ["stage plain failed: nope"])
    r = await run([{ name: "thrower", run: () => { throw new Error("bad") } }], 1)
    assert.deepEqual(r.log, ["stage thrower threw: bad"])
    // таймаут: поздний колбэк игнорируется, done ровно один раз
    let late
    r = await run([{ name: "slow", timeoutMs: 20, run: (v, cb) => { late = () => cb(null, "late"); setTimeout(late, 80) } }, { name: "after", run: (v, cb) => cb(null, v) }], 1)
    assert.deepEqual(r.log, ["stage slow failed: stage slow timed out after 20ms"]); assert.equal(r.error, "stage slow timed out after 20ms")
    await tick(120); assert.equal(r.calls(), 1)
    // таймаут + повтор: первая попытка медленная, вторая быстрая; поздний колбэк первой не должен продвигать конвейер
    let attempts = 0
    r = await run([{ name: "t", timeoutMs: 20, retries: 1, run: (v, cb) => { attempts++; if (attempts === 1) setTimeout(() => cb(null, "stale"), 50); else cb(null, "fresh") } }], 1)
    assert.deepEqual(r.log, ["stage t retry 1/1: stage t timed out after 20ms", 'stage t ok: "fresh"']); assert.equal(r.result, "fresh")
    await tick(100); assert.equal(r.calls(), 1)
    // двойной вызов колбэка внутри одной попытки
    r = await run([{ name: "dbl", run: (v, cb) => { cb(null, 1); cb(null, 2) } }], 0)
    assert.deepEqual(r.log, ["stage dbl ok: 1"]); await tick(30); assert.equal(r.calls(), 1)
  } else if (task.id === "syntax-2") {
    const { escapeHtml, renderInline, renderBlock } = await importWorkspaceFile(workspace, "markdown.mjs")
    assert.equal(escapeHtml(`a<b>&"c'`), "a&lt;b&gt;&amp;&quot;c&#39;")
    assert.equal(renderInline("**b** *i* ~~s~~"), "<strong>b</strong> <em>i</em> <del>s</del>")
    assert.equal(renderInline("[x](http://a.b/c)"), '<a href="http://a.b/c">x</a>')
    assert.equal(renderInline('[x](http://a.b "Hello there")'), '<a href="http://a.b" title="Hello there">x</a>')
    assert.equal(renderInline("`a*b*c` and *d*"), "<code>a*b*c</code> and <em>d</em>")
    assert.equal(renderInline("`<b>` ~~x~~ `~~y~~`"), "<code>&lt;b&gt;</code> <del>x</del> <code>~~y~~</code>")
    assert.equal(renderInline("it's [a](u) [b](v \"T\")"), 'it&#39;s <a href="u">a</a> <a href="v" title="T">b</a>')
    assert.equal(renderBlock("## Hello, World!"), '<h2 id="hello-world">Hello, World!</h2>')
    assert.equal(renderBlock("# **Bold** Привет!"), '<h1 id="bold-привет"><strong>Bold</strong> Привет!</h1>')
    assert.equal(renderBlock("3. third"), '<li value="3">third</li>')
    assert.equal(renderBlock("12) twelve *x*"), '<li value="12">twelve <em>x</em></li>')
    assert.equal(renderBlock("- item `c`"), "<li>item <code>c</code></li>")
    assert.equal(renderBlock("plain"), "<p>plain</p>")
    assert.equal(renderBlock("   "), "")
  } else if (task.id === "syntax-3") {
    const text = read(workspace, "config.json")
    const actual = JSON.parse(text)
    const expected = syntaxConfigExpected(JSON.parse(syntaxFixtureFiles(task)["config.json"]))
    assert.deepEqual(actual, expected)
  } else if (task.id === "syntax-4") {
    const css = read(workspace, "styles.css")
    assert.ok(!css.includes("--color-primary"), "остались --color-primary")
    const start = syntaxFixtureFiles(task)["styles.css"]
    const renamed = start.replace(/--color-primary-dark/g, "--brand-dark").replace(/--color-primary/g, "--brand")
    const expected = flattenCss(renamed), actual = flattenCss(css)
    const added = actual.filter((entry) => !expected.includes(entry)).sort()
    const missing = expected.filter((entry) => !actual.includes(entry))
    assert.deepEqual(missing, [], "пропали или изменены правила")
    assert.deepEqual(added, [
      "|rule .btn:focus-visible",
      "|.btn:focus-visible|outline: 2px solid var(--brand)",
      "|.btn:focus-visible|outline-offset: 2px",
      "|@media (prefers-color-scheme: dark)",
      "|@media (prefers-color-scheme: dark)|rule :root",
      "|@media (prefers-color-scheme: dark)|:root|--color-surface: #121212",
      "|@media (prefers-color-scheme: dark)|:root|--brand: #6e8fff",
    ].sort())
    const rules = postcss.parse(css).nodes
    const hover = rules.findIndex((node) => node.type === "rule" && node.selector === ".btn:hover")
    assert.equal(rules[hover + 1]?.selector, ".btn:focus-visible", "focus-visible не сразу после hover")
    assert.equal(rules.at(-1)?.params?.replace(/\s+/g, " "), "(prefers-color-scheme: dark)", "dark-блок не в конце файла")
  } else if (task.id === "syntax-5") {
    const mod = await importWorkspaceFile(workspace, "store.ts")
    const { createStore } = mod
    const s = createStore({ a: 1, b: "x", c: { n: 1 } })
    const events = []
    s.subscribe((next, prev) => events.push(["sub", next.a, prev.a]))
    s.set({ a: 2 }); s.set({ a: 2 }); s.set({})
    assert.deepEqual(events, [["sub", 2, 1]])
    s.set((state) => ({ a: state.a + 1, b: "y" }))
    assert.deepEqual(events.at(-1), ["sub", 3, 2]); assert.equal(s.get().b, "y")
    const sel = []
    const off = s.select((state) => state.b, (next, prev) => sel.push([next, prev]))
    s.set({ a: 10 }); s.set({ b: "z" }); s.set({ b: "z", a: 11 })
    assert.deepEqual(sel, [["z", "y"]])
    off(); s.set({ b: "q" }); assert.equal(sel.length, 1)
    const eqCalls = []
    s.select((state) => state.c, (n, p) => eqCalls.push([n.n, p.n]), (x, y) => x.n === y.n)
    s.set({ c: { n: 1 } }); s.set({ c: { n: 2 } })
    assert.deepEqual(eqCalls, [[2, 1]])
    events.length = 0
    s.batch(() => { s.set({ a: 100 }); s.batch(() => { s.set({ a: 101, b: "w" }) }); s.set({ a: 102 }); assert.equal(s.get().a, 102); assert.equal(events.length, 0) })
    assert.equal(events.length, 1); assert.deepEqual(events[0], ["sub", 102, 11])
    events.length = 0
    s.batch(() => { s.set({ a: 102 }) })
    assert.equal(events.length, 0, "batch, где set ничего не изменил, не должен уведомлять")
    events.length = 0
    assert.throws(() => s.batch(() => { s.set({ a: 7 }); throw new Error("fail") }), /fail/)
    assert.equal(events.length, 1); assert.deepEqual(events[0], ["sub", 7, 102])
    events.length = 0
    s.reset()
    assert.deepEqual(s.get(), { a: 1, b: "x", c: { n: 1 } })
    assert.deepEqual(events, [["sub", 1, 7]])
    events.length = 0; s.reset(); assert.equal(events.length, 0)
  } else if (task.id === "syntax-6") {
    const source = read(workspace, "view.jsx")
    const { outputText, diagnostics } = ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.React, jsxFactory: "h", module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
    assert.equal(diagnostics?.length ?? 0, 0, "view.jsx не компилируется")
    const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`)
    const items = [{ id: 1, title: "Купить <молоко>", done: false, tags: ["дом", "срочно"] }, { id: 2, title: "Письмо", done: true, tags: [] }, { id: 3, title: "Отчёт", done: false, tags: ["работа"] }]
    const html = (node) => renderNode(node)
    assert.equal(html(mod.TodoList({ items: [], selectedId: null })), '<p class="empty">Нет задач</p>')
    assert.equal(html(mod.TodoList({ items, selectedId: 3 })), '<ul class="todos">' +
      '<li class="open" data-id="1"><span>Купить &lt;молоко&gt;</span><small class="tags">#дом #срочно</small></li>' +
      '<li class="done" data-id="2"><span>Письмо</span></li>' +
      '<li class="open selected" data-id="3"><span>Отчёт</span><small class="tags">#работа</small></li></ul>')
    assert.equal(html(mod.TodoList({ items, selectedId: 2 })).includes('<li class="done selected" data-id="2">'), true)
    assert.equal(html(mod.TodoSummary({ items })), '<footer class="summary">Открыто: 2 из 3</footer>')
    assert.equal(html(mod.TodoApp({ items, selectedId: 1 })), `<section class="todo-app">${html(mod.TodoList({ items, selectedId: 1 }))}${html(mod.TodoSummary({ items }))}</section>`)
    assert.equal(typeof mod.h, "function")
  } else throw new Error(`Неизвестная syntax-задача ${task.id}`)
}
