import { normalizeCwd, type ProcessOutcome } from "./process-outcome"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { isPathAllowed } from "./path-guard"
import type { ExposedTool } from "./meta-tools"
import { readExperiment } from "./agent/core/policy/settings-snapshot"

/**
 * Встроенный инструмент «консоль» (run_command).
 *
 * Даёт модели полноценный доступ к оболочке той машины, где запущен хаб, чтобы
 * не требовался отдельный внешний shell-MCP. Ключевое отличие от остальных
 * встроенных инструментов: он ВЫКЛЮЧЕН по умолчанию и появляется в tools/list
 * только когда в «Настройках» стоит галочка (см. bashEnabled в конфиге).
 * Пока галочка снята, доступа к консоли нет вообще: инструмент не публикуется,
 * а прямой вызов по имени отклоняется в диспетчере хаба.
 *
 * Windows поддержан наравне с Linux/macOS. Оболочка не берётся из sh/bash
 * жёстко: на win32 по умолчанию идёт PowerShell, а cmd.exe доступен явным
 * выбором. Обе ветки принудительно переводят вывод в UTF-8 (у PowerShell через
 * [Console]::OutputEncoding, у cmd.exe через `chcp 65001`), иначе кириллица в
 * выводе приходит в OEM-кодировке и превращается в мусор после decode('utf8').
 */

export const BASH_TOOL_NAME = "run_command"

/** Ограничения, чтобы одна команда не подвесила хаб и не залила контекст. */
const DEFAULT_TIMEOUT_MS = 60_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 600_000

/* ------------------------------------------------------------------------- *
 * Ревью tz13-c3 (правка 2): обрезка вывода «начало+конец», а не только      *
 * начало. Итог тестов и список упавших почти всегда печатаются В КОНЦЕ       *
 * вывода — раньше хвост терялся ещё до фильтра (буфер переставал            *
 * пополняться на 200 тыс. символов), а в result-store попадал уже           *
 * обрезанный текст. Теперь:                                                  *
 *  - кольцевой буфер держит первые 50 тыс. + последние 150 тыс. символов;    *
 *  - полный поток ПОТОЧНО пишется во временный файл, и именно он уходит    *
 *    в result-store («полный вывод» — действительно полный);                 *
 *  - дайджест разбирает окно целиком (хвост с итогами больше не теряется).   *
 * ------------------------------------------------------------------------- */

/** Сколько символов головы и хвоста держит кольцевой буфер. */
const CLIP_HEAD_CHARS = 50_000
const CLIP_TAIL_CHARS = 150_000
/** Потолок временного файла полного вывода (защита ОЗУ/диска). */
const MAX_FULL_FILE_BYTES = 32 * 1024 * 1024

/* ------------------------------------------------------------------------- *
 * ТЗ(13) H2 «bash-filter»: фильтрация вывода команд под флагом              *
 * MCP_HUB_EXPERIMENT=bash-filter. При выводе больше порога в контекст идёт   *
 * дайджест (код выхода, итоговая строка, упавшие тесты, первые 20 ошибок     *
 * компилятора/линтера, начало и конец вывода), полный вывод — в result-store *
 * со ссылкой recall:id / read_result.                                       *
 * ------------------------------------------------------------------------- */

/** Порог включения фильтра: суммарный stdout+stderr больше этого — фильтруем. */
const BASH_FILTER_THRESHOLD_CHARS = 6_000
/** Сколько символов начала и конца вывода показывать в дайджесте. */
const DIGEST_EDGE_CHARS = 1_000
/** Максимум ошибок компилятора/линтера в дайджесте (ТЗ: первые 20). */
const DIGEST_MAX_ERRORS = 20
/** Предел строк упавших тестов в дайджесте (защита от патологического вывода). */
const DIGEST_MAX_FAILED_TESTS = 200

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

/** Итоговые строки известных раннеров/компиляторов. */
const SUMMARY_LINE_RE =
  /^(?:\s*)(?:Test Files\s|Tests[:\s]|Test Suites[:\s]|Snapshots[:\s]|Time[:\s]|Found \d+ errors?|✖ \d+ problems|\d+ problems?\s*\(|=+ .*\d+ (?:passed|failed|error)|\d+ (?:passing|failing)|^FAIL$|^FAIL\t|Ran \d+ tests?|test result:)/m

/** Имена упавших тестов: vitest «×», jest «✕», node --test «✖», TAP «not ok N -», «FAIL path»,
 *  pytest «FAILED path::test» (короткая сводка), Go «--- FAIL: TestName»,
 *  Rust «test name ... FAILED» (cargo test). */
const FAILED_TEST_RE = /^\s*(?:[×✖✕]\s+(.+?)(?:\s*\(\d+(?:\.\d+)?\s*(?:ms|s)\))?\s*$|not ok \d+ - (.+)|FAIL\s+(\S+.*?)\s*$|FAILED\s+(\S+::\S+).*|--- FAIL:\s+(\S+)|^test\s+(.+?)\s+\.\.\.\s+FAILED\b)/
/** Ошибки компилятора/линтера: tsc, eslint, общий «error:», ERR_PNPM*, npm ERR!,
 *  Rust «error[E0308]:», Python «Traceback (most recent call last):», Go «--- FAIL:». */
const ERROR_LINE_STRICT_RE = /error TS\d+:|^\s*\d+:\d+\s+error\s|^error:|^error\[E\d+\]:|^Traceback \(most recent call last\):|^\s*--- FAIL:|^ERR_PNPM|^ELIFECYCLE|^npm ERR!/

/** Разобранный дайджест вывода команды (чистые данные, без форматирования). */
export interface CommandOutputDigest {
  summary: string | null
  failedTests: string[]
  errors: string[]
  totalErrors: number
  head: string
  tail: string
  /** Начало и конец stderr (Traceback/причины сбоев — там). */
  stderrHead: string
  stderrTail: string
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "")
}

/** Механический разбор вывода на составляющие дайджеста. ANSI вычищается заранее.
 *  Итог ищется по ОБЕИМ потокам (pytest/cargo печатают итог в stderr):         */
export function parseCommandOutput(stdout: string, stderr: string): CommandOutputDigest {
  const lines = stripAnsi(stdout).split("\n")
  const errLines = stripAnsi(stderr).split("\n")
  const summaryLines = [...lines, ...errLines].filter(line => line.trim() !== "" && SUMMARY_LINE_RE.test(line))
  const summary = summaryLines.length ? summaryLines[summaryLines.length - 1].trim() : (lines.filter(l => l.trim() !== "").at(-1)?.trim() ?? errLines.filter(l => l.trim() !== "").at(-1)?.trim() ?? null)

  const failedTests: string[] = []
  const seenTests = new Set<string>()
  for (const line of [...lines, ...stripAnsi(stderr).split("\n")]) {
    const match = line.match(FAILED_TEST_RE)
    if (!match) continue
    // Правка 2 ревью (доделка): группы 4 (pytest «FAILED path::test») и 5 (Go
    // «--- FAIL: Name») раньше терялись — регэксп их находил, но имя бралось
    // только из групп 1–3, и матч отбрасывался как «безымянный».
    const name = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? "").trim()
    if (!name || seenTests.has(name)) continue
    seenTests.add(name)
    failedTests.push(name)
    if (failedTests.length >= DIGEST_MAX_FAILED_TESTS) break
  }

  const errors: string[] = []
  let totalErrors = 0
  for (const line of [...lines, ...stripAnsi(stderr).split("\n")]) {
    if (!ERROR_LINE_STRICT_RE.test(line)) continue
    totalErrors++
    if (errors.length < DIGEST_MAX_ERRORS) errors.push(line.trim().slice(0, 240))
  }

  const text = stripAnsi(stdout)
  const errText = stripAnsi(stderr)
  return {
    summary,
    failedTests,
    errors,
    totalErrors,
    head: text.slice(0, DIGEST_EDGE_CHARS).trimEnd(),
    tail: text.length > DIGEST_EDGE_CHARS ? text.slice(-DIGEST_EDGE_CHARS).trimStart() : "",
    // Хвост stderr отдельно: Traceback и причины сбоев живут там (раньше он
    // обрезался до 750+750 символов уже на уровне дайджеста).
    stderrHead: errText.slice(0, DIGEST_EDGE_CHARS).trimEnd(),
    stderrTail: errText.length > DIGEST_EDGE_CHARS ? errText.slice(-DIGEST_EDGE_CHARS).trimStart() : "",
  }
}

/** Полная (нефильтрованная) выдача команды — эталонная сборка текста. */
export function formatCommandResult(command: string, status: string, stdout: string, stderr: string): string {
  const parts = [`$ ${command}\n[${status}]`]
  if (stdout.trim() !== "") parts.push(`--- stdout ---\n${stdout.trimEnd()}`)
  if (stderr.trim() !== "") parts.push(`--- stderr ---\n${stderr.trimEnd()}`)
  if (stdout.trim() === "" && stderr.trim() === "") parts.push("(вывода нет)")
  return parts.join("\n\n")
}

/** Окно вывода для дайджеста: полный текст или голова+хвост, если он огромен. */
export interface CommandOutputViews {
  stdout: string
  stderr: string
}

/**
 * Дайджест большого вывода. `store` кладёт ПОЛНЫЙ текст (stdout/stderr — полные
 * потоки из временного файла) в result-store и возвращает id (или null — тогда
 * дайджест не собирается, отдаётся полный текст: общий кап результата при
 * необходимости обрежет его штатной пагинацией). `views` — окна «голова+хвост»
 * для разбора дайджеста; по умолчанию считаем, что переданные тексты уже умещаются.
 *
 * ТЗ-3 (B1, дефект D-01): recallMode="agent" — вызов из агентского чата, где
 * read_result вырезан из инструментов; подвал дайджеста ведёт на recall.
 * recallMode="mcp" (по умолчанию) — внешний контур /api/mcp, прежний текст.
 */
export function digestCommandResult(command: string, status: string, stdout: string, stderr: string, store: (full: string) => string | null, views?: CommandOutputViews, recallMode: "agent" | "mcp" = "mcp"): string {
  const full = formatCommandResult(command, status, stdout, stderr)
  const id = store(full)
  if (!id) return full
  const window = views ?? { stdout, stderr }
  const parsed = parseCommandOutput(window.stdout, window.stderr)
  const errView = stripAnsi(window.stderr)
  const errTail = errView.trim() === "" ? [] : [`--- stderr ---\n${errView.length > 3_000 ? errView.slice(0, 1_500).trimEnd() + `\n[…stderr обрезан: ${window.stderr.length.toLocaleString("ru-RU")} символов…]\n` + errView.slice(-1_500).trimStart() : errView.trimEnd()}`]
  const footer =
    recallMode === "agent"
      ? `[Вывод большой (${(window.stdout.length + window.stderr.length).toLocaleString("ru-RU")} символов в окне, полный вывод сохранён): в контексте только дайджест. Полный вывод: recall {id:"${id}", offset:0} (доступны unit:"lines" и pattern).]`
      : `[Вывод большой (${(window.stdout.length + window.stderr.length).toLocaleString("ru-RU")} символов в окне, полный вывод — во временном файле): в контексте только дайджест. Полный вывод сохранён: recall:${id}; дочитать: recall {id:"${id}", offset:0}.]`
  const sections = [
    `$ ${command}\n[${status}]`,
    parsed.summary ? `--- итог ---\n${parsed.summary}` : null,
    parsed.failedTests.length ? `--- упавшие тесты (${parsed.failedTests.length}) ---\n${parsed.failedTests.join("\n")}` : null,
    parsed.errors.length ? `--- ошибки компилятора/линтера (первые ${parsed.errors.length} из ${parsed.totalErrors}) ---\n${parsed.errors.join("\n")}` : parsed.totalErrors > 0 ? `--- ошибок компилятора/линтера: ${parsed.totalErrors} (все за пределами первых ${DIGEST_MAX_ERRORS}) ---` : null,
    parsed.head ? `--- начало stdout ---\n${parsed.head}` : null,
    parsed.tail ? `--- конец stdout ---\n${parsed.tail}` : null,
    ...errTail,
    footer,
  ].filter((section): section is string => section !== null)
  return sections.join("\n\n")
}

export type ShellChoice = "auto" | "sh" | "bash" | "cmd" | "powershell"

const SHELL_CHOICES: ShellChoice[] = ["auto", "sh", "bash", "cmd", "powershell"]

export function buildBashTool(): ExposedTool {
  return {
    name: BASH_TOOL_NAME,
    description:
      "Run a shell command on the machine hosting the hub and get stdout, stderr and the exit code. " +
      "Works on Windows (PowerShell or cmd.exe) and on Linux/macOS (sh/bash) — the shell is picked per platform. " +
      "Use for builds, tests, git, package managers and any CLI the agent needs. " +
      "Runs to completion and returns the output; long jobs need an explicit timeout_ms.",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Command line to execute, exactly as typed in a terminal (pipes and && are allowed)",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory (default: first allowed directory of the hub)",
        },
        timeout_ms: {
          type: "number",
          description: `Kill the command after this many ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`,
        },
        shell: {
          type: "string",
          enum: SHELL_CHOICES,
          description:
            "Which shell to use: auto (default — PowerShell on Windows, sh elsewhere), sh, bash, cmd, powershell",
        },
      },
      required: ["command"],
    },
  }
}

export interface ShellInvocation {
  file: string
  args: string[]
}

/**
 * Собирает запуск оболочки для конкретной платформы.
 *
 * Вынесено в чистую функцию сознательно: поведение для win32 нужно проверять
 * тестами, а Windows-машины под рукой нет. Тест подаёт platform="win32" и
 * сверяет argv, не запуская процесс.
 */
export function buildShellInvocation(
  command: string,
  choice: ShellChoice = "auto",
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): ShellInvocation {
  const isWindows = platform === "win32"
  const resolved: ShellChoice = choice === "auto" ? (isWindows ? "powershell" : "sh") : choice

  if (resolved === "cmd") {
    // /d — не выполнять AutoRun из реестра, /s — не переписывать кавычки, /c — выполнить и выйти.
    // chcp 65001 переводит консоль в UTF-8: без него вывод с кириллицей ломается.
    return {
      file: env.ComSpec || env.COMSPEC || "cmd.exe",
      args: ["/d", "/s", "/c", `chcp 65001 >nul & ${command}`],
    }
  }

  if (resolved === "powershell") {
    // -NoProfile — не тянуть профиль пользователя (быстрее и предсказуемее),
    // -NonInteractive — не ждать ввода. OutputEncoding даёт UTF-8 на выходе.
    return {
      file: isWindows ? "powershell.exe" : "pwsh",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`,
      ],
    }
  }

  return { file: resolved === "bash" ? "bash" : "sh", args: ["-c", command] }
}

export interface RunCommandOptions {
  allowedDirectories: string[]
  dirsEnforced: boolean
  signal?: AbortSignal
  /** ТЗ(13) H2: хранилище полного вывода для дайджеста bash-filter (result-store менеджера). */
  filterStore?: (full: string) => string | null
  /** ТЗ-3 (B1): контекст вызова — агентский чат (дайджест ведёт на recall)
   * или внешний /api/mcp (прежний текст с read_result). По умолчанию "mcp". */
  recallMode?: "agent" | "mcp"
  /** c17 (аудит c16, D-06): рабочий каталог проекта из контекста панели
   * (browserPanelContext.projectDir) — тот, в котором идёт разговор. Раньше
   * при отсутствии явного args.cwd команда исполнялась в
   * allowedDirectories[0] — т.е. в ЧУЖОМ проекте, если у владельца открыто
   * несколько проектов хаба. */
  defaultCwd?: string
}

export type RunCommandArgs = {
  command: string
  cwd?: string
  timeout_ms?: number
  shell?: ShellChoice
}

/**
 * Кольцевой захват потока вывода: голова + хвост в ОЗУ, полный поток — в
 * временный файл. `view()` отдаёт окно (полный текст, если он уместился),
 * `fullText()` — полный текст для result-store.
 */
class StreamCapture {
  private head = ""
  private tail: string[] = []
  private tailChars = 0
  totalChars = 0
  private fd: number | null = null
  private filePath: string | null = null
  private fileBytes = 0
  private fileFailed = false
  private fileTruncated = false

  push(chunk: string): void {
    this.totalChars += chunk.length
    if (!this.fileFailed) {
      try {
        if (this.fd === null) {
          this.filePath = path.join(os.tmpdir(), `mcp-hub-run-command-${process.pid}-${randomUUID()}.log`)
          this.fd = fs.openSync(this.filePath, "w")
        }
        const bytes = Buffer.byteLength(chunk)
        if (this.fileBytes + bytes > MAX_FULL_FILE_BYTES) {
          const room = Math.max(0, MAX_FULL_FILE_BYTES - this.fileBytes)
          if (room > 0) fs.writeSync(this.fd, Buffer.from(chunk).subarray(0, room))
          this.fileBytes = MAX_FULL_FILE_BYTES
          this.fileTruncated = true
        } else {
          fs.writeSync(this.fd, chunk)
          this.fileBytes += bytes
        }
      } catch {
        this.fileFailed = true
        this.closeFile()
      }
    }
    if (this.head.length < CLIP_HEAD_CHARS) this.head += chunk
    else {
      this.tail.push(chunk)
      this.tailChars += chunk.length
      while (this.tailChars - this.tail[0].length >= CLIP_TAIL_CHARS) {
        this.tailChars -= this.tail[0].length
        this.tail.shift()
      }
    }
  }

  private get dropped(): boolean {
    return this.totalChars > this.head.length + this.tailChars
  }

  /** ТЗ V39-02: окно для контекста обрезано (середина потеряна). */
  isClipped(): boolean {
    return this.dropped
  }

  /** Окно для контекста: полный текст или «голова + маркер + хвост». */
  view(label: string): string {
    const kept = this.head + this.tail.join("")
    if (!this.dropped) return kept
    return (
      this.head +
      `\n[${label}: показаны первые ${this.head.length.toLocaleString("ru-RU")} и последние ${this.tailChars.toLocaleString("ru-RU")} из ${this.totalChars.toLocaleString("ru-RU")} символов; середина обрезана]\n` +
      this.tail.join("")
    )
  }

  /** Полный текст — из временного файла (или окно, если середина не терялась). */
  fullText(label: string): string {
    if (!this.dropped) return this.head + this.tail.join("")
    if (this.fileFailed || this.fd === null) {
      // Лучшее из возможного: окно с честным маркером (файл недоступен).
      return this.view(label)
    }
    try {
      const fd = fs.openSync(this.filePath!, "r")
      try {
        return fs.readFileSync(fd, "utf8") + (this.fileTruncated ? `\n[${label}: полный вывод превышает ${MAX_FULL_FILE_BYTES / (1024 * 1024)} МБ и обрезан]` : "")
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return this.view(label)
    }
  }

  private closeFile(): void {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd) } catch { /* уже закрыт */ }
      this.fd = null
    }
  }

  /** Закрыть и удалить временный файл. */
  dispose(): void {
    this.closeFile()
    if (this.filePath) {
      try { fs.rmSync(this.filePath, { force: true }) } catch { /* чужой файл не трогаем */ }
      this.filePath = null
    }
  }
}

/**
 * Выполняет команду и возвращает готовый текст с кодом возврата.
 *
 * Рабочая директория подчиняется той же галочке, что и файловые инструменты:
 * пока «Разрешённые директории» применяются, cwd обязан лежать внутри списка,
 * иначе команду можно было бы запустить в любой точке диска и обойти ограничение.
 */
export async function runCommand(rawArgs: Record<string, unknown>, opts: RunCommandOptions): Promise<string> {
  return (await runCommandDetailed(rawArgs, opts)).text
}

/**
 * ТЗ V39-02: то же исполнение, но со СТРУКТУРИРОВАННЫМ исходом процесса
 * (код, сигнал, таймаут, cwd, ссылка на полный лог) — до дайджеста и обрезки.
 * Человекочитаемая строка статуса остаётся только для модели.
 */
export async function runCommandDetailed(rawArgs: Record<string, unknown>, opts: RunCommandOptions): Promise<{ text: string; process: ProcessOutcome }> {
  opts.signal?.throwIfAborted()
  // Сырые аргументы модели: поля проверяются по одному ниже (type-литерал совместим с Record).
  const args = rawArgs as RunCommandArgs
  if (typeof args.command !== "string" || args.command.trim() === "") {
    throw new Error(`${BASH_TOOL_NAME}: требуется непустой параметр "command"`)
  }
  if (args.shell !== undefined && !SHELL_CHOICES.includes(args.shell)) {
    throw new Error(`${BASH_TOOL_NAME}: shell должен быть одним из: ${SHELL_CHOICES.join(", ")}`)
  }

  const guardDirs = opts.dirsEnforced ? opts.allowedDirectories : []
  // c17 (аудит c16, D-06): база относительных путей — каталог проекта из
  // контекста панели; allowedDirectories[0] остаётся фоллбеком только для
  // вызовов без контекста проекта (внешний /api/mcp, задачи планировщика).
  const fallbackCwd = opts.defaultCwd ?? opts.allowedDirectories[0] ?? process.cwd()
  const cwd = path.resolve(typeof args.cwd === "string" && args.cwd ? args.cwd : fallbackCwd)
  if (guardDirs.length > 0 && !isPathAllowed(cwd, guardDirs)) {
    throw new Error(`Доступ запрещён: рабочая директория "${cwd}" вне разрешённых директорий`)
  }

  const timeout = Math.max(MIN_TIMEOUT_MS, Math.min(Math.floor(args.timeout_ms ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS))
  const { file, args: shellArgs } = buildShellInvocation(args.command, args.shell ?? "auto")

  const startedAt = Date.now()
  return await new Promise<{ text: string; process: ProcessOutcome }>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, shellArgs, { cwd, windowsHide: true, detached: process.platform !== "win32" })
    } catch (err) {
      reject(new Error(`${BASH_TOOL_NAME}: не удалось запустить оболочку "${file}": ${String(err)}`))
      return
    }

    const stdout = new StreamCapture()
    const stderr = new StreamCapture()
    let timedOut = false
    let settled = false

    const killTree = () => {
      // Kill the whole command tree, including children holding stdout open.
      if (process.platform === "win32" && child.pid) {
        try {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true })
          killer.once("error", () => child.kill("SIGKILL"))
        } catch {
          child.kill("SIGKILL")
        }
      } else {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL")
        } catch {
          child.kill("SIGKILL")
        }
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeout)
    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      killTree()
      stdout.dispose()
      stderr.dispose()
      reject(opts.signal?.reason ?? new Error("Команда остановлена пользователем"))
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    if (opts.signal?.aborted) onAbort()

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk.toString("utf8"))
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk.toString("utf8"))
    })

    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      stdout.dispose()
      stderr.dispose()
      reject(new Error(`${BASH_TOOL_NAME}: оболочка "${file}" не запустилась: ${err.message}`))
    })

    child.on("close", (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener("abort", onAbort)
      const elapsed = Date.now() - startedAt
      const status = timedOut
        ? `ПРЕРВАНО по таймауту ${timeout} мс`
        : code === 0
          ? "код возврата 0"
          : `код возврата ${code ?? `сигнал ${signal}`}`
      const statusLine = `${status}, ${elapsed} мс, оболочка ${file}, cwd ${cwd}`
      let logRef: string | undefined
      const processOf = (outputTruncated: boolean): ProcessOutcome => ({
        command: args.command,
        cwd: normalizeCwd(cwd),
        exitCode: timedOut ? null : code,
        signal: timedOut ? null : signal ?? null,
        timedOut,
        aborted: false,
        durationMs: elapsed,
        startedAt,
        ...(logRef ? { logRef } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
      })
      // Окно «голова+хвост» — в контекст; полный поток — во временный файл.
      const outView = stdout.view("stdout")
      const errView = stderr.view("stderr")
      // ТЗ(13) H2 + правка 2 ревью: при включённом эксперименте и выводе больше
      // порога отдаём дайджест; в result-store уходит ПОЛНЫЙ вывод из файла,
      // а не обрезанное окно.
      if (readExperiment("bash-filter") && outView.length + errView.length > BASH_FILTER_THRESHOLD_CHARS) {
        const fullOut = stdout.fullText("stdout")
        const fullErr = stderr.fullText("stderr")
        stdout.dispose()
        stderr.dispose()
        const store = (full: string) => { const id = (opts.filterStore ?? (() => null))(full); if (id) logRef = id; return id }
        const text = digestCommandResult(args.command, statusLine, fullOut, fullErr, store, { stdout: outView, stderr: errView }, opts.recallMode ?? "mcp")
        resolve({ text, process: processOf(Boolean(logRef)) })
        return
      }
      resolve({ text: formatCommandResult(args.command, statusLine, outView, errView), process: processOf(stdout.isClipped() || stderr.isClipped()) })
      stdout.dispose()
      stderr.dispose()
    })
  })
}
