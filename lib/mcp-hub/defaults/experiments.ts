/**
 * Имена и описания методик ТЗ(13) — клиент-безопасный модуль БЕЗ импортов
 * (используется и в UI-карточке, и в серверном experiments.ts).
 *
 * ARCH7 этап 7.1 (§3.1): каждая методика либо подтверждена замером, либо
 * удалена. Удалены: anchors, sparse-lines, stable-prefix (не подключены),
 * code-bundle (дублирует batch_call[code_symbol, code_refs]), post-patch-status
 * (диапазоны строк отдаёт apply_patch одной строкой), ast-skeleton (слит в
 * единый провайдер скелета — кодовый индекс), economy-telemetry (флаг ничего
 * не переключал: телеметрия экономии пишется всегда); в 7.2 — флаг
 * ingest-normalization (чистка при поступлении одна и всегда). Заморожены до живого
 * A/B X9 (этап 7.7): explore-scout и phase-checkpoint — выключены по
 * умолчанию, включаются галочкой или MCP_HUB_EXPERIMENT. Решение по каждой
 * методике — REPORT-ARCH7-AB.md (гард R30).
 *
 * Этап 7.6: новые механизмы, решение по которым даёт живой A/B 7.7 (X1, X2, X3,
 * X5, X6, X8), заведены методиками (R30): у каждой есть строка в REPORT-ARCH7-AB.md.
 * Этап 7.6b: X4 (script-tools), X7 (phase-effort), X10 (structural-grep) — по
 * умолчанию выключены (вторая рука живого A/B 7.7); EXPERIMENTS_REVISION прежний:
 * новые методики в сохранённые списки не добавляются.
 * X13–X16 (2026-12-05): relevance-retrieval, cheap-summary — автоматические
 * методики сборки контекста (agent/context-methods.ts), по умолчанию выключены
 * до живого A/B; EXPERIMENTS_REVISION прежний.
 *
 * 2026-12-05 (решение по живому A/B): удалены merge-repeat-reads (X15) и
 * truncate-expand (X16) — код, флаги и UI-записи убраны; read-window-200 (X5)
 * удалена, окно read_file_range остаётся 120. Старые имена в сохранённых
 * настройках отбрасываются normalizeSavedExperiments (неизвестное имя).
 * patch-syntax-check (X6) удалена 2026-12-05: проверка синтаксиса до записи
 * не сработала ни разу (модели ошибаются в логике, а не в синтаксисе).
 */

export const EXPERIMENT_NAMES = ["bash-filter", "loop-guard", "lazy-tools", "agent-compact-tools", "explore-scout", "delta-read", "phase-checkpoint",
  "mask-batches", "lazy-threshold", "repo-map-state", "ttl-continuation",
  "script-tools", "phase-effort", "structural-grep", "lazy-code-index",
  "relevance-retrieval", "cheap-summary"] as const
export type ExperimentName = (typeof EXPERIMENT_NAMES)[number]

/** Замороженные методики: не развиваются, по умолчанию выключены, ждут решения живого A/B X9. */
const FROZEN_EXPERIMENTS: readonly ExperimentName[] = ["explore-scout", "phase-checkpoint"]

/**
 * ARCH7 7.6: механизмы ядра, решение по которым даёт живой A/B 7.7 (X1, X2,
 * X8). Требования ТЗ §3.3/§4.2 — поэтому включены по умолчанию; галочка нужна,
 * чтобы 7.7 мог собрать вторую руку A/B в той же сборке.
 */
export const ARCH7_76_DEFAULT_ON: readonly ExperimentName[] = ["mask-batches", "lazy-threshold", "ttl-continuation"]

/**
 * Методики по умолчанию — измеренные и принятые. Применяются, когда в
 * settings.json нет поля experiments (новые установки); явный список —
 * выбор владельца (даже пустой = всё выключено).
 */
export const DEFAULT_EXPERIMENTS: readonly ExperimentName[] = ["bash-filter", "loop-guard", "lazy-tools", "agent-compact-tools", "delta-read",
  "mask-batches", "lazy-threshold", "ttl-continuation"]

/**
 * Версия формата сохранённого списка методик (settings.experimentsRevision).
 * 2 — с этапа ARCH7 7.1. Список без версии сохранён ДО заморозки: тогда
 * галочки explore-scout/phase-checkpoint стояли по умолчанию, а не по выбору
 * владельца, поэтому при чтении они снимаются. Список, записанный UI после
 * 7.1, несёт версию 2 и уважается целиком.
 * 3 — с этапа ARCH7 7.6: в списках версии < 3 владелец не мог выбрать новые
 * механизмы ядра (ARCH7_76_DEFAULT_ON), поэтому они добавляются при чтении.
 */
export const EXPERIMENTS_REVISION = 3

/** Сохранённый список → действующие имена: только известные методики; заморозка для списков до 7.1; механизмы 7.6 для списков до 7.6. */
export function normalizeSavedExperiments(list: readonly unknown[], revision: number | undefined): ExperimentName[] {
  const known = new Set<string>(EXPERIMENT_NAMES)
  const frozen = new Set<string>(FROZEN_EXPERIMENTS)
  const legacy = !(typeof revision === "number" && revision >= 2)
  const before76 = !(typeof revision === "number" && revision >= EXPERIMENTS_REVISION)
  const out: ExperimentName[] = []
  for (const name of list) {
    if (typeof name !== "string" || !known.has(name) || (legacy && frozen.has(name))) continue
    if (!out.includes(name as ExperimentName)) out.push(name as ExperimentName)
  }
  if (before76) for (const name of ARCH7_76_DEFAULT_ON) if (!out.includes(name)) out.push(name)
  return out
}

/** Методики, доступные для включения из интерфейса. */
export const UI_EXPERIMENTS: ReadonlyArray<{ name: ExperimentName; label: string; effect: string }> = [
  { name: "bash-filter", label: "Дайджест вывода консоли (bash-filter)", effect: "−41% входных токенов на задачах с консолью (замер ТЗ(13) H2, направление при n=2; перемер на 6 задачах — ARCH7 7.7)" },
  { name: "loop-guard", label: "Защита от петель инструментов (loop-guard)", effect: "останавливает ход при повторе одинаковых вызовов И результатов; продвижение (изменился набор упавших/код выхода после правки) не считается петлёй (ТЗ(13) H4 + ревью c4)" },
  { name: "lazy-tools", label: "Ленивая выдача схем (lazy-tools)", effect: "схемы инструментов — по запросу через search_tools; вход short −50…70% (ТЗ(13) H3, правка 1 ревью); порог 10K токенов схем — ARCH7 7.6" },
  { name: "agent-compact-tools", label: "Сокращённые описания схем в агенте", effect: "компактные описания+схемы горячего ядра Coding Agent в обоих режимах; опциональные параметры остаются доступны через search_tools (ТЗ-5)" },
  { name: "delta-read", label: "Delta-Read повторных чтений (E-02)", effect: "повторное чтение изменённого файла отдаёт компактный дифф (+контекст) вместо полной простыни; без него вход +72,5 % (абляция c22)" },
  // ARCH7 7.6: механизмы ядра и кэша — решение даёт живой A/B 7.7 (REPORT-ARCH7-AB.md).
  { name: "mask-batches", label: "Маскирование устаревших результатов пачками (X1)", effect: "заглушки recall:id ставятся, когда накопилось ≥ 8K токенов устаревших результатов, а не по одному на шаге — меньше сбросов кэша префикса (ARCH7 §3.3)" },
  { name: "lazy-threshold", label: "Пороговый lazy-tools (X2)", effect: "ядро всегда в схемах; внешние серверы уходят за search_tools, только когда их схемы > 10K токенов (ARCH7 §3.2)" },
  { name: "ttl-continuation", label: "Автопродолжение в пределах TTL кэша (X8)", effect: "пауза автопродолжения не дольше остатка TTL кэша провайдера; заведомо дольше — сначала компакция (ARCH7 §3.3)" },
  { name: "repo-map-state", label: "Карта репозитория в <state> (X3) — эксперимент", effect: "repo_map один раз в начале задачи в <state>, обновление при изменении индекса > 5 %; выключено до живого A/B X3 (ARCH7 §4.3)" },
  // ARCH7 7.6b: эксперименты X4, X7, X10 — по умолчанию выключены до живого A/B 7.7.
  { name: "script-tools", label: "Скрипт вызывает инструменты (X4) — эксперимент", effect: "run_script: несколько чтений одним вызовом, когда нужен только отфильтрованный/агрегированный результат в песочнице node:vm; инструменты — через тот же конвейер (правила, guards, журнал); только чтения (ARCH7 §3.4 п.4)" },
  { name: "phase-effort", label: "Усилие рассуждений по фазам (X7) — эксперимент", effect: "разведка — low, план и правка — medium, если усилие не выбрано вручную; смена усилия не пересобирает префикс (ARCH7 §3.3)" },
  { name: "structural-grep", label: "Структурный поиск grep_files mode:\"ast\" (X10) — эксперимент", effect: "шаблон кода с метапеременными ($X, $$$) по TS/JS через имеющийся typescript; другие языки — отказ с подсказкой regex (ARCH7 §7.2)" },
  { name: "lazy-code-index", label: "Ленивые схемы кодового индекса (X18) — эксперимент", effect: "схемы code_outline/code_search/code_refs/code_symbol уходят за search_tools (группа code-index), в префиксе запроса только строка каталога; вызов — call_tool голым именем; экономия — токены схем индекса на каждом запросе" },
  // X13–X14: автоматические методики сборки контекста — по умолчанию выключены до живого A/B.
  { name: "relevance-retrieval", label: "Подбор контекста по релевантности (X13) — эксперимент", effect: "старые результаты инструментов, лексически не связанные с текущим шагом (BM25 + пути), уходят за маркер recall:id; последние 4 пачки и закреплённые не трогаются" },
  { name: "cheap-summary", label: "Сжатие хвоста хода дешёвой моделью (X14) — эксперимент", effect: "при пороге сжатия ранние шаги хода суммируются моделью пула summary (иначе воркеров) вместо маскирования; сбой — прежнее сжатие" },
  // ARCH7 7.1: заморожены до живого A/B X9 — по умолчанию выключены.
  { name: "explore-scout", label: "Разведчик-изолятор контекста (E-01) — заморожено", effect: "read-only delegate_explore в режимах worker/supervisor. Выключено по умолчанию до живого A/B X9 (ARCH7 7.7): удаляется при экономии < 10 %" },
  { name: "phase-checkpoint", label: "Phase Checkpoint + Edit Ledger (E-04) — заморожено", effect: "пересборка контекста на границах подзадач в State Card. Выключено по умолчанию до живого A/B X9 (ARCH7 7.7): удаляется при экономии < 10 % на long-задачах" },
]

/** Удалённые методики — для карточки UI (не переключаются; решение в REPORT-ARCH7-AB.md). */
export const REMOVED_EXPERIMENTS: ReadonlyArray<{ name: string; label: string; verdict: string }> = [
  { name: "merge-repeat-reads", label: "Склейка повторных чтений файла (X15)", verdict: "живой A/B: ≈0 на 300 прогонах (в пределах шума) — методика удалена 2026-12-05, код убран" },
  { name: "truncate-expand", label: "Обрезка длинного вывода > 4000 токенов (X16)", verdict: "живой A/B: вред +10,1 % токенов при равном качестве — методика удалена 2026-12-05, код убран" },
  { name: "patch-syntax-check", label: "apply_patch с проверкой синтаксиса до записи (X6)", verdict: "не срабатывает: 0 отказов на основной модели и в 24 прогонах слабых моделей NVIDIA на задачах, провоцирующих синтаксические ошибки — удалена 2026-12-05, код убран" },
  { name: "read-window-200", label: "Окно read_file_range 200 строк (X5)", verdict: "живой A/B: +9 % токенов на 180 прогонах против окна 120 — удалена 2026-12-05, окно остаётся 120" },
  { name: "anchors", label: "Якоря повторного чтения", verdict: "отклонено замером H5: перечтения уже равны; удалено ARCH7 7.1" },
  { name: "sparse-lines", label: "Разреженные строки логов", verdict: "отклонено расчётом H6: эффект ниже 3 %; удалено ARCH7 7.1" },
  { name: "stable-prefix", label: "Стабильный префикс запроса", verdict: "отклонено замером H7: префикс уже байт-стабилен; удалено ARCH7 7.1" },
  { name: "code-bundle", label: "Композитный code_bundle (E-03)", verdict: "+0 % в абляции c22, дублирует batch_call[code_symbol, code_refs]; удалено ARCH7 7.1" },
  { name: "post-patch-status", label: "Пост-патч микро-статус символов (E-06)", verdict: "+0 % в абляции c22; диапазоны строк правки отдаёт apply_patch одной строкой; удалено ARCH7 7.1" },
  { name: "ast-skeleton", label: "AST-скелет в компакции (E-05)", verdict: "+0 % в абляции c22; слит в единый провайдер скелета (кодовый индекс) — работает всегда при включённом индексе; ARCH7 7.1" },
  { name: "economy-telemetry", label: "Телеметрия экономии (E-07)", verdict: "флаг ничего не переключал: счётчики экономии пишутся всегда; удалён ARCH7 7.1" },
  { name: "ingest-normalization", label: "Чистка при рождении результата (ingest t=0)", verdict: "стала единственной чисткой: выполняется всегда в стадии ingest (ARCH7 §2.2); флаг удалён ARCH7 7.2" },
]
