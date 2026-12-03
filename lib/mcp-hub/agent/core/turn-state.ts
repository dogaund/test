import type { EndpointLease } from "../session-types"

/**
 * ТЗ-АРХ-3 (§3.1.5, Принцип 2): ЕДИНЫЙ владелец состояния хода.
 *
 * Прежде в session.ts жили РАЗОБЩЁННЫЕ копии одного и того же состояния:
 * локальная `let lease` + отдельный `batchLease = { current: lease }` +
 * локальная `let poolRole` + `{ current: poolRole }` для движка
 * восстановления. Перехват Надзирателем и смена модели при пустых ответах
 * обновляли ТОЛЬКО локальную `lease` — весь батч инструментов продолжал
 * работать со старой моделью (неверные vision/leaseModel/argsForCall), а
 * recoverFromRequestError после 429 молча ОТКАТЫВАЛ перехват Надзирателя
 * строкой `lease = batchLease.current` (дефект NEW P0-5).
 *
 * `TurnState` создаётся ОДИН раз в начале хода и передаётся по ссылке:
 * `turn.lease` / `turn.poolRole` — ЕДИНСТВЕННОЕ место хранения текущей
 * аренды и роли пула. Все мутации (перехват Надзирателя, свитч при 429,
 * свитч при пустых ответах, свитч при серии провалов инструментов) пишут
 * ровно сюда — рассинхрон копий невозможен конструктивно.
 *
 * `hasCompactedInTurn` — ЛИПКИЙ флаг факта компакции хода (§3.1.6 / P1-1):
 * инициализируется true, если на старте хода сработал Phase Checkpoint или в
 * истории уже есть economySummary/economyManual; переходит в true при любой
 * компакции (BG_APPLY / PROVIDER_COMPACT / LOCAL_COMPACT / EMERGENCY) и
 * гарантирует, что реестр readFilesAfterCompaction живёт в <state> на ВСЕХ
 * оставшихся итерациях хода, а не одну итерацию.
 */
export class TurnState {
  /** Текущая аренда эндпоинта — единственная точка истины (NEW P0-5). */
  lease: EndpointLease
  /** Роль пула: перехват Надзирателем меняет на "router" до конца хода. */
  poolRole: "worker" | "router"
  /** Липкий флаг: в этом ходе уже была компакция/Phase Checkpoint (P1-1). */
  hasCompactedInTurn: boolean

  constructor(lease: EndpointLease, poolRole: "worker" | "router", hasCompactedInTurn = false) {
    this.lease = lease
    this.poolRole = poolRole
    this.hasCompactedInTurn = hasCompactedInTurn
  }

  /** Смена аренды (ротация/429/пустые ответы/перехват): единая точка записи. */
  switchLease(lease: EndpointLease, poolRole?: "worker" | "router"): void {
    this.lease = lease
    if (poolRole) this.poolRole = poolRole
  }
}
