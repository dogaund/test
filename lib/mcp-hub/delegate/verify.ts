/**
 * Программная верификация этапов задачи (§7).
 *
 * Верификация — фактами, не словами воркера. Четыре типа:
 *  - tool_call: хаб сам вызывает инструмент и проверяет результат;
 *  - json_path: проверка по JSON-отчёту воркера (weak-evidence);
 *  - regex: regex по summary или артефакту;
 *  - script: именованный скрипт из белого списка verify-scripts/ (без сети,
 *    таймаут 10с, контекст через stdin-JSON) — инъекция кода запрещена.
 */

import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { DelegateStep, StepResult, StepVerify, VerifyExpect } from "./types"

/** Каталог белого списка скриптов верификации (§7, type: "script"). */
const VERIFY_SCRIPTS_DIR = path.join(process.cwd(), "verify-scripts")
const SCRIPT_TIMEOUT_MS = 10_000
/** Только безопасное имя файла: без разделителей путей и обхода каталога. */
const SCRIPT_ID_RE = /^[a-zA-Z0-9._-]+$/

/** Контекст, доступный верификаторам этапа. */
export interface VerifyContext {
  /** Итоговое summary воркера. */
  summary: string
  /** Полный распарсенный JSON-отчёт воркера. */
  report: Record<string, unknown>
  /** Артефакты: map «label → result_id» (содержимое лежит в result-store). */
  artifacts: Record<string, string>
  /** Читает содержимое артефакта из result-store по result_id. null — если id неизвестен/протух. */
  readArtifact: (id: string) => string | null
  /** Вызов инструмента хаба (для type: "tool_call"). Возвращает конкатенацию text-блоков. */
  runTool: (name: string, args: Record<string, unknown>) => Promise<string>
}

/** Проверяет один этап и возвращает его результат. */
export async function verifyStep(step: DelegateStep, ctx: VerifyContext): Promise<StepResult> {
  const verify = step.verify
  if (!verify) {
    // Этап без верификатора допустим, но помечается unverified (§7).
    return { id: step.id, status: "unverified", evidence: "верификатор не задан" }
  }
  try {
    switch (verify.type) {
      case "tool_call":
        return await verifyToolCall(step, verify, ctx)
      case "json_path":
        return verifyJsonPath(step, verify, ctx)
      case "regex":
        return verifyRegex(step, verify, ctx)
      case "script":
        return await verifyScript(step, verify, ctx)
      default:
        return { id: step.id, status: "unverifiable", evidence: `неизвестный тип верификатора: ${String(verify.type)}` }
    }
  } catch (err) {
    return { id: step.id, status: "unverifiable", evidence: `ошибка верификации: ${err instanceof Error ? err.message : String(err)}` }
  }
}

async function verifyToolCall(step: DelegateStep, verify: StepVerify, ctx: VerifyContext): Promise<StepResult> {
  if (!verify.tool) return { id: step.id, status: "unverifiable", evidence: "tool_call: не задан tool" }
  const output = await ctx.runTool(verify.tool, verify.args ?? {})
  const { ok, detail, specDefect } = matchExpect(output, verify.expect)
  return {
    id: step.id,
    // specDefect — дефект самой СПЕЦИФИКАЦИИ проверки (например, jsonPath к
    // инструменту с текстовым выводом): воркер не может это «исправить»,
    // сколько ни повторяй. failed запускал бы циклы ретраев с pace-ожиданиями
    // по минуте — задача выглядела зависшей (наблюдалось вживую); unverifiable
    // честно говорит «проверка неприменима» и завершает задачу сразу.
    status: specDefect ? "unverifiable" : ok ? "verified" : "failed",
    evidence: `${verify.tool}: ${detail}`,
  }
}

function verifyJsonPath(step: DelegateStep, verify: StepVerify, ctx: VerifyContext): StepResult {
  const p = verify.path ?? verify.expect?.jsonPath
  if (!p) return { id: step.id, status: "unverifiable", evidence: "json_path: не задан path" }
  const value = resolveJsonPath(ctx.report, p)
  const { ok, detail } = matchValue(value, verify.expect)
  return {
    id: step.id,
    status: ok ? "verified" : "failed",
    // json_path проверяет слова воркера, а не факт — помечаем weak-evidence.
    weakEvidence: true,
    evidence: `report.${p} = ${previewValue(value)}: ${detail}`,
  }
}

function verifyRegex(step: DelegateStep, verify: StepVerify, ctx: VerifyContext): StepResult {
  if (!verify.pattern) return { id: step.id, status: "unverifiable", evidence: "regex: не задан pattern" }
  // artifacts — это map «label → result_id»; для проверки нужен ТЕКСТ артефакта
  // из result-store, а не сами идентификаторы.
  const source =
    verify.source === "artifact"
      ? Object.values(ctx.artifacts)
          .map((id) => ctx.readArtifact(id))
          .filter((t): t is string => t !== null)
          .join("\n")
      : ctx.summary
  let re: RegExp
  try {
    re = new RegExp(verify.pattern)
  } catch (err) {
    return { id: step.id, status: "unverifiable", evidence: `некорректный regex: ${err instanceof Error ? err.message : String(err)}` }
  }
  const ok = re.test(source)
  return {
    id: step.id,
    status: ok ? "verified" : "failed",
    weakEvidence: verify.source !== "artifact",
    evidence: ok ? `regex /${verify.pattern}/ найден в ${verify.source ?? "summary"}` : `regex /${verify.pattern}/ НЕ найден в ${verify.source ?? "summary"}`,
  }
}

async function verifyScript(step: DelegateStep, verify: StepVerify, ctx: VerifyContext): Promise<StepResult> {
  const scriptId = verify.scriptId ?? ""
  if (!SCRIPT_ID_RE.test(scriptId)) {
    return { id: step.id, status: "unverifiable", evidence: `script: недопустимый scriptId "${scriptId}"` }
  }
  const scriptPath = path.join(VERIFY_SCRIPTS_DIR, scriptId)
  // Защита от обхода каталога: итоговый путь обязан лежать внутри verify-scripts/.
  if (!scriptPath.startsWith(VERIFY_SCRIPTS_DIR + path.sep)) {
    return { id: step.id, status: "unverifiable", evidence: "script: попытка выхода за пределы verify-scripts/" }
  }
  if (!fs.existsSync(scriptPath)) {
    return { id: step.id, status: "unverifiable", evidence: `script "${scriptId}" не найден в verify-scripts/` }
  }
  const payload = JSON.stringify({
    stepId: step.id,
    description: step.description,
    summary: ctx.summary,
    report: ctx.report,
    artifacts: ctx.artifacts,
    // Аргументы этапа (verify.args) — по контракту verify-scripts/README.md
    // скрипт читает их из context.args (напр. file-exists → args.path).
    args: verify.args ?? {},
  })
  // Минимальное окружение дочернего процесса: только PATH, без секретов хаба и без NODE_ENV
  // (Next.js объявляет NODE_ENV обязательным в ProcessEnv — отсюда Partial и сужение ниже).
  const minimalEnv: Partial<NodeJS.ProcessEnv> = { PATH: process.env.PATH ?? "", NODE_OPTIONS: "" }
  return await new Promise<StepResult>((resolve) => {
    // Без сети по умолчанию — минимальное окружение (только PATH), без секретов хаба.
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"] as const,
      // Без сети по умолчанию — минимальное окружение (только PATH), без секретов хаба.
      env: minimalEnv as NodeJS.ProcessEnv,
      cwd: VERIFY_SCRIPTS_DIR,
    })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      resolve({ id: step.id, status: "unverifiable", evidence: `script "${scriptId}": таймаут ${SCRIPT_TIMEOUT_MS / 1000}с` })
    }, SCRIPT_TIMEOUT_MS)
    timer.unref?.()
    child.stdout.on("data", (d) => (stdout += String(d)))
    child.stderr.on("data", (d) => (stderr += String(d)))
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({ id: step.id, status: "unverifiable", evidence: `script "${scriptId}": ${err.message}` })
    })
    child.on("close", () => {
      clearTimeout(timer)
      const parsed = tryParseScriptResult(stdout)
      if (!parsed) {
        resolve({ id: step.id, status: "unverifiable", evidence: `script "${scriptId}": неверный вывод (${(stderr || stdout).slice(0, 200)})` })
        return
      }
      resolve({
        id: step.id,
        status: parsed.ok ? "verified" : "failed",
        evidence: parsed.evidence ?? `script "${scriptId}" вернул ok=${parsed.ok}`,
      })
    })
    child.stdin.write(payload)
    child.stdin.end()
  })
}

function tryParseScriptResult(stdout: string): { ok: boolean; evidence?: string } | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as { ok?: unknown; evidence?: unknown }
    if (typeof parsed.ok !== "boolean") return null
    return { ok: parsed.ok, evidence: typeof parsed.evidence === "string" ? parsed.evidence : undefined }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Помощники сопоставления ожиданий
// ---------------------------------------------------------------------------

/**
 * Сопоставляет ТЕКСТОВЫЙ выход инструмента с ожиданием (regex/contains/…).
 * specDefect: ожидание неприменимо к этому выводу в принципе (несовместимость
 * спецификации с инструментом, не провал работы) — вызывающий переводит такой
 * результат в unverifiable вместо failed.
 */
function matchExpect(output: string, expect: VerifyExpect | undefined): { ok: boolean; detail: string; specDefect?: boolean } {
  if (!expect) {
    // Без ожидания достаточно факта успешного вызова без ошибки.
    return { ok: true, detail: "вызов выполнен" }
  }
  if (expect.regex !== undefined) {
    try {
      const ok = new RegExp(expect.regex).test(output)
      return { ok, detail: ok ? `совпало с /${expect.regex}/` : `не совпало с /${expect.regex}/` }
    } catch {
      // Синтаксически сломанный regex — тоже дефект спецификации: он не станет
      // валидным ни от каких повторов воркера.
      return { ok: false, detail: `некорректный regex /${expect.regex}/`, specDefect: true }
    }
  }
  if (expect.jsonPath !== undefined) {
    let json: unknown
    try {
      json = JSON.parse(output)
    } catch {
      // Инструмент отвечает текстом, а проверка требует jsonPath: формат
      // вывода инструмента воркер не контролирует — повторы бессмысленны.
      return { ok: false, detail: "вывод не JSON, а jsonPath задан — проверка неприменима к этому инструменту", specDefect: true }
    }
    return matchValue(resolveJsonPath(json, expect.jsonPath), expect)
  }
  return matchValue(output, expect)
}

/** Сопоставляет ЗНАЧЕНИЕ с ожиданием equals/contains/gt/lt. */
function matchValue(value: unknown, expect: VerifyExpect | undefined): { ok: boolean; detail: string } {
  if (!expect) return { ok: value !== undefined && value !== null, detail: value === undefined ? "значение отсутствует" : "значение есть" }
  if (expect.equals !== undefined) {
    const ok = JSON.stringify(value) === JSON.stringify(expect.equals)
    return { ok, detail: ok ? "equals совпало" : `ожидалось ${previewValue(expect.equals)}` }
  }
  if (expect.contains !== undefined) {
    const str = typeof value === "string" ? value : JSON.stringify(value)
    const ok = str.includes(expect.contains)
    return { ok, detail: ok ? `содержит "${expect.contains}"` : `не содержит "${expect.contains}"` }
  }
  if (expect.gt !== undefined) {
    const n = Number(value)
    const ok = Number.isFinite(n) && n > expect.gt
    return { ok, detail: ok ? `${n} > ${expect.gt}` : `${previewValue(value)} не > ${expect.gt}` }
  }
  if (expect.lt !== undefined) {
    const n = Number(value)
    const ok = Number.isFinite(n) && n < expect.lt
    return { ok, detail: ok ? `${n} < ${expect.lt}` : `${previewValue(value)} не < ${expect.lt}` }
  }
  return { ok: value !== undefined && value !== null, detail: "значение присутствует" }
}

/** Разрешает путь вида "a.b[0].c" в объекте. undefined — если путь не найден. */
function resolveJsonPath(obj: unknown, path: string): unknown {
  const parts = path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .map((p) => p.trim())
    .filter(Boolean)
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined
    if (typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function previewValue(value: unknown): string {
  const str = typeof value === "string" ? value : JSON.stringify(value)
  return str === undefined ? "undefined" : str.length > 80 ? str.slice(0, 80) + "…" : String(str)
}
