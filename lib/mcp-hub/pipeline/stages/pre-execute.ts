/**
 * ARCH7 §2.2, стадии 2 `normalize-args`, 4 `guards`, 5 `confirm`, 6 `journal`.
 *
 * normalize-args — терпимое чтение аргументов по inputSchema (§5.4), только
 * для server-целей и не для опасных инструментов (write/exec/delete/push).
 * guards (обязательная) — разворачивание локальных целей навигации в прокси
 * хаба, затем проверки разрешённых директорий и сайтов по аргументам с
 * развёрнутыми прокси-URL. Источники cli/plugin guard'ами не проверяются (как
 * до этапа): их исполнитель сам решает, что делать с аргументами.
 * confirm (обязательная) — решение ask/allow стадии access по профилю:
 * human — подтвердил водитель чата (ToolBatchContext.askConfirm) ДО конвейера;
 * policy (воркер, dontAsk) — отказ с подсказкой; client — внешний клиент
 * подтверждает сам (токен trusted); elicit — токен guarded: MRTR или очередь
 * одобрения в UI хаба (водитель передаёт request.confirm), без ответа — отказ.
 * journal (обязательная) — запись вызова до исполнения в журнал конвейера.
 * Журнал действий чата с recovery ведёт водитель (beginToolAction) — это
 * его запись «до исполнения»; здесь — общий журнал вызовов всех водителей,
 * на котором этап 7.4 строит «Внешние сессии».
 */
import { PreExecutionError } from "../../pre-execution-error"
import { normalizeNavigateTarget, unwrapBrowseUrlsForGuard } from "../../browse-proxy"
import { findDisallowedOrigin, findDisallowedPath } from "../../path-guard"
import { classifyToolDanger } from "../../danger-audit"
import { classifyWriteCall } from "../../delegate/file-edits"
import { isShellTool, ruleDontAskMessage } from "../permissions"
import { normalizeToolArgs } from "../normalize-args"
import { readerAliasArguments } from "../aliases"
import { recordNormalization } from "../telemetry"
import { argsDigestOf, beginCall } from "../call-journal"
import { NEXT, type PipelineStage, type StageResult } from "../types"

export const normalizeArgsStage: PipelineStage = {
  id: "normalize-args",
  soft: true,
  async run(state, port): Promise<StageResult> {
    const target = state.target!
    // ARCH7 7.6b: читатель fs у агента — исходные аргументы нормализуются по схеме
    // filesystem-сервера (как у внешнего клиента), затем заново переносятся в read_file_range.
    if (state.readerAlias && state.aliasedArgs) {
      const outcome = normalizeToolArgs(state.aliasedArgs, port.inputSchemaOf(state.readerAlias.server, state.readerAlias.tool), {
        dangerous: false,
        ...(state.profile.projectDir ? { projectDir: state.profile.projectDir } : {}),
      })
      if (outcome.applied.length) {
        const mapped = readerAliasArguments(outcome.args)
        if (mapped) {
          state.aliasedArgs = outcome.args ?? {}
          state.args = mapped
          state.normalized.push(...outcome.applied)
          for (const rule of outcome.applied) recordNormalization(state.aliasedFrom ?? state.name, rule)
        }
      }
      return NEXT
    }
    if (target.kind !== "server") return NEXT
    const dangerous = !!classifyToolDanger(target.tool) || isShellTool(target.tool) || !!classifyWriteCall(state.name, state.args ?? {})
    const outcome = normalizeToolArgs(state.args, port.inputSchemaOf(target.server, target.tool), {
      dangerous,
      ...(state.profile.projectDir ? { projectDir: state.profile.projectDir } : {}),
    })
    if (outcome.applied.length) {
      state.args = outcome.args
      state.normalized.push(...outcome.applied)
      for (const rule of outcome.applied) recordNormalization(state.name, rule)
      port.logger.info(target.server, `${target.tool}: аргументы нормализованы по схеме (${outcome.applied.join(", ")})`)
    }
    return NEXT
  },
}

export const guardsStage: PipelineStage = {
  id: "guards",
  soft: false,
  async run(state, port): Promise<StageResult> {
    const target = state.target!
    if (target.kind !== "server" || target.transport === "cli" || target.transport === "plugin") return NEXT
    const { server, tool } = target
    // Агент даёт «/api/agent/browse/file/<путь>», file:// или голый путь ФС,
    // а браузеру нужен полный URL — переписываем на файловый прокси хаба ДО guard'ов.
    if (/navigate/i.test(tool) && state.args && typeof state.args.url === "string") {
      const rewritten = normalizeNavigateTarget(state.args.url)
      if (rewritten) {
        port.logger.info(server, `${tool}: локальная цель "${state.args.url}" → "${rewritten}"`)
        state.args = { ...state.args, url: rewritten }
      }
    }
    // Guard'ы проверяют аргументы с РАЗВЁРНУТЫМИ прокси-URL: иначе прокси хаба
    // был бы обходом обоих списков.
    const guardArgs = unwrapBrowseUrlsForGuard(state.args)
    const settings = port.guardSettings()
    const disallowed = findDisallowedPath(guardArgs, settings.allowedDirectories, settings.dirsEnforced)
    if (disallowed) {
      port.logger.warn(server, `Заблокирован вызов ${tool}: путь "${disallowed}" вне разрешённых директорий`)
      throw new PreExecutionError(`Доступ запрещён: путь "${disallowed}" находится вне разрешённых директорий`)
    }
    const disallowedOrigin = findDisallowedOrigin(guardArgs, settings.allowedOrigins, settings.originsEnforced)
    if (disallowedOrigin) {
      const hint = settings.allowedOrigins.length === 0
        ? " (список разрешённых сайтов пуст — все http(s)-адреса запрещены, добавьте нужный сайт в настройках)"
        : ""
      port.logger.warn(server, `Заблокирован вызов ${tool}: адрес "${disallowedOrigin}" вне разрешённых сайтов${hint}`)
      throw new PreExecutionError(`Доступ запрещён: адрес "${disallowedOrigin}" находится вне разрешённых сайтов${hint}`)
    }
    return NEXT
  },
}

export const confirmStage: PipelineStage = {
  id: "confirm",
  soft: false,
  async run(state, port): Promise<StageResult> {
    if (state.decision?.kind !== "ask") return NEXT
    if (state.profile.confirm === "policy") {
      port.logger.warn(null, `Вызов ${state.name} отклонён: правило «${state.decision.rule}» требует подтверждения, а у ${state.profile.kind} режим dontAsk`)
      throw new PreExecutionError(ruleDontAskMessage(state.decision.rule))
    }
    if (state.profile.confirm === "elicit") {
      // ARCH7 §2.3 (этап 7.4), токен guarded: спрашивает хаб — MRTR («нужен
      // ввод» в ответе) или очередь одобрения в UI с таймаутом. Нет водителя,
      // способного спросить, — правило без ответа: dontAsk, отказ с подсказкой.
      const rule = state.decision.rule
      if (!state.request.confirm) {
        port.logger.warn(null, `Вызов ${state.name} отклонён: правило «${rule}» требует подтверждения, ответить некому (dontAsk)`)
        throw new PreExecutionError(ruleDontAskMessage(rule))
      }
      const outcome = await state.request.confirm({ name: state.name, args: state.args, rule })
      if (outcome.kind === "result") return { result: outcome.result }
      if (outcome.kind === "deny") {
        port.logger.warn(null, `Вызов ${state.name} не подтверждён (правило «${rule}»): ${outcome.message}`)
        throw new PreExecutionError(outcome.message)
      }
      port.logger.info(null, `Вызов ${state.name} подтверждён (правило «${rule}»)`)
      return NEXT
    }
    // human: водитель чата уже спросил человека по тем же правилам; client: клиент подтверждает сам (trusted).
    return NEXT
  },
}

export const journalStage: PipelineStage = {
  id: "journal",
  soft: false,
  async run(state): Promise<StageResult> {
    // ARCH7 7.6b: читатель fs у агента — в журнале логический вызов (исходное имя и
    // аргументы), исполнитель — executedAs; так журнал чата и внешнего trusted совпадает (7.4).
    const reader = state.readerAlias && state.aliasedFrom
    state.journalId = beginCall({
      consumer: state.profile.kind,
      name: reader ? state.aliasedFrom! : state.name,
      argsDigest: argsDigestOf(reader ? state.aliasedArgs : state.args),
      ...(reader ? { executedAs: state.name } : {}),
      ...(state.profile.chatId ? { chatId: state.profile.chatId } : {}),
      ...(state.profile.sessionKey ? { session: state.profile.sessionKey } : {}),
    })
    return NEXT
  },
}
