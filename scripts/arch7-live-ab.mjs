#!/usr/bin/env node
/**
 * ARCH7 7.7 (ТЗ §8.2 строка "7.7 Живой A/B и решения", §8.3 "Протокол
 * живого A/B"): инструмент живого A/B для методик X1–X12 — ТОЛЬКО
 * инструментарий замера и принятия решения (сами прогоны с реальными
 * моделями выполняет пользователь на своей машине с настроенными
 * провайдерами; см. bench/README.md раздел "Живой A/B методик X1–X12").
 *
 * Строится по образцу bench/run.mjs (сухой прогон --dry с синтетическими
 * числами, конфиг — как bench/README.md) и переиспользует bench/fixtures.mjs,
 * bench/metrics.mjs для набора задач и материализации фикстур. Коэффициенты
 * кэша, пороги X1–X12 и бутстреп — scripts/arch7-ab-lib.mjs; обновление
 * REPORT-ARCH7-AB.md — scripts/arch7-ab-report.mjs; синтетика --dry —
 * scripts/arch7-ab-synthetic.mjs.
 *
 * НЕ меняет код методик (lib/mcp-hub/**): переключение рук A/B для живого
 * прогона — через arms.<A|B>.env в конфиге (пользователь указывает, каким
 * образом его сборка хаба включает/выключает конкретную методику: обычно
 * через настройки проекта/чата, которые читает lib/mcp-hub/defaults/experiments.ts;
 * сам этот скрипт не трогает settings.json и не знает имён флагов).
 *
 * Запуск:
 *   node scripts/arch7-live-ab.mjs --dry
 *     Самопроверка логики на синтетических числах, без провайдеров и без
 *     Node-процессов хаба. Данные помечены dry:true — это НЕ измерение LLM.
 *   node scripts/arch7-live-ab.mjs --config bench/arch7-ab.config.json --experiment X1
 *     Живой прогон одной методики по протоколу §8.3.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { taskDefinitions, fixtureCommit, materializeFixture, taskPrompt, FIXTURE_GIT_ENV, FIXTURE_COMMIT_COMMANDS } from "../bench/fixtures.mjs"
import { parseAgentOutput } from "../bench/metrics.mjs"
import {
  EXPERIMENTS, perTaskMedian, pairedPercentsByTask, decideExperiment,
  effectivePaidInputTokens, effectivePaidInputTokensServed, servedByMismatch,
  experimentRequiresCheck, extractMetric, budgetLoopGuardIndex, mulberry32,
  aaCalibration, classifyRun, isMeasurementRun, NON_MEASUREMENT_CLASSES, continuationCacheStats,
  expectedContextMode, scopeTaskCountCheck, calibrationGateDecision, verifyHookCommandsObservable,
  DECISION_RULE_VERSION, decisionRule, droppedExperimentReason,
  verifyDrexArmDelivery, isDrexFallbackRun, drexEmptyStreak, drexArmSummary, DREX_EMPTY_STOP_RUNS,
  armTokenSummary, activationSummary, applyActivationGate, activationProbeFailed, ACTIVATION_PROBE_RUNS,
} from "./arch7-ab-lib.mjs"
import { applyDecisionsToReport } from "./arch7-ab-report.mjs"

/** CRN: общий сид пары (задача, повтор) — обе руки получают одинаковый
 *  MCP_BENCH_SEED, чтобы источники случайности хаба/провайдера (где сид
 *  поддерживается) совпадали в руках и шум пары вычитался. */
function crnSeed(taskId, rep) {
  let h = 2166136261
  for (const ch of `${taskId}#${rep}`) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0 }
  return String(h)
}
import { syntheticUsage, syntheticRng, DRY_TARGET_OUTCOME } from "./arch7-ab-synthetic.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = process.argv.slice(2)
const flag = name => args.includes(name)
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback }

const DRY = flag("--dry")
const UPDATE_REPORT = flag("--update-report")
// Смоук (--smoke): разрешён 1 повтор — проверка, что схема работает
// (прогоны идут, метрики пишутся, траектории сохраняются), без вердиктов.
const SMOKE = process.argv.includes("--smoke")
const REPS = Math.max(SMOKE ? 1 : 3, Number(option("--reps", SMOKE ? "1" : "3")))
const RESAMPLES = Math.max(2000, Number(option("--resamples", "2000")))
// 2026-12-05: версия правила решения (DECISION_RULES в arch7-ab-lib.mjs).
// По умолчанию — текущая (v2: бутстреп 95 % двусторонний); одна на решение,
// интерим, калибровку X0 и гейт. --rule-version 1 — только для сравнения
// при --recompute (воспроизвести прежний 90 %-вердикт на тех же данных).
const RULE_VERSION = decisionRule(option("--rule-version", String(DECISION_RULE_VERSION))).version
const RULE_META = { ruleVersion: RULE_VERSION, decisionRule: decisionRule(RULE_VERSION).label }
// S21, Д23 (досрочная остановка по решению): после каждой ЗАВЕРШЁННОЙ пары
// (обе руки задачи×повтора записаны) пересчитывается вердикт decideExperiment
// по всем собранным прогонам. Остановка — только когда интерим-вердикт
// УЖЕ окончателен с запасом (см. interimDecisionStop): не по «принято/удалено»
// как таковым, а по reasonCode, который больше не может смениться добавкой
// оставшихся пар. Вердикт финализируется на ОСТАНОВИВШЕМСЯ наборе пар и
// совпадает с вердиктом полного расписания на этих же данных — данные те же,
// правила те же (Д10 seed), изменяется только момент остановки.
const EARLY_STOP = flag("--early-stop")
// минимум ВАЛИДНЫХ задач в интерим-проверке: ниже него решение не может
// быть окончательным по построению правил (minTasks=4/5), проверка не считается.
const INTERIM_MIN_TASKS = Math.max(4, Number(option("--interim-min-tasks", "6")))
// S21, Д10: seed бутстрепа — фиксируется в result.json (CI воспроизводим).
// По умолчанию детерминированно выводится из id эксперимента (тот же
// эксперимент → те же границы при тех же данных).
const SEED = Number(option("--seed", String([...experimentIdOptSafe()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) || 1)))
function experimentIdOptSafe() { const v = option("--experiment", null); return v ? String(v) : "dry" }
// S21, Д9: --provider — прогнать эксперимент на каждом провайдере конфига
// (по одному за раз; коэффициенты и servedBy-сверка — по фактическому).
const PROVIDER_FILTER = option("--provider", null)
const REPORT_PATH = resolve(root, "REPORT-ARCH7-AB.md")
// Ревизия №5: продолжения учитываются только у провайдеров с кэшем (как Д22).
const CACHE_PROVIDERS = process.env.MCP_BENCH_CACHE_PROVIDERS ? process.env.MCP_BENCH_CACHE_PROVIDERS.split(",").map(v => v.trim()).filter(Boolean) : null

/* ------------------------------------------------------------------------ *
 * Набор задач (ТЗ §8.3: "не меньше 10 из bench/tasks (short, long, stress, *
 * cmd), одинаковые для обеих рук"). По умолчанию — 10 задач, покрывающих   *
 * все четыре группы; --tasks переопределяет список (через запятую).       *
 * ------------------------------------------------------------------------ */
// 3 short + 4 long + 2 stress + 1 cmd = 10 задач (ТЗ §8.3 минимум). Long —
// 4 задачи не случайно: у X9 ("freezeOrRemove") порог считается только на
// группе long (scope: "long" в EXPERIMENTS), а экономии нужно минимум 4
// валидные задачи (economyDecision minTasks) — с 3 long-задачами X9 всегда
// был бы «нужно больше данных» независимо от реального эффекта.
const DEFAULT_TASK_IDS = ["short-1", "short-2", "short-3", "long-1", "long-2", "long-3", "long-4", "stress-1", "stress-2", "cmd-1"]
// S21, Д5/Д6 (ТЗ §2.5–2.6, РП-5): пер-экспериментные наборы задач. Дефекты
// s20: (Д5) X2 брал группу short (3 задачи) при minTasks=4 — вердикт был
// структурно невозможен; (Д6) X9 мерил long на 4 задачах при minTasks=4 —
// один провал пары (long-4) и «нужно больше данных» (n=3, медиана −65,6 %).
// Теперь у эксперимента может быть поле tasks (в EXPERIMENTS, ab-lib),
// а scope-группы требуют ≥ 6 задач группы (порог minTasks остаётся 4).
const EXPERIMENT_TASK_SETS = {
  // X2 (Д5): 6 short + long-1 + обязательные stress/cmd; non-inferiority по
  // повторам long-1 требует --reps 5 (передаётся конфигом/CLI).
  // S21 Д88: набор был 9 задач при минимуме ТЗ §8.3 = 10 — resolveTasks
  // отказывал за 0 с («получено 9»), X2 в очереди не стартовал. Добавлена
  // stress-2 (вторая обязательная stress, как в X0/DEFAULT).
  X2: ["short-1", "short-2", "short-3", "short-4", "short-5", "short-6", "long-1", "stress-1", "stress-2", "cmd-1"],
  // X9a/X9b (Д6): 6 long + short + stress + cmd — 10 задач, устойчивость к
  // одному провалу пары; порог 4 из ≥6 long.
  "X9-explore-scout": ["long-1", "long-2", "long-3", "long-4", "long-5", "long-6", "short-1", "short-2", "stress-1", "cmd-1"],
  "X9-phase-checkpoint": ["long-1", "long-2", "long-3", "long-4", "long-5", "long-6", "short-1", "short-2", "stress-1", "cmd-1"],
  // X8 (Д3 п.4): задачи с ГАРАНТИРОВАННЫМ автопродолжением — иначе метрика
  // continuationCacheHitRate снова пуста (в s20 она была null 608/608).
  X8: ["context-cache", "context-revisions", "long-1", "long-2", "long-3", "long-4", "stress-1", "stress-2", "cmd-1", "short-1"],
  // X6 (patch-syntax-check): 6 syntax-fragile задач (многоханковые правки в плотном JS/TS/JSON/CSS/JSX,
  // bench/syntax-fixtures.mjs) + по одной обязательной short/long/stress/cmd (требование resolveTasks).
  X6: ["syntax-1", "syntax-2", "syntax-3", "syntax-4", "syntax-5", "syntax-6", "short-1", "long-1", "stress-1", "cmd-1"],
  // Ревизия 2026-12-05 (задачи, на которых методика гарантированно срабатывает):
  // X3/X10 — 6 задач разведки в проекте ~45 файлов (bench/explore-fixtures.mjs: trace/rename/signature);
  // на прежних 1–4-файловых фикстурах карта репозитория и ast-поиск не давали разницы.
  X3: ["explore-1", "explore-2", "explore-3", "explore-4", "explore-5", "explore-6", "short-1", "long-1", "stress-1", "cmd-1"],
  X10: ["explore-1", "explore-2", "explore-3", "explore-4", "explore-5", "explore-6", "short-1", "long-1", "stress-1", "cmd-1"],
  // X4 — 6 задач агрегации по 24 файлам данных (bench/aggregate-fixtures.mjs): нужен только итог — случай run_script.
  X4: ["aggregate-1", "aggregate-2", "aggregate-3", "aggregate-4", "aggregate-5", "aggregate-6", "short-1", "long-1", "stress-1", "cmd-1"],
  // X14 — задачи, где вход хода превышает порог компакции ≈ 50K (stress: лог 4000 событий; long; context-*).
  X14: ["stress-1", "stress-2", "stress-3", "stress-4", "long-1", "long-2", "long-3", "context-cache", "context-revisions", "short-1", "cmd-1"],
  // X0 (Д17): A/A-калибровка — полный набор с расширенными группами.
  X0: ["short-1", "short-2", "short-3", "short-4", "short-5", "short-6", "long-1", "long-2", "long-3", "long-4", "long-5", "long-6", "stress-1", "stress-2", "cmd-1"],
}
function resolveTasks(idsOpt, experimentId = null) {
  // S21, Д6: набор по умолчанию берётся из пер-экспериментного набора, если
  // он задан; --tasks по-прежнему переопределяет вручную.
  // S21 Д6-бис (баг X9 живой очереди 2026-12-03): у X9 наборы объявлены в
  // EXPERIMENT_TASK_SETS под составными ключами "X9-explore-scout" /
  // "X9-phase-checkpoint", но --experiment обязан быть "X9" (EXPERIMENTS.find
  // ищет по точному id). Составные ключи были мёртвым кодом: очередь звала
  // --experiment X9 --methodology explore-scout без --tasks → base =
  // DEFAULT_TASK_IDS (4 long) → отказ Д6 «X9 требует ≥ 6 long-задач» (rc=1,
  // методика пропускалась очередью навсегда). Фикс: при составном ключе
  // методологии — выбрать набор по нему.
  let setKey = experimentId
  if (experimentId && !EXPERIMENT_TASK_SETS[experimentId]) {
    const methodologyOpt = option("--methodology", null)
    if (methodologyOpt && EXPERIMENT_TASK_SETS[`${experimentId}-${methodologyOpt}`]) {
      setKey = `${experimentId}-${methodologyOpt}`
    }
  }
  const base = setKey && EXPERIMENT_TASK_SETS[setKey] ? EXPERIMENT_TASK_SETS[setKey] : DEFAULT_TASK_IDS
  const ids = idsOpt ? idsOpt.split(",").map(s => s.trim()).filter(Boolean) : base
  if (ids.length < 10 && !process.argv.includes("--smoke")) throw new Error(`ТЗ §8.3: не меньше 10 задач, получено ${ids.length} (смоук-запуск — флаг --smoke)`)
  const groups = new Set()
  const tasks = ids.map(id => {
    const task = taskDefinitions.find(t => t.id === id)
    if (!task) throw new Error(`Задача ${id} не найдена в bench/tasks (bench/fixtures.mjs)`)
    groups.add(task.group)
    return task
  })
  const required = ["short", "long", "stress", "cmd"]
  const missing = required.filter(g => !groups.has(g))
  if (missing.length && !process.argv.includes("--smoke")) throw new Error(`ТЗ §8.3: набор должен включать short/long/stress/cmd; отсутствуют: ${missing.join(", ")}`)
  // S21, Д6: у правил со scope-группой (X9: "long") в наборе должно быть
  // ≥ 6 задач этой группы — иначе один провал пары снова обнуляет вердикт.
  // При --recompute набор диктуют СТАРЫЕ данные (менять его нельзя —
  // сравнивались бы несуществующие пары), поэтому там ≥6 long — предупреждение,
  // а не отказ: пересчёт честно покажет insufficient-pairs, если пар мало.
  // --smoke (health-gate очереди) — проверка стенда на 1 задаче, не замер:
  // Д6 там предупреждение (иначе gate X9 не проходил никогда, 2026-12-05).
  const scopeCheck = scopeTaskCountCheck(experimentId, tasks, { smoke: process.argv.includes("--smoke"), recompute: process.argv.includes("--recompute") })
  if (scopeCheck?.level === "error") throw new Error(scopeCheck.message)
  if (scopeCheck) console.warn(`[${process.argv.includes("--recompute") ? "recompute" : "smoke"}] ${scopeCheck.message} — продолжаю: ${process.argv.includes("--recompute") ? "набор задан старыми данными" : "смоук стенда, не замер"}`)
  return tasks
}

/* ------------------------------------------------------------------------ *
 * Провайдеры (ТЗ §8.3: "минимум два — один с кэшем префикса… один без").   *
 * Формат конфига — по образцу bench/README.md: секреты НЕ хранятся в      *
 * конфиге, только идентификатор и коэффициенты; ключ — из окружения       *
 * (как MCP_BENCH_HUB_TOKEN в bench/README.md).                            *
 * ------------------------------------------------------------------------ */
const DEFAULT_PROVIDERS = [
  { id: "anthropic-direct", supportsCache: true, cache: { write: { k: 1.25, ttlMinutes: 5 }, read: { k: 0.1 } } },
  { id: "openai-compatible-nim", supportsCache: false, cache: null },
]
function validateProviders(providers, { requireLive, cacheFreeOnly = false }) {
  // Ревизия 2026-12-04 (klio): прогон на одном провайдере БЕЗ кэша допустим
  // только явным cacheFreeOnly: true в конфиге — методики очереди klio от кэша
  // не зависят, а §8.3 (сравнение с кэшем) покрывает очередь dahl.
  if (cacheFreeOnly && Array.isArray(providers) && providers.length >= 1) {
    if (providers.some(p => p.supportsCache)) throw new Error("cacheFreeOnly: у провайдеров не должно быть supportsCache=true")
    return providers
  }
  if (!Array.isArray(providers) || providers.length < 2) {
    if (requireLive) throw new Error("ТЗ §8.3: нужно минимум два провайдера (с кэшем префикса и без)")
    return DEFAULT_PROVIDERS
  }
  if (!providers.some(p => p.supportsCache)) throw new Error("ТЗ §8.3: среди провайдеров нет ни одного с кэшем префикса")
  if (!providers.some(p => !p.supportsCache)) throw new Error("ТЗ §8.3: среди провайдеров нет ни одного без кэша префикса")
  // Ревизия №2: у провайдера с кэшем коэффициенты обязаны быть заданы и
  // отражать тариф. k = 0 («кэш бесплатный») допустим только явным
  // cache.free: true — иначе effectiveInputTokens молча выкидывает кэш и
  // наказывает методики, трогающие префикс (дефект X1 на dahl).
  for (const p of providers.filter(p => p.supportsCache)) {
    const kw = p.cache?.write?.k, kr = p.cache?.read?.k
    if (!Number.isFinite(kw) || !Number.isFinite(kr)) throw new Error(`провайдер ${p.id}: supportsCache=true, но cache.write.k/cache.read.k не заданы`)
    if ((kw === 0 || kr === 0) && p.cache?.free !== true) throw new Error(`провайдер ${p.id}: k кэша = 0 без cache.free: true — проверьте тариф (ревизия №2)`)
  }
  return providers
}

/* ------------------------------------------------------------------------ *
 * child_process — лениво, только на живом пути (не нужен и не требуется   *
 * в --dry; избегает зависимости от процессов в самопроверке).             *
 * ------------------------------------------------------------------------ */
async function execute(command, cwd, env, timeoutMs) {
  const { spawn } = await import("node:child_process")
  return new Promise(res => {
    const child = spawn(command[0], command.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = "", stderr = "", timedOut = false
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL") } catch {} }, timeoutMs)
    child.stdout.on("data", d => { stdout += d.toString() })
    child.stderr.on("data", d => { stderr += d.toString() })
    child.on("error", e => { clearTimeout(timer); res({ code: -1, stdout, stderr: e.message, timedOut }) })
    child.on("close", code => { clearTimeout(timer); res({ code, stdout, stderr, timedOut }) })
  })
}

/* ------------------------------------------------------------------------ *
 * Расписание протокола (ТЗ §8.3: "Повторов — 3 на задачу и руку. Порядок  *
 * рук чередуется [не все A потом все B]"). Строится один раз для всего    *
 * набора задач: внешний цикл — повторы, внутренний — задачи; рука,        *
 * идущая первой в паре (A,B)/(B,A), зависит от (индекс задачи + номер     *
 * повтора) по модулю 2 — гарантирует чередование и по задачам, и между    *
 * повторами одной задачи.                                                 *
 * ------------------------------------------------------------------------ */
function buildSchedule(tasks, reps, { rng = null, seed = null } = {}) {
  // S21, Д17 п.1 (блочная рандомизация): внутри одного повтора пары «задача A,
  // задача B» идут ПОДРЯД (блок = задача×повтор — дрейф состояния хаба между
  // руками минимален), но порядок блоков и то, какая рука идёт первой внутри
  // пары, РАНДОМИЗИРОВАНЫ по seed (фиксируется в result.json → расписание
  // воспроизводимо). Дефект s20: детерминированное чередование (i+rep)%2 —
  // одна и та же рука всегда первой у одной и той же задачи; любой
  // систематический дрейф (прогрев кэша хаба, квоты) попадал в разницу рук.
  const rand = rng ?? mulberry32(seed ?? 1)
  const schedule = []
  for (let rep = 0; rep < reps; rep++) {
    const order = tasks.map((task, i) => ({ task, i }))
    // Fisher–Yates по rng
    for (let j = order.length - 1; j > 0; j--) {
      const k = Math.floor(rand() * (j + 1))
      ;[order[j], order[k]] = [order[k], order[j]]
    }
    for (const { task } of order) {
      const firstArm = rand() < 0.5 ? "A" : "B"
      const secondArm = firstArm === "A" ? "B" : "A"
      schedule.push({ task, rep, arm: firstArm })
      schedule.push({ task, rep, arm: secondArm })
    }
  }
  return schedule
}

/* ------------------------------------------------------------------------ *
 * Один прогон руки на задаче (живой путь): материализует фикстуру,        *
 * проверяет git-коммит (как bench/run.mjs), запускает команду руки        *
 * (config.arms.<arm>.command, шаблон {{workspace}}/{{prompt}}/{{model}}/   *
 * {{provider}}), парсит метрики, запускает verify.sh.                     *
 * ------------------------------------------------------------------------ */
async function runLive({ task, arm, rep, armConfig, provider, experiment, destination }) {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const workspace = mkdtempSync(path.join(tmpdir(), "mcp-ab-"))
  materializeFixture(task, workspace)
  // ЕДИНЫЙ рецепт коммита фикстуры — FIXTURE_GIT_ENV/FIXTURE_COMMIT_COMMANDS из
  // bench/fixtures.mjs (S21, Д1): identity "MCP Bench" + сообщение "benchmark
  // fixture", ровно то, от чего fixtureCommit() считает SHA-1. До s20 здесь был
  // СВОЙ рецепт ("MCP AB"/"ab fixture") — коммит никогда не совпадал с
  // fixtureCommit(task), и runLive падал с "Фикстура не совпала..." на самой
  // первой задаче каждого эксперимента, до единого LLM-вызова (найдено живым
  // прогоном s20; --dry эту ветку не задевает). Рецепт вынесен в fixtures.mjs,
  // чтобы bench/run.mjs и этот скрипт больше не могли разойтись.
  for (const cmd of FIXTURE_COMMIT_COMMANDS) {
    const r = await execute(cmd, workspace, FIXTURE_GIT_ENV, 60_000)
    if (r.code !== 0) throw new Error(r.stderr)
  }
  const head = await execute(["git", "rev-parse", "HEAD"], workspace, {}, 10_000)
  if (head.stdout.trim() !== fixtureCommit(task)) throw new Error("Фикстура не совпала с фиксированным git-коммитом (bench/fixtures.mjs)")
  const runId = `${experiment.id}-${task.id}-${arm}-r${rep}-${Date.now()}`
  const metricsFile = path.join(destination, `${runId}.metrics.json`)
  // Реплей-стенд: траектория каждого прогона (вход scripts/arch7-replay.mjs).
  const trajectoryFile = path.join(destination, `${runId}.trajectory.jsonl`)
  // ARCH7 live A/B X1-X12 (bench/ARCH7-LIVE-AB-SWITCHES.md): `root` отсутствовал в values до этого
  // раунда, хотя и README.md, и все config.arms.*.command используют "{{root}}/bench/hub-agent.mjs" —
  // без этого ключа шаблон подставлял "" и команда превращалась в несуществующий путь
  // "/bench/hub-agent.mjs". root — тот же модульный путь к корню репозитория, что и выше (REPORT_PATH,
  // verify.sh).
  const values = { root, workspace, prompt: taskPrompt(task), model: armConfig.model ?? provider.model, provider: provider.id, maxIterations: String(task.maxIterations) }
  const command = armConfig.command.map(v => v.replace(/\{\{(\w+)\}\}/g, (_, k) => values[k] ?? ""))
  const started = Date.now()
  const output = await execute(command, workspace, { ...armConfig.env, MCP_BENCH_WORKSPACE: workspace, MCP_BENCH_RUN_ID: runId, MCP_BENCH_PROMPT: values.prompt, MCP_BENCH_MODEL: values.model, MCP_BENCH_PROVIDER: values.provider, MCP_BENCH_METRICS_FILE: metricsFile, MCP_BENCH_TRAJECTORY_FILE: trajectoryFile, MCP_BENCH_SEED: crnSeed(task.id, rep), MCP_BENCH_MAX_ITERATIONS: values.maxIterations, MCP_BENCH_TASK_GROUP: task.group, MCP_BENCH_DEADLINE: String(started + task.timeoutSeconds * 1000) }, task.timeoutSeconds * 1000)
  let metrics = parseAgentOutput(output.stdout)
  try { metrics = { ...metrics, ...JSON.parse(readFileSync(metricsFile, "utf8")) } } catch {}
  const verify = await execute(["sh", path.join(root, "bench", "tasks", task.id, "verify.sh"), workspace], workspace, {}, 60_000)
  // Ревизия №1: успех — это результат ЗАДАЧИ (verify), а не exit code
  // адаптера. Раньше «липкая» отретраенная 503/429 давала exit≠0 и
  // success=false при прошедшем verify. Код verify и хвост вывода
  // сохраняются в прогоне, чтобы вывод «verify упал» был проверяем.
  const verifyOk = verify.code === 0
  const success = verifyOk && !output.timedOut
  // S21, Д16 п.3 (manipulation check): сверка ДОСТАВЛЕННОЙ руки с конфигом.
  // effectiveConfig испускает хаб в начале хода (turn-init), клиент кладёт его
  // в metrics. Расхождение → прогон failureClass:"config" (не считается
  // провалом модели), эксперимент останавливается с reasonCode:"config-invalid".
  // S21, Д16: сверяются ТОЛЬКО методики контекста хода (ExperimentFlags —
  // цикл/маски/TTL/lazy-tools/repo-map/scout/checkpoint/phase-effort).
  // Глобальные (bash-filter, agent-compact-tools, lazy-threshold,
  // patch-syntax-check) читаются каталогом хаба вне хода и
  // через settings.experiments проекта не доставляются — сверять их со списком
  // руки значило бы ломать каждый прогон ложным config-invalid (живой смоук
  // X0 это показал: 9 в env против 5 флаговых у хаба).
  const FLAG_EXPERIMENTS = new Set(["loop-guard", "explore-scout", "phase-checkpoint", "delta-read", "lazy-tools", "mask-batches", "ttl-continuation", "repo-map-state", "phase-effort", "script-tools", "structural-grep", "relevance-retrieval", "cheap-summary", "lazy-code-index"])
  const expectedAll = (armConfig.env?.MCP_HUB_EXPERIMENT ?? "").split(",").map(s => s.trim()).filter(Boolean)
  const effective = metrics.effectiveConfig
  // S21, Д16-бис: хаб с experimentsAll сообщает ВСЕ методики хода (глобальные
  // тоже идут под переопределением проекта) — тогда сверяется полный список руки
  // (X2 lazy-threshold, X6 patch-syntax-check раньше шли A/A).
  const fullCheck = Array.isArray(effective?.experimentsAll)
  const expectedExperiments = (fullCheck ? [...new Set(expectedAll)] : expectedAll.filter(n => FLAG_EXPERIMENTS.has(n))).sort()
  let configMismatch = null
  if (armConfig.env?.MCP_HUB_EXPERIMENT !== undefined) {
    if (!effective?.experiments) {
      configMismatch = `effective-config не доставлен стендом (рука ${arm}): событие effective-config отсутствует в метриках прогона`
    } else {
      const delivered = [...(fullCheck ? effective.experimentsAll : effective.experiments)].sort()
      if (JSON.stringify(delivered) !== JSON.stringify(expectedExperiments)) {
        configMismatch = `рука ${arm} не доставлена: ожидались методики [${expectedExperiments.join(",") || "—"}], хаб работал с [${delivered.join(",")}] (S21 Д16 — дефект s20)`
      }
    }
  }
  // S21, X12 (Q/E): MCP_BENCH_MODE руки сверяется с контекстом хода из
  // политики (R16: хранимый флаг не читается — effective-config.contextMode
  // "economy"|"quality"). Расхождение → config-invalid, как у методик.
  const armMode = armConfig.env?.MCP_BENCH_MODE ?? null
  if (armMode && effective && !configMismatch) {
    // Правило — как у клиента (hub-agent.mjs: tokenEconomy = MODE !== "quality"),
    // см. expectedContextMode. Было `armMode === "E"` — конфиги X12 пишут
    // "economy", рука B ложно ожидала quality (config-invalid, 2026-12-05).
    const expectedContext = expectedContextMode(armMode)
    if (effective.contextMode !== expectedContext) {
      configMismatch = `рука ${arm} (X12): MCP_BENCH_MODE=${armMode} ожидает контекст «${expectedContext}», ход шёл с «${effective.contextMode ?? "?"}» (Д16)`
    }
  }
  // S21, Д3-бис (X8): MCP_BENCH_PERSIST_MODE=1 требует persist-ход — без
  // него continuationCacheHitRate не измеряется (auto-continuation нет).
  // Расхождение → config-invalid: дефект перемера X8 (24 прогона в
  // X8-invalid-nopersist) был бы пойман на ПЕРВОМ прогоне, а не по факту.
  if (armConfig.env?.MCP_BENCH_PERSIST_MODE === "1" && effective && !configMismatch && effective.persistMode !== true) {
    configMismatch = `рука ${arm}: MCP_BENCH_PERSIST_MODE=1 требует persistMode чата, ход шёл с completion=single — метрика continuationCacheHitRate не измеряется (Д3-бис)`
  }
  // X17 drex-context-controller: доставка руки — metrics.drex (B: контроллер отработал,
  // A: не отработал; обе — одинаковый прогрев индекса). Расхождение → config-invalid.
  if (!configMismatch) configMismatch = verifyDrexArmDelivery(armConfig.env, metrics, arm)
  // S21, Д12: класс провала. infra — нет метрик/ошибка API (не провал модели):
  // прогон повторяется, в качество не идёт. censored — завершение лимитом.
  const noMetrics = !metrics || metrics.inputTokens == null
  // S21, Д12 (порядок классификации — по живому прогону X0): таймаут/обрыв
  // потока ИЛИ отсутствие метрик — это про СРЕДУ (timeout/infra), и только
  // потом config: при обрыве потока effectiveConfig тоже не доходит, и
  // ложный config-invalid стопал эксперимент вместо честного инфра-повтора.
  // Ревизия №1/№7: обрыв финального хода (нет done или turnOutcome=error)
  // — цензурированное наблюдение, а не провал модели; ошибки самого
  // хаба/стенда (рекурсия, TypeError) — отдельный класс harness.
  const failureText = String(metrics?.failure ?? "")
  const truncated = metrics?.truncated ?? (!metrics?.doneEvent || metrics.doneEvent.turnOutcome === "error")
  const harnessBug = /Maximum call stack|TypeError|ReferenceError|SyntaxError/i.test(failureText)
  const schemaBroken = Array.isArray(metrics?.schemaErrors) && metrics.schemaErrors.length > 0
  let failureClass = classifyRun({ timedOut: output.timedOut, noMetrics, configMismatch, success, harnessBug, truncated, schemaBroken })
  // X17: рука B без пакета (Drex/индекс недоступны, drexFallback) — не измерение методики:
  // класс infra → автоповтор, в метрику не идёт, --resume переснимает слот.
  const drexFallback = isDrexFallbackRun({ arm, metrics })
  if (drexFallback && !NON_MEASUREMENT_CLASSES.has(failureClass)) failureClass = "infra"
  const censored = metrics?.censored ?? (metrics?.endReason ? ["iteration-limit", "budget", "loop-guard"].includes(metrics.endReason) : null)
  return { task: task.id, group: task.group, arm, rep, success, metrics, timedOut: output.timedOut, failureClass, configMismatch, censored, ...(drexFallback ? { drexFallback: true } : {}), verifyCode: verify.code, verifyTail: String(verify.stdout ?? "").slice(-2000) + String(verify.stderr ?? "").slice(-1000), adapterCode: output.code }
}

/* ------------------------------------------------------------------------ *
 * Агрегация прогонов одного эксперимента+провайдера в данные для          *
 * decideExperiment(): медианы метрики по задаче и руке (3 повтора),       *
 * доля решённых повторов по задаче и руке, защита от петель.              *
 * ------------------------------------------------------------------------ */
function aggregate(runs, experiment, provider, providers = [provider]) {
  const metricKey = experiment.rule.metricKey ?? "effectiveInputTokens"
  const groupOfTask = {}
  const repsA = {}, repsB = {}, solvedA = {}, solvedB = {}
  const orderedTokenPairs = []
  const byTaskRep = new Map()
  // S21, Д9: пары с расхождением провайдеров (ротация увела руку) исключаются
  // из ВСЕХ сравнений — в т.ч. из медиан для decideExperiment; их число и
  // примеры идут в результат. Без этого X4-s20 «пересчитался» бы в «принято»
  // на 30 несравнимых парах при одинаковых руках.
  let servedByMismatches = 0
  const mismatchExamples = []
  const mismatchPairKeys = new Set()
  for (const run of runs) {
    groupOfTask[run.task] = run.group
    const key = `${run.task}|${run.rep}`
    const pair = byTaskRep.get(key) ?? { mismatch: false }
    // S21, Д8: эффективные токены — по ФАКТИЧЕСКОМУ провайдеру (servedBy),
    // не по провайдеру из конфига (дефект s20: коэффициенты google при
    // фактически обслуживавшем nvidia).
    const served = effectivePaidInputTokensServed(run.metrics, providers)
    pair[run.arm] = served.value
    pair.servedBy ??= {}
    pair.servedBy[run.arm] = served.servedIds
    byTaskRep.set(key, pair)
    // Д9: mismatch фиксируем, когда обе руки пары уже известны
    if (pair.A !== undefined && pair.B !== undefined && !pair.mismatch) {
      const mm = servedByMismatch(
        { metrics: { servedBy: pair.servedBy.A.map(id => ({ providerId: id, requests: 1 })) } },
        { metrics: { servedBy: pair.servedBy.B.map(id => ({ providerId: id, requests: 1 })) } },
        provider.id,
      )
      if (!mm.ok) {
        pair.mismatch = true
        mismatchPairKeys.add(key)
        servedByMismatches++
        if (mismatchExamples.length < 5) mismatchExamples.push({ pair: key, a: mm.a, b: mm.b, expected: mm.expectedProviderId })
      }
    }
  }
  // reps/solved — только прогоны валидных пар (Д9)
  for (const run of runs) {
    if (mismatchPairKeys.has(`${run.task}|${run.rep}`)) continue
    const reps = run.arm === "A" ? repsA : repsB
    const solved = run.arm === "A" ? solvedA : solvedB
    // Ревизия №2/Д17: метрика — по ВСЕМ измерительным прогонам (успехи и
    // провалы модели), а не только по success: раньше медиана успешных
    // повторов давала ошибку выжившего, а success вдобавок был испорчен
    // липким failure. infra/timeout/harness/config в метрику не идут.
    if (!isMeasurementRun(run)) continue
    ;(reps[run.task] ??= []).push(extractMetric(run.metrics, provider, metricKey))
    solved[run.task] = (solved[run.task] ?? 0) + (run.success ? 1 : 0)
  }
  for (const [key, pair] of byTaskRep) {
    if (!pair.mismatch) orderedTokenPairs.push({ a: pair.A, b: pair.B })
  }
  // Д7 (S21): гард петель получает сырой вход/итерации/успех
  const rawPairs = []
  for (const [key, pair] of byTaskRep) {
    if (pair.mismatch) continue
    const [t, r] = key.split("|")
    const a = runs.find(x => x.task === t && String(x.rep) === r && x.arm === "A")
    const b = runs.find(x => x.task === t && String(x.rep) === r && x.arm === "B")
    if (a && b) rawPairs.push({
      a: { in: a.metrics?.inputTokens ?? null, iter: a.metrics?.iterations ?? null, ok: a.success, end: a.metrics?.endReason ?? "" },
      b: { in: b.metrics?.inputTokens ?? null, iter: b.metrics?.iterations ?? null, ok: b.success, end: b.metrics?.endReason ?? "" },
    })
  }
  const medianA = perTaskMedian(repsA), medianB = perTaskMedian(repsB)
  const guardStopIndex = budgetLoopGuardIndex(rawPairs)
  // Вторичный гард (X11: "без роста неудачных правок" — rule.guardMetricKey):
  // считается ТОЙ ЖЕ парной медианой, что и основная метрика, просто на
 // другом metricKey; "хуже" для failedEditRate — это рост (median % > 0).
  let secondaryWorsened = false
  if (experiment.rule.guardMetricKey) {
    const secA = {}, secB = {}
    for (const run of runs) {
      const reps = run.arm === "A" ? secA : secB
      if (!isMeasurementRun(run)) continue
      ;(reps[run.task] ??= []).push(extractMetric(run.metrics, provider, experiment.rule.guardMetricKey))
    }
    const { percents } = pairedPercentsByTask(perTaskMedian(secA), perTaskMedian(secB))
    const med = percents.length ? percents.slice().sort((a, b) => a - b)[Math.floor(percents.length / 2)] : null
    // Гард по токенам (X3/X6/X10): методика, улучшившая основную метрику,
    // не принимается, если парная медиана эффективных токенов выросла больше
    // допуска guardTolerancePercent (по умолчанию 0 — как у X11).
    secondaryWorsened = med !== null && med > (experiment.rule.guardTolerancePercent ?? 0)
  }
  return { medianA, medianB, solvedByTaskA: solvedA, solvedByTaskB: solvedB, groupOfTask, guardStopIndex, totalTasks: Object.keys(groupOfTask).length, secondaryWorsened, servedByMismatches, mismatchExamples }
}

/* ------------------------------------------------------------------------ *
 * --dry: синтетические прогоны для ВСЕХ 12 экспериментов, через ТОТ ЖЕ    *
 * aggregate()/decideExperiment(), что и живой путь — проверяется логика   *
 * скрипта, не LLM (bench/README.md: "dry: true; они не являются измерением*
 * LLM"). Плюс демонстрация расписания (чередование рук) и защиты от петель*
 * на одном эксперименте (X1), как самостоятельная проверка этой ветки.    *
 * ------------------------------------------------------------------------ */
function runDry(tasks) {
  const provider = DEFAULT_PROVIDERS[0]
  const schedule = buildSchedule(tasks, REPS, { seed: 1 })
  console.log(`[--dry] расписание: ${schedule.length} запусков (` + schedule.slice(0, 6).map(s => `${s.task.id}/${s.arm}#${s.rep}`).join(", ") + ", ...)")
  const firstArms = schedule.filter(s => s.rep === 0).map(s => s.arm)
  const allSameBlock = firstArms.every(a => a === firstArms[0])
  console.log(`[--dry] чередование рук в rep#0: ${firstArms.join("")} (не единый блок: ${!allSameBlock})`)

  const decisions = []
  for (const experiment of EXPERIMENTS) {
    const methodologies = Array.isArray(experiment.methodology) ? experiment.methodology : [experiment.methodology]
    for (const methodology of methodologies) {
      const target = DRY_TARGET_OUTCOME[experiment.id]
      const runs = []
      for (const { task, rep, arm } of schedule) {
        const taskIndex = tasks.indexOf(task)
        const rng = syntheticRng(experiment.id, task.id, arm, rep)
        const usage = syntheticUsage({ expId: experiment.id, target, arm, taskIndex, rep, rng })
        // servedBy обязателен с Д9 (иначе каждая пара — served-by-mismatch и
        // dry выдавал «нужно больше данных» по всем экспериментам).
        runs.push({ task: task.id, group: task.group, arm, rep, success: usage.success, failureClass: usage.success ? "ok" : "model", metrics: { ...usage, servedBy: usage.servedBy ?? [{ providerId: provider.id, model: null, requests: 1 }] } })
      }
      const agg = aggregate(runs, experiment, provider)
      const ctx = { ...agg, resamples: RESAMPLES, rng: mulberry32(1), ruleVersion: RULE_VERSION, extra: { guardViolations: 0, secondaryWorsened: agg.secondaryWorsened, continuationCacheHitRate: median_(runs.filter(r => r.arm === "B").map(r => r.metrics.continuationCacheHitRate)), continuationCache: continuationCacheStats(runs, { knownCacheProviders: CACHE_PROVIDERS, rng: mulberry32(SEED + 1), ruleVersion: RULE_VERSION }) } }
      const decision = decideExperiment(experiment, ctx)
      const detail = summarizeDecision(experiment, decision)
      decisions.push({ id: experiment.id, methodology, status: decision.status, detail, updatedAt: new Date().toISOString() })
      console.log(`[--dry] ${experiment.id} (${methodology ?? "—"}): ожидалось ${target}, получено ${decision.status} — ${detail}`)
    }
  }
  return decisions
}
function median_(values) { const v = values.filter(Number.isFinite).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null }

/* ------------------------------------------------------------------------ *
 * ARCH7 7.7 -> S9b (§8.3, X4/X8/X11): самопроверка ОБЕИХ веток decideExperiment *
 * для трёх метрик, которых не было до S9b (guardViolations, continuation-     *
 * CacheHitRate, verifyOutputTokens). runDry() выше прогоняет каждый Xn только  *
 * по ОДНОЙ целевой ветке (DRY_TARGET_OUTCOME) — этого достаточно, чтобы       *
 * проверить decisions.json/REPORT-ARCH7-AB.md, но НЕ достаточно, чтобы        *
 * убедиться, что сама отказывающая ветка правила (не только принимающая)      *
 * физически срабатывает на этих трёх полях. Эта функция — отдельная          *
 * арифметическая самопроверка (как и весь --dry: bench/README.md "НЕ          *
 * измерение LLM"), не пишет в decisions.json/REPORT и не входит в вывод того   *
 * же формата — бросает Error при несовпадении ожидания.                       *
 * ------------------------------------------------------------------------ */
function selfCheckNewMetricBranches() {
  const baseMedians = (mult) => Object.fromEntries(["t1", "t2", "t3", "t4"].map(t => [t, 100 * mult]))
  const baseCtx = {
    medianA: baseMedians(1), medianB: baseMedians(0.7),
    solvedByTaskA: { t1: 3, t2: 3, t3: 3, t4: 3 }, solvedByTaskB: { t1: 3, t2: 3, t3: 3, t4: 3 },
    totalTasks: 4, resamples: 500, rng: mulberry32(7),
  }
  const cases = []
  // X4: 0 нарушений guards -> принято; >0 -> удалено (requireZero).
  const x4 = EXPERIMENTS.find(e => e.id === "X4")
  cases.push(["X4 guardViolations=0", decideExperiment(x4, { ...baseCtx, extra: { guardViolations: 0 } }).status, "принято"])
  cases.push(["X4 guardViolations=2", decideExperiment(x4, { ...baseCtx, extra: { guardViolations: 2 } }).status, "удалено"])
  // X8: доля попаданий в кэш у продолжений >= 90% -> принято; < 90% -> удалено (rateThreshold).
  const x8 = EXPERIMENTS.find(e => e.id === "X8")
  // Ревизия №5: вердикт X8 — по пулу обеих рук и разности B−A, с минимумом продолжений.
  const cc = (rateA, rateB, diffLower, diffUpper, requests = 30, pairedTasks = 6) => ({ A: { rate: rateA, requests, tasks: pairedTasks }, B: { rate: rateB, requests, tasks: pairedTasks }, pairedTasks, meanDiff: rateB - rateA, diffLower, diffUpper })
  cases.push(["X8 B=0.95, B−A CI > 0", decideExperiment(x8, { ...baseCtx, extra: { continuationCache: cc(0.4, 0.95, 0.3, 0.7) } }).status, "принято"])
  cases.push(["X8 B=0.95, но A тоже 0.95 (свойство провайдера)", decideExperiment(x8, { ...baseCtx, extra: { continuationCache: cc(0.95, 0.95, -0.05, 0.05) } }).status, "нужно больше данных"])
  cases.push(["X8 B=0.5, B−A CI ≤ 0", decideExperiment(x8, { ...baseCtx, extra: { continuationCache: cc(0.6, 0.5, -0.2, -0.01) } }).status, "удалено"])
  cases.push(["X8 B=0.95, B−A CI > 0, но токены выросли > 5%", decideExperiment(x8, { ...baseCtx, extra: { continuationCache: cc(0.4, 0.95, 0.3, 0.7), secondaryWorsened: true } }).status, "удалено"])
  cases.push(["X8 мало продолжений", decideExperiment(x8, { ...baseCtx, extra: { continuationCache: cc(0.4, 0.95, 0.3, 0.7, 3) } }).status, "нужно больше данных"])
  // X11: −20% verifyOutputTokens без роста failedEditRate -> принято;
  // тот же выигрыш по verifyOutputTokens, но рост failedEditRate -> удалено
  // (secondaryGuardOk из guardMetricKey — вторичный защитный порог).
  const x11 = EXPERIMENTS.find(e => e.id === "X11")
  cases.push(["X11 verifyOutputTokens -30%, failedEditRate не хуже", decideExperiment(x11, { ...baseCtx, extra: { secondaryWorsened: false } }).status, "принято"])
  cases.push(["X11 verifyOutputTokens -30%, failedEditRate хуже", decideExperiment(x11, { ...baseCtx, extra: { secondaryWorsened: true } }).status, "удалено"])
  // Токенный гард X6: выигрыш по основной метрике, но рост эффективных
  // токенов сверх допуска -> удалено. У X3/X10 с ревизии 2026-12-05 токены —
  // основная метрика (pairedPercent −10 %), разведочные вызовы — вторичная.
  for (const id of ["X6"]) {
    const x = EXPERIMENTS.find(e => e.id === id)
    cases.push([`${id} основная метрика лучше, токены не выросли`, decideExperiment(x, { ...baseCtx, extra: { secondaryWorsened: false } }).status, "принято"])
    cases.push([`${id} основная метрика лучше, токены выросли`, decideExperiment(x, { ...baseCtx, extra: { secondaryWorsened: true } }).status, "удалено"])
  }
  let failed = 0
  for (const [label, got, want] of cases) {
    const ok = got === want
    if (!ok) failed++
    console.log(`[--dry][self-check X4/X8/X11] ${label}: ${got}${ok ? "" : ` (ожидалось ${want})`}`)
  }
  if (failed) throw new Error(`[--dry] самопроверка веток X4/X8/X11 провалена: ${failed} из ${cases.length} случаев не совпали с ожиданием`)
  console.log(`[--dry][self-check X4/X8/X11] все ${cases.length} случаев (обе ветки по каждой из трёх метрик) совпали с ожиданием.`)
}

function summarizeDecision(experiment, decision) {
  if (decision.status === "нужно больше данных") return decision.reason ?? "недостаточно валидных пар задач"
  if (decision.economy) {
    const { medianPercent, boot, usedTasks } = decision.economy
    return `мед. ${medianPercent?.toFixed(1)}%, 90%-верх.бутстреп ${boot?.upper?.toFixed?.(1) ?? "—"}%, n=${usedTasks?.length ?? "—"}; качество: ${decision.quality?.ok ? "не хуже" : "регрессия"}`
  }
  if (decision.rate !== undefined) return `доля попаданий ${(decision.rate * 100).toFixed(1)}% (порог ${(decision.minRate * 100).toFixed(0)}%)`
  if (decision.perGroup) return Object.entries(decision.perGroup).map(([g, e]) => `${g}: ${e.status}${e.medianPercent !== undefined ? ` (${e.medianPercent?.toFixed(1)}%)` : ""}`).join("; ")
  return "см. JSON результатов"
}

/* ------------------------------------------------------------------------ *
 * S21, Д23: интерим-решение для досрочной остановки. Считает ТОТ ЖЕ вердикт
 * decideExperiment(), что и финал (те же aggregate → те же правила, тот же
 * seed из result.json), но на НАКОПЛЕННЫХ прогонах. Вызывается ТОЛЬКО на
 * границах повторов (когда rep завершён целиком — все задачи×руки расписания
 * этого rep записаны): максимум REPS-1 промежуточных взглядов, и каждый
 * валидный взгляд — это полное спаренное сравнение всех задач на свежем rep.
 *
 * Защита от инфляции ошибки многократных взглядов:
 *  - «принято» на интериме требует УЖЕ более сильного доказательства, чем
 *    финал: бутстреп-границы 97.5%/2.5% вместо 90%-интервала (ctx.interimStrict
 *    → economyDecision upperP/lowerP). Из upper(0.975)<0 следует upper(0.95)<0,
 *    из lower(0.025)>0 следует lower(0.05)>0: интерим-стоп ⇒ финальный вердикт
 *    на тех же данных имеет ТОТ ЖЕ статус (проверяется тестом Д23);
 *    2026-12-05, правило v2: финал сам 97.5%/2.5% — интерим совпадает с ним
 *    (инвариант «интерим-стоп ⇒ тот же финальный статус» сохраняется);
 *  - «принято» требует usedTasks ≥ INTERIM_MIN_TASKS+2 либо ПОЛНОЕ покрытие
 *    задач области правила (для X2: 1 long-1 + 6 short = весь scoped-набор);
 *  - «удалено» (no-gain/harmful) требует usedTasks ≥ INTERIM_MIN_TASKS;
 *  - статус «нужно больше данных» НИКОГДА не останавливает (это приказ
 *    добрать пары, не вердикт).
 * Пер-видовая политика: aaCalibration (X0) не останавливается вовсе;
 * rateThreshold (X8) — только «принято» (удаление методики из дефолтов
 * требует полных данных); splitTaskGroups (X2) — «принято» только при полном
 * покрытии scoped-задач (группа long-1 имеет minTasks=1 — один rep тонковат
 * для удаления), «удалено» — как обычно.
 * Возврат: { stop, decision, reasonCode, usedTasks, note }.
 * ------------------------------------------------------------------------ */
function interimDecisionStop(runs, experiment, providers, primaryProvider) {
  const agg = aggregate(runs, experiment, primaryProvider, providers)
  // фактический провайдер и effort — как в финальном пути (Д22), чтобы
  // интерим-стоп и финальный вердикт на одних данных совпадали детерминированно
  const actualProviderIds = [...new Set(runs.flatMap(r => Array.isArray(r.metrics?.servedBy) ? r.metrics.servedBy.map(s => s.providerId) : []))]
  const actualProvider = actualProviderIds.length === 1 ? providers.find(p => p.id === actualProviderIds[0]) ?? primaryProvider : primaryProvider
  const effortSupported = runs.flatMap(r => Array.isArray(r.metrics?.requestUsage) ? r.metrics.requestUsage.map(u => u.effortSupported) : [])
  const requiresCheck = experimentRequiresCheck(experiment.requires, { provider: actualProvider, effortSupported: effortSupported.length ? effortSupported.some(Boolean) : undefined })
  if (!requiresCheck.ok) return { stop: false, note: `интерим: not-applicable (${requiresCheck.reasonCode}) — не останавливаем, финал вынесет вердикт` }
  const continuationCacheHitRateB = median_(runs.filter(r => r.arm === "B").map(r => r.metrics?.continuationCacheHitRate))
  const rng = mulberry32(SEED)
  const ctx = { ...agg, resamples: RESAMPLES, rng, interimStrict: true, ruleVersion: RULE_VERSION, extra: { guardViolations: runs.reduce((s, r) => s + (r.metrics.guardViolations ?? 0), 0), secondaryWorsened: agg.secondaryWorsened, continuationCacheHitRate: continuationCacheHitRateB, continuationCache: continuationCacheStats(runs, { knownCacheProviders: CACHE_PROVIDERS, rng: mulberry32(SEED + 1), ruleVersion: RULE_VERSION }) } }
  const decision = decideExperiment(experiment, ctx)
  const rule = experiment.rule
  if (rule.kind === "aaCalibration") return { stop: false, decision, note: "интерим: X0-калибровка — досрочная остановка не применяется" }
  // X8 (rateThreshold): метрика — медиана по всем B-прогонам, usedTasks к ней
  // не применим; стоп по «принято» с запасом +0.03 к порогу (медиана на
  // границе rep уже считается по всем задачам набора), «удалено» — только
  // финалом (удаление методики из дефолтов требует полных данных).
  if (rule.kind === "rateThreshold") {
    const rate = decision.rate
    const stop = decision.status === "принято" && Number.isFinite(rate) && rate >= rule.minRate + 0.03
    return { stop, decision, usedTasks: null, reasonCode: decision.status === "принято" ? "accepted" : "rate-below", note: `интерим: ${decision.status}, hitRate=${Number.isFinite(rate) ? rate.toFixed(3) : "?"} — ${stop ? "СТОП: принят с запасом" : "продолжаем"}` }
  }
  // Статус для стопа: «удалено» бывает ДВУХ родов — экономическое
  // доказательство (no-gain/harmful из economy-решения) и guard-удаление
  // (quality-регрессия/гарды при принятой экономии). Guard-удаление на
  // частичных данных нестабильно (CMH на неполных повторах консервативен) —
  // досрочно НЕ останавливаем, расписание продолжится и финал решит.
  const economyRc = decision.reasonCode ?? null
  let statusRc
  if (decision.status === "принято") statusRc = "accepted"
  else if (decision.status === "удалено" && (economyRc === "no-gain" || economyRc === "harmful")) statusRc = economyRc
  else if (decision.status === "удалено") statusRc = "guard-removal"
  else statusRc = "inconclusive"
  // сколько задач реально вошло в сравнение (для scoped-правил — только scoped)
  const usedTasks = decision.economy?.usedTasks?.length
    ?? (decision.perGroup ? Object.values(decision.perGroup).reduce((s, g) => s + (g.usedTasks?.length ?? 0), 0) : null)
  if (usedTasks === null || usedTasks < INTERIM_MIN_TASKS) return { stop: false, decision, reasonCode: statusRc, usedTasks, note: `интерим: ${decision.status}, задач в сравнении ${usedTasks ?? 0} < ${INTERIM_MIN_TASKS}` }
  // Полное покрытие области правила: все scoped-задачи уже в сравнении.
  // Для splitTaskGroups (X2) — сумма задач всех групп; его «принято»
  // требует полного покрытия (группа long-1 имеет minTasks=1 — один rep
  // для «принято» тонковат), «удалено» — только финалом.
  const inScope = t => rule.scope && rule.scope !== "all" ? (agg.groupOfTask?.[t] ?? t) === rule.scope : true
  const scopedTotal = rule.groups
    ? Object.keys(agg.groupOfTask).filter(t => rule.groups.some(g => g.match(t, agg.groupOfTask?.[t]))).length
    : Object.keys(agg.groupOfTask).filter(inScope).length
  const fullCoverage = usedTasks >= scopedTotal
  const stopCodes = new Set(["accepted", "no-gain", "harmful"])
  if (!stopCodes.has(statusRc)) return { stop: false, decision, reasonCode: statusRc, usedTasks, note: `интерим: ${decision.status} (${statusRc}), задач в сравнении ${usedTasks}` }
  let stop = false, why = ""
  if (statusRc === "accepted") {
    const enough = usedTasks >= INTERIM_MIN_TASKS + 2 || fullCoverage
    if (rule.kind === "splitTaskGroups") { stop = fullCoverage; why = "X2: принято при полном покрытии scoped-задач" }
    else { stop = enough; why = "принято на интериме (строгий порог 97.5%)" }
  } else if (rule.kind === "splitTaskGroups") {
    stop = false; why = "X2: удаление только по полным данным"
  } else {
    stop = true; why = `${statusRc} на интериме: CI уходит от 0 в сторону вреда`
  }
  // 2026-12-05 (X13 klio): интерим-стоп по «принято»/«удалено» при НЕоткалиброванном
  // правиле обрывал расписание, а финальный гейт тут же понижал вердикт до
  // «нужно больше данных» (rule-uncalibrated) — стоп без решения. Теперь
  // интерим проходит тот же гейт: не откалибровано на этих задачах×повторах —
  // продолжаем добирать повторы (калибровка с ростом повторов может пройти).
  if (stop) {
    const gated = applyCalibrationGate(experiment.id, decision, runs, providers)
    if (gated.reasonCode === "rule-uncalibrated") { stop = false; why = `${why}; но правило не откалибровано (${gated.reason}) — продолжаем` }
  }
  const med = decision.economy?.medianPercent ?? Object.values(decision.perGroup ?? {}).map(g => g.medianPercent).find(v => v !== undefined && v !== null)
  return { stop, decision, reasonCode: statusRc, usedTasks, note: `интерим: ${decision.status} (${statusRc}), задач в сравнении ${usedTasks}${med !== undefined && med !== null ? `, мед. ${med.toFixed(1)}%` : ""} — ${stop ? `СТОП: ${why}` : `продолжаем: ${why}` }` }
}


async function runLiveExperiment(config, experimentId, tasks, destination) {
  const experiment = EXPERIMENTS.find(e => e.id === experimentId)
  if (!experiment) throw new Error(`Неизвестный эксперимент ${experimentId}; допустимые: ${EXPERIMENTS.map(e => e.id).join(", ")}`)
  // 2026-12-05: снятый эксперимент (status: "dropped") не гоняется вживую — платные прогоны без смысла
  const dropped = droppedExperimentReason(experimentId)
  if (dropped && !flag("--allow-dropped")) throw new Error(`${experimentId} снят с замера (${dropped}); пересчёт старых данных — --recompute, принудительно — --allow-dropped`)
  if (!config.arms?.A?.command || !config.arms?.B?.command) throw new Error("Нужны config.arms.A.command и config.arms.B.command (по образцу bench/README.md)")
  const providers = validateProviders(config.providers, { requireLive: true, cacheFreeOnly: config.cacheFreeOnly === true })
  const primaryProvider = providers.find(p => p.supportsCache) ?? providers[0]
  // S21, Д4 (предохранитель): основная метрика эксперимента должна быть
  // ДОСТИЖИМОЙ у обеих рук ДО запуска. Для X11 (verifyOutputTokens) это значит,
  // что у обеих рук заданы MCP_BENCH_HOOKS — в s20 у руки A хука не было,
  // verifyOutputTokens(A) всегда 0, percentDiff(0, …) = null и валидных пар 0
  // (эксперимент честно «прошёл» 48 прогонов, не измерив ничего).
  if (experimentId === "X11") {
    for (const arm of ["A", "B"]) {
      if (!config.arms[arm].env?.MCP_BENCH_HOOKS) {
        throw new Error(`конфиг руки ${arm} не может дать метрику verifyOutputTokens: у ${arm} нет MCP_BENCH_HOOKS (S21 Д4; рука A обязана быть PostToolUse-хуком с той же командой проверки, что у B)`)
      }
    }
    // S22: хук доставлен, но команда молчит при успехе → хаб не дописывает
    // блок «[хук …]», verifyOutputTokens = 0 у обеих рук (klio X11: 60/60).
    const silent = await verifyHookCommandsObservable(config)
    if (silent.length) throw new Error(`конфиг X11 не может дать метрику verifyOutputTokens: ${silent.join("; ")}`)
  }
  // X17: рука B — MCP_BENCH_DREX=1, рука A — без него; прогрев индекса одинаков в обеих.
  if (experiment.armDelivery === "drex") {
    if (config.arms.B.env?.MCP_BENCH_DREX !== "1" || config.arms.A.env?.MCP_BENCH_DREX === "1") throw new Error("конфиг X17: MCP_BENCH_DREX=1 должен быть только у руки B")
    if (config.arms.A.env?.MCP_BENCH_INDEX_WARM !== config.arms.B.env?.MCP_BENCH_INDEX_WARM) throw new Error("конфиг X17: MCP_BENCH_INDEX_WARM должен совпадать в руках (одинаковый прогрев индекса)")
  }
  // S21, Д16 п.3 (manipulation check): если у A и B одинаковая конфигурация
  // методик (env-руки), эксперимент не запускается вовсе — «руки не
  // различаются». Проверка по ДЕЙСТВИТЕЛЬНО доставленной руке выполняется
  // после каждого прогона по metrics.effectiveConfig (см. цикл ниже), здесь —
  // быстрый статический контроль конфига.
  {
    const armExperiments = arm => (config.arms[arm].env?.MCP_HUB_EXPERIMENT ?? "").split(",").map(s => s.trim()).filter(Boolean).sort().join(",")
    const armHooks = arm => (config.arms[arm].env?.MCP_BENCH_HOOKS ?? null)
    const armMode = arm => (config.arms[arm].env?.MCP_BENCH_MODE ?? null)
    const armDrex = arm => (config.arms[arm].env?.MCP_BENCH_DREX ?? null)
    const experimentsDiffer = armExperiments("A") !== armExperiments("B")
    const hooksDiffer = armHooks("A") !== armHooks("B")
    const modeDiffer = armMode("A") !== armMode("B")
    const drexDiffer = armDrex("A") !== armDrex("B")
    // X0 (aaMode) — СОЗНАТЕЛЬНО одинаковые руки (калибровка, Д17): пропуск.
    if (!experimentsDiffer && !hooksDiffer && !modeDiffer && !drexDiffer && !config.aaMode) {
      throw new Error(`руки не различаются: A и B имеют одинаковые env (MCP_HUB_EXPERIMENT/MCP_BENCH_HOOKS/MCP_BENCH_MODE) — это A/A-прогон, живой A/B отказано (S21 Д16; главный дефект s20: 11 из 13 строк были именно такими)`)
    }
  }
  // S21, Д17: блочная рандомизация по seed (в result.json)
  let schedule = buildSchedule(tasks, REPS, { seed: SEED })
  const runs = []
  let stoppedEarly = null
  // verify2 (--resume DIR): докат прерванного эксперимента без потери уже
  // собранных прогонов. runs.json пишется после КАЖДОГО прогона (строка ниже в
  // цикле) — это готовый чекпоинт. При --resume уже завершённые прогоны прошлой
  // попытки (успешные И провальные — провал тоже результат измерения) исключаются
  // из расписания, недостающие дописываются в общий массив runs; записи, не
  // входящие в текущее расписание, отбрасываются. Чередование рук сохраняется:
  // расписание детерминировано, докат идёт по нему же, просто без повторов.
  const resumeDirArg = option("--resume", null)
  // S21, Д23: --resume толерантен к отсутствию чекпоинта — очередь теперь
  // передает --resume всегда (идемпотентный рестарт), и первый запуск
  // эксперимента без runs.json не должен падать.
  if (resumeDirArg && existsSync(resolve(resumeDirArg, `${experimentId}.runs.json`))) {
    const prevPath = resolve(resumeDirArg, `${experimentId}.runs.json`)
    const prevRuns = JSON.parse(readFileSync(prevPath, "utf8"))
    const schedKeys = new Set(schedule.map(s => `${s.task.id}|${s.arm}|${s.rep}`))
    // Ревизия №7: infra/timeout/harness-прогоны — не результат измерения;
    // раньше они после 2 ретраев записывались в runs.json и --resume считал
    // слот «готовым» (X0: 62 из 90 слотов). Теперь такие слоты переснимаются.
    let dropped = 0
    for (const r of prevRuns) {
      if (!schedKeys.has(`${r.task}|${r.arm}|${r.rep}`)) continue
      if (r.failureClass && NON_MEASUREMENT_CLASSES.has(r.failureClass) && r.failureClass !== "config") { dropped++; continue }
      runs.push(r)
    }
    if (dropped) console.log(`[resume] ${dropped} прогонов infra/timeout/harness отброшены — будут пересняты`)
    if (runs.length) {
      const done = new Set(runs.map(r => `${r.task}|${r.arm}|${r.rep}`))
      schedule = schedule.filter(s => !done.has(`${s.task.id}|${s.arm}|${s.rep}`))
      writeFileSync(resolve(destination, `${experimentId}.runs.json`), JSON.stringify(runs, null, 2))
      console.log(`[resume] ${runs.length} готовых прогонов загружено из ${prevPath}; осталось выполнить ${schedule.length}`)
    }
  } else if (resumeDirArg) {
    console.log(`[resume] чекпоинт не найден (${resolve(resumeDirArg, `${experimentId}.runs.json`)}) — запуск с нуля`)
  }
  for (let i = 0; i < schedule.length; i++) {
    const { task, rep, arm } = schedule[i]
    // s20: необязательная пауза между запусками расписания (ARCH7_AB_INTER_RUN_DELAY_MS,
    // по умолчанию 0 — поведение прежнее). Живой прогон s20 показал, что без пауз
    // запросы к nvidia сталкиваются с фоновой активностью самого хаба (пробы
    // провайдеров probes.intervalMs=60с + warmup делегирования), попадают в
    // LocalQuotaWaitError «Провайдер занят» (limits.maxConcurrent=2 у nvidia),
    // после чего ротация уводит ход на перегруженный/мёртвый эндпоинт и запуск
    // падает с нулевыми метриками. Пауза не меняет семантику измерения: запуски
    // расписания независимы (каждый в своём tmp-workspace и своём чате хаба),
    // она только разряжает совпадения по квоте провайдера.
    const interRunDelay = Number(process.env.ARCH7_AB_INTER_RUN_DELAY_MS ?? 0)
    if (i > 0 && interRunDelay > 0) await new Promise(r => setTimeout(r, interRunDelay))
    const armConfig = config.arms[arm]
    // S21, Д12: провалы infra (нет метрик/ошибка API хаба) — НЕ провал модели:
    // автоповтор до 2 раз с паузой; после повторов провал фиксируется с классом.
    let run = null
    for (let attempt = 0; attempt <= 2; attempt++) {
      if (attempt > 0) {
        console.log(JSON.stringify({ experiment: experimentId, task: task.id, arm, rep, retry: attempt, reason: "infra" }))
        await new Promise(r => setTimeout(r, Number(process.env.ARCH7_AB_INFRA_RETRY_DELAY_MS ?? 15_000)))
      }
      run = await runLive({ task, arm, rep, armConfig, provider: primaryProvider, experiment, destination })
      if (run.failureClass !== "infra") break
    }
    runs.push(run)
    writeFileSync(resolve(destination, `${experimentId}.runs.json`), JSON.stringify(runs, null, 2))
    console.log(JSON.stringify({ experiment: experimentId, task: task.id, arm, rep, success: run.success, failureClass: run.failureClass }))
    // S21, Д16 п.3: расхождение доставленной руки с конфигом — остановка
    // эксперимента; вердикт не выносится (config-invalid блокирует приёмку
    // раунда, это дефект стенда, а не методики).
    if (run.failureClass === "config") {
      stoppedEarly = { reason: "config-invalid", atTask: task.id, atRep: rep, detail: run.configMismatch }
      break
    }
    // X17: пакет пуст у DREX_EMPTY_STOP_RUNS прогонов руки B подряд (после автоповторов) —
    // рука B фактически не доставлена: config-invalid.
    if (experiment.armDelivery === "drex" && arm === "B" && drexEmptyStreak(runs) >= DREX_EMPTY_STOP_RUNS) {
      stoppedEarly = { reason: "config-invalid", atTask: task.id, atRep: rep, detail: `X17: ${DREX_EMPTY_STOP_RUNS} прогона руки B подряд без пакета Drex (последняя причина: ${run.metrics?.drex?.fallbackReason ?? "?"}) — рука B не доставлена` }
      break
    }
    // 2026-12-05 (манипуляционная проверка срабатывания): первые ACTIVATION_PROBE_RUNS
    // измеренных прогонов руки B без единой активации методики — A/A по факту, дальше не тратим ключи.
    if (activationProbeFailed(experiment, runs)) {
      stoppedEarly = { reason: "activation-missing", atTask: task.id, atRep: rep, detail: `${ACTIVATION_PROBE_RUNS} измеренных прогонов руки B без срабатывания ${experiment.activation.names.join("/")} — методика не срабатывает на этих задачах` }
      break
    }
    // Защита от петель (ТЗ §8.3) проверяется по уже собранным парам той же задачи/повтора.
    // S21, Д7: с успехом/endReason (петля — только провал B или лимит).
    const paired = runs.filter(r => r.task === task.id && r.rep === rep)
    if (paired.length === 2) {
      const pa = paired.find(x => x.arm === "A"), pb = paired.find(x => x.arm === "B")
      const rawPair = {
        a: { in: pa.metrics?.inputTokens ?? null, iter: pa.metrics?.iterations ?? null, ok: pa.success, end: pa.metrics?.endReason ?? "" },
        b: { in: pb.metrics?.inputTokens ?? null, iter: pb.metrics?.iterations ?? null, ok: pb.success, end: pb.metrics?.endReason ?? "" },
      }
      // Д7: серия считается по ПОСЛЕДНИМ 3 РАЗНЫМ парам (скользящее окно),
      // не по утроению текущей — одна тяжёлая пара не останавливает эксперимент.
      const lastPairs = []
      for (const key of [...new Set(runs.map(x => `${x.task}|${x.rep}`))].slice(-3)) {
        const [t, rr] = key.split("|")
        const pa = runs.find(x => x.task === t && String(x.rep) === rr && x.arm === "A")
        const pb = runs.find(x => x.task === t && String(x.rep) === rr && x.arm === "B")
        if (pa && pb) lastPairs.push({
          a: { in: pa.metrics?.inputTokens ?? null, iter: pa.metrics?.iterations ?? null, ok: pa.success, end: pa.metrics?.endReason ?? "" },
          b: { in: pb.metrics?.inputTokens ?? null, iter: pb.metrics?.iterations ?? null, ok: pb.success, end: pb.metrics?.endReason ?? "" },
        })
      }
      if (lastPairs.length === 3 && budgetLoopGuardIndex(lastPairs) !== null) { stoppedEarly = { reason: "budget-loop-guard", atTask: task.id, atRep: rep }; break }
    }
    // S21, Д23: досрочная остановка по решению — проверяется ТОЛЬКО на
    // границах повторов (после ПОСЛЕДНЕЙ пары rep в расписании: все задачи
    // этого повтора уже записаны), максимум REPS-1 промежуточных взглядов.
    // Статус «нужно больше данных» никогда не останавливает (это приказ
    // добрать пары, не вердикт).
    if (EARLY_STOP && i + 1 < schedule.length && schedule[i].rep !== schedule[i + 1].rep) {
      const interim = interimDecisionStop(runs, experiment, providers, primaryProvider)
      console.log(JSON.stringify({ experiment: experimentId, interimAfterRep: schedule[i].rep, status: interim.decision?.status ?? null, reasonCode: interim.reasonCode ?? null, usedTasks: interim.usedTasks ?? null, stop: interim.stop }))
      if (interim.stop) {
        stoppedEarly = { reason: "decision-early-stop", atTask: task.id, atRep: rep, detail: interim.note, decision: interim.decision }
        break
      }
    }
  }
  const agg = aggregate(runs, experiment, primaryProvider, providers)
  // S21, Д22: предусловия по ФАКТИЧЕСКОМУ провайдеру (после прогона — по
  // servedBy; до первого прогона — по primaryProvider конфига). Провайдер без
  // кэша не может ни доказать, ни опровергнуть кэш-методики (X1/X8/X9):
  // вердикт not-applicable-model, а не «нужно больше данных».
  const actualProviderIds = [...new Set(runs.flatMap(r => Array.isArray(r.metrics?.servedBy) ? r.metrics.servedBy.map(s => s.providerId) : []))]
  const actualProvider = actualProviderIds.length === 1 ? providers.find(p => p.id === actualProviderIds[0]) ?? primaryProvider : primaryProvider
  const effortSupported = runs.flatMap(r => Array.isArray(r.metrics?.requestUsage) ? r.metrics.requestUsage.map(u => u.effortSupported) : [])
  const requiresCheck = experimentRequiresCheck(experiment.requires, { provider: actualProvider, effortSupported: effortSupported.length ? effortSupported.some(Boolean) : undefined })
  if (!requiresCheck.ok) {
    const decision = { status: "нужно больше данных", reasonCode: requiresCheck.reasonCode, reason: requiresCheck.reason }
    return { ...RULE_META, experiment, decision, runs, stoppedEarly, provider: actualProvider, seed: SEED }
  }
  // X8 (§8.3, rateThreshold): continuationCacheHitRate должен попасть в ctx.extra
  // и для живого прогона, не только для --dry (runDry строкой выше считает его
  // через median_ по ветке B) — иначе decideExperiment для X8 всегда вернёт
  // "нужно больше данных", даже когда hub-agent.mjs уже отдаёт метрику (S9b).
  const continuationCacheHitRateB = median_(runs.filter(r => r.arm === "B").map(r => r.metrics.continuationCacheHitRate))
  // S21, Д10: rng детерминирован (seed в result.json); Д17: X0 — A/A-калибровка
  const rng = mulberry32(SEED)
  let aaCalibrationResult = null
  if (experimentId === "X0" || config.aaMode) {
    const percentsByPair = []
    for (const [key, pair] of Object.entries(pairTokenPercents(runs, providers))) percentsByPair.push(pair)
    // Ревизия №2: FP-rate правила — прогоном economyDecision на A/A-ресэмплах
    // (размер выборки = число задач эксперимента), а не доля |Δ| > 15 %.
    const nTasks = new Set(runs.map(r => r.task)).size
    aaCalibrationResult = aaCalibration(percentsByPair.filter(p => p !== null), { nTasks, rng: mulberry32(SEED + 2), resamples: 1000, ruleVersion: RULE_VERSION })
  }
  const ctx = { ...agg, resamples: RESAMPLES, rng, ruleVersion: RULE_VERSION, extra: { guardViolations: runs.reduce((s, r) => s + (r.metrics.guardViolations ?? 0), 0), secondaryWorsened: agg.secondaryWorsened, continuationCacheHitRate: continuationCacheHitRateB, aaCalibration: aaCalibrationResult, continuationCache: continuationCacheStats(runs, { knownCacheProviders: CACHE_PROVIDERS, rng: mulberry32(SEED + 1), ruleVersion: RULE_VERSION }) } }
  // Срабатывание методики (activation): у руки B 0 активаций или доля ниже minShare — эксперимент недействителен.
  const ruled = applyActivationGate(applyCalibrationGate(experimentId, decideExperiment(experiment, ctx), runs, providers), activationSummary(experiment, runs))
  // --smoke (1 повтор) — проверка стенда, не измерение: вердикт не выносится,
  // иначе X0 c n=2 давал «удалено» и мог попасть в отчёт/калибровку.
  const decision = SMOKE ? { id: ruled.id, methodology: ruled.methodology, status: "нужно больше данных", reasonCode: "smoke", reason: "smoke-прогон (1 повтор): вердикт не выносится", uncalibratedDecision: ruled, quality: ruled.quality, ...(ruled.activation ? { activation: ruled.activation } : {}) } : ruled
  return { ...RULE_META, experiment, decision, runs, stoppedEarly, provider: actualProvider, seed: SEED, servedByMismatches: agg.servedByMismatches, mismatchExamples: agg.mismatchExamples, aaCalibration: aaCalibrationResult, ...(experiment.armDelivery === "drex" ? { drexSummary: drexArmSummary(runs) } : {}), ...(experiment.id === "X18" ? { armSummary: armTokenSummary(runs) } : {}) }
}

/**
 * Ревизия №2: вердикты X1..X12 выносятся только на откалиброванных правилах.
 * Источник калибровки — X0.result.json (--calibration FILE, по умолчанию в
 * каталоге --output). Нет файла или X0 не прошёл → «принято»/«удалено»
 * понижаются до «нужно больше данных» с reasonCode rule-uncalibrated
 * (исходный вердикт сохраняется в uncalibratedDecision). Обход — флаг
 * --allow-uncalibrated (явный, пишется в решение).
 */
function applyCalibrationGate(experimentId, decision, runs = [], providers = null) {
  if (experimentId === "X0" || decision.status === "нужно больше данных") return decision
  const file = resolve(option("--calibration", resolve(option("--output", resolve(root, "bench-results", "arch7-ab")), "X0.result.json")))
  let x0Result = null, x0PairedPercents = null
  try { x0Result = JSON.parse(readFileSync(file, "utf8")) } catch {}
  // 2026-12-05: A/A-пары X0 (рядом с X0.result.json) — калибровка под задачи×повторы эксперимента
  try {
    const x0Runs = JSON.parse(readFileSync(resolve(dirname(file), "X0.runs.json"), "utf8"))
    if (providers) x0PairedPercents = Object.values(pairTokenPercents(x0Runs.filter(r => isMeasurementRun(r)), providers))
  } catch {}
  return calibrationGateDecision({ experimentId, decision, x0Result, x0PairedPercents, expRuns: runs, rng: mulberry32(SEED + 3), allowUncalibrated: flag("--allow-uncalibrated"), file, ruleVersion: RULE_VERSION })
}

/** S21, Д17: парные проценты A/B по фактическим провайдерам (для X0-калибровки). */
function pairTokenPercents(runs, providers) {
  const byTaskRep = new Map()
  for (const run of runs) {
    const key = `${run.task}|${run.rep}`
    const pair = byTaskRep.get(key) ?? {}
    pair[run.arm] = effectivePaidInputTokensServed(run.metrics, providers).value
    byTaskRep.set(key, pair)
  }
  const out = {}
  for (const [key, pair] of byTaskRep) {
    if (Number.isFinite(pair.A) && Number.isFinite(pair.B) && pair.A > 0) out[key] = (pair.B - pair.A) / pair.A * 100
  }
  return out
}

/* ------------------------------------------------------------------------ *
 * main                                                                     *
 * ------------------------------------------------------------------------ */
/**
 * S21, Д10 (РП-1 критерий 2): пересчёт вердикта по СОБРАННЫМ прогонам прошлых
 * раундов новыми правилами (без живых запусков). Читает <dir>/<X>.runs.json,
 * прогоняет aggregate()+decideExperiment() из ТЕКУЩЕГО кода и честно пишет:
 *  - statusBefore (вердикт старого раунда из <dir>/<X>.result.json, если есть);
 *  - servedByMismatches — сколько пар старый раунд сравнил при разных
 *    фактических провайдерах (Д8/Д9);
 *  - armConfigCheck — руки A/B по env старых прогонов совпадали? (Д16: s20
 *    был A/A — пересчёт обязан это увидеть и не подтверждать «удалено»).
 */
async function recomputeExperiment(config, experimentId, sourceDir, tasks, destination) {
  const experiment = EXPERIMENTS.find(e => e.id === experimentId)
  if (!experiment) throw new Error(`Неизвестный эксперимент ${experimentId}`)
  const providers = validateProviders(config.providers, { requireLive: true, cacheFreeOnly: config.cacheFreeOnly === true })
  const primaryProvider = providers.find(p => p.supportsCache) ?? providers[0]
  const runsPath = resolve(sourceDir, `${experimentId}.runs.json`)
  if (!existsSync(runsPath)) throw new Error(`--recompute: нет ${runsPath}`)
  const runs = JSON.parse(readFileSync(runsPath, "utf8"))
  let statusBefore = null, decisionBefore = null
  const beforePath = resolve(sourceDir, `${experimentId}.result.json`)
  if (existsSync(beforePath)) {
    try {
      const before = JSON.parse(readFileSync(beforePath, "utf8"))
      const d = before?.decision ?? {}
      statusBefore = d.status ?? null
      const inner = d.uncalibratedDecision ?? d
      decisionBefore = { status: d.status ?? null, reasonCode: d.reasonCode ?? null, ruleVersion: before?.ruleVersion ?? 1, uncalibratedStatus: d.uncalibratedDecision?.status ?? null, medianPercent: inner.economy?.medianPercent ?? null, lower: inner.economy?.boot?.lower ?? null, upper: inner.economy?.boot?.upper ?? null, aaFalsePositiveRateEconomy: d.aaCalibration?.aaFalsePositiveRateEconomy ?? before?.aaCalibration?.aaFalsePositiveRateEconomy ?? null }
    } catch {}
  }
  // Д16: старые прогоны могли быть A/A — смотрим на наличие effectiveConfig
  // в метриках (s20 его не собирал) и на одинаковые env рук.
  const withEffectiveConfig = runs.filter(r => r.metrics?.effectiveConfig).length
  const armConfigCheck = withEffectiveConfig > 0
    ? "ok (effectiveConfig собран — раунд после S21)"
    : `unknown: ${runs.length} прогонов без effectiveConfig — раунд ДО S21 (s20 и старше): достоверность руки не подтверждаема, вердикты по методикам недействительны (Д16)`
  const agg = aggregate(runs, experiment, primaryProvider, providers)
  const continuationCacheHitRateB = median_(runs.filter(r => r.arm === "B").map(r => r.metrics?.continuationCacheHitRate))
  const rng = mulberry32(SEED)
  // 2026-12-05: пересчёт — тем же путём, что финал живого прогона: X0 —
  // A/A-калибровка (раньше recompute её не считал → X0 «нет валидных пар»),
  // прочие — через гейт калибровки (--calibration <X0.result.json>, рядом
  // X0.runs.json), всё одной версией правила RULE_VERSION.
  let aaCalibrationResult = null
  if (experimentId === "X0" || config.aaMode) {
    // как в живом пути X0 (runLiveExperiment): все пары, без фильтра — пересчёт v1 воспроизводит запись
    const percentsByPair = Object.values(pairTokenPercents(runs, providers))
    const nTasks = new Set(runs.map(r => r.task)).size
    aaCalibrationResult = aaCalibration(percentsByPair.filter(p => p !== null), { nTasks, rng: mulberry32(SEED + 2), resamples: 1000, ruleVersion: RULE_VERSION })
  }
  const ctx = { ...agg, resamples: RESAMPLES, rng, ruleVersion: RULE_VERSION, extra: { guardViolations: runs.reduce((s, r) => s + (r.metrics?.guardViolations ?? 0), 0), secondaryWorsened: agg.secondaryWorsened, continuationCacheHitRate: continuationCacheHitRateB, aaCalibration: aaCalibrationResult, continuationCache: continuationCacheStats(runs, { knownCacheProviders: CACHE_PROVIDERS, rng: mulberry32(SEED + 1), ruleVersion: RULE_VERSION }) } }
  const decision = applyActivationGate(applyCalibrationGate(experimentId, decideExperiment(experiment, ctx), runs, providers), activationSummary(experiment, runs))
  return { ...RULE_META, experiment, decision, runs, provider: primaryProvider, seed: SEED, recomputed: true, sourceDir, statusBefore, decisionBefore, armConfigCheck, servedByMismatches: agg.servedByMismatches, mismatchExamples: agg.mismatchExamples, aaCalibration: aaCalibrationResult }
}

async function main() {
  // S21, Д5/Д6: пер-экспериментный набор задач (X0/X2/X8/X9), если --tasks не задан
  const experimentIdOpt = option("--experiment", null)
  // S21, Д3-тер: --smoke — одиночный смоук-прогон проверки стенда (валидация
  // сбора метрик ДО пуска полной очереди); guard «не меньше 10 задач» (ТЗ
  // §8.3) для смоука сознательно пропускается — это не замер, а тест инструмента.
  const smoke = process.argv.includes("--smoke")
  const tasks = resolveTasks(option("--tasks", null) ?? (smoke ? "context-cache" : null), experimentIdOpt)
  const date = new Date().toISOString().replace(/[:.]/g, "-")
  const destination = resolve(option("--output", resolve(root, "bench-results", "arch7-ab", date)))
  mkdirSync(destination, { recursive: true })

  let decisions
  if (DRY) {
    decisions = runDry(tasks)
    selfCheckNewMetricBranches()
  } else {
    const configPath = option("--config", null)
    if (!configPath) throw new Error("Живой прогон требует --config (см. bench/README.md раздел «Живой A/B методик X1–X12»)")
    const config = JSON.parse(readFileSync(configPath, "utf8"))
    const experimentId = option("--experiment", null)
    if (!experimentId) throw new Error("Нужен --experiment X1..X12 (у разных экспериментов разные руки A/B)")
    // S21, Д10 (РП-1 критерий 2): --recompute DIR — пересчитать вердикт по
    // УЖЕ СОБРАННЫМ прогонам прошлых раундов (runs.json) НОВЫМИ правилами,
    // без единого живого запуска. Для таблицы пересчёта s20: каждое «удалено»
    // из отчёта s20 обязано либо подтвердиться, либо получить reasonCode.
    const recomputeDir = option("--recompute", null)
    if (recomputeDir) {
      const result = await recomputeExperiment(config, experimentId, recomputeDir, tasks, destination)
      // X9a/X9b пишутся из разных каталогов-источников: имя файла — по
      // последнему сегменту пути источника, чтобы не затирать друг друга.
      const srcName = resolve(recomputeDir).split("/").filter(Boolean).pop() ?? experimentId
      const outName = srcName.startsWith("X9") ? `${srcName}.recompute.json` : `${experimentId}.recompute.json`
      writeFileSync(resolve(destination, outName), JSON.stringify(result, null, 2))
      console.log(JSON.stringify({ experiment: experimentId, recomputed: true, ruleVersion: RULE_VERSION, status: result.decision.status, reasonCode: result.decision.reasonCode ?? null, statusBefore: result.statusBefore ?? null, servedByMismatches: result.servedByMismatches ?? 0 }, null, 2))
      decisions = [{ id: experimentId, methodology: option("--methodology", Array.isArray(result.experiment.methodology) ? result.experiment.methodology[0] : result.experiment.methodology), status: result.decision.status, detail: `recompute (rule v${RULE_VERSION}): ${summarizeDecision(result.experiment, result.decision)}`, updatedAt: new Date().toISOString() }]
    } else {
      const result = await runLiveExperiment(config, experimentId, tasks, destination)
      writeFileSync(resolve(destination, `${experimentId}.result.json`), JSON.stringify(result, null, 2))
      console.log(JSON.stringify({ experiment: experimentId, status: result.decision.status, stoppedEarly: result.stoppedEarly }, null, 2))
      decisions = [{ id: experimentId, methodology: option("--methodology", Array.isArray(result.experiment.methodology) ? result.experiment.methodology[0] : result.experiment.methodology), status: result.decision.status, detail: summarizeDecision(result.experiment, result.decision), updatedAt: new Date().toISOString() }]
    }
  }

  writeFileSync(resolve(destination, "decisions.json"), JSON.stringify(decisions, null, 2))
  const current = existsSync(REPORT_PATH) ? readFileSync(REPORT_PATH, "utf8") : ""
  const { markdown, untouched } = applyDecisionsToReport(current, decisions)
  const previewPath = resolve(destination, "REPORT-ARCH7-AB.preview.md")
  writeFileSync(previewPath, markdown)
  if (untouched.length) console.log(`Внимание: не найдены строки/блоки для: ${untouched.map(d => d.id).join(", ")} (отчёт не менялся для них)`)
  if (!DRY && UPDATE_REPORT) {
    writeFileSync(REPORT_PATH, markdown)
    console.log(`REPORT-ARCH7-AB.md обновлён (идемпотентно).`)
  } else {
    console.log(`Предпросмотр обновлённого отчёта: ${previewPath}${DRY ? " (--dry: исходный REPORT-ARCH7-AB.md НЕ изменён)" : " (добавьте --update-report, чтобы применить)"}`)
  }
  console.log(`Результаты: ${destination}`)
}

main().catch(e => { console.error("arch7-live-ab failed:", e); process.exitCode = 1 })
