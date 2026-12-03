/**
 * ТЗ-АРХ-1 (§4.1, карта разрезания): сборка исходящих сообщений запроса —
 * системный промпс, каталог lazy-tools, инструкции проекта, история чата,
 * вложения (картинки в vision-канал, текстовые файлы блоками с бюджетом
 * MAX_TOTAL_ATTACHMENT_CHARS). Выделено из agent/session.ts; сервис хода
 * делегирует сюда (buildMessages → buildAgentMessages).
 */
import type { ChatMessage, ToolDef } from "../protocol"
import path from "node:path"
import { renderAgentSystemPrompt, effectiveAgentSystemPrompt } from "./system-prompt"
import { collectProjectInstructions } from "./project-instructions"
import { readImageAttachment, readTextAttachment } from "./attachments"
import { normalizeAttachments } from "./attachments-shared"
import type { AgentChat, AgentProject, AgentAttachment } from "./types"
import type { TurnPolicy } from "./core/policy/build"
import { economyHash } from "./token-economy-store"
import { MAX_TOTAL_ATTACHMENT_CHARS, formatBytes, hasWriteTool, hasShellTool, NO_WRITE_PROMPT, NO_SHELL_PROMPT } from "./session-utils"
import type { RequestTextPart } from "./request-preview"
import { DELEGATION_PROMPT } from "./delegation-context"
import { toolParts } from "../effective-calls"
import { uploadsDir } from "./store"
import { lastRealStoredUserIndex } from "./core/transcript"

/** ARCH6 §4.2: подсказки промпта — из политики (prompt: настройки и подсказка плана). */
export function buildAgentMessages(chat: AgentChat, project: AgentProject, policy: Pick<TurnPolicy, "prompt">, canDelegate = false, textParts?: Map<number,RequestTextPart[]>, precomputedTools?: ToolDef[], toolCatalogText?: string): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: buildAgentSystemText(project, policy, canDelegate, precomputedTools ?? [], toolCatalogText) }]
  return appendChatHistory(messages, chat, textParts)
}

/**
 * Текст системного сообщения хода (ARCH7 R29, этап 7.6: этот же текст меряет
 * снимок схем ядра scripts/core-schema-snapshot.ts — системный промпт + схемы
 * ≤ 3K токенов на каждой из 4 политик).
 */
export function buildAgentSystemText(project: Pick<AgentProject, "dir" | "settings">, policy: Pick<TurnPolicy, "prompt">, canDelegate: boolean, turnTools: ToolDef[], toolCatalogText?: string): string {
  const prompt = policy.prompt
  const sys: string[] = [renderAgentSystemPrompt(
    effectiveAgentSystemPrompt(prompt.agentSystemPrompt, project.settings.systemPromptOverride), project.dir,
  )]
  // Правка 1 ревью (lazy-tools): компактный каталог «сервер → имена» вместо
  // полных схем — модели достаточно имён, чтобы звать call_tool, а схемы
  // она получает по запросу через search_tools. Фильтр серверов проекта —
  // тот же, что у toolsForTurn, чтобы каталог не называл недоступное.
  const toolCatalog = toolCatalogText
  if (toolCatalog) sys.push(toolCatalog)
  // Правка 5 ревью: AGENTS.md от корня git-репозитория до папки проекта — в
  // системном сообщении (стабильный префикс, кэшируется). Ревью c4 (P0-2):
  // глобальный файл — отдельная настройка agentsGlobalFile (персональные
  // правила владельца хаба, аналог $CODEX_HOME у Codex).
  const agentsInstructions = collectProjectInstructions(project.dir, { globalFile: prompt.agentsGlobalFile })
  if (agentsInstructions) sys.push(`Инструкции проекта (AGENTS.md, от корня репозитория к папке проекта; ближние дополняют дальние):\n${agentsInstructions}`)
  // Режим ROUTER: агент — оркестратор, и рутину дешевле отдать воркерам, чем
  // жечь на неё свой контекст. Подсказка, а не приказ: инструменты правки
  // остаются у агента, мелочь быстрее сделать самому. Добавляется только
  // когда hub__delegate реально в списке хода (в режиме плана его нет).
  if (project.settings.poolMode === "router" && canDelegate) {
    sys.push(DELEGATION_PROMPT)
  }
  // ТЗ-c22 (E-01a): в режимах worker/supervisor — короткая (2 строки)
  // подсказка про изолятор контекста: широкая разведка (> 4–5 файлов или
  // незнакомая область) уходит в одноразовый read-only delegate_explore,
  // тупики не оседают в основном окне. routerReadFirewall в этих режимах
  // НЕ включается — прямое чтение 1–3 файлов остаётся бесплатным.
  // (Проверка набора — после вычисления turnTools ниже.)
  if (project.settings.systemPrompt) sys.push(project.settings.systemPrompt)
  // toolsForTurn зовётся один раз на оба предупреждения: набор хода не меняется между ними.
  // c17 (аудит c16, D-11): вызывающие, уже вычислившие набор хода (loop,
  // компакция, предпросмотр, композер), передают его сюда — повторный вызов
  // toolsForTurn на каждой сборке промпта пересчитывал агрегированный
  // реестр MCP-серверов заново (дорогой обход менеджера).
  if (!prompt.planPrompt && !hasWriteTool(turnTools)) sys.push(NO_WRITE_PROMPT)
  if (!prompt.planPrompt && !hasShellTool(turnTools)) sys.push(NO_SHELL_PROMPT)
  // ТЗ-c22 (E-01a): подсказка-изолятор для worker/supervisor (тут известен
  // фактический набор инструментов хода — delegate_explore в списке?).
  if (project.settings.poolMode !== "router" && prompt.exploreScoutHint && turnTools.some(t => toolParts(t.name).tool === "delegate_explore")) {
    sys.push(
      "Широкую разведку кода (более 4–5 файлов или незнакомая область кодовой базы) отдавай одноразовому read-only субагенту delegate_explore (goal + paths): он прочтёт файлы своим окном и вернёт компактную выжимку Task Context Pack (targets с дословными телами + отброшенные тупики), не засоряя твой контекст.",
    )
  }
  if (prompt.planPrompt) {
    sys.push(
      "СЕЙЧАС РЕЖИМ ПЛАНА: тебе доступны только инструменты чтения. Изучи, что нужно, и вместо правок выдай пошаговый план действий. НЕ пытайся ничего менять.",
    )
  }
  return sys.join("\n")
}

/** История чата → сообщения запроса (после системного сообщения). */
function appendChatHistory(messages: ChatMessage[], chat: AgentChat, textParts?: Map<number,RequestTextPart[]>): ChatMessage[] {
  // ТЗ-АРХ-2 (P0-3 / A-06): последний НАСТОЯЩИЙ пользователь — без авто-пинков
  // PERSIST_KICK (autoKick: true). Прежний lastIndexOf("user") указывал на
  // авто-пинок после PERSIST_KICK — вложения и картинки реального задания
  // переставали загружаться в запрос (гард R6 запрещает возврат к сырой роли).
  const lastUserIdx = lastRealStoredUserIndex(chat.messages)
  chat.messages.forEach((m, idx) => {
    const start = messages.length
    const origin = m.id ?? economyHash({chatId:chat.id,role:m.role,at:m.at,content:m})
    const legacyOrigin = m.legacySourceOrigin ?? economyHash({...m,at:undefined,index:idx})
    if (m.role === "user") {
      const attachments = normalizeAttachments(m)
      if (idx === lastUserIdx && attachments.length) {
        // Полное содержимое вложений тащим только у ПОСЛЕДНЕГО сообщения:
        // иначе каждый ход возил бы в контексте все файлы всей переписки.
        const { images, textBlocks, parts } = loadChatAttachments(chat.id, attachments)
        textParts?.set(messages.length,[{content:m.text},...parts])
        messages.push({
          role: "user",
          content: m.text + textBlocks,
          images: images.length ? images : undefined,
          // c16 (P0-2): авто-пинки и служебные сообщения хаба не выдают себя
          // за задание пользователя (loop/protectedContext/state ищут цель
          // с исключением economyAutoKick).
          economyAutoKick: m.autoKick === true || undefined,
        })
      } else {
        // Пометка о старых вложениях содержит путь на диске: полное
        // содержимое возится только с последним сообщением, но файлы живут
        // в uploads/<chatId>/ до удаления чата. Формулировка императивная и
        // с точным именем инструмента (read_file_range — нативный, есть
        // всегда): вежливое «можно перечитать инструментом чтения» слабые
        // модели пересказывали пользователю как совет («используй
        // read_file») вместо того, чтобы вызвать инструмент самим —
        // наблюдалось вживую на mistral-nemotron. Картинки так не вернуть —
        // инструменты читают текст, про это честно сказано в пометке.
        const note = attachments.length
          ? `\n[к сообщению были приложены файлы: ${attachments
              .map((a) =>
                a.kind === "image"
                  ? `${a.displayName} (картинка; повторно недоступна — если нужна, попроси пользователя приложить её заново)`
                  : `${a.displayName} — если для ответа нужно его содержимое, НЕ проси файл у пользователя и не отсылай его к инструментам: сам вызови инструмент read_file_range с path="${path.join(uploadsDir(chat.id), a.name)}" (там сохранён текст файла; номера строк в выводе инструмента служебные — цитируя пользователя, убирай их)`,
              )
              .join(", ")}]`
          : ""
        messages.push({ role: "user", content: m.text + note, economyAutoKick: m.autoKick === true || undefined })
      }
    } else if (m.role === "assistant" || m.role === "plan") {
      if (m.role === "assistant" && m.protocolMessages?.length) messages.push(...structuredClone(m.protocolMessages))
      else if (m.role === "assistant") for (const [callIndex,call] of (m.toolCalls ?? []).entries()) {
        const historyCallId=`history_${idx}_${callIndex}`
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(call.args) } catch { args = {raw: call.args} }
        messages.push({role:"assistant",content:"",toolCalls:[{id:historyCallId,name:call.name,arguments:args}]})
        messages.push({role:"tool",content:call.result || "(пустой результат)",economyArtifactId:call.artifactId,images:call.visionPath==='self' ? call.images : undefined,toolCallId:historyCallId,toolName:call.name,economyError:call.isError,economyAt:call.at})
      }
      if (m.text && !(m.role === "assistant" && m.protocolMessages?.length)) messages.push({ role: "assistant", content: m.text })
    } else if (m.role === "question-request") {
      // Вопрос ask_user и ответ на него — часть диалога: без них следующий
      // ход не знал бы, о чём спрашивали и что решил пользователь.
      const opts = m.options.length ? `\nВарианты: ${m.options.join(" | ")}` : ""
      messages.push({ role: "assistant", content: `[вопрос пользователю через ask_user] ${m.question}${opts}` })
    } else if (m.role === "question-answer") {
      messages.push({ role: "user", content: `[ответ на вопрос] ${m.answer}` })
    }
    for (let i=start;i<messages.length;i++) {
      messages[i].messageId ??= `${origin}:${i-start}`
      messages[i].economySource ??= economyHash({origin,part:i-start}).substring(0,16)
      messages[i].economyAliases = [...new Set([...(messages[i].economyAliases??[]),economyHash({origin,part:i-start}),economyHash({origin:legacyOrigin,part:i-start})])]
      messages[i].economyPinned = chat.economyPins?.some(id=>id===messages[i].economySource || messages[i].economyAliases?.includes(id))
    }
    // confirm-request/answer и system-note — служебные, модели не показываются.
  })
  return messages
}

/**
 * Читает вложения последнего сообщения. Картинки уходят в vision-канал
 * (base64), текстовые файлы — блоками в конец content: chat/completions не
 * знает про файлы, поэтому единственный способ показать модели .css или .py —
 * вложить его текстом.
 *
 * Пропавший на диске файл не роняет ход: пользователь мог почистить uploads.
 */
function loadChatAttachments(
  chatId: string,
  attachments: AgentAttachment[],
): { images: Array<{ mimeType: string; data: string; url?: string }>; textBlocks: string; parts: RequestTextPart[] } {
  const images: Array<{ mimeType: string; data: string; url?: string }> = []
  const parts: RequestTextPart[] = []
  // c17 (аудит c16, D-11): реальный общий лимит текстовых вложений (раньше
  // budget = Infinity делал защитную ветку ниже мёртвой — 20 файлов по
  // несколько МБ каждый уезжали в контекст целиком и роняли ход по 413).
  // ~400k символов ≈ 100–160k токенов — потолок наименьших окон воркеров
  // с учётом системного промпта и истории; превышение получает честную
  // пометку «не показан» вместо падения хода.
  let budget = MAX_TOTAL_ATTACHMENT_CHARS
  for (const a of attachments) {
    if (a.kind === "image") {
      const data = readImageAttachment(chatId, a.name)
      if (data) images.push({ mimeType: a.mime, data })
      continue
    }
    const raw = readTextAttachment(chatId, a.name)
    if (raw == null) continue
    if (budget <= 0) {
      parts.push({attachmentName:a.name,content:`\n\nФайл: ${a.displayName}\n[не показан: превышен общий лимит текста вложений]`})
      continue
    }
    // c17 (аудит c16, D-11): файл больше остатка бюджета — усекаем, а не
    // пушим целиком (один гигантский лог не должен съедать весь лимит).
    const text = raw.length <= budget
      ? raw
      : raw.slice(0, budget) + `\n[файл усечён: показано ${budget.toLocaleString("ru-RU")} из ${raw.length.toLocaleString("ru-RU")} символов — превышен общий лимит текста вложений]`
    budget -= text.length
    parts.push({attachmentName:a.name, content:renderAttachmentText(a,text)})
  }
  const scans = attachments.filter((a) => a.origin === "pdf-page")
  if (scans.length) {
    const note = scans.find((a) => a.truncatedNote)?.truncatedNote
    parts.push({content:
      `\n\n[PDF «${scans[0].displayName.replace(/ \(стр\. \d+\)$/, "")}» — скан без текстового слоя, страницы приложены картинками${note ? `; ${note}` : ""}]`,
    })
  }
  return { images, textBlocks: parts.map(p=>p.content).join(""), parts }
}

export function renderAttachmentText(a: AgentAttachment, text: string) {
  const origin = a.origin === "cp1251" ? " — перекодирован из windows-1251" : a.origin === "pdf-text" ? " — текст, извлечённый из PDF" : ""
  return `\n\nФайл: ${a.displayName} (${a.mime}, ${formatBytes(a.bytes)}${origin})\n\`\`\`\n${text}\n\`\`\``
}
