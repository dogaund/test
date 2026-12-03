import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChatMessage } from '../protocol'
import { classifyWriteCall, PATH_ARG_KEYS } from '../delegate/file-edits'
import { effectiveCalls, toolParts, type EffectiveCall } from '../effective-calls'
import { readCodeIndexSettings, readHubConfig, readHubConfigView } from './core/policy/settings-snapshot'
import { buildAliasMaps } from '../aliases'
import { browserPanelContext } from './browser-panel-context'
import { sourceId } from './summary-selection'
import { codeIndexFor, codeIndexServices, type CodeIndexService } from '../code-index/service'

const canonicalPaths=new Map<string,string>()
const observedFiles=new Map<string,{mtime:number;size:number;text:string}>()
export function normalizeReadRange(args:Record<string,unknown>,total?:number):{start?:number;end?:number} {
  const number=(value:unknown)=>typeof value==='number' && Number.isFinite(value)?Math.max(0,Math.floor(value)):undefined
  const startLine=number(args.start_line??args.startLine??args.line_start)
  const endLine=number(args.end_line??args.endLine??args.line_end)
  const offset=number(args.offset),limit=number(args.limit),head=number(args.head),tail=number(args.tail)
  const range=Array.isArray(args.range)?args.range:typeof args.range==='string'?args.range.split(/[-:]/).map(Number):undefined
  if(startLine!==undefined || endLine!==undefined)return {start:startLine===undefined?0:Math.max(0,startLine-1),end:endLine}
  if(head!==undefined)return {start:0,end:head}
  if(tail!==undefined)return {start:total===undefined?-tail:Math.max(0,total-tail)}
  if(range?.length===2)return {start:Math.max(0,Number(range[0])-1),end:Number(range[1])}
  // Аудит c22 (P2-1): offset — 1-based (как объявлено в схеме read_file_range
  // «1-based line number to start from (default 1)»): индекс среза = offset-1.
  // Раньше offset трактовался как 0-based — хеш и диапазон наблюдения
  // повторных чтений сдвигались на одну строку.
  if(offset!==undefined || limit!==undefined){
    const start=Math.max(0,(offset??1)-1)
    return {start,end:limit===undefined?undefined:start+limit}
  }
  return {}
}
export function readRangeInfo(args: Record<string, unknown>, total?: number) {
  const { start, end } = normalizeReadRange(args, total)
  const width = end !== undefined ? end - (start ?? 0) : typeof args.tail === 'number' ? Math.floor(args.tail) : Infinity
  return { start, end, startLine1: Math.max(0, start ?? 0) + 1, width: Number.isFinite(width) ? Math.max(0, width) : Infinity, isFullFile: start === undefined && end === undefined }
}
async function observeFile(file:string) {
  const stat=await fsp.stat(file),old=observedFiles.get(file)
  if(old && old.mtime===stat.mtimeMs && old.size===stat.size)return old
  const current={mtime:stat.mtimeMs,size:stat.size,text:await fsp.readFile(file,'utf8')}
  observedFiles.set(file,current)
  if(observedFiles.size>500)observedFiles.delete(observedFiles.keys().next().value!)
  return current
}
export async function refreshFileObservations(messages:ChatMessage[]):Promise<void> {
  await Promise.all([...new Set(messages.flatMap(message=>message.economyFileSnapshots?.map(snapshot=>snapshot.path)??[]))].map(async file=>{try{await observeFile(file)}catch{observedFiles.set(file,{mtime:-1,size:0,text:''})}}))
}
export async function captureFileReadsAsync(message:ChatMessage,call:EffectiveCall):Promise<ChatMessage> {
  if(message.economyError)return message
  const snapshots:NonNullable<ChatMessage['economyFileSnapshots']>=[]
  for(const inner of effectiveCalls(call)) {
    const scope=fileScope(inner)
    if(!scope.local)continue
    const tool = toolParts(inner.name).tool
    const codeTool = CODE_TOOL_RE.test(tool)
    // c21 (B1, P0): сервис индекса и его projectRoot достаются ОДИН раз на
    // вызов — корень сохраняется в снапшот, чтобы sync-контур
    // symbolsIntactAfterShift не строил пустой индекс на подкаталог файла.
    const indexService = codeTool || FILE_READ_RE.test(tool) ? codeIndexServiceForScope(inner) : null
    for(const raw of readPaths(inner))try {
      const lexical=path.resolve(scope.cwd,raw),file=await fsp.realpath(lexical)
      canonicalPaths.set(lexical,file)
      const observed=await observeFile(file)
      // ТЗ «Гибридный кодовый индекс», Точка 3: снапшоты чтений дополняются
      // символьными привязками — body_sha256 переживает сдвиг номеров строк
      // выше точки чтения (правка чужого блока того же файла).
      const symbolIds = indexService ? await symbolsCoveredByRead(indexService, file, inner) : undefined
      if (codeTool) {
        // code_symbol/code_outline: срез = тело запрошенного символа/скелет,
        // sha по нему — повтор без изменения тела дедуплицируется, сдвиг строк
        // не бьёт по наблюдению.
        const range = codeSymbolRange(indexService, inner)
        const text = range ? observed.text.split('\n').slice(range.start, range.end).join('\n') : observed.text
        snapshots.push({path:file,mtime:observed.mtime,size:observed.size,sha256:createHash('sha256').update(text).digest('hex'),...range,symbolIds,...(indexService?{projectRoot:indexService.projectRoot}:{})})
        continue
      }
      const range=normalizeReadRange(inner.arguments,observed.text.split('\n').length)
      const text=range.start!==undefined||range.end!==undefined?observed.text.split('\n').slice(range.start??0,range.end).join('\n'):observed.text
      snapshots.push({path:file,mtime:observed.mtime,size:observed.size,sha256:createHash('sha256').update(text).digest('hex'),...range,symbolIds,...(indexService?{projectRoot:indexService.projectRoot}:{})})
    }catch{}
  }
  return snapshots.length?{...message,economyFileSnapshots:snapshots}:message
}

/** Диапазон строк тела символа для code_symbol (0-based half-open, как у range). */
function codeSymbolRange(service: CodeIndexService | null, inner: EffectiveCall): { start?: number; end?: number } | undefined {
  // ТЗ-c18 v2 (этап B): у code_refs те же аргументы {path, symbol}.
  const codeTool = toolParts(inner.name).tool
  if (codeTool !== 'code_symbol' && codeTool !== 'code_refs') return undefined
  const symbolRef = typeof inner.arguments.symbol === 'string' ? inner.arguments.symbol : ''
  const rawPath = typeof inner.arguments.path === 'string' ? inner.arguments.path : ''
  if (!service || !symbolRef || !rawPath) return undefined
  try {
    const scope = fileScope(inner)
    const digest = service.symbolDigestSync(path.resolve(scope.cwd, rawPath), symbolRef)
    if (!digest) return undefined
    return { start: digest.startLine - 1, end: digest.endLine }
  } catch { return undefined }
}

/** Символы индекса, целиком покрытые чтением (best-effort, без ошибок наружу). */
async function symbolsCoveredByRead(service: CodeIndexService, file: string, inner: EffectiveCall): Promise<NonNullable<NonNullable<ChatMessage['economyFileSnapshots']>[number]['symbolIds']> | undefined> {
  try {
    const text = await fsp.readFile(file, 'utf8')
    const total = text.split('\n').length
    const range = normalizeReadRange(inner.arguments, total)
    const start = (range.start ?? 0) + 1
    const end = range.end ?? total
    const symbols = await service.getSymbolsInRange(file, start, end)
    return symbols.length ? symbols.map(s => ({ id: s.id, qualifiedName: s.qualifiedName, bodySha256: s.bodySha256 })) : undefined
  } catch { return undefined }
}

/** Сервис индекса для области вызова (каталог проекта из контекста панели). */
function codeIndexServiceForScope(inner: EffectiveCall): CodeIndexService | null {
  const settings = readHubConfigView().codeIndex
  if (!settings.enabled) return null
  const scope = fileScope(inner)
  const root = browserPanelContext.getStore()?.projectDir ?? scope.cwd
  if (!root) return null
  try {
    return codeIndexFor(path.resolve(root), () => settings)
  } catch { return null }
}

/**
 * Иммунитет наблюдения к сдвигу строк: все покрытые символы целы?
 * c21 (B1, P0): индекс достаётся по РЕАЛЬНОМУ корню проекта — из снапшота
 * (записан при захвате) либо по ближайшему ЗАРЕГИСТРИРОВАННОМУ корню пула
 * (самый глубокий корень, содержащий файл). Раньше сюда передавался
 * path.dirname(snapshot.path): для любого файла вне корня создавался пустой
 * индекс на несуществующую БД — currentSymbolDigestsSync всегда возвращал
 * null (иммунитет не работал), а подкаталоги вытесняли реальный индекс
 * проекта из LRU-пула (SERVICE_POOL_MAX = 4).
 */
function nearestRegisteredRoot(file: string): string | null {
  let best: string | null = null
  for (const root of codeIndexServices().keys()) {
    if (file === root || file.startsWith(root + path.sep)) {
      if (!best || root.length > best.length) best = root
    }
  }
  return best
}

function symbolsIntactAfterShift(snapshot: NonNullable<ChatMessage['economyFileSnapshots']>[number]): boolean {
  try {
    const settings = readHubConfigView().codeIndex
    if (!settings.enabled) return false
    const root = snapshot.projectRoot ?? nearestRegisteredRoot(snapshot.path)
    if (!root) return false
    // Зарегистрированная служба — без создания новой (LRU-штамп обновится
    // сам); если корень известен из снапшота, но был вытеснен — воссоздаём
    // на ПРАВИЛЬНОМ корне (файл кэша на диске сохранён).
    const service = codeIndexServices().get(root) ?? codeIndexFor(root, () => settings)
    const digests = service.currentSymbolDigestsSync(snapshot.path)
    if (!digests) return false
    return snapshot.symbolIds!.every(entry => digests.get(entry.id)?.bodySha256 === entry.bodySha256)
  } catch {
    return false
  }
}

export const FILE_READ_RE = /^(read_(?:text_file|multiple_files|media_file|file|file_range)|get_file_contents?|head_file|tail_file)$/i

/** ТЗ «Гибридный кодовый индекс», Точка 4: инструменты индекса — те же наблюдения.
 * ARCH7 7.1: композитный code_bundle удалён (дублировал batch_call[code_symbol, code_refs]). */
export const CODE_TOOL_RE = /^(?:hub__)?(?:code_symbol|code_outline|code_refs)$/i

export function readPaths(call: EffectiveCall): string[] {
  const tool = toolParts(call.name).tool
  if (/^(run_command|bash|exec_command|execute_command)$/i.test(tool)) {
    const command = String(call.arguments.command ?? call.arguments.cmd ?? '')
    if (!/^\s*(cat|head|tail|sed\s+-n|grep|rg|less)\b/.test(command) || /[;&|<>`]|\$\(/.test(command)) return []
    const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []
    return words.slice(1).filter(word=>!word.startsWith('-')).map(word=>word.replace(/^['"]|['"]$/g,'')).filter(file=>!/^\d+$/.test(file))
  }
  if (CODE_TOOL_RE.test(tool)) {
    // code_symbol/code_outline/code_refs читают индексированный файл — путь в args.path.
    return typeof call.arguments.path === 'string' && call.arguments.path.trim() ? [call.arguments.path.trim()] : []
  }
  if (!FILE_READ_RE.test(tool) && !/grep|search|find_files/i.test(tool)) return []
  const values = [...PATH_ARG_KEYS.map(key => call.arguments[key]), call.arguments.paths]
  return [...new Set(values.flatMap(value => Array.isArray(value) ? value : [value]).filter((value): value is string => typeof value === 'string' && !!value.trim()).map(value => value.trim()))]
}

export function fileScope(call: EffectiveCall): { scope: string; cwd: string; local: boolean } {
  const config = readHubConfig()
  const prefix = toolParts(call.name).server
  const aliases = buildAliasMaps(Object.keys(config.mcpServers))
  const server = aliases.toServer.get(prefix) ?? prefix
  const definition = config.mcpServers[server]
  const remoteRepository = /github|gitlab|bitbucket/i.test(server) || typeof call.arguments.owner === 'string' || typeof call.arguments.repo === 'string'
  const local = !remoteRepository && (server === 'hub' || server === 'fs' || /filesystem|serena/.test(server) || !!definition && !['http', 'sse'].includes(definition.transport ?? 'stdio'))
  // ТЗ-4 (аудит c6, N-02): у встроенных инструментов хаба (apply_patch,
  // run_command, grep_files…) своего cwd в mcp-servers нет — база относительных
  // путей берётся из контекста панели (каталог проекта чата), а не process.cwd():
  // иначе baseline-снапшот снимался в корне хаба и расходился с реальной правкой.
  const cwd = path.resolve(typeof call.arguments.cwd === 'string' ? call.arguments.cwd : definition?.cwd || browserPanelContext.getStore()?.projectDir || process.cwd())
  const scope = local ? 'localFS' : JSON.stringify(['server', server, call.arguments.owner ?? '', call.arguments.repo ?? call.arguments.repository ?? '', call.arguments.ref ?? call.arguments.branch ?? 'HEAD'])
  return { scope, cwd, local }
}

function fileKey(call: EffectiveCall, raw: string): string {
  const { scope, cwd, local } = fileScope(call)
  if (!local) return JSON.stringify([scope, path.posix.normalize(raw)])
  let value = raw
  if (/^file:/i.test(value)) { try { value = fileURLToPath(value) } catch { return JSON.stringify([scope, raw]) } }
  const absolute = path.resolve(cwd, value)
  return JSON.stringify([scope, canonicalPaths.get(absolute) ?? absolute])
}

/** ТЗ-АРХ-1 (B-03, §3.5 инвариант 7): ЕДИНАЯ функция отпечатка диапазона
 * файла — используется и captureFileReads (стале-детект staleFileReads), и
 * hydrateScoutTargets (снапшоты разведчика). Раньше снапшоты разведчика
 * писали sha256 ВСЕГО файла с 1-based границами, а staleFileReads сверял
 * sha256 ДИАПАЗОНА с 0-based — снапшот считался чужим и ложных дел не было
 * вовсе. Семантика границ: start0Based (включительно), endExclusive. */
export function computeRangeFingerprint(absPath: string, start0Based?: number, endExclusive?: number): { mtime: number; size: number; sha256: string; start?: number; end?: number; text: string } {
  const stat = fs.statSync(absPath)
  const text = fs.readFileSync(absPath, 'utf8')
  const range = start0Based !== undefined || endExclusive !== undefined ? text.split('\n').slice(start0Based ?? 0, endExclusive).join('\n') : text
  return { mtime: stat.mtimeMs, size: stat.size, sha256: createHash('sha256').update(range).digest('hex'), start: start0Based, end: endExclusive, text }
}

function snapshotFile(file: string, start?: number, end?: number) {
  const fp = computeRangeFingerprint(file, start, end)
  return { path: file, mtime: fp.mtime, size: fp.size, sha256: fp.sha256, start, end }
}
export function captureFileReads(message: ChatMessage, call: EffectiveCall): ChatMessage {
  if (message.economyError) return message
  const snapshots: NonNullable<ChatMessage['economyFileSnapshots']> = []
  for (const inner of effectiveCalls(call)) {
    if (!fileScope(inner).local) continue
    for (const file of readPaths(inner)) {
      try {
        const key = JSON.parse(fileKey(inner, file)) as string[]
        const { start, end } = normalizeReadRange(inner.arguments)
        snapshots.push(snapshotFile(key[1], start, end))
      } catch { /* Unreadable paths do not prove a successful file observation. */ }
    }
  }
  return snapshots.length ? { ...message, economyFileSnapshots: snapshots } : message
}
export function staleFileReads(messages: ChatMessage[]): Map<string, string> {
  const calls = new Map(messages.flatMap(message => (message.toolCalls ?? []).map(call => [call.id, call] as const)))
  const laterWrites = new Set<string>(), barriers = new Set<string>(), stale = new Map<string, string>()
  for (const message of messages) {
    // ТЗ-АРХ-4 (§3.2, финализатор Фазы 4): замаскированные stale-чтения
    // (economyStale-маркеры) — уже свернуты в recall-указатели: их живой
    // вид больше не показывает содержимое файла, поэтому «свежий stale
    // после компакции» (staleFileReads(outgoing)) их НЕ содержит — иначе
    // <state> вечно носил бы замаскированный путь в «Устарели после чтения».
    if (message.economyStale) continue
    const changed: string[] = []
    for (const snapshot of message.economyFileSnapshots ?? []) {
      try {
        const observed=observedFiles.get(snapshot.path)
        if(!observed || observed.mtime===snapshot.mtime && observed.size===snapshot.size)continue
        const range=snapshot.start!==undefined || snapshot.end!==undefined ? observed.text.split('\n').slice(snapshot.start??0,snapshot.end).join('\n') : observed.text
        if (observed.mtime<0 || createHash('sha256').update(range).digest('hex') !== snapshot.sha256) {
          // ТЗ «Гибридный кодовый индекс», Точка 3: строковый срез изменился
          // (сдвиг номеров строк), но ПОКРЫТЫЕ СИМВОЛЫ не менялись — тело
          // функции/правки побайтово то же, наблюдение остаётся живым
          // источником; recall:ID валиден, перечитывать не нужно.
          if (!(snapshot.symbolIds?.length && symbolsIntactAfterShift(snapshot))) changed.push(snapshot.path)
        }
      } catch { changed.push(`${snapshot.path} (файл недоступен; было sha256=${snapshot.sha256})`) }
    }
    if (changed.length) stale.set(sourceId(message), changed.join(', '))
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.economyStale) continue // замаскированный маркер — не живое чтение (ТЗ-АРХ-4)
    if (message.role !== 'tool' || !message.economyCallOutcomes && (message.economyError || message.content.startsWith('ОШИБКА ИНСТРУМЕНТА:'))) continue
    const outer = calls.get(message.toolCallId ?? '')
    if (!outer) continue
    // Reversing leaves models sequential batch execution. Parallel batches use a conservative barrier.
    const inner = message.economyCallOutcomes ? message.economyCallOutcomes.filter(outcome=>outcome.ok).flatMap(outcome=>effectiveCalls(outcome.call)) : effectiveCalls(outer)
    for (const call of [...inner].reverse()) {
      const write = classifyWriteCall(call.name, call.arguments)
      const files = readPaths(call)
      if(!write && !files.length)continue
      const location = fileScope(call), scope = location.scope
      if (write) {
        for (const target of write.paths) laterWrites.add(fileKey(call, target))
        if (write.rollback !== 'snapshot' || !write.paths.length) barriers.add(scope)
        continue
      }
      const affected = files.filter(file => {
        const key = fileKey(call, file)
        const canonical = location.local ? (JSON.parse(key) as string[])[1] : undefined
        if (canonical && message.economyFileSnapshots?.some(snapshot => snapshot.path === canonical) && observedFiles.has(canonical)) return false
        return laterWrites.has(key) || barriers.has(scope)
      })
      if (affected.length) stale.set(sourceId(message), affected.join(', ') + (barriers.has(scope) ? ' (могло измениться)' : ''))
    }
  }
  return stale
}

/* ------------------------------------------------------------------------- *
 * ТЗ-АРХ-2 (§3.2): гидратация economyFileSnapshots разведчика (перенесена из
 * session.ts — домен наблюдений файлов).
 * ------------------------------------------------------------------------- */
  /** ТЗ-c22 (E-01c): гидратация economyFileSnapshots из targets Task Context
   *  Pack разведчика delegate_explore. Верификация по диску: путь существует,
   *  символы диапазона живы в кодовом индексе, и первая содержательная строка
   *  тела ДОСЛОВНО присутствует в ответе разведчика (неточная цитата слабой
   *  модели не становится ложным снапшотом). Максимум 3 target-файла. */
export async function hydrateScoutTargets(resultText: string, projectDir: string, codeIndexFor: (dir: string, settings: () => unknown) => { getSymbolsInRange: (absPath: string, start: number, end: number) => Promise<Array<{ startLine: number; endLine: number; id: string; qualifiedName: string; bodySha256: string }>> }): Promise<NonNullable<ChatMessage['economyFileSnapshots']>> {
    const snapshots: NonNullable<ChatMessage['economyFileSnapshots']> = []
    try {
      const codeIndexSettings = readCodeIndexSettings()
      if (!codeIndexSettings.enabled) return snapshots
      const service = codeIndexFor(projectDir, () => codeIndexSettings)
      const targetRe = /`?([\w./\\-]+\.[A-Za-z0-9]{1,8})`?[^`\n]{0,120}?(\d{1,5})\s*\.\.\s*(\d{1,5})/g
      const seen = new Set<string>()
      for (const match of resultText.matchAll(targetRe)) {
        if (snapshots.length >= 3) break
        const relPath = match[1]
        const start = Number(match[2])
        const end = Number(match[3])
        if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start > 400) continue
        const absPath = path.resolve(projectDir, relPath)
        if (seen.has(absPath)) continue
        if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue
        const covered = await service.getSymbolsInRange(absPath, start, end)
        if (!covered.length) continue
        const text = fs.readFileSync(absPath, "utf8").split("\n")
        // Дословность: хотя бы один символ диапазона целиком процитирован.
        const verified = covered.filter(symbol => {
          const bodyLines = text.slice(symbol.startLine - 1, symbol.endLine).map(line => line.trim()).filter(line => line.length > 3)
          return bodyLines.length > 0 && bodyLines.every(line => resultText.includes(line))
        })
        if (!verified.length) continue
        seen.add(absPath)
        // ТЗ-АРХ-1 (B-03): ЕДИНЫЙ отпечаток диапазона с file-observations.ts
        // (staleFileReads): 0-based start / exclusive end, sha256 ДИАПАЗОНА.
        // Раньше здесь писался sha256 всего файла с 1-based границами —
        // стале-детект снапшотов разведчика всегда расходился с реальностью.
        const rangeStart = Math.min(start, verified[0].startLine) - 1
        const rangeEnd = Math.max(end, verified[verified.length - 1].endLine)
        const fp = computeRangeFingerprint(absPath, rangeStart, rangeEnd)
        snapshots.push({
          path: absPath,
          mtime: fp.mtime,
          size: fp.size,
          sha256: fp.sha256,
          start: rangeStart,
          end: rangeEnd,
          projectRoot: projectDir,
          symbolIds: verified.map(symbol => ({ id: symbol.id, qualifiedName: symbol.qualifiedName, bodySha256: symbol.bodySha256 })),
        })
      }
    } catch {
      /* разведка без снапшотов безопасна: обычный дедуп по ключу вызова */
    }
    return snapshots
  }

