import { createHash } from 'node:crypto'
import type { ChatMessage } from '../protocol'
import { classifyWriteCall } from '../delegate/file-edits'
import { effectiveCalls } from '../effective-calls'
import { isObservationCall } from '../observation-call'
import { ToolClassifier } from '../tool-classes'
import { protectedContext } from './protected-context'
import { sourceId } from './summary-selection'
import { compactWriteArguments, contextMarker, errorLines, resultWindow } from './context-result'
import { staleFileReads, FILE_READ_RE } from './file-observations'
import { estimatedMessageTokens, messageMeasure } from './context-budget'
import { imageDimsFromBase64 } from './image-dims'
import { estimateTextTokens } from './token-estimate'

export interface CompactionResult { messages: ChatMessage[]; stages: string[]; before: number; after: number; fits: boolean; /** ТЗ-5 (c13, Suffix-Cost): индекс первого заменённого сообщения — для расчёта суффикса, который придётся перезаписать в кэше провайдера. */ firstChangedIndex?: number }
export interface CompactionOptions {
  limit: number
  target?: number
  messageCount?: (message: ChatMessage) => number
  count?: (messages: ChatMessage[]) => number
  archive?: (message: ChatMessage) => void
  fits?: (messages: ChatMessage[]) => boolean
  allowOversizedResult?: boolean
  losslessOnly?: boolean
  replaceStale?: boolean
  /** ТЗ-5 (c13, C12-5 + Suffix-Cost Tail-First): разрешённые к маскированию
   *  sourceId устаревших чтений (выгодные по позиционной окупаемости);
   *  не задано — маскируются все доступные (ручное сжатие из UI). */
  staleAllow?: Set<string>
  /** ТЗ-c22 (E-05): синхронный AST-скелет файла из SQLite code-index
   *  (с пометкой правленых символов). null/пустая строка — прозрачный
   *  fallback на regex-скелет fileSkeleton(). */
  codeOutline?: (filePath: string, touchedSymbols?: ReadonlySet<string>) => string | null
}
function lineCount(text: string): number {
  let count=1
  for(let position=text.indexOf('\n');position>=0;position=text.indexOf('\n',position+1))count++
  return count
}

/* ------------------------------------------------------------------------- *
 * Ревью tz13-c4 (P1, «сжатие»): механический индекс якорей в заглушке —
 * как первый слой Hermes. При замене наблюдения/команды маркером из
 * УБИРАЕМОГО текста регэкспами извлекаются якоря (пути файлов, sha-хеши,
 * строки ошибок) и вписываются в описание маркера: модели не нужно звать
 * recall, чтобы вспомнить, ГДЕ была ошибка или какой файл
 * упоминался, — а по точному якорю recall попадает с первого раза.
 * ------------------------------------------------------------------------- */
const ANCHOR_PATH_RE = /(?:[A-Za-z]:)?(?:[\w.-]+[/\\]){1,6}[\w.-]+\.[A-Za-z0-9]{1,8}/g
const ANCHOR_SHA_RE = /\b[0-9a-f]{7,64}\b/gi
const ANCHOR_ERROR_RE = /^(?:[\w.]+(?:Error|Exception)|Error|ОШИБКА|FAILED|FAIL|error)\b[^\n]{0,100}/gim
const ANCHOR_INDEX_MAX_CHARS = 320
const ANCHOR_INDEX_MAX_ITEMS = 8

/* ------------------------------------------------------------------------- *
 * ТЗ-5 (аудит c6/c8, «AST-Skeletons»): при эпохальной компакции старое чтение
 * кода заменяется не слепой строкой «[180L]» (провоцирует повторные чтения),
 * а детерминированным скелетом экспортов/сигнатур с номерами строк — за
 * миллисекунды и без LLM (методика Cursor/Codex fuzzy-apply: модель помнит
 * все типы и имена и дочитывает только нужный диапазон read_file_range).
 * ------------------------------------------------------------------------- */
const SKELETON_MAX_LINES = 40
const SKELETON_MAX_CHARS = 2200
const SKELETON_LINE_RE =
  /^\s*(?:@\w+|import\b|from\s+[\w.]+\s+import\b|package\b|using\b|export\b(?:\s+default)?\b|pub\b|module\b|namespace\b|class\b|interface\b|type\b|enum\b|struct\b|trait\b|fn\b|func\b|def\b|async\b|function\b|const\b|let\b|var\b|public\b|private\b|protected\b|internal\b|static\b|final\b|abstract\b|override\b|virtual\b)/

/** Детерминированный скелет файла: структурные строки с номерами, без LLM. */
export function fileSkeleton(content: string, limits: { lines?: number; chars?: number } = {}): string {
  const maxLines = limits.lines ?? SKELETON_MAX_LINES
  const maxChars = limits.chars ?? SKELETON_MAX_CHARS
  const lines = content.split('\n')
  const picked: string[] = []
  let used = 0
  for (let index = 0; index < lines.length && picked.length < maxLines; index++) {
    const line = lines[index]
    if (!SKELETON_LINE_RE.test(line)) continue
    const trimmed = line.length > 110 ? `${line.slice(0, 110).trimEnd()}…` : line
    const entry = `${index + 1}: ${trimmed.replace(/\s+$/,'')}`
    if (used + entry.length + 1 > maxChars) break
    picked.push(entry)
    used += entry.length + 1
  }
  return picked.join('\n')
}

/** Маркер со скелетом: многострочный (в отличие от contextMarker, сжимающего пробелы). */
function skeletonMarker(message: ChatMessage, header: string, skeleton: string): ChatMessage {
  return { ...message, content: `[recall:${sourceId(message)} ${header}\n${skeleton}\n; полный текст — recall]`, images: undefined }
}

/** Якоря сжимаемого текста: пути, sha, первые строки ошибок (механика Hermes). */
export function extractAnchors(content: string, limits: { chars?: number; items?: number } = {}): string {
  const maxChars = limits.chars ?? ANCHOR_INDEX_MAX_CHARS
  const maxItems = limits.items ?? ANCHOR_INDEX_MAX_ITEMS
  const seen = new Set<string>()
  const anchors: string[] = []
  const push = (value: string) => {
    const anchor = value.trim().replace(/\s+/g, " ")
    if (anchor.length < 4 || anchor.length > 120 || seen.has(anchor)) return
    seen.add(anchor)
    anchors.push(anchor)
  }
  for (const match of content.match(ANCHOR_ERROR_RE) ?? []) push(match)
  for (const match of content.match(ANCHOR_PATH_RE) ?? []) push(match)
  for (const match of content.match(ANCHOR_SHA_RE) ?? []) if (/[a-f]/i.test(match)) push(match)
  if (!anchors.length) return ""
  let index = ""
  for (const anchor of anchors.slice(0, maxItems)) {
    if (index.length + anchor.length + 2 > maxChars) break
    index = index ? `${index}; ${anchor}` : anchor
  }
  return index
}
export function compactPhysically(source: ChatMessage[], options: CompactionOptions): CompactionResult {
  const count = options.count ?? ((messages: ChatMessage[]) => messages.reduce((sum, message) => sum + estimatedMessageTokens(message), 0))
  const messages = source.slice()
  const before = count(messages), stages: string[] = []
  const messageCount = options.messageCount ?? (options.count ? (message:ChatMessage)=>count([message])-count([]) : estimatedMessageTokens)
  let total = before
  const target = options.target ?? options.limit
  const fits = () => total <= target
  if (fits() && !options.replaceStale && !messages.some(message=>message.economyRecallOf)) return { messages: source, stages, before, after: before, fits: options.fits ? options.fits(messages) : true }
  const protectedIndices = protectedContext(messages, target)
  const calls = new Map(messages.flatMap(message => (message.toolCalls ?? []).map(call => [call.id, call] as const)))
  let firstChangedIndex: number | undefined
  const replace = (index: number, replacement: ChatMessage, stage: string) => {
    const original = messages[index]
    const candidate = { ...replacement, economySource: sourceId(original), economyOriginals: original.economyOriginals ?? [original], economyEmergency: true, ...(stage==='stale-reads'?{economyStale:true}:{}) }
    if (stage!=='stale-reads' && estimatedMessageTokens(candidate) >= estimatedMessageTokens(original)) return
    // ТЗ-c22 (B-01, инвариант архива): если сообщение уже несёт СЫРОЙ оригинал
    // от t=0 ingest (economyOriginals[0] — полный текст файла/команды до
    // усечения окном arrivalCap), архивируется именно он — под тем же sourceId,
    // под которым t=0 уже клал его в archiveContextAsync (session.ts) или в
    // this.archive (worker.ts). Иначе recall затирал бы полный файл
    // усеченным окном со случайным art_<UUID> из original.content.
    const rawToArchive: ChatMessage = original.economyOriginals?.length === 1
      ? { ...original.economyOriginals[0], economySource: sourceId(original) }
      : original
    options.archive?.(rawToArchive)
    messages[index] = candidate
    if (firstChangedIndex === undefined || index < firstChangedIndex) firstChangedIndex = index
    total += messageCount(messages[index]) - messageCount(original)
    if (!stages.includes(stage)) stages.push(stage)
  }
  const latestCompaction = messages.findLastIndex(message=>message.reasoningState?.anthropicCompaction?.length || message.reasoningState?.responsesReasoning?.some(item=>item.type==='compaction'))
  const visible = (index:number) => latestCompaction<0 || index>=latestCompaction
  const available = (index: number) => visible(index) && !protectedIndices.has(index) && !messages[index].economyOpaque
  const marker = (message: ChatMessage, description: string) => ({ ...message, content: contextMarker(sourceId(message), message.content.length, description), images: undefined })
  const newest = new Map<string, number>()
  const classifier = new ToolClassifier()
  const keys = new WeakMap<ChatMessage, string>()
  const key = (message: ChatMessage) => {
    let hash = keys.get(message)
    if (!hash) {
      hash = createHash('sha256').update(JSON.stringify([message.toolName, calls.get(message.toolCallId ?? '')?.arguments, messageMeasure(message).contentHash])).digest('hex')
      keys.set(message, hash)
    }
    return hash
  }
  const recalled = new Map<string, number>()
  messages.forEach((message, index) => {
    if (message.role === 'tool') newest.set(key(message), index)
    if (message.economyRecallOf && !message.economyError) recalled.set(`${message.economyRecallOf}:${messageMeasure(message).contentHash}`, index)
  })
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!visible(index) || message.economyPinned || message.economyOpaque || message.role !== 'tool') continue
    const recalledAt = recalled.get(`${message.economyRecallOf ?? sourceId(message)}:${messageMeasure(message).contentHash}`)
    if (recalledAt !== undefined && recalledAt > index) {
      replace(index, marker(message, `restored=${sourceId(messages[recalledAt])}`), 'duplicates')
      continue
    }
    const latest = newest.get(key(message))
    if (!fits() && latest !== undefined && latest > index) replace(index, marker(message, `duplicate=${sourceId(messages[latest])}`), 'duplicates')
  }
  if (!options.replaceStale && (fits() || options.losslessOnly)) return { messages, stages, before, after: total, fits: options.fits ? options.fits(messages) : total <= options.limit, firstChangedIndex }
  const stale = staleFileReads(messages)
  for (let index = 0; index < messages.length && (options.replaceStale || !fits()); index++) {
    const id = sourceId(messages[index])
    // ТЗ-5 (c13, C12-5): маскируются только разрешённые окупаемостью чтения
    // (staleAllow); без списка — все доступные (ручное сжатие, порог T).
    if (available(index) && !messages[index].economyStale && stale.has(id) && (!options.staleAllow || options.staleAllow.has(id))) replace(index, marker(messages[index], `stale path=${stale.get(id)}; read current file`), 'stale-reads')
  }
  if (fits() || options.losslessOnly) return { messages, stages, before, after: total, fits: options.fits ? options.fits(messages) : total <= options.limit, firstChangedIndex }
  const resultByCall = new Map(messages.filter(message => message.role === 'tool').map(message => [message.toolCallId, message]))
  const successful = new Set(messages.filter(message => message.role === 'tool' && !message.economyError && !message.content.startsWith('ОШИБКА')).map(message => message.toolCallId))
  for (let index = 0; index < messages.length && !fits(); index++) {
    const message = messages[index]
    const oversizedWrite=visible(index)&&!message.economyPinned&&!message.economyOpaque&&messageCount(message)>options.limit
    if ((!available(index)&&!oversizedWrite) || !message.toolCalls?.length) continue
    const toolCalls = message.toolCalls.map(call => successful.has(call.id) && classifyWriteCall(call.name, call.arguments) ? { ...compactWriteArguments(call, resultByCall.get(call.id)?.economyDiff), arguments: { ...compactWriteArguments(call, resultByCall.get(call.id)?.economyDiff).arguments, recall: sourceId(message) } } : call)
    replace(index, { ...message, toolCalls }, 'write-inputs')
  }
  const candidates = messages.map((message, index) => ({ index, score: messageCount(message) * (1 + (messages.length - index) / messages.length) })).sort((a, b) => b.score - a.score).map(item => item.index)
  // ТЗ-АРХ-1 (Этап 6.1, §3.3): единое правило «скриншоты старше последних 3».
  // Прежде жило в ретро-контуре applyExistingEconomyStable (удалён вместе со
  // стабильным кэшем видов): то же окно последних трёх, тот же маркер, та же
  // семантика «ровно один раз на скриншот» — после замены images нет,
  // повторная замена физически невозможна (идемпотентность).
  {
    const screenshotIdx = messages.map((message, index) => message.images?.length && message.toolName ? index : -1).filter(index => index >= 0)
    const recentScreenshots = new Set(screenshotIdx.slice(-3))
    for (const index of screenshotIdx) {
      if (recentScreenshots.has(index)) continue
      const message = messages[index]
      const id = sourceId(message)
      replace(index, { ...message, images: undefined, content: `${message.content}\n[Старое изображение опущено; исторический источник ${id}; recall {id:"${id}",images:true}. Для текущего состояния сделай новый снимок.]` }, 'old-screenshots')
    }
  }
  for (const stage of ['observations', 'commands', 'images'] as const) {
    for (const index of stage === 'observations' ? candidates : messages.keys()) {
      if (fits()) break
      const message = messages[index], outerCall = calls.get(message.toolCallId ?? '') ?? { name: message.toolName ?? '', arguments: {} }
      // ТЗ-3 (B3): команда/наблюдение, выполненные через call_tool, сжимаются
      // на своей стадии — классификация по развёрнутому вызову (effectiveCalls).
      // ТЗ-4 (аудит c6, замечание к DoD#4): в batch_call из ≥ 2 вызовов ищем
      // ВНУТРЕННИЙ вызов-команду — раньше пакет [apply_patch, run_command]
      // оставался неразвёрнутым (batch_call) и не попадал в стадию commands.
      const effective = effectiveCalls(outerCall)
      const commandInner = effective.find(c => /(?:^|__)(?:run_command|bash|exec_command|execute_command)$/.test(c.name))
      const call = commandInner ?? (effective.length === 1 ? effective[0] : outerCall)
      // ТЗ-c22 (B-01, P0): исторически economyOriginals означало «уже сжато
      // компакцией», но после Zero-Rewrite Ingest (t=0) этот флаг стоит на
      // КАЖДОМ усечённом/дедуплицированном результате агента и на 100%
      // tool-выводов воркера — из-за чего самые крупные сообщения пропускали
      // стадии skeletons/observations/commands/images и проваливались сразу
      // в грубый oversized-result. Настоящий признак «уже сжато» — тройка
      // economyEmergency/economySummary/economyStale, выставляемая replace().
      const alreadyCompacted = Boolean(message.economyEmergency || message.economySummary || message.economyStale)
      if (!available(index) || alreadyCompacted || message.toolName?.startsWith('notes__') || /^(recall|context__recall|recall_context)$/.test(message.toolName ?? '') && !messages.slice(index + 1).some(next => next.role === 'assistant')) continue
      const command = !!(commandInner || /(?:^|__)(?:run_command|bash|exec_command|execute_command)$/.test(call.name))
      if (stage === 'observations' && message.role === 'tool' && !command && !message.images?.length && isObservationCall(call, classifier) && !message.economyError) {
        // ТЗ-5 (AST-Skeletons): чтение кода сжимается скелетом сигнатур с
        // номерами строк — модель помнит структуру и не перечитывает файл,
        // чтобы вспомнить имя функции. Скелет занимает ≤ 15% исходных токенов,
        // иначе это не скелет, а пересказ — обычный маркер с якорями.
        // ТЗ-c22 (B-01): сообщения с images?.length не трогаются стадией
        // observations — их обрабатывает специализированная стадия images
        // с размерами w×h и подсказкой images:true (защита двойной замены).
        // ТЗ-c22 (E-05): сперва реальный AST-скелет из SQLite code-index
        // (мульти-языковой, с точными диапазонами и пометкой правленых
        // символов), regex-скелет — прозрачный fallback.
        const readFile = FILE_READ_RE.test(call.name.split('__').pop() ?? call.name)
        const snapshotPath = message.economyFileSnapshots?.[0]?.path
        const outlineFromFile = readFile && options.codeOutline && snapshotPath ? options.codeOutline(snapshotPath) : null
        const skeleton = readFile ? (outlineFromFile || fileSkeleton(message.content)) : ''
        if (skeleton && estimateTextTokens(skeleton) <= .15 * Math.max(1, estimatedMessageTokens(message))) {
          replace(index, skeletonMarker(message, `${call.name} ${JSON.stringify(call.arguments).slice(0, 120)} ${lineCount(message.content)}L; скелет:`, skeleton), 'skeletons')
          continue
        }
        const anchors = extractAnchors(message.content)
        replace(index, marker(message, `${call.name} ${JSON.stringify(call.arguments).slice(0,120)} ${lineCount(message.content)}L${anchors ? `; якоря: ${anchors}` : ''}`), stage)
      }
      if (stage === 'observations' && message.role === 'tool' && message.economyError) {
        const content = resultWindow(message.content, Math.max(128, Math.min(2000, target * .04)), sourceId(message), 'command').text
        replace(index, { ...message, content }, 'observations-errors')
      }
      if (stage === 'commands' && command && message.role === 'tool') {
        const evidence = errorLines(message.content).join('\n')
        // Ревью c4 + ТЗ-3 (B3, дефект D-03): индекс якорей (пути/sha) — в маркер,
        // чтобы не звать recall ради «где был этот файл/хеш». Раньше
        // дубль поля content в этом же литерале перезаписывал заглушку с
        // якорями старым шаблоном без них — якоря терялись на 100% вызовов.
        const anchors = extractAnchors(message.content)
        const desc = `команда ${JSON.stringify(call.arguments).slice(0, 120)}; ${lineCount(message.content)} строк; статус ${message.economyError ? 'ошибка' : 'завершено'}${anchors ? `; якоря: ${anchors}` : ''}`
        const stub = marker(message, desc)
        replace(index, evidence ? { ...stub, content: `${stub.content}\n${evidence}` } : stub, stage)
      }
      if (stage === 'images' && message.images?.length) replace(index, marker(message, `изображения: ${message.images.map((image,index)=>{const dims=imageDimsFromBase64(image.data);return `${index+1}: ${image.mimeType}${dims?` ${dims.w}×${dims.h}`:''}, msg:${sourceId(message)}`}).join('; ')}; ${message.content}; вернуть также images:true`), stage)
    }
  }
  if (total > options.limit && options.allowOversizedResult !== false) {
    const shrinkable = messages.flatMap((message, index) => visible(index) && message.role === 'tool' && !message.economyPinned && !message.economyOpaque && !/^(recall|context__recall|recall_context)$/.test(message.toolName ?? '') && !message.toolName?.startsWith('notes__') ? [index] : [])
    const emptyResults = messages.map((message, index) => shrinkable.includes(index) ? { ...message, content: '', images: undefined } : message)
    const resultBudget = Math.max(0, options.limit - count(emptyResults))
    const fairShare = Math.floor(resultBudget * .85 / Math.max(1, shrinkable.length))
    for (const index of shrinkable) {
      if (total <= options.limit) break
      const message = messages[index]
      const free = Math.max(fairShare, options.limit - total + messageCount(message))
      if (free <= 0 || messageCount(message) <= free) continue
      const call = calls.get(message.toolCallId ?? ''), name = call?.name ?? message.toolName ?? ''
      const kind = /run_command|bash|exec_command/.test(name) ? 'command' : /read.*file/.test(name) ? 'file' : /list|search|grep/.test(name) ? 'list' : 'text'
      const empty = messageCount({ ...message, content: '', images: undefined })
      const content = resultWindow(message.content, Math.max(0, free - empty), sourceId(message), kind, text => messageCount({ ...message, content: text, images: undefined }) - empty).text
      replace(index, { ...message, content, images: undefined }, 'oversized-result')
    }
  }
  return { messages, stages, before, after: count(messages), fits: options.fits ? options.fits(messages) : count(messages) <= options.limit, firstChangedIndex }
}
export function structuralDigest(messages: ChatMessage[]): string {
  const results = new Map(messages.filter(message=>message.role==='tool').map(message=>[message.toolCallId,message]))
  const calls = new Map(messages.flatMap(message => (message.toolCalls ?? []).map(call => [call.id, call] as const)))
  return messages.map(message => {
    if (message.role === 'user' || message.economySummary) return `${message.role}: ${message.content}`
    if (message.toolCalls?.length) return [message.content,...message.toolCalls.map(call=>{
      const result=results.get(call.id)
      const args=classifyWriteCall(call.name,call.arguments)?compactWriteArguments(call).arguments:call.arguments
      return `${call.name} ${JSON.stringify(args)}: ${result ? result.economyError?'ошибка':'завершено' : 'ожидает результат'}${result ? `; источник ${sourceId(result)}\n${errorLines(result.content).join('\n')}` : ''}`
    })].filter(Boolean).join('\n')
    if (message.role === 'tool' && calls.has(message.toolCallId??''))return ''
    if (message.role === 'tool') {
      const call = calls.get(message.toolCallId ?? '')
      const args = call && classifyWriteCall(call.name,call.arguments) ? compactWriteArguments(call).arguments : call?.arguments ?? {}
      return `${message.toolName}: ${JSON.stringify(args)}; ${message.economyError ? 'ошибка' : 'завершено'}; источник ${sourceId(message)}\n${errorLines(message.content).join('\n')}`
    }
    const text = message.content.replace(/(.)\1+/gu, run => {
      const encoded = `[${Array.from(run)[0]} × ${Array.from(run).length}]`
      return encoded.length < run.length ? encoded : run
    })
    const fragments = text.split(/(?<=[.!?])\s+|\n/)
    const seen = new Set<string>()
    const unique = fragments.filter(fragment => { if (seen.has(fragment)) return false; seen.add(fragment); return true })
    const compact = unique.length < fragments.length ? `${unique.join('\n')}\n[Точные повторы: ${fragments.length - unique.length}; оригинал: ${sourceId(message)}]` : text
    return `${message.role}: ${compact}`
  }).join('\n')
}

/** Результат физического сжатия принимается только внутри события сжатия; stale-reads сама по себе повод не даёт (инвалидирует кэш). */
export function acceptPhysicalCompaction(input: { paysOff: boolean; fits: boolean; prefixRewritten: boolean; stages: string[] }): boolean {
  return input.paysOff || !input.fits || (input.prefixRewritten && input.stages.includes('stale-reads'))
}
