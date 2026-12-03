import type { WorkerCompletion } from "../protocol"
import { extractJsonObject } from "./llm-client"
import type { WorkerSession } from "./worker"
import type { WorkerAttempt } from "./worker-types"
import { enforceReportContract } from "./report-contract"
import { reasoningMessageFields } from "./capabilities/round-trip"
import { normalizeWorkerSummary } from "./worker-prompt"
import { CONTINUE, done, type StepOutcome } from "../agent/core/step-kernel"

/**
 * ARCH5 §3.3.2: EVALUATE_REPLY роли «subagent» — CompletionPolicy дочернего
 * воркера. Непустой ответ только текстом → финальный JSON-отчёт по контракту
 * (пустой ответ провайдера обрабатывает адаптер worker.ts): детект фабрикации (Д49), перенос/ре-промпт формы отчёта (H8), один
 * бесплатный ре-промпт невалидного JSON (§5.3 п.4). Ре-промпты — на ПОПЫТКУ.
 */

export interface ReportRepromptFlags {
  json: boolean
  fabrication: boolean
  contract: boolean
}

/** ТЗ-АРХ-3 (§3.2.2): клип не-JSON ответа перед ре-промптом — начало ответа
 *  содержит ответ, на который ссылается фидбек. */
function clipRepromptedWorker(text: string): string {
  return text
}

export function evaluateWorkerReply(s: WorkerSession, completion: WorkerCompletion, flags: ReportRepromptFlags): StepOutcome<WorkerAttempt> {
  // Финальный ответ без вызовов инструментов — ждём JSON-отчёт.
  s.pushLog("assistant", completion.text)
  /*
   * requireAnyKey — форма отчёта, а не «первый попавшийся объект»: в прозе
   * перед отчётом может стоять чужой {…} (черновик из рассуждения, пример
   * схемы из промпта, сниппет кода). Без проверки формы он принимался за
   * отчёт, summary выходил пустым и задача падала ЛОЖНО при сделанной работе.
   */
  const extracted = extractJsonObject(completion.text, { requireAnyKey: ["summary", "steps"] })
  let report = extracted
  // Д49: детект фабрикации. Отчёт заявляет шаги с именами инструментов
  // (server__tool), хотя за сессию не было НИ ОДНОГО реального вызова —
  // поймано на живом прогоне: воркер без инструментов «создал и проверил»
  // файл. Один жёсткий фидбек; повторная фабрикация валит попытку.
  if (report && s.toolCallSignatures.size === 0 && Array.isArray(report.steps)) {
    const claimed = JSON.stringify(report.steps).match(/\b[a-z][a-z0-9-]*__[a-z][a-z0-9_]*\b/i)
    if (claimed) {
      if (!flags.fabrication) {
        flags.fabrication = true
        s.messages.push({ role: "assistant", content: clipRepromptedWorker(completion.text), ...reasoningMessageFields(completion) })
        s.addFeedback(
          `Отчёт ссылается на вызов инструмента «${claimed[0]}», но ты не сделал ни одного вызова — это фабрикация. ` +
            "Если инструменты недоступны, честно сообщи в summary, что задача невыполнима без них, и перечисли, чего не хватает.",
        )
        return CONTINUE
      }
      s.messages.push({ role: "assistant", content: completion.text, ...reasoningMessageFields(completion) })
      return done<WorkerAttempt>({ report: null, summary: "", jsonError: "фабрикация: отчёт ссылается на инструменты без единого вызова", budgetExhausted: false })
    }
  }
  if (report) {
    // Финальный отчёт обязан попасть в историю: сессия переиспользуется
    // между попытками (addFeedback → run), и без этого сообщения фидбек
    // верификации ссылался бы на отчёт, которого модель «не давала».
    s.messages.push({ role: "assistant", content: completion.text, ...reasoningMessageFields(completion) })
    /*
     * 4000, а не 1000: стержень контроля — JSON внутри summary (§5.0), а
     * многословные модели заворачивают его в прозу. На 1000 символах объект
     * обрубался на середине (замер: небаланс скобок +2), гейты не могли его
     * разобрать и валили ВЕРНЫЕ ответы — ось R мерила краткость вместо
     * рассуждения. Лимит оставляем: summary попадает в историю сессии и
     * оплачивается входными токенами на каждом следующем вызове.
     */
    let summary = typeof report.summary === "string" ? normalizeWorkerSummary(report.summary) : ""
    /*
     * ТЗ(13) H8, починка отчёта воркера: задача, требующая JSON-объект
     * определённой формы, обязана его получить. Живые провалы сверки bench-r:
     * ответ есть в выводе воркера, но summary — заголовок или прозаический
     * пересказ. Сначала дословный перенос из истории (без LLM), затем один
     * ре-промпт с требованием формы.
     */
    const taskText = s.messages.find(message => message.role === "user")?.content ?? ""
    const contract = enforceReportContract(taskText, s.messages, summary, report)
    if (contract?.kind === "carried") {
      summary = contract.summary
      report = { ...report, summary }
      s.pushLog("system", `формат-контракт: требуемый JSON (${contract.carriedFrom}) перенесён в summary дословно`)
    } else if (contract?.kind === "missing" && !flags.contract) {
      flags.contract = true
      s.addFeedback(
        `Задача требует JSON-объект с ключами ${contract.missing.map(keys => keys.join(", ")).join(" / ")}, но в отчёте его нет. ` +
          "Верни финальный JSON-отчёт и включи требуемый объект в summary дословно.",
      )
      return CONTINUE
    }
    return done<WorkerAttempt>({ report, summary, jsonError: null, budgetExhausted: false })
  }
  // Невалидный JSON: один бесплатный ре-промпт (§5.3 п.4), затем провал попытки.
  if (!flags.json) {
    flags.json = true
    // Прозу в историю кладём урезанной: у reasoning-моделей это «мышление»
    // на сотни символов (замер: 735 симв. на «столицу Франции»), которое
    // повторно оплачивается входными токенами на каждом следующем вызове,
    // но ничего не добавляет к делу. Начало оставляем — там обычно уже есть
    // сам ответ, на который ссылается фидбек.
    s.messages.push({ role: "assistant", content: clipRepromptedWorker(completion.text), ...reasoningMessageFields(completion) })
    s.addFeedback(
      "Ответ не является валидным JSON. Верни ТОЛЬКО финальный JSON-отчёт по схеме " +
        '{"summary":"...","steps":[...]} — начни ответ символом { и не пиши ничего, кроме JSON. ' +
        // Д75: именно здесь ответ и терялся. В прозе выше он, как правило, уже
        // произнесён (см. коммент про clipReprompted), но при переходе к JSON
        // модель заменяла его мета-сводкой «ответ получен». Просим перенести.
        "Сам ответ из твоего предыдущего сообщения перенеси в summary дословно, а не пересказывай его.",
    )
    return CONTINUE
  }
  // Второй невалидный ответ тоже фиксируем в истории: следующая попытка
  // начнётся с фидбека сервиса, который ссылается на этот ответ.
  s.messages.push({ role: "assistant", content: completion.text, ...reasoningMessageFields(completion) })
  return done<WorkerAttempt>({ report: null, summary: "", jsonError: "невалидный финальный JSON после ре-промпта", budgetExhausted: false })
}
