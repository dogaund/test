import { promises as fs } from "node:fs"
import { mkdirSync, writeFileSync, renameSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import type { DelegateTask, TaskStatus, DelegateRequest } from "./types"
import { getCacheDir } from "../cache-dir"


/**
 * Персистентный пул делегированных задач (§9).
 *
 * Задачи переживают рестарт хаба: активные (queued/running/verifying) при
 * загрузке помечаются failed с reason "hub_restarted", чтобы оркестратор не
 * завис в ожидании ответа по задаче, исполнение которой оборвалось.
 *
 * Хранилище — единый JSON в каталоге кэша проекта (.mcp-hub-cache/, §F);
 * путь резолвится через getCacheDir() (env-override MCP_HUB_CACHE_DIR).
 * Миграция: если новый файл отсутствует, а старый (~/.mcp-hub/delegate-tasks.json)
 * существует — читаем старый и переписываем в новый (старый не удаляем).
 * Запись дебаунсится (300мс) и атомарна (tmp + rename); чтение — из памяти.
 */

const FILE_NAME = "delegate-tasks.json"

/**
 * Прежнее расположение — источник одноразовой миграции. Резолвится лениво и
 * уважает MCP_HUB_HOME (как config.ts/cache-store.ts) — это же делает миграцию
 * тестируемой без подмены homedir.
 *
 * Намеренно НЕ использует getHubHome(): дефолт здесь остаётся в домашнем
 * каталоге, потому что забирать пул нужно именно из старого места. Основной
 * путь пула — .mcp-hub-cache/ в проекте (storeFile ниже).
 */
function legacyFile(): string {
  const home = process.env.MCP_HUB_HOME ?? path.join(os.homedir(), ".mcp-hub")
  return path.join(home, FILE_NAME)
}
const MAX_PERSISTED = 500

/**
 * Сколько ЗАВЕРШЁННЫХ задач держим в пуле. Активные не считаются и не удаляются
 * никогда — иначе исчезла бы выполняющаяся задача.
 *
 * Повод: раньше лимит был только на файл (MAX_PERSISTED = 500), а в памяти пул
 * рос без границ, поэтому окно «Пул задач делегирования» забивалось десятками
 * однотипных прогонов и свежую задачу приходилось искать глазами.
 */
const MAX_FINISHED = 20

const ACTIVE: TaskStatus[] = ["queued", "running", "verifying"]

/** Актуальный путь к файлу пула — резолвится лениво (env может меняться в тестах). */
function storeFile(): string {
  return path.join(getCacheDir(), FILE_NAME)
}

export class DelegateTaskStore {
  private tasks = new Map<string, DelegateTask>()
  /**
   * Файл с диска уже прочитан. Пока false — в памяти НЕТ персистентного пула,
   * поэтому запись на диск запрещена: она затёрла бы сохранённые задачи (§9).
   */
  private loaded = false
  /** Промис текущей загрузки: параллельные ensureLoaded() ждут одну и ту же. */
  private loading: Promise<void> | null = null
  private writeTimer: NodeJS.Timeout | null = null
  private writing = false
  private dirty = false
  /**
   * ДЕ25: колбэк вытеснения задачи из пула. Время жизни baseline-снапшотов
   * равно времени жизни задачи в пуле: пока задача видна — откат по команде
   * возможен, пропала — снапшоты обязаны уйти вместе с ней, иначе каталог кэша
   * растёт без границ.
   */
  private onEvict: ((taskId: string) => void) | null = null

  setOnEvict(cb: (taskId: string) => void): void {
    this.onEvict = cb
  }

  /** Идемпотентная загрузка пула с диска; параллельные вызовы ждут один промис. */
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (!this.loading) this.loading = this.load()
    await this.loading
  }

  private async load(): Promise<void> {
    try {
      let raw: string | null = null
      let migrated = false
      try {
        raw = await fs.readFile(storeFile(), "utf8")
      } catch {
        // Нового файла нет — пробуем одноразовую миграцию из legacy-расположения.
        try {
          raw = await fs.readFile(legacyFile(), "utf8")
          migrated = true
        } catch {
          raw = null
        }
      }
      if (raw === null) return
      try {
        const parsed = JSON.parse(raw) as { tasks?: DelegateTask[] }
        const now = Date.now()
        for (const t of parsed.tasks ?? []) {
          if (!t || typeof t.id !== "string") continue
          if (ACTIVE.includes(t.status)) {
            t.status = "failed"
            t.reason = "hub_restarted"
            t.summary = t.summary || "Задача прервана рестартом хаба."
            t.finishedAt = t.finishedAt ?? now
          }
          this.tasks.set(t.id, t)
        }
        // Файл мог быть накоплен прежней версией без лимита (до 500 записей) —
        // подрезаем сразу при подъёме, иначе UI показал бы старый «мусор» до
        // первой новой задачи.
        const before = this.tasks.size
        this.prune()
        if (migrated || this.tasks.size !== before) this.scheduleWrite()
      } catch {
        // битый JSON — начинаем с пустого пула
      }
    } finally {
      // Отсутствие/битость файла — тоже завершённая загрузка: писать уже можно
      // (терять нечего). Флаг ставится ПОСЛЕ чтения, иначе флаш, случившийся
      // во время await, затёр бы ещё не поднятые в память задачи.
      this.loaded = true
    }
  }

  create(req: DelegateRequest, sync: boolean): DelegateTask {
    const now = Date.now()
    const task: DelegateTask = {
      id: `dt_${randomUUID().slice(0, 8)}`,
      status: "queued",
      request: req,
      provider: null,
      poolId: null,
      model: null,
      keyId: null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      attempt: 0,
      iterations: 0,
      workerTokensIn: 0,
      workerTokensOut: 0,
      workerGenMs: 0,
      workerTtftMs: 0,
      free: false,
      steps: [],
      summary: "",
      artifacts: {},
      visionDowngraded: false,
      log: [],
      toolResultChars: 0,
      sync,
    }
    this.tasks.set(task.id, task)
    this.prune()
    this.scheduleWrite()
    return task
  }

  get(id: string): DelegateTask | undefined {
    return this.tasks.get(id)
  }

  list(filter?: { status?: TaskStatus }): DelegateTask[] {
    let all = [...this.tasks.values()]
    if (filter?.status) all = all.filter((t) => t.status === filter.status)
    return all.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Задачи, ожидающие исполнения. Sync-задачи раньше async, внутри — по времени. */
  queued(): DelegateTask[] {
    return [...this.tasks.values()]
      .filter((t) => t.status === "queued")
      .sort((a, b) => (a.sync === b.sync ? a.createdAt - b.createdAt : a.sync ? -1 : 1))
  }

  touch(id: string): void {
    const t = this.tasks.get(id)
    if (t) {
      // Обрезаем именно здесь: touch зовётся на каждом изменении, в том числе
      // когда задача только что перешла в done/failed — то есть ровно в момент,
      // когда список завершённых мог превысить лимит.
      this.prune()
      this.scheduleWrite()
    }
  }

  /**
   * Оставляет в пуле все активные задачи и MAX_FINISHED свежайших завершённых,
   * остальные удаляет. Сортировка по createdAt — та же, что в list(), поэтому из
   * UI пропадают именно те строки, которые были внизу списка.
   */
  private prune(): void {
    const finished = [...this.tasks.values()]
      .filter((t) => !ACTIVE.includes(t.status))
      .sort((a, b) => b.createdAt - a.createdAt)
    if (finished.length <= MAX_FINISHED) return
    for (const t of finished.slice(MAX_FINISHED)) {
      this.tasks.delete(t.id)
      // Снапшоты удаляем ПОСЛЕ удаления из пула: порядок важен только для
      // консистентности картины «задачи нет — снапшотов нет».
      try {
        this.onEvict?.(t.id)
      } catch {
        // Сбой очистки кэша не должен ломать подрезку пула.
      }
    }
  }

  /** Помечает задачу к отмене; воркер проверяет флаг между итерациями. */
  requestCancel(id: string): boolean {
    const t = this.tasks.get(id)
    if (!t) return false
    if (t.status === "done" || t.status === "failed" || t.status === "cancelled" || t.status === "escalated") {
      return false
    }
    t.cancelRequested = true
    this.scheduleWrite()
    return true
  }

  isCancelRequested(id: string): boolean {
    return this.tasks.get(id)?.cancelRequested === true
  }

  /**
   * Число задач, реально занимающих слот параллелизма (`maxPoolConcurrency`).
   *
   * Оркестратор из пула ROUTER, ожидающий ответа воркеров (`awaitingWorkers`),
   * из подсчёта исключается: он в этот момент не обращается к провайдеру. Иначе
   * возникает дедлок — роутеры занимают все слоты и ждут свои подзадачи,
   * которые планировщик не может запустить из-за отсутствия свободных слотов.
   */
  countActive(): number {
    let n = 0
    for (const t of this.tasks.values()) {
      if (t.status !== "running" && t.status !== "verifying") continue
      if (t.awaitingWorkers) continue
      n++
    }
    return n
  }

  scheduleWrite() {
    this.dirty = true
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      void this.flush()
    }, 300)
    // Отложенная запись не должна держать процесс живым (как в class-stats-store);
    // при shutdown несброшенное докатывает flushSync() из dispose().
    this.writeTimer.unref?.()
  }

  /**
   * Синхронный атомарный сброс на диск (§F.3): для graceful shutdown/dispose,
   * когда нельзя ждать debounce-таймер. Отменяет отложенную запись.
   */
  flushSync(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    // Пул с диска не поднят — в памяти его нет, и запись затёрла бы сохранённые
    // задачи (§9). Это штатный путь: dispose() при рестарте/HMR вызывается и
    // тогда, когда ни одного делегирования в этом процессе не было.
    if (!this.loaded) return
    try {
      const file = storeFile()
      mkdirSync(path.dirname(file), { recursive: true })
      const recent = [...this.tasks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_PERSISTED)
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify({ tasks: recent }, null, 2), "utf8")
      renameSync(tmp, file)
      this.dirty = false
    } catch {
      this.dirty = true
    }
  }

  async flush(): Promise<void> {
    if (this.writing) {
      this.scheduleWrite()
      return
    }
    // Как и в flushSync: без поднятого с диска пула писать нельзя (затрём §9).
    if (!this.loaded) return
    if (!this.dirty) return
    this.writing = true
    this.dirty = false
    try {
      const file = storeFile()
      await fs.mkdir(path.dirname(file), { recursive: true })
      const recent = [...this.tasks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, MAX_PERSISTED)
      const tmp = `${file}.tmp`
      await fs.writeFile(tmp, JSON.stringify({ tasks: recent }, null, 2), "utf8")
      await fs.rename(tmp, file)
    } catch {
      // Запись сорвалась (диск/права/гонка) — планируем повтор, иначе данные
      // останутся только в памяти до следующей мутации пула.
      this.dirty = true
      this.scheduleWrite()
    } finally {
      this.writing = false
    }
  }
}
