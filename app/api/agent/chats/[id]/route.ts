import { conditionalJson } from "@/lib/mcp-hub/http-json"
import { NextResponse } from "next/server"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"
import { deleteChat, getChat, getChatPage, getProject } from "@/lib/mcp-hub/agent/store"
import { chatRepository } from "@/lib/mcp-hub/agent/core/chat-repository"
import { updateGoal } from "@/lib/mcp-hub/agent/core/goal/machine"
import { agentSession } from "@/lib/mcp-hub/agent/wiring"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { supportsReasoningEffort } from "@/lib/mcp-hub/delegate/reasoning-options"

export const dynamic = "force-dynamic"

function validEconomySourceId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-f0-9]{16}|[a-f0-9]{64})$/.test(value)
}

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  // Сверяем сохранённый статус с реестром живых ходов: «running», оставшийся
  // на диске после аварии процесса, лечим здесь — иначе композер залипал бы
  // в режиме «идёт ход» до перезапуска сервера.
  agentSession().reconcileRunStatus(id)
  const params = new URL(request.url).searchParams
  if (params.has("limit")) {
    const page = getChatPage(id, Number(params.get("limit")), params.has("start") ? Number(params.get("start")) : undefined)
    return page ? conditionalJson(request, page) : NextResponse.json({ error: `чат не найден: ${id}` }, { status: 404 })
  }
  const chat = getChat(id)
  if (!chat) return NextResponse.json({ error: `чат не найден: ${id}` }, { status: 404 })
  return NextResponse.json({ chat })
}

export async function PATCH(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  let body: { title?: string; model?: string | null; browserUrl?: string | null; persistMode?: boolean; persistResolve?: "continue" | "satisfied"; reasoningEffort?: unknown; tokenEconomy?: boolean; economyPins?: string[]; economyPin?: {id:string;on:boolean} }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "тело запроса не JSON" }, { status: 400 })
  }
  // Пин модели: строка «providerId/modelId», «auto» или null снимают пин.
  const hasModel = "model" in body
  const hasEffort = "reasoningEffort" in body
  // Адрес встроенного браузера: строка запоминает, null/пусто — забывает.
  const hasBrowserUrl = "browserUrl" in body
  // «Добиваться окончания»: можно переключать и во время работы модели —
  // идущий ход читает значение живьём.
  const hasEconomy = typeof body.tokenEconomy === "boolean" || Array.isArray(body.economyPins) || !!body.economyPin
  const hasPersist = typeof body.persistMode === "boolean"
  // c16 (аудит c15, P0-1/P1-4): решение пользователя по ЗАБЛОКИРОВАННОМУ
  // автопродолжению (терминальный исход/потолок стагнации/recovery-stuck):
  // «continue» — разрешить продолжение (серия счётчиков стартует заново),
  // «satisfied» — считать работу завершённой (GoalState: решение пользователя).
  const hasPersistResolve = body.persistResolve === "continue" || body.persistResolve === "satisfied"
  if (typeof body.title !== "string" && !hasModel && !hasBrowserUrl && !hasPersist && !hasEffort && !hasEconomy && !hasPersistResolve) {
    return NextResponse.json({ error: "нужно поле title, model, browserUrl, persistMode, persistResolve или reasoningEffort" }, { status: 400 })
  }
  try {
    // Претранзакционная валидация (без записи): модель/effort по реестру.
    const current = getChat(id)
    if (!current) return NextResponse.json({ error: `чат не найден: ${id}` }, { status: 404 })
    if ((hasEffort || hasModel) && agentSession().isRunning(id)) {
      return NextResponse.json({ error: "Остановите текущий ход перед сменой модели или effort" }, { status: 409 })
    }
    if (hasEffort && body.reasoningEffort !== null) {
      const selected = hasModel ? (typeof body.model === "string" ? body.model.trim() : null) : current.model
      if (!selected || selected === "auto") return NextResponse.json({ error: "Сначала выберите конкретную модель" }, { status: 400 })
      const project = getProject(current.projectId)
      if (!project) return NextResponse.json({ error: "Проект не найден" }, { status: 404 })
      const role = project.settings.poolMode === "supervisor" ? "worker" : project.settings.poolMode
      const model = getHubManager().getDelegateService().listAgentModels(role).find((m) => m.id === selected)
      if (!model || !supportsReasoningEffort(body.reasoningEffort, model.reasoningOptions)) {
        return NextResponse.json({ error: "Это значение effort не поддерживается выбранной моделью в текущем пуле" }, { status: 400 })
      }
    }
    // ТЗ-АРХ-2 (§3.3.3) / ТЗ-АРХ-3 (§3.1.3, P1-4): ВЕСЬ PATCH — ОДНА
    // СИНХРОННАЯ транзакция chatRepository() с владением "user": все поля
    // (tokenEconomy/economyPins/economyPin/title/model/reasoningEffort/
    // browserUrl/persistMode) применяются за один вызов — два быстрых
    // клика больше не перетирают друг друга, а economyPin читает
    // target.economyPins ВНУТРИ транзакции (не из устаревшего chat).
    // Валидация без записи (модель/effort по реестру) — выше, ДО транзакции.
    const repo = chatRepository()
    if (hasEconomy) {
      if (body.economyPins && (body.economyPins.length > 2000 || body.economyPins.some(p => !validEconomySourceId(p)))) throw new Error("Некорректные закрепления")
      if (body.economyPin && (!validEconomySourceId(body.economyPin.id) || typeof body.economyPin.on !== "boolean")) throw new Error("Некорректное закрепление")
    }
    if (typeof body.title === "string" && !body.title.trim()) throw new Error("название чата пусто")
    // title/model/effort поднимают чат в списке; фоновые тумблеры — нет.
    const touchUpdatedAt = typeof body.title === "string" || hasModel || hasEffort
    const hasUserPatch = touchUpdatedAt || hasEconomy || hasBrowserUrl || hasPersist
    const updated = hasUserPatch ? await repo.mutate(id, "user", target => {
      if (hasEconomy) {
        let pins = body.economyPins
        if (body.economyPin) {
          // ТЗ-АРХ-3 (P1-4): пины читаются из ЦЕЛЕВОГО объекта внутри
          // транзакции — конкурентный PATCH не может затереть соседний пин.
          const next = new Set(target.economyPins ?? [])
          if (body.economyPin.on) next.add(body.economyPin.id)
          else next.delete(body.economyPin.id)
          if (next.size > 2000) throw new Error("Достигнут лимит 2000 закреплений")
          pins = [...next]
        }
        target.tokenEconomy = body.tokenEconomy ?? target.tokenEconomy === true
        if (pins) target.economyPins = [...new Set(pins)].slice(0, 2000)
      }
      if (typeof body.title === "string") target.title = body.title.trim()
      if (hasModel) {
        const m = typeof body.model === "string" ? body.model.trim() : null
        const selected = !m || m === "auto" ? undefined : m
        if (target.model !== selected) delete target.reasoningEffort
        if (!m || m === "auto") delete target.model
        else target.model = m
      }
      if (hasEffort) {
        const effort = body.reasoningEffort as string | number | null
        if (effort !== null && !target.model) throw new Error("Effort доступен только для выбранной модели")
        if (effort === null) delete target.reasoningEffort
        else target.reasoningEffort = effort
      }
      if (hasBrowserUrl) {
        const u = typeof body.browserUrl === "string" ? body.browserUrl.trim() : ""
        if (!u) delete target.browserUrl
        else target.browserUrl = u
      }
      if (hasPersist) {
        // Выключение: normalizeUserToggles в репозитории сбросит межходовое
        // состояние цели (переход CONTINUATION_DISABLED машины цели).
        if (body.persistMode === true) target.persistMode = true
        else delete target.persistMode
      }
      return true
    }, { touchUpdatedAt }) : null
    let chat = updated?.chat ?? getChat(id)
    if (!chat) return NextResponse.json({ error: `чат не найден: ${id}` }, { status: 404 })
    if (hasEconomy) agentSession().cancelEconomy(id)
    if (hasPersistResolve) {
      if (agentSession().isRunning(id)) {
        return NextResponse.json({ error: "Остановите текущий ход перед изменением автопродолжения" }, { status: 409 })
      }
      // tz13-c20 (P2) / ТЗ-АРХ-2 (§3.3): read-modify-write решения по
      // автопродолжению — синхронная транзакция владения "continuation";
      // afterCommit сам уведомляет планировщик.
const resolved = await repo.mutate(id, "continuation", draft => {
        // ARCH6 §3.3: решение пользователя — переход USER_RESOLVE машины цели.
        // ТЗ V39-07: «считать завершённым» закрывает цель и останавливает
        // автопродолжение, но НЕ делает решение verified. «Разрешить
        // продолжение» стартует серию с чистого листа (аудит c22 P0-5).
        const decision = body.persistResolve === "satisfied" ? "satisfied" as const : "continue" as const
        if (!updateGoal(draft, { type: "USER_RESOLVE", decision }).changed) return { notBlocked: true as const }
        return { ok: true as const }
      })
      if (!resolved) return NextResponse.json({ error: `чат не найден: ${id}` }, { status: 404 })
      if (resolved.result.notBlocked) {
        return NextResponse.json({ error: "Автопродолжение не заблокировано" }, { status: 409 })
      }
      chat = resolved.chat
    }
    if (hasPersist && body.persistMode === true) await agentSession().maybeKickAfterPersistEnable(id)
    return NextResponse.json({ chat })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied
  const { id } = await ctx.params
  agentSession().stopTurn(id)
  deleteChat(id)
  return NextResponse.json({ ok: true })
}
