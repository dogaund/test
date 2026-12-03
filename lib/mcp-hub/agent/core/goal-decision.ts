import path from "node:path"
import type { GoalKind, GoalSpec, CheckKind } from "./goal-spec"
import type { EffectReceipt } from "./effect-receipts"
import { processSucceeded, normalizeCwd, type ProcessOutcome } from "../../process-outcome"

/**
 * ТЗ V39-01/02/03 (P0): ЕДИНОЕ решение по цели — GoalDecision.
 *
 * Один reducer читает ФАКТЫ (квитанции эффектов, структурированные исходы
 * процессов, привязанные к странице веб-наблюдения, состояние трекера и
 * журнала действий) и выдаёт ОДИН статус, который одновременно определяет
 * ход (приём «yes»/Zero-Probe), состояние задания на диске, событие
 * интерфейса и отчёт. Отдельных разрешающих веток для `yes` и Zero-Probe нет:
 * оба пути спрашивают это же решение.
 *
 *  verified       — все обязательные доказательства есть для ТЕКУЩЕГО состояния;
 *  partial        — выполнено, но часть критериев недоказуема (нет браузера,
 *                   неоднозначная цель, неизвестный итоговый URL) — НЕ verified;
 *  needs_work     — модель может и должна доделать (нет эффекта, упала проверка…);
 *  blocked        — модель сама не исправит (обязательный браузер недоступен);
 *  needs_approval — нужен человек (read-only цель, а файлы изменены).
 *
 * Текст модели, успешный вызов класса write, закрытие трекера и отсутствие
 * языкового маркера изменения НЕ доказывают.
 */

export type GoalStatus = "verified" | "partial" | "needs_work" | "blocked" | "needs_approval"
export type CriterionStatus = "passed" | "failed" | "unavailable" | "unknown" | "not_required"

export interface GoalCriterion {
  criterionId: string
  kind: "answer" | "effect" | "check" | "web" | "tasks" | "actions" | "goal"
  status: CriterionStatus
  report: string
  /** ARCH5 §3.4 п.2: машинный код причины — по нему (а не по тексту report)
   *  CompletionPolicy выбирает отповедь. */
  code?: "unapplied-edit" | "web-static-missing"
}

export interface CheckFact {
  checkId: string
  kind: CheckKind
  command: string
  cwd: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  outcome: "passed" | "failed" | "unknown"
  /** Отпечаток состояния файлов цели на момент прогона. */
  revision: string
  /** Прогон относится к текущему состоянию (после него не было правок/отката). */
  current: boolean
  logRef?: string
  recordIndex: number
}

export interface WebFact {
  browserAvailable: boolean
  navigatedUrl: string | null
  finalUrl: string | null
  finalUrlSource: "result" | "request" | null
  inProject: boolean
  pageSegment: number | null
  console: "clean" | "errors" | "unknown" | "not_read"
  screenshot: boolean
  staticChecks: string[]
  /** ARCH5 §3.4 п.2: доступность наблюдений по состоянию исполнения —
   *  тексты пробы/отповеди строятся только по полям решения. */
  consoleAvailable: boolean
  screenshotAvailable: boolean
}

export interface GoalDecision {
  goalId: string
  kind: GoalKind
  status: GoalStatus
  reasons: string[]
  criteria: GoalCriterion[]
  effects: Array<{ path: string; changed: boolean; presentNow: boolean | null; related: boolean; source: EffectReceipt["source"] }>
  checks: CheckFact[]
  web?: WebFact
  /** Текущая ревизия файлов цели (отпечаток). */
  revision: string
  decidedAt: number
  /** Импортировано из старого persistSatisfied без доказательств. */
  legacy?: boolean
  /** ARCH5 §3.2.2: решение ПРИНЯТО как финал цели (Zero-Probe / «yes»).
   *  Вместе с фазой цели даёт производный done (core/goal/machine). */
  acceptedAt?: number
}

export interface GoalRecord {
  name: string
  args: string
  result: string
  isError?: boolean
  effects?: EffectReceipt[]
  processes?: ProcessOutcome[]
  visionPath?: "self" | "delegated" | "dropped"
}

export interface GoalWebContext {
  projectRoot: string
  /** Известные адреса превью проекта (настройка проекта / панель браузера чата). */
  previewUrls: readonly string[]
  /** Доступность по СОСТОЯНИЮ ИСПОЛНЕНИЯ (подключённые серверы), не по lazy-схемам. */
  browserAvailable: boolean
  consoleAvailable: boolean
  screenshotAvailable: boolean
  isNavigate: (name: string) => boolean
  isConsole: (name: string) => boolean
  isScreenshot: (name: string) => boolean
  /** Смена/создание/закрытие вкладки: дальнейшие наблюдения уже не о той странице. */
  isTabSwitch: (name: string) => boolean
  consoleResultHasErrors: (text: string) => boolean
  isWebPath: (absPath: string) => boolean
}

export interface GoalDecisionInput {
  spec: GoalSpec
  /** Записи окна цели в хронологическом порядке. */
  records: readonly GoalRecord[]
  /** Последнее СОДЕРЖАТЕЛЬНОЕ сообщение модели (не «yes»). */
  substantiveReply: string
  openTasks: number
  unresolvedActions: number
  hasUnappliedEditInReply: (text: string) => boolean
  /** Текущий sha256 файла на диске (null — нет файла; undefined — неизвестно). */
  diskSha: (absPath: string) => string | null | undefined
  web: GoalWebContext
  /** Попытка записи по классу вызова (только для УЖЕСТОЧЕНИЯ неоднозначной цели). */
  isWriteAttempt?: (name: string, args: string) => boolean
  isWebWriteAttempt?: (name: string, args: string) => boolean
  now?: number
}

/**
 * Вид цели для решения: из GoalSpec; наблюдаемые попытки записи могут его
 * только УЖЕСТОЧИТЬ (неоднозначный «ответ» с записями → правка; правка с
 * веб-записями → веб-правка), но никогда не ослабить: отсутствие записи,
 * «yes» и авто-пинок вид цели не понижают (ТЗ V39-01 п.1).
 */
function effectiveGoalKind(spec: GoalSpec, records: readonly GoalRecord[], isWebPath: (p: string) => boolean, isWriteAttempt?: GoalDecisionInput["isWriteAttempt"], isWebWriteAttempt?: GoalDecisionInput["isWebWriteAttempt"]): GoalKind {
  const live = records.filter(r => !r.isError)
  const webWrite = live.some(r => (r.effects ?? []).some(e => isWebPath(e.path)) || (isWebWriteAttempt?.(r.name, r.args) ?? false))
  const anyWrite = webWrite || live.some(r => (r.effects?.length ?? 0) > 0 || (isWriteAttempt?.(r.name, r.args) ?? false))
  if (spec.kind === "answer" && spec.confidence === "uncertain") return webWrite ? "web-change" : anyWrite ? "code-change" : "answer"
  if (spec.kind === "code-change" && webWrite) return "web-change"
  return spec.kind
}

const SEVERITY: Record<GoalStatus, number> = { verified: 0, partial: 1, needs_work: 2, needs_approval: 3, blocked: 4 }

/** Классификация команды проверки — по самой команде (наш вход), не по stdout. */
export function classifyCheckCommand(command: string): CheckKind | null {
  const c = command.trim()
  if (!c) return null
  if (/\b(?:vitest|jest|pytest|mocha|ava|playwright\s+test|go\s+test|cargo\s+test|dotnet\s+test|node\s+--test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?)\b/i.test(c)) return "test"
  if (/\b(?:tsc\b(?![^&|;]*--build)|typecheck|type-check|mypy|pyright)\b/i.test(c)) return "typecheck"
  if (/\b(?:eslint|biome\s+(?:lint|check)|ruff|flake8|golangci-lint|clippy|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?lint)\b/i.test(c)) return "lint"
  if (/\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|next\s+build|vite\s+build|cargo\s+build|go\s+build|tsc\s+--build|make(?:\s|$)|gradle\s+build|mvn\s+(?:package|install))\b/i.test(c)) return "build"
  return null
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ")
}

function shortHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }
  return h.toString(16).padStart(8, "0")
}

function fingerprint(state: ReadonlyMap<string, string | null>): string {
  if (!state.size) return "r0"
  return `r${shortHash([...state.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([p, s]) => `${p}=${s ?? "∅"}`).join("\n"))}`
}

function underRoot(absPath: string, root: string): boolean {
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "")
  const p = absPath.replace(/\\/g, "/")
  return p === r || p.startsWith(`${r}/`)
}

function relatedToTargets(absPath: string, spec: GoalSpec, root: string): boolean {
  if (!underRoot(absPath, root)) return false
  if (!spec.targets.length) return true
  const p = absPath.replace(/\\/g, "/").toLowerCase()
  return spec.targets.some(t => {
    const target = t.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()
    return p.endsWith(`/${target}`) || path.posix.basename(p) === path.posix.basename(target)
  })
}

/** Позитивное заявление «изменение не требуется» (одно лишь отсутствие маркера правки — НЕ no-op). */
const NOOP_CLAIM_RE = /(?:уже\s+(?:есть|установлен|равн|содерж|сделан|соответств|присутств|так|стоит|задан|выставлен)|изменени[йя]\s+не\s+(?:требу|нужн)|правк[аи]\s+не\s+(?:требу|нужн)|менять\s+(?:ничего\s+)?не\s+(?:нужно|требуется)|ничего\s+менять\s+не)|\b(?:already\s+(?:set|present|contains|done|exists|equals|is|has)|no\s+changes?\s+(?:are\s+)?(?:needed|required)|nothing\s+to\s+change)\b/i

const READ_TOOL_RE = /(?:^|__)(?:read[\w]*|get_file[\w]*|view[\w]*|cat|open_file|code_symbol|code_outline|grep[\w]*|search[\w]*)$/i

function recordMentions(record: GoalRecord, needle: string): boolean {
  if (!needle) return false
  const n = needle.replace(/\\/g, "/")
  const base = path.posix.basename(n)
  const args = record.args.replace(/\\\\/g, "/")
  return args.includes(n) || (base.length >= 3 && args.includes(base))
}

/** Итоговый URL страницы из ответа навигационного инструмента (Playwright/CDP). */
export function finalUrlFromNavigateResult(result: string): string | null {
  if (!result) return null
  const patterns = [
    /Page URL:\s*(\S+)/i,
    /^\s*\d+:\s*(\S+)\s*\[selected\]/im,
    /\bnavigated to\s+(\S+)/i,
    /"url"\s*:\s*"([^"]+)"/i,
    /\burl:\s*(\S+)/i,
  ]
  for (const re of patterns) {
    const m = result.match(re)
    if (m?.[1]) return m[1].replace(/[)\].,;]+$/, "")
  }
  return null
}

function requestedUrl(argsJson: string): string | null {
  try {
    const args = JSON.parse(argsJson || "{}") as Record<string, unknown>
    const raw = args.url ?? args.target ?? args.address ?? args.path
    return typeof raw === "string" && raw.trim() ? raw.trim() : null
  } catch { return null }
}

/**
 * Принадлежит ли URL проекту: file:// под корнем; файловый прокси хаба
 * (/api/agent/browse/file/<путь под корнем>); http(s) — только origin одного
 * из ИЗВЕСТНЫХ адресов превью (в т.ч. через http-прокси хаба). Любой иной
 * HTTPS-адрес — чужой (V39-03: «любая непустая строка не file://» больше не
 * засчитывается).
 */
export function urlBelongsToProject(raw: string, projectRoot: string, previewUrls: readonly string[]): boolean {
  const target = raw.trim()
  if (!target) return false
  if (target.startsWith("/") && !target.startsWith("/api/")) return underRoot(target, projectRoot)
  if (/^[a-zA-Z]:[\\/]/.test(target)) return underRoot(target.replace(/\\/g, "/"), projectRoot.replace(/\\/g, "/"))
  let url: URL
  try { url = new URL(target, "http://hub.invalid") } catch { return false }
  if (url.protocol === "file:") {
    try {
      let p = decodeURIComponent(url.pathname)
      if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1)
      return underRoot(p, projectRoot)
    } catch { return false }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false
  const proxy = url.pathname.match(/^\/api\/agent\/browse\/(file|https?)\/(.*)$/)
  if (proxy) {
    if (proxy[1] === "file") {
      try {
        let p = decodeURIComponent(`/${proxy[2]}`).replace(/^\/+/, "/")
        if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1)
        return underRoot(p, projectRoot)
      } catch { return false }
    }
    const [host, ...rest] = proxy[2].split("/")
    return urlBelongsToProject(`${proxy[1]}://${host}/${rest.join("/")}`, projectRoot, previewUrls)
  }
  if (url.host === "hub.invalid") return false
  return previewUrls.some(preview => {
    try { return new URL(preview).origin === url.origin } catch { return false }
  })
}

/** Решение по цели. Чистая функция над фактами (диск — через diskSha). */
export function decideGoal(input: GoalDecisionInput): GoalDecision {
  const { records, web } = input
  const kind = effectiveGoalKind(input.spec, records, web.isWebPath, input.isWriteAttempt, input.isWebWriteAttempt)
  const spec: GoalSpec = kind === input.spec.kind ? input.spec : { ...input.spec, kind }
  const root = web.projectRoot
  const criteria: GoalCriterion[] = []
  const reasons: string[] = []
  let status: GoalStatus = "verified"
  const raise = (to: GoalStatus, reason: string) => {
    if (SEVERITY[to] > SEVERITY[status]) status = to
    if (reason && !reasons.includes(reason)) reasons.push(reason)
  }

  // ---- 0. Цель ----------------------------------------------------------
  if (spec.confidence === "uncertain") {
    criteria.push({ criterionId: "goal", kind: "goal", status: "unknown", report: "цель запроса неоднозначна — выполнение нечем подтвердить однозначно" })
    raise("partial", "цель запроса неоднозначна")
  }

  // ---- 1. Ответ --------------------------------------------------------
  // Текст ответа — результат только для целей «ответ/чтение». У правки
  // результат — эффект и проверки; отсутствие пояснения её не блокирует
  // (а наличие текста ничего не доказывает).
  const answerReady = input.substantiveReply.trim().length > 0
  const answerRequired = kind === "answer" || kind === "read-only"
  criteria.push({ criterionId: "answer", kind: "answer", status: answerReady ? "passed" : answerRequired ? "failed" : "not_required", report: answerReady ? "содержательный ответ есть" : answerRequired ? "содержательного ответа нет" : "пояснение модели отсутствует (для правки не обязательно)" })
  if (!answerReady && answerRequired) raise("needs_work", "нет содержательного ответа")

  // ---- 2. Журнал действий и трекер --------------------------------------
  if (input.unresolvedActions > 0) {
    criteria.push({ criterionId: "actions", kind: "actions", status: "unknown", report: `действий с неизвестным исходом: ${input.unresolvedActions} — нужна сверка` })
    raise("needs_work", "есть действия с неизвестным исходом")
  }
  if (input.openTasks > 0) {
    criteria.push({ criterionId: "tasks", kind: "tasks", status: "failed", report: `незакрытых задач: ${input.openTasks}` })
    raise("needs_work", "незакрытые задачи")
  }

  // ---- 3. Эффекты: квитанции + сверка с диском ---------------------------
  const lastByPath = new Map<string, { receipt: EffectReceipt; index: number }>()
  const effectEvents: Array<{ index: number; receipt: EffectReceipt }> = []
  records.forEach((r, index) => {
    if (r.isError) return
    for (const receipt of r.effects ?? []) {
      effectEvents.push({ index, receipt })
      lastByPath.set(receipt.path, { receipt, index })
    }
  })
  const presentCache = new Map<string, boolean | null>()
  const presentNow = (p: string, sha: string | null): boolean | null => {
    const key = `${p}\u0000${sha}`
    if (presentCache.has(key)) return presentCache.get(key)!
    const disk = input.diskSha(p)
    const value = disk === undefined ? null : disk === sha
    presentCache.set(key, value)
    return value
  }
  const effects = [...lastByPath.values()].map(({ receipt }) => {
    const ofPath = effectEvents.filter(e => e.receipt.path === receipt.path)
    const first = ofPath[0]!.receipt
    // Чистый эффект: файл изменён относительно состояния ДО первой правки
    // окна (правка + обратная правка того же файла — не изменение).
    const changedAny = ofPath.some(e => e.receipt.changed) && (first.beforeUnknown === true || first.beforeSha !== receipt.afterSha)
    return {
      path: receipt.path,
      changed: changedAny,
      presentNow: presentNow(receipt.path, receipt.afterSha),
      related: relatedToTargets(receipt.path, spec, root),
      source: receipt.source,
    }
  })
  const currentState = new Map<string, string | null>()
  for (const { receipt } of lastByPath.values()) currentState.set(receipt.path, input.diskSha(receipt.path) ?? receipt.afterSha)
  const revision = fingerprint(currentState)

  // Записи прежней версии (без поля effects) — квитанций нет, исход неизвестен:
  // не доказательство, но и не «изменений нет» (legacy/unverified).
  const legacyWriteIdx = records.map((r, i) => (!r.isError && r.effects === undefined && (input.isWriteAttempt?.(r.name, r.args) ?? false) ? i : -1)).filter(i => i >= 0)
  const changeGoal = spec.kind === "code-change" || spec.kind === "web-change"
  const relatedPresent = effects.filter(e => e.changed && e.related && e.presentNow === true)
  if (changeGoal) {
    const unapplied = input.hasUnappliedEditInReply(input.substantiveReply)
    if (relatedPresent.length) {
      criteria.push({ criterionId: "effect", kind: "effect", status: "passed", report: `изменение на диске подтверждено: ${relatedPresent.map(e => path.posix.relative(root.replace(/\\/g, "/"), e.path) || e.path).slice(0, 5).join(", ")}` })
    } else {
      // Подтверждённый no-op: позитивное заявление + наблюдение цели + нет
      // неприменённой правки + обязательные проверки (ниже) — всё вместе.
      const targetsObserved = spec.targets.length > 0 && spec.targets.every(target => records.some(r => !r.isError && READ_TOOL_RE.test(r.name) && recordMentions(r, target)))
      const noOpClaim = NOOP_CLAIM_RE.test(input.substantiveReply)
      const anyChanged = effects.some(e => e.changed)
      if (noOpClaim && targetsObserved && !unapplied && !anyChanged) {
        criteria.push({ criterionId: "effect", kind: "effect", status: "passed", report: "подтверждённый no-op: нужное состояние уже есть, цель прочитана, правок не было" })
      } else {
        const rolledBack = effects.filter(e => e.changed && e.related && e.presentNow === false)
        const unknownDisk = effects.filter(e => e.changed && e.related && e.presentNow === null)
        const unrelated = effects.filter(e => e.changed && !e.related)
        const noEffectWrites = effectEvents.length > 0 && !effectEvents.some(e => e.receipt.changed)
        const legacyOnly = !unapplied && !rolledBack.length && !unrelated.length && !effectEvents.length && legacyWriteIdx.length > 0
        const report = legacyOnly ? "запись выполнена прежней версией без квитанции эффекта — изменение не подтверждено (legacy)"
          : unapplied ? "в ответе неприменённая правка (код текстом/инструкция) — запись не выполнена"
          : rolledBack.length ? `правка больше не присутствует на диске (откат/внешнее изменение): ${rolledBack.map(e => e.path).slice(0, 3).join(", ")}`
            : unknownDisk.length ? "состояние изменённых файлов на диске прочитать не удалось"
              : unrelated.length ? `изменены файлы вне цели запроса: ${unrelated.map(e => e.path).slice(0, 3).join(", ")}`
                : noEffectWrites ? "запись выполнена, но содержимое файлов не изменилось"
                  : noOpClaim ? "заявлен no-op, но цель не прочитана/не указана — не подтверждён"
                    : "наблюдаемых изменений файлов нет"
        criteria.push({ criterionId: "effect", kind: "effect", status: (unknownDisk.length && !unapplied) || legacyOnly ? "unknown" : "failed", report, ...(unapplied && !legacyOnly ? { code: "unapplied-edit" as const } : {}) })
        raise(legacyOnly ? "partial" : "needs_work", report)
      }
    }
  } else if (spec.kind === "read-only" && effects.some(e => e.changed && e.presentNow !== false)) {
    criteria.push({ criterionId: "effect", kind: "effect", status: "failed", report: "цель — только чтение, но файлы проекта изменены" })
    raise("needs_approval", "цель — только чтение, но файлы проекта изменены")
  }

  // ---- 4. Проверки: структурированный исход, привязка к ревизии ----------
  const checks: CheckFact[] = []
  records.forEach((r, index) => {
    for (const p of r.processes ?? []) {
      const kind = classifyCheckCommand(p.command)
      if (!kind) continue
      const snapshot = new Map<string, string | null>()
      for (const e of effectEvents) if (e.index < index) snapshot.set(e.receipt.path, e.receipt.afterSha)
      // Текущий: после прогона не было изменяющих правок и все файлы, что были
      // на момент прогона, остались такими же (откат после проверки — не текущий).
      const laterChange = effectEvents.some(e => e.index > index && e.receipt.changed)
      const snapshotIntact = [...snapshot.entries()].every(([fp, sha]) => input.diskSha(fp) === sha)
      const outcome: CheckFact["outcome"] = p.aborted ? "unknown" : processSucceeded(p) ? "passed" : (p.exitCode !== null || p.signal || p.timedOut) ? "failed" : "unknown"
      checks.push({
        checkId: `${kind}:${normalizeCommand(p.command)}@${normalizeCwd(p.cwd)}`,
        kind, command: p.command, cwd: normalizeCwd(p.cwd),
        exitCode: p.exitCode, signal: p.signal, timedOut: p.timedOut, aborted: p.aborted,
        outcome, revision: fingerprint(snapshot), current: !laterChange && snapshotIntact,
        ...(p.logRef ? { logRef: p.logRef } : {}), recordIndex: index,
      })
    }
    // Прогон проверки без структурированного исхода (старые записи, внешний
    // MCP): результат НЕИЗВЕСТЕН, а не «пройден».
    if (!r.processes?.length && /(?:^|__)(?:run_command|bash|shell|exec|terminal)$/i.test(r.name)) {
      let command = ""
      try { command = String((JSON.parse(r.args || "{}") as { command?: unknown }).command ?? "") } catch { /* нет аргументов */ }
      const kind = classifyCheckCommand(command)
      if (kind) checks.push({ checkId: `${kind}:${normalizeCommand(command)}@?`, kind, command, cwd: "?", exitCode: null, signal: null, timedOut: false, aborted: false, outcome: "unknown", revision: "r?", current: false, recordIndex: index })
    }
  })
  const latestById = new Map<string, CheckFact>()
  for (const c of checks) latestById.set(c.checkId, c)
  const required = new Set<CheckKind>(spec.requiredChecks)
  // Упавшая проверка становится обязательной: её не заменит успешная ДРУГАЯ
  // (failed test → lint pass → блок по тесту, пока ТОТ ЖЕ тест не пройдёт).
  for (const c of latestById.values()) if (c.outcome === "failed") required.add(c.kind)
  for (const c of latestById.values()) {
    if (c.outcome !== "failed") continue
    const why = c.timedOut ? "таймаут" : c.signal ? `сигнал ${c.signal}` : `код возврата ${c.exitCode}`
    criteria.push({ criterionId: `check:${c.checkId}`, kind: "check", status: "failed", report: `проверка «${c.command}» провалена (${why})` })
    raise("needs_work", `проверка «${c.command}» провалена`)
  }
  for (const kind of required) {
    const ofKind = [...latestById.values()].filter(c => c.kind === kind)
    if (ofKind.some(c => c.outcome === "failed")) continue
    const good = ofKind.filter(c => c.outcome === "passed" && c.current)
    if (good.length) {
      criteria.push({ criterionId: `check:${kind}`, kind: "check", status: "passed", report: `проверка ${kind} пройдена на текущей ревизии (${good.map(c => c.command).slice(0, 2).join("; ")})` })
    } else if (ofKind.some(c => c.outcome === "passed")) {
      criteria.push({ criterionId: `check:${kind}`, kind: "check", status: "failed", report: `проверка ${kind} устарела: после прогона были правки/откат — перезапусти её` })
      raise("needs_work", `проверка ${kind} устарела`)
    } else if (ofKind.some(c => c.outcome === "unknown")) {
      criteria.push({ criterionId: `check:${kind}`, kind: "check", status: "unknown", report: `результат проверки ${kind} неизвестен (нет структурированного исхода процесса)` })
      raise("needs_work", `результат проверки ${kind} неизвестен`)
    } else {
      criteria.push({ criterionId: `check:${kind}`, kind: "check", status: "failed", report: `обязательная проверка ${kind} не запускалась` })
      raise("needs_work", `обязательная проверка ${kind} не запускалась`)
    }
  }

  // ---- 5. Веб: страница, навигация, вкладка, ревизия ---------------------
  let webFact: WebFact | undefined
  if (spec.kind === "web-change") {
    const lastWebWrite = Math.max(
      effectEvents.filter(e => e.receipt.changed && web.isWebPath(e.receipt.path)).reduce((acc, e) => Math.max(acc, e.index), -1),
      ...legacyWriteIdx.filter(i => input.isWebWriteAttempt?.(records[i]!.name, records[i]!.args) ?? false),
    )
    const webPaths = [...new Set(effectEvents.filter(e => e.receipt.changed && web.isWebPath(e.receipt.path)).map(e => e.receipt.path))]
    // Статические проверки — ФАКТЫ: перечитывание изменённых веб-файлов после последней правки.
    const staticChecks = webPaths.filter(p => records.some((r, i) => i > lastWebWrite && !r.isError && READ_TOOL_RE.test(r.name) && recordMentions(r, p)))
    webFact = {
      browserAvailable: web.browserAvailable, navigatedUrl: null, finalUrl: null, finalUrlSource: null, inProject: false, pageSegment: null,
      console: "not_read", screenshot: false, staticChecks, consoleAvailable: web.consoleAvailable, screenshotAvailable: web.screenshotAvailable,
    }
    if (!web.browserAvailable) {
      if (spec.webRequired) {
        criteria.push({ criterionId: "web", kind: "web", status: "unavailable", report: "браузерные инструменты недоступны, а проверка в браузере обязательна по запросу" })
        raise("blocked", "обязательная браузерная проверка невозможна: браузер недоступен")
      } else if (webPaths.length && staticChecks.length < webPaths.length) {
        criteria.push({ criterionId: "web", kind: "web", status: "unavailable", report: "браузер недоступен; статическая самопроверка не выполнена — перечитай изменённые веб-файлы", code: "web-static-missing" })
        raise("needs_work", "браузер недоступен, статическая самопроверка не выполнена")
      } else {
        criteria.push({ criterionId: "web", kind: "web", status: "unavailable", report: `браузер недоступен — выполнены только статические проверки (${staticChecks.length} файл(ов) перечитано)` })
        raise("partial", "без браузерной проверки")
      }
    } else {
      // Сегменты «одна страница»: навигация открывает сегмент; смена вкладки
      // или навигация на чужой адрес его закрывают. Наблюдения (консоль,
      // скриншот) засчитываются только внутри сегмента проектной страницы,
      // начатого ПОСЛЕ последней веб-правки.
      type Segment = { start: number; url: string | null; finalUrl: string | null; source: "result" | "request" | null; inProject: boolean; console: WebFact["console"]; screenshot: boolean }
      const segments: Segment[] = []
      let current: Segment | null = null
      records.forEach((r, i) => {
        if (i <= lastWebWrite) return
        if (web.isTabSwitch(r.name)) { current = null; return }
        if (web.isNavigate(r.name)) {
          if (r.isError) { current = null; return }
          const req = requestedUrl(r.args)
          const fromResult = finalUrlFromNavigateResult(r.result)
          const finalUrl = fromResult ?? req
          // Итоговый URL (после редиректов) — истина; запрошенный адрес
          // используется, только если инструмент итог не сообщил.
          const inProject = !!finalUrl && urlBelongsToProject(finalUrl, root, web.previewUrls)
          current = { start: i, url: req, finalUrl, source: fromResult ? "result" : req ? "request" : null, inProject, console: "not_read", screenshot: false }
          segments.push(current)
          return
        }
        const seg = current as Segment | null
        if (!seg) return
        if (web.isConsole(r.name)) {
          const text = (r.result ?? "").trim()
          seg.console = r.isError || !text ? "unknown" : web.consoleResultHasErrors(text) ? "errors" : "clean"
        } else if (web.isScreenshot(r.name) && !r.isError && (r.visionPath === "self" || r.visionPath === "delegated")) {
          seg.screenshot = true
        }
      })
      const seg = [...segments].reverse().find(s => s.inProject) ?? null
      if (!seg) {
        const foreign = segments.find(s => !s.inProject)
        const report = foreign ? `навигация не на страницу проекта (${foreign.finalUrl ?? foreign.url ?? "без адреса"})` : "навигация на страницу проекта после правки не выполнялась"
        criteria.push({ criterionId: "web", kind: "web", status: "failed", report })
        raise("needs_work", report)
      } else {
        webFact = { ...webFact!, navigatedUrl: seg.url, finalUrl: seg.finalUrl, finalUrlSource: seg.source, inProject: true, pageSegment: seg.start, console: seg.console, screenshot: seg.screenshot }
        const parts = [`страница проекта открыта (${seg.finalUrl})`]
        let st: CriterionStatus = "passed"
        if (seg.source !== "result") { parts.push("итоговый URL после редиректов инструментом не сообщён"); st = "unknown"; raise("partial", "итоговый URL страницы не подтверждён") }
        if (web.consoleAvailable) {
          if (seg.console === "errors") { parts.push("в консоли ошибки"); st = "failed"; raise("needs_work", "в консоли страницы ошибки") }
          else if (seg.console === "clean") parts.push("консоль этой страницы чиста")
          else { parts.push(seg.console === "unknown" ? "ответ консоли пуст/ошибочен — не проверка" : "консоль этой страницы не читалась"); st = "failed"; raise("needs_work", "консоль страницы не проверена") }
        } else { parts.push("инструмент консоли недоступен"); if (st === "passed") st = "unavailable"; raise("partial", "консоль недоступна") }
        if (web.screenshotAvailable) {
          if (seg.screenshot) parts.push("скриншот этой страницы распознан (отдельный факт)")
          else { parts.push("скриншот этой страницы не сделан/не распознан"); if (st === "passed") st = "failed"; raise("needs_work", "скриншот страницы не сделан") }
        }
        criteria.push({ criterionId: "web", kind: "web", status: st, report: parts.join("; ") })
      }
    }
  }

  return {
    goalId: spec.goalId,
    kind: spec.kind,
    status,
    reasons: status === "verified" ? [] : reasons,
    criteria,
    effects,
    checks,
    ...(webFact ? { web: webFact } : {}),
    revision,
    decidedAt: input.now ?? Date.now(),
  }
}

/* ARCH5 §3.4 п.2: goalStatusLabel / formatGoalReport / goalRebukeText — тексты
 * машину цели (core/goal/texts.ts), реэкспорт сохранён. */
export { goalStatusLabel, formatGoalReport, goalRebukeText } from "./goal/texts"
