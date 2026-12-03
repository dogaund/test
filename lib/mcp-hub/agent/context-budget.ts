import { createHash } from 'node:crypto'
import type { ChatMessage, ToolDef, WorkerCompletion } from '../protocol'
import type { ProviderCapabilities, LLMProvider } from '../delegate/types'
import { estimateTextTokens, estimateJsonTokens } from './token-estimate'
import { parseOverflowError } from './overflow-parse'
import { imageDimsFromBase64, visionTokensFor } from './image-dims'
import { publicTokenizer, measureTokenCorpus } from './tokenizer-calibration'
import { loadCalibration, saveCalibration } from './context-calibration-store'

export type TextClass = 'code' | 'json' | 'ascii' | 'non-ascii' | 'tools' | 'mixed'
export interface CalibrationSample { kind: TextClass; estimated: number; actual: number; toolHash?: string }
export interface BudgetSnapshot {
  W: number; Omax: number; Oneed: number; Treq?: number; epsilon: number; inputLimit: number
  estimatedInput: number; growth: number; deficit: number; free: number; maxOutputTokens: number
  requestBytes?: number; byteDeficit: number; imageViolations: string[]; fits: boolean
}
/**
 * Верхняя граница поправки, набранной по замерам. Одна ошибка оценки ×5 даёт
 * (actual−estimated)/actual = 0,8 и оставляла бы 20 % окна (REALTEST2, находка A:
 * `inputLimit` 203 тыс. вместо ≈ 883 тыс.). Даже при большой ошибке оценки лимит ввода
 * не опускается ниже половины доступного окна; точность возвращают ratio по классам
 * текста и точный счёт `recordExact`.
 */
const MAX_CALIBRATION_EPSILON = .5
export const upperQuantile = (values: number[], probability = .99): number => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)]
}
function textClass(text: string): TextClass {
  try { if (typeof JSON.parse(text) === 'object') return 'json' } catch { /* ordinary text */ }
  if (/(?:import |export |function |=>|\bconst |\bclass |interface )/.test(text)) return 'code'
  return /[^\x00-\x7f]/.test(text) ? 'non-ascii' : 'ascii'
}
export class TokenCalibration {
  private samples: CalibrationSample[] = []
  observe(sample: CalibrationSample): void {
    if (sample.estimated > 0 && sample.actual >= 0 && Number.isFinite(sample.actual)) {
      this.samples.push(sample)
      if (this.samples.length > 500) this.samples.splice(0, this.samples.length - 500)
    }
  }
  ratio(kind: TextClass): number {
    const samples = this.samples.filter(sample => sample.kind === kind)
    return samples.length ? samples.reduce((sum, sample) => sum + sample.actual, 0) / samples.reduce((sum, sample) => sum + sample.estimated, 0) : 1
  }
  get epsilon(): number {
    return upperQuantile(this.samples.map(sample => Math.max(0, sample.actual - sample.estimated) / Math.max(sample.actual, 1)))
  }
  export(): CalibrationSample[] { return [...this.samples] }
  load(samples: CalibrationSample[]): void { for (const sample of samples) this.observe(sample) }
}
const tokenPayload = ({role,content,toolCalls,toolCallId,reasoningState,thinkingBlocks,meta}:ChatMessage) => ({role,content,toolCalls,toolCallId,reasoningState,thinkingBlocks,meta})
function unescapedText(value:unknown, opaque=false):string {
  if(value===undefined || value===null)return ''
  if(typeof value==='string')return value
  if(Array.isArray(value))return value.map(item=>unescapedText(item,opaque)).join('\n')
  if(typeof value==='object')return Object.entries(value).filter(([key])=>!opaque || !['encrypted_content','signature'].includes(key)).map(([key,item])=>`${key}: ${unescapedText(item,opaque)}`).join('\n')
  return String(value)
}
function messageTokenText(message:ChatMessage):string {
  return unescapedText({role:message.role,content:message.content,toolCalls:message.toolCalls,toolCallId:message.toolCallId})+'\n'+unescapedText(message.reasoningState??{thinkingBlocks:message.thinkingBlocks},true)
}
const imageTokens = (message:ChatMessage) => message.images?.reduce((sum,image)=>sum+visionTokensFor(imageDimsFromBase64(image.data)),0) ?? 0
const messageCache = new WeakMap<ChatMessage, { tokens: number; bytes: number; hash: string; sourceHash: string; contentHash: string }>()
export function messageMeasure(message: ChatMessage) {
  let entry = messageCache.get(message)
  if (!entry) {
    const text = JSON.stringify(tokenPayload(message)), images = imageTokens(message)
    entry = { tokens: 4 + estimateTextTokens(messageTokenText(message)) + images, bytes: Buffer.byteLength(text) + (message.images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0), hash: createHash('sha256').update(text).update(JSON.stringify(message.images ?? [])).digest('hex'), sourceHash: createHash('sha256').update(JSON.stringify(message.messageId ? {messageId:message.messageId} : {role:message.role,content:message.content,toolCalls:message.toolCalls,toolCallId:message.toolCallId,images:message.images})).digest('hex'), contentHash: createHash('sha256').update(message.content).update(JSON.stringify(message.images ?? [])).digest('hex') }
    messageCache.set(message, entry)
  }
  return entry
}
const fingerprints = (messages: ChatMessage[]) => messages.map(message => messageMeasure(message).hash)
export function sentContext(messages: ChatMessage[]): ChatMessage[] {
  const latest = messages.findLastIndex(message => message.reasoningState?.anthropicCompaction?.length || message.reasoningState?.responsesReasoning?.some(item => item.type === 'compaction'))
  return messages.filter((message, index) => !message.economyState && !message.economyServerCompacted && (latest < 0 || index >= latest || message.role === 'system'))
}
export const estimatedMessageTokens = (message: ChatMessage): number => messageMeasure(message).tokens
export function inputLimitFor(window: number, output: number, requestLimit?: number, epsilon = 0, separate = false): number {
  if (!Number.isFinite(window) || window <= 0) throw new Error('Неизвестно физическое окно модели: настройте capabilities для точного ID модели')
  if (!Number.isFinite(output) || output < 0 || epsilon < 0 || epsilon >= 1) throw new Error('Некорректные параметры физического бюджета')
  return Math.max(0, Math.floor(Math.min(separate ? window : window - output, requestLimit ?? Infinity) * (1 - epsilon)))
}
export function summaryCapacity(input: number, window: number, outputLimit?: number, destination = Infinity): number {
  inputLimitFor(window, 0)
  return Math.max(0, Math.floor(Math.min(outputLimit ?? window, window - input, destination)))
}
type HeadroomPricing = { cacheWritePer1M?: number; cacheReadPer1M?: number; inputPer1M?: number; outputPer1M?: number }
/** `prefix` — размер префикса, который переписывается ПОСЛЕ сжатия; `summaryCost` — цена самого сжатия в долларах (0 = не учитывать). */
export function compactionHeadroom(deficit: number, meanGrowth: number, prefix: number, pricing?: HeadroomPricing, summaryCost = 0): number {
  if (!pricing?.cacheWritePer1M || !pricing.cacheReadPer1M || meanGrowth <= 0) return Math.max(0, deficit) + Math.max(0, meanGrowth)
  const rewrite = prefix * pricing.cacheWritePer1M / 1e6 + summaryCost
  const k = Math.max(1, Math.round(Math.sqrt(2 * rewrite / (meanGrowth * pricing.cacheReadPer1M / 1e6))))
  return Math.max(0, deficit) + k * meanGrowth
}
/** Цена одного сжатия: вход сжимающей модели по цене чтения кэша плюс выход сводки. */
export function summaryCostUsd(source: number, pricing?: HeadroomPricing): number {
  if (!pricing?.outputPer1M) return 0
  const read = pricing.cacheReadPer1M ?? pricing.inputPer1M ?? 0
  return (source * read + Math.min(4000, .05 * source) * pricing.outputPer1M) / 1e6
}
export class ContextBudget {
  readonly calibration: TokenCalibration
  private outputs: number[] = []
  private growths: number[] = []
  private previous?: { hashes: string[]; tools: string; actual: number; estimate: number }
  private exact?: { hashes: string[]; tools: string; actual: number }
  recordExact(messages:ChatMessage[],tools:ToolDef[],actual:number):void {
    if(!Number.isSafeInteger(actual)||actual<0)throw new Error('Некорректный точный счёт токенов')
    this.exact={hashes:fingerprints(sentContext(messages)),tools:JSON.stringify(tools),actual}
  }
  constructor(readonly capabilities: ProviderCapabilities, opts: { calibration?: TokenCalibration; calibrationKey?:string; requestLimit?: number; thinkingTokens?: number; countText?: (text: string) => number } = {}) {
    this.options = opts
    this.calibration = opts.calibration ?? new TokenCalibration()
    for(const sample of this.calibration.export())if(sample.toolHash)this.toolCosts.set(sample.toolHash,sample.actual)
    inputLimitFor(capabilities.maxContextTokens, capabilities.maxOutputTokens)
  }
  private options: { calibrationKey?:string; requestLimit?: number; thinkingTokens?: number; countText?: (text: string) => number }
  private outputFloor = 0
  private toolCosts = new Map<string, number>()
  get growth(): number[] { return this.growths.slice(-50) }
  get outputNeed(): number { return Math.min(this.capabilities.maxOutputTokens, Math.max(upperQuantile(this.outputs.slice(-50)), this.options.thinkingTokens ?? 0, this.outputFloor, this.capabilities.outputFloor ?? Math.min(this.capabilities.maxOutputTokens, 16000, .25 * this.capabilities.maxContextTokens))) }
  get epsilon(): number { return Math.max(this.options.countText || this.capabilities.exactCount ? .02 : .08, this.capabilities.tokenCalibration?.epsilonMin ?? 0, Math.min(MAX_CALIBRATION_EPSILON, this.calibration.epsilon), this.capabilities.tokenCalibration?.epsilon ?? 0) }
  private textMeasures = new WeakMap<ChatMessage, number>()
  get estimateSource(): 'usage+дельта' | 'count_tokens' | 'эвристика' { return this.exact ? 'count_tokens' : this.previous ? 'usage+дельта' : 'эвристика' }
  countMessage(message: ChatMessage): number {
    if (!this.options.countText) return Math.ceil(estimatedMessageTokens(message) * this.calibration.ratio(textClass(message.content)))
    let tokens = this.textMeasures.get(message)
    if (tokens === undefined) {
      tokens = 4 + this.options.countText(messageTokenText(message)) + imageTokens(message)
      this.textMeasures.set(message, tokens)
    }
    return tokens
  }
  hasToolTokens(tools:ToolDef[]):boolean {return this.toolCosts.has(JSON.stringify(tools))}
  recordToolTokens(tools: ToolDef[], actual: number): void { if (Number.isFinite(actual) && actual >= 0) {const toolHash=JSON.stringify(tools);this.toolCosts.set(toolHash,actual);this.calibration.observe({kind:'tools',estimated:Math.max(1,actual),actual,toolHash})} }
  observeOverflow(messages: ChatMessage[], tools: ToolDef[], text: string): void {
    const { actual, window } = parseOverflowError(text)
    if (actual !== undefined) { this.calibration.observe({ kind: 'mixed', estimated: this.estimate(messages, tools), actual }); this.recordExact(messages, tools, actual) }
    if (window) this.learnWindow(window)
  }
  flush(): void { if (this.options.calibrationKey) saveCalibration(this.options.calibrationKey, this.calibration.export(), true) }
  estimate(messages: ChatMessage[], tools: ToolDef[] = []): number {
    messages = sentContext(messages)
    const hashes = fingerprints(messages), toolHash = JSON.stringify(tools), previous = this.previous
    const count = (message: ChatMessage) => this.countMessage(message)
    if(this.exact?.tools===toolHash && this.exact.hashes.length===hashes.length && this.exact.hashes.every((hash,index)=>hash===hashes[index]))return this.exact.actual
    if (previous && previous.tools === toolHash && previous.hashes.every((hash, index) => hash === hashes[index])) {
      return previous.actual + messages.slice(previous.hashes.length).reduce((sum, message) => sum + count(message), 0)
    }
    // c16 (аудит c15, P2-10): схемы инструментов оцениваются estimateJsonTokens
    // (~0.3 ток/симв JSON) — прежний estimateTextTokens с 0.7 ток/знак пунктуации
    // завышал первую оценку в 2–2.4× и ложно отсеивал узкие TPM-провайдеры (Groq).
    return messages.reduce((sum, message) => sum + count(message), 0) + (this.toolCosts.get(toolHash) ?? (this.options.countText ? this.options.countText(toolHash) : estimateJsonTokens(toolHash)))
  }
  observe(messages: ChatMessage[], tools: ToolDef[], completion: WorkerCompletion): void {
    // Стоимость уже учтена по сумме итераций; ответа модели не было, калибровать нечего.
    if(completion.usage.compactionOnly)return
    const compacted=(completion.usage.compactionIterations ?? 0)>0 || completion.finishReason==='compaction' || newCompactionItem(completion)
    const cleared=compacted ? 0 : completion.contextManagement?.appliedEdits.reduce((sum,edit)=>sum+(typeof edit.cleared_input_tokens==='number' && edit.cleared_input_tokens>0 ? edit.cleared_input_tokens : 0),0)??0
    const estimate = this.estimate(messages, tools), actual = (completion.usage.contextInputTokens ?? completion.usage.inputTokens)+cleared
    if (compacted) {
      // контекст на сервере стал другим: старая точка отсчёта и калибровка недействительны
      this.previous = undefined
    } else if (completion.usageReported?.input !== false && actual > 0) {
      messages = sentContext(messages)
      const hashes = fingerprints(messages), toolHash = JSON.stringify(tools), previous = this.previous
      if (previous && previous.tools === toolHash && previous.hashes.length <= hashes.length && previous.hashes.every((hash, index) => hash === hashes[index])) {
        const added = messages.slice(previous.hashes.length), estimated = added.reduce((sum, message) => sum + estimatedMessageTokens(message), 0), delta = actual - previous.actual
        if (delta >= 0) {
          this.growths = [...this.growths.slice(-49), delta]
          const kinds = new Set(added.map(message => textClass(message.content)))
          if (estimated >= 200) this.calibration.observe({ kind: kinds.size === 1 ? [...kinds][0] : 'mixed', estimated, actual: delta })
        }
      } else if (tools.length && !this.toolCosts.has(toolHash)) this.recordToolTokens(tools, Math.max(0, actual - messages.reduce((sum, message) => sum + this.countMessage(message), 0)))
      this.previous = { hashes, tools: toolHash, actual, estimate }
    }
    if (completion.usageReported?.output !== false && completion.usage.outputTokens > 0) this.outputs = [...this.outputs.slice(-49), completion.usage.outputTokens]
    if (/^(max_tokens|length|max_output_tokens|model_length)$/i.test(completion.finishReason)) this.outputFloor = Math.min(this.capabilities.maxOutputTokens, 2 * Math.max(this.outputFloor, this.capabilities.outputFloor ?? Math.min(this.capabilities.maxOutputTokens, 16000, .25 * this.capabilities.maxContextTokens)))
    const tpm = completion.rateLimits?.tpm?.limit
    if (typeof tpm === 'number' && tpm > 0) this.options.requestLimit = tpm
    if(this.options.calibrationKey)saveCalibration(this.options.calibrationKey,this.calibration.export())
  }
  snapshot(input: number, options: { growth?: number; body?: unknown; images?: Array<{ mimeType: string; data: string }> } = {}): BudgetSnapshot {
    const W = this.capabilities.maxContextTokens, Omax = this.capabilities.maxOutputTokens
    const Treq = this.options.requestLimit ?? this.capabilities.maxRequestTokens
    const maxOutputTokens = Math.max(0, Math.floor(Math.min(Omax, this.capabilities.separateInputWindow ? Omax : W - input, (Treq ?? Infinity) - input)))
    // Before observing output, Omax is a ceiling, not evidence that every reply needs it.
    const Oneed = this.outputNeed
    const epsilon = this.epsilon, inputLimit = inputLimitFor(W, Oneed, Treq === undefined ? undefined : Math.max(0, Treq - Oneed), epsilon, this.capabilities.separateInputWindow)
    const growth = options.growth ?? 0, deficit = Math.max(0, input + growth - inputLimit)
    const requestBytes = options.body === undefined ? undefined : Buffer.byteLength(JSON.stringify(options.body))
    const byteDeficit = Math.max(0, (requestBytes ?? 0) - (this.capabilities.maxRequestBytes ?? Infinity))
    const limits = this.capabilities.images, imageViolations: string[] = [], images = options.images ?? []
    if (limits?.maxCount !== undefined && images.length > limits.maxCount) imageViolations.push('image_count')
    for (const image of images) {
      if (limits?.maxBytes !== undefined && Buffer.byteLength(image.data, 'base64') > limits.maxBytes) imageViolations.push('image_bytes')
      const dimensions = imageDimsFromBase64(image.data)
      if (dimensions && limits?.maxPixels !== undefined && dimensions.w * dimensions.h > limits.maxPixels) imageViolations.push('image_pixels')
    }
    return { W, Omax, Oneed, Treq, epsilon, inputLimit, estimatedInput: input, growth, deficit, free: Math.max(0, inputLimit - input - growth), maxOutputTokens, requestBytes, byteDeficit, imageViolations, fits: deficit === 0 && byteDeficit === 0 && !imageViolations.length && maxOutputTokens >= Oneed }
  }
  requiredSaving(input: number, prefix = input): number {
    const deficit = this.snapshot(input).deficit
    return compactionHeadroom(deficit, this.growths.length ? this.growths.reduce((n, g) => n + g, 0) / this.growths.length : 0, prefix, this.capabilities.pricing)
  }
  setRequestLimit(limit: number | undefined): void { this.options.requestLimit = limit !== undefined && Number.isFinite(limit) && limit >= 0 ? limit : undefined }
  learnWindow(window: number): void { if (window > 0 && Number.isFinite(window)) this.capabilities.maxContextTokens = Math.min(this.capabilities.maxContextTokens, window) }
}
/**
 * c14 (аудит c13, строка «Q — зависит от семейства» таблицы порогов): вывод
 * потолка качества внимания по КЛАССУ модели, когда качество не задано в
 * конфиге явным qualityCeilingTokens. Аудит: у слабых открытых моделей 128k
 * (Llama-3.1, Nemotron-Nano, Gemma, младшие B-размеры) деградация «lost-in-
 * the-middle» начинается уже на 48–64k, а у Frontier (Opus/GPT-5/Gemini-Pro)
 * держится до 250–400k. Дефолтная лестница ContextPolicy честна для frontier,
 * но для слабых позволяет тащить 120k+ контекста, который модель физически не
 * переваривает. Возвращаем cap 64k для явных «малышей»; undefined — дефолт.
 */
export function inferQualityCeiling(modelId: string | undefined, window: number): number | undefined {
  // c15 (аудит c14, C14-5): граница 64000, а не 128000. Строгая проверка
  // window <= 128000 пропускала слабые модели с паспортным окном РОВНО
  // 128000 (Groq отдаёт 128000, а не 131072) — потолок 64k на них не
  // действовал, и «малыш» тащил контекст, который физически не переваривает.
  // Окна ≤ 64000 не трогаем: потолок не ниже самого окна.
  if (!modelId || !Number.isFinite(window) || window <= 64000) return undefined
  const id = modelId.toLowerCase()
  const small = /llama-3|gemma|nemotron-nano|(^|[^a-z])nano|phi-|ministral|(^|[^a-z])(4|7|8|9|12|13)b($|[^0-9])|-mini($|[-_])/.test(id)
  return small ? Math.min(window, 64000) : undefined
}
export function budgetForProvider(provider: LLMProvider, window?: number, output?: number): ContextBudget {
  const model = provider.models?.find(candidate => candidate.id === provider.model)
  const effectiveWindow = Math.min(window ?? Infinity, model?.verifiedContextTokens ?? model?.contextTokens ?? provider.capabilities?.maxContextTokens ?? window!)
  const calibrationKey=`${provider.id}:${provider.model}`,calibration=new TokenCalibration()
  const saved=loadCalibration(calibrationKey)
  const measured=measureTokenCorpus(provider.model)
  calibration.load(saved.length?saved:measured?.samples ?? [])
  const tokenizer=publicTokenizer(provider.model)
  return new ContextBudget({ ...provider.capabilities, exactCount:model?.exactCount !== undefined ? model.exactCount : provider.capabilities?.exactCount, outputFloor:model?.outputFloor ?? provider.capabilities?.outputFloor, qualityCeilingTokens:model?.qualityCeilingTokens ?? provider.capabilities?.qualityCeilingTokens ?? inferQualityCeiling(provider.model, effectiveWindow), serverCompaction:model?.serverCompaction !== undefined ? model.serverCompaction : provider.capabilities?.serverCompaction, cacheTtlSeconds:model?.cacheTtlSeconds ?? provider.capabilities?.cacheTtlSeconds, maxContextTokens: effectiveWindow, maxOutputTokens: output ?? model?.maxOutputTokens ?? provider.capabilities?.maxOutputTokens, pricing: model?.pricing ?? provider.capabilities?.pricing ?? provider.pricing },{calibration,calibrationKey,countText:tokenizer?.count,thinkingTokens:typeof model?.reasoningEffort==='number'?model.reasoningEffort:undefined})
}
const newCompactionItem=(completion:WorkerCompletion)=>
  !!completion.reasoningState?.anthropicCompaction?.length ||
  !!completion.reasoningState?.responsesReasoning?.some(item=>(item as {type?:string}).type==='compaction')
