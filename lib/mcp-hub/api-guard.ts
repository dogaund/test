import crypto from "node:crypto"
import { getHubManager } from "@/lib/mcp-hub/hub"
import { backupBusy } from "./backup-lock"

/**
 * Защита управляющих API дашборда от доступа через туннель.
 *
 * Модель угроз: cloudflared пробрасывает наружу ВЕСЬ порт приложения,
 * а не только /api/mcp. Без этого guard'а любой, кто знает tunnel-URL,
 * может через /api/config поменять allowedDirectories, через
 * /api/tools/call читать/писать файлы и т.д.
 *
 * Правила:
 * - Запросы без заголовков Cloudflare (локальный дашборд, dev-прокси)
 *   проходят свободно.
 * - Запросы через туннель (несут cf-connecting-ip/cf-ray, которые
 *   добавляет edge Cloudflare) требуют Bearer-токен, если auth включён.
 * - Если auth выключен (токена нет) — удалённый доступ к управляющим API
 *   запрещён полностью: локальный владелец хаба всё равно управляет им
 *   только со своей машины.
 */

/**
 * Заголовки, которые Cloudflare добавляет на своей стороне (edge) для КАЖДОГО
 * запроса через туннель. Клиент не может их убрать: cloudflared/CF их
 * перезаписывает. Именно они — надёжный сигнал «запрос пришёл через туннель».
 *
 * Мы сознательно НЕ используем Host/x-forwarded-host как сигнал удалённости:
 * легитимные dev-прокси (превью-среды, reverse proxy на той же машине)
 * тоже меняют Host, и дашборд владельца получал бы 403 на собственные API.
 *
 * ВАЖНО про локальную сеть. Эти заголовки ловят только туннель. Запрос от
 * соседа по локальной сети их не несёт и проходит здесь как «локальный».
 * Замерено: при запуске сервера на 0.0.0.0 внешний адрес прочитал /api/config,
 * забрал Bearer-токен, включил bashEnabled и выполнил команду. Подделка
 * X-Forwarded-For: 127.0.0.1 при этом тривиальна, поэтому проверять адрес по
 * заголовкам бессмысленно — на них полагаться нельзя.
 *
 * Единственная реальная защита от этого вектора — привязка сокета к 127.0.0.1
 * в скриптах dev/start (сторожится tests/network-binding.test.ts). Наружу хаб
 * выставляется туннельным шлюзом (tunnel-gateway.ts), который пропускает
 * только /api/mcp, поэтому loopback-привязка туннель не ломает.
 */
const TUNNEL_HEADERS = ["cf-connecting-ip", "cf-ray"]

/**
 * Превью-песочница v0 проксирует запросы дашборда через инфраструктуру
 * с Cloudflare: КАЖДЫЙ запрос превью несёт cf-заголовки, и guard принимал
 * его за cloudflared-туннель — дашборд получал 403 на все управляющие API
 * и вечно висел на «Инициализация…».
 *
 * Маркер V0_RUNTIME_URL задаёт сама песочница (.env.development.local);
 * на машине владельца хаба его нет, поэтому исключение не ослабляет
 * модель угроз: локально cf-заголовки по-прежнему означают только туннель.
 */
function isV0Sandbox(): boolean {
  return typeof process.env.V0_RUNTIME_URL === "string" && process.env.V0_RUNTIME_URL.length > 0
}

function isRemoteRequest(request: Request): boolean {
  if (isV0Sandbox()) return false
  return TUNNEL_HEADERS.some((name) => request.headers.get(name) !== null)
}

/** Сравнение без утечки по времени; выдерживает разную длину строк. */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) {
    // Всё равно выполняем сравнение фиксированной стоимости, чтобы не выдавать длину
    crypto.timingSafeEqual(bufA, bufA)
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

function unauthorized(message: string, status: number): Response {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/**
 * Возвращает Response с ошибкой, если удалённый запрос не авторизован,
 * либо null — запрос можно обрабатывать.
 */
export async function guardDashboardRequest(request: Request): Promise<Response | null> {
  if (backupBusy()) {
    return unauthorized("Приложение создаёт или восстанавливает резервную копию. Повторите запрос позже.", 503)
  }
  if (new URL(request.url).pathname.startsWith("/api/backup/")) {
    const origin = request.headers.get("origin")
    if (request.headers.get("sec-fetch-site") === "cross-site") return unauthorized("Импорт и экспорт доступны только из окна MCP Hub", 403)
    if (origin) {
      try {
        const source = new URL(origin), target = new URL(request.url)
        if (!["http:", "https:"].includes(source.protocol) ||
            (source.origin !== target.origin && source.host !== request.headers.get("host"))) {
          return unauthorized("Импорт и экспорт доступны только из окна MCP Hub", 403)
        }
      } catch { return unauthorized("Недопустимый Origin", 403) }
    }
  }
  if (!isRemoteRequest(request)) return null

  const manager = getHubManager()
  await manager.ensureInitialized()
  const auth = manager.settings().auth

  if (!auth.enabled || !auth.token) {
    return unauthorized(
      "Удалённый доступ к управляющим API запрещён. Включите Bearer-авторизацию в дашборде на локальной машине.",
      403,
    )
  }

  const header = request.headers.get("authorization")
  if (!header || !timingSafeEqualStrings(header, `Bearer ${auth.token}`)) {
    return unauthorized("Unauthorized: требуется заголовок Authorization: Bearer <token>", 401)
  }

  return null
}
