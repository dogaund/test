# ТЗ ARCH6 — простое ядро Coding Agent: одна машина цели, одна политика режимов, один конвейер инструментов, один движок контекста

**База:** сборка `tz8-2026-11-24-tz16-arch5` (SESSION_VERSION 41), с итогами ARCH5 и правками после первого реального прогона.
**Цель ARCH6:** не добавлять новые механизмы, а сократить число мест, где живёт логика. Каждое решение агента («сжать ли контекст», «продолжать ли цель», «можно ли вызвать инструмент», «сколько токенов отдать») должно приниматься **в одном месте и по одной таблице**, а режимы (Quality/Economy, обычный/Persist, Plan) — **отличаться только данными, а не ветками кода**.

**Что нельзя потерять (жёсткие ограничения):**
1. Экономия: все ворота `pnpm bench:economy` (6 ворот `arch3`, `A ≠ C`, `astOutlines > 0`, `D-ast-skeleton ≠ C`) и `bench-c22-ab` проходят **с теми же или лучшими цифрами**; медиана входных токенов E на эталонных задачах не растёт больше чем на 2 %.
2. Поведение протокола: пары `tool_call/tool_result`, байтовая стабильность префикса (кэш провайдера), архив и `context__recall`, защита хвоста (`protectedContext`), журнал правок и откат — без изменений.
3. Инварианты цели V39/ARCH5: ретрай не тратит пинок; терминальный статус не снимается таймером; «готово» только по решению `GoalDecision`; неизвестный исход записи не повторяется; resolve пользователя не теряется.
4. Формат чатов на диске читается без потерь (миграция v41→v42, обратного пути нет, исходный файл сохраняется в бэкап).

---

## 1. Диагноз ARCH5 (замеры по текущему дереву)

### 1.1 Состояние размазано по большим структурам

| Структура | Полей | Чем плоха |
|---|---:|---|
| `AgentChat` (`agent/types.ts`) | 30 | 11 полей описывают одно и то же — состояние цели и режима: `planMode`, `persistMode`, `persistSatisfied`, `persistKicks`, `persistUserResolution`, `lastCommittedClaim`, `goal`, `goalDecision`, `continuation`, `turnCheckpoint`, `runStatus` (+`tokenEconomy`, `phaseCheckpoint`). Их согласованность держится на ручной синхронизации (`syncLegacyPersistFlag`, `normalizeUserToggles`); в первом реальном прогоне именно здесь потерялся `persistKicks` |
| `ActiveRun` (`session-types.ts`) | 46 | смешаны транспорт (sinks, replay, eventBytes), экономия (`economySummaries`, `economyRawMessages`, `economyBudget`, `economyFrozen`, `economyAbort`, `economyReviewedHash`), ревью запроса, цель (`persistKicked`, `livePersistMode`), UI (`previewText`, `waitingQuestion`) |
| `TurnScope` (`core/turn-init.ts`) | 43 | контекст хода, цель, инструменты, роутер, ретраи, заметки — всё в одном объекте, который передаётся во все стадии |
| `ToolBatchContext` (`core/tool-executor.ts`) | 55 | любой шаг конвейера инструментов видит всё и может писать во всё |
| `ToolGuardState` | 11 | счётчики гардов, отдельно от `ToolBatchContext` |

### 1.2 Режимы проверяются ветками, а не данными

| Что читается | Вхождений | Файлов | Примеры мест |
|---|---:|---:|---|
| `planMode` | 155 | 24 | `session.ts` ×42, `turn-init` ×18, `session-context` ×17, `turn-completion` ×8 |
| `persistMode` | 55 | 16 | `session.ts` ×10, `chats/[id]/route.ts` ×7, `turn-commit` ×6 |
| ветки «economy» (`=== "economy"`, `tokenEconomy ?`) | 49 | 20 | `session-context` ×13, `context-policy` ×7, `context-engine` ×4 |
| `resolveTokenEconomy(` | 16 | 7 | `session-context` ×8, роуты ×4 |
| `readSettings(` | 38 | 17 | `session-context` ×12, `request-builder` ×2, `file-observations`, `economy-apply` |
| `experimentEnabled(` | 22 | 10 | вне `turn-config`: `loop-guard`, `tool-catalog`, `tool-result-ingestor`, `request-builder`, `wiring` |
| `readConfig(` в ядре агента | 7 | 4 | `core/tool-result-ingestor` ×2, `file-observations` ×3, `working-set`, `context-archive` |

`TurnConfig` и `ContextProfile` из ARCH5 существуют, но они **не единственный** источник: экономия определяется сразу тремя слоями — `ContextProfile` (таблица из 2 строк), `TokenEconomySettings` (25+ полей, 5 из них `@deprecated`, плюс 3 флага абляции) и флагами экспериментов (7 штук), а `context-policy.ts` ветвится ещё раз внутри.

### 1.3 «Добиваться окончания» — 12 модулей, 2 925 строк, два автомата

`persist-fsm` (решения внутри хода, свои счётчики `persistProbes`, `samePersistReplies`…), `turn-completion`, `completion-policy` (тексты), `goal-decision`, `goal-spec`, `goal-lifecycle-fsm` (между ходами), `goal-state` (производные + миграция), `continuation-scheduler`, `turn-commit`, `web-gates`, `effect-receipts`, `turn-recovery`.
У автоматов внутри хода и между ходами **разные модели состояния**, и связаны они через поля чата. Отсюда баги на стыке: потерянный `persistKicks` при resolve и двойные источники «готово» (`persistSatisfied` против `goal.acceptedAt`).

### 1.4 Контекст: две лестницы сжатия

- Агент: 26 модулей, ≈ 5 000 строк (`context-engine`, `context-helpers`, `context-policy`, `context-budget`, `physical-compaction`, `manual-compaction`, `server-compaction`, `emergency-compaction`, `token-economy*`, `economy-apply`, `summary-selection`, `context-archive`, `context-artifacts`, `context-recall`, `protected-context`, `session-context`, `ingest-delta-read`, `tool-result-ingestor`…).
- Воркер: своя лестница К1–К5 (`worker-context.ts` + `delegate/context-manager.ts`, 1 132 строки) со своими порогами (`contextPolicy.T/L/S`), своей LLM-сводкой (`summarizeMiddle`) и своим архивом.
- `compactPhysically` зовут из 4 мест (`context-engine`, `context-helpers` ×2, `token-economy` для предпросмотра, `emergency-compaction`).
- Оценка токенов: `estimateTextTokens` — 83 вызова в 32 файлах, плюс `estimatedMessageTokens`, плюс оценщик `ContextBudget`. Калибровка (`tokenizer-calibration`) применяется не везде.

### 1.5 Инструменты: два конвейера

Агент (`tool-executor`, `tool-guards`, `tool-ingest`, `session-tools`, `session-tool-defs`, `tool-catalog`, `confirm-flow`, `loop-guard`, `post-patch-check`, `tool-action-journal`; 2 939 строк) и воркер (`worker-tools` + `file-edits`; 1 212 строк). Каждый шаг написан дважды: `observeCall` ×2, `largeFileSkeletonGuard` ×2, `postPatchSyntaxNotes` ×2, `ingestToolResult` ×2, `retrofitArtifacts` ×2, проверка доступа ×2, vision ×2.
`edit_symbol` снят с публикации, но особые случаи для него остались в 8 местах (`manager.ts` ×2, `native-tools`, `file-edits`, `worker-tools`, `tool-ingest` ×2, `tool-executor`).

### 1.6 Мёртвый и полумёртвый код

- **18 экспортов, которые никто не использует** (ни прод, ни тесты): приложение A.1.
- **21 экспорт, который используют только тесты**: приложение A.2. Это либо тестовые хуки (их нужно оформить явно), либо мёртвый код вместе с его тестом.
- Устаревшие поля `TokenEconomySettings`: `costMode`, `summaryOutputTokens`, `maxInputTokens`, `maxOutputTokens` (все `@deprecated`); флаги абляции `smallArrivalCaps`, `existingEconomy`, `economyThreshold` нужны только бенчу, но лежат в пользовательских настройках.

### 1.7 Классы дефектов первого реального прогона — следствие сложности

| Дефект | Корень | Что убирает ARCH6 |
|---|---|---|
| `worker-host` не знал о новых модулях | ручной список `WORKER_SOURCES` | список выводится из импортов (§8.4) |
| Fault-injection отравил синглтон `chatRepository` | модульное изменяемое состояние | порты передаются явно, синглтонов в ядре нет (§8.2, R19) |
| `persistKicks` не сбрасывался при resolve | 11 полей цели в чате | одна запись `chat.goal` и один редьюсер (§3) |
| Бенч собирал историю не так, как рантайм | отдельная сборка входа сжатия в бенче | бенч вызывает тот же `ContextEngine.prepare` (§5.5) |

---

## 2. Принципы целевой архитектуры

| № | Принцип | Как проверяется |
|---|---|---|
| P1 | **Один источник истины на домен.** Каждое значение хранится в одном месте; всё остальное вычисляется функцией | таблица SSOT §6, гард R16 |
| P2 | **Функциональное ядро, императивная оболочка.** Решения принимают чистые редьюсеры и решатели: (состояние, событие, политика) → (новое состояние, команды). Диск, сеть, таймеры, MCP и LLM исполняет оболочка через порты | гард R18: в `core/**` нет `fs`, `net`, `setTimeout`, `Date.now`, `readSettings` |
| P3 | **Политика вместо флагов.** Режим превращается в неизменяемую `TurnPolicy` один раз на ход. Код читает поля политики («какие стадии», «какой кап»), а не режим | гард R16: `economy`, `planMode`, `persistMode`, `tokenEconomy` читает только `policy/build.ts` |
| P4 | **Оси не знают друг о друге.** Контекст не знает о цели, цель не знает о контексте, доступ не знает ни о том, ни о другом. Связь только через типизированные события | гард R17 (матрица импортов §8.1) |
| P5 | **Одна реализация на роль.** Агент и воркер — две конфигурации одного конвейера и одного движка, а не два кода | гард R9 (расширенный), бюджеты строк §11 |
| P6 | **Маленькие контексты.** Ни один интерфейс ядра не больше 15 полей; стадия видит только свой срез | гард R20 |
| P7 | **Инварианты — исполняемые постусловия.** Инварианты транскрипта и цели проверяются кодом после каждой стадии (в тестах и dev — с исключением, в проде — с телеметрией и откатом стадии) | §5.4, §3.5 |

---

## 3. Машина цели (`core/goal/`) — одна вместо двух

### 3.1 Хранимое состояние: одно поле `chat.goal`

```ts
// core/goal/record.ts
export interface GoalRecord {
  readonly v: 2
  readonly spec: GoalSpec | null                 // что считаем целью (из goal-spec)
  readonly phase: GoalPhase
  readonly counters: GoalCounters                // все счётчики в одном месте
  readonly lastDecision: GoalDecision | null     // последнее решение decideGoal
  readonly lastClaim: ClaimRef | null            // защита от дублей коммита
}

export type GoalPhase =
  | { kind: "idle" }
  | { kind: "running";   runId: string; claimId: string; turn: "user" | "continue" | "retry" }
  | { kind: "scheduled"; claimId: string; dueAt: number; why: "continue" | "retry"; attempt: number }
  | { kind: "blocked";   reason: BlockReason; since: number }          // нужен пользователь
  | { kind: "done";      acceptedAt: number }                          // только через decision.accepted
  | { kind: "stopped";   by: "user" | "budget" | "stagnation" | "limit" | "error"; at: number }

export interface GoalCounters {
  kicks: number; failures: number; stagnantTurns: number; stagnantModels: number; budgetStops: number
}
```

**Удаляются из `AgentChat`:** `persistSatisfied`, `persistKicks`, `persistUserResolution`, `lastCommittedClaim`, `goal`, `goalDecision`, `continuation`, `runStatus` (→ производное от `goal.phase` + наличия активного рана), `activeRunId` (→ `goal.phase.runId`).
**Режимы** — одно поле `chat.mode: ModeSelection` (§4.1) вместо `planMode`, `persistMode`, `tokenEconomy`.

Производные значения — только функции из `core/goal/derive.ts`: `isDone`, `statusLabel`, `canAutoContinue`, `uiBadge`. Хранить их запрещено (R16).

### 3.2 Счётчики внутри хода

Пробы и повторы («модель сказала "готово" без работы») живут в `GoalTurnState` (контекст хода, на диск не пишется, кроме контрольной точки хода):

```ts
export interface GoalTurnState {
  probes: number; probesWithoutTools: number; sameReplies: number
  lastReplyHash: string; realWork: boolean; kicked: boolean
}
```

### 3.3 Один редьюсер, команды наружу

```ts
// core/goal/machine.ts — чистая функция, без часов и IO
export function reduceGoal(
  s: { record: GoalRecord; turn: GoalTurnState | null },
  e: GoalEvent,
  p: CompletionPolicy,
  now: number,
): { record: GoalRecord; turn: GoalTurnState | null; commands: GoalCommand[] }

export type GoalEvent =
  | { t: "USER_MESSAGE"; text: string }                       // новая цель / уточнение
  | { t: "TURN_STARTED"; runId: string; claimId: string; turn: "user" | "continue" | "retry" }
  | { t: "TOOLS_RAN"; realWork: boolean }
  | { t: "MODEL_FINAL_TEXT"; text: string; decision: GoalDecision }   // ответ без tool-вызовов
  | { t: "TURN_ENDED"; outcome: "completed" | "aborted" | "budget" | { error: ErrorClass } }
  | { t: "TIMER_FIRED"; claimId: string }
  | { t: "START_FAILED"; claimId: string; error: ErrorClass }
  | { t: "USER_STOP" }
  | { t: "USER_RESOLVE"; choice: "continue" | "accept" | "stop" }
  | { t: "MODE_CHANGED"; completion: CompletionMode }

export type GoalCommand =
  | { c: "SEND_PROBE"; text: string }          // текст из core/goal/texts.ts
  | { c: "SEND_REBUKE"; text: string }
  | { c: "FINISH_TURN"; report: GoalReport }
  | { c: "SCHEDULE"; claimId: string; dueAt: number; why: "continue" | "retry" }
  | { c: "CANCEL_SCHEDULE" }
  | { c: "NOTIFY"; status: GoalStatus }
```

- В режиме `completion: "single"` (обычный) редьюсер на `MODEL_FINAL_TEXT` сразу отдаёт `FINISH_TURN` и никогда не отдаёт `SCHEDULE`. **Обычный режим — это та же машина с другой политикой**, а не обход машины.
- `ContinuationScheduler` превращается в тонкую оболочку (≤ 80 строк): исполняет `SCHEDULE/CANCEL_SCHEDULE` через `Clock` и шлёт `TIMER_FIRED`. Своей логики у неё нет.
- `turn-commit` применяет `record` атомарно вместе с сообщениями хода (один `commitTurn`) — второго пути записи состояния цели нет.
- Тексты проб, упрёков и отчёта — `core/goal/texts.ts` (сейчас `completion-policy.ts`); `web-gates`, `effect-receipts` остаются поставщиками фактов для `decideGoal`.

### 3.4 Таблица переходов (нормативная)

| Из \ событие | TURN_STARTED | MODEL_FINAL_TEXT | TURN_ENDED ok | TURN_ENDED error | TIMER_FIRED (свой claim) | USER_STOP | USER_RESOLVE |
|---|---|---|---|---|---|---|---|
| idle | → running | — | — | — | игнор | игнор | игнор |
| running | дубль → игнор | accepted → done + FINISH; rejected и есть лимит проб → SEND_PROBE/REBUKE; лимит исчерпан → blocked | persist, нет done → scheduled(continue), kicks+1; single → idle | retryable → scheduled(retry), **kicks не растут**; иначе → stopped(error) | игнор | → stopped(user) + CANCEL | — |
| scheduled | → running (claim совпал) | — | — | — | → START (оболочка запускает ход) | → stopped(user) + CANCEL | — |
| blocked | — | — | — | — | игнор | → stopped(user) | continue → scheduled, **kicks=0**; accept → done; stop → stopped |
| done / stopped | только после USER_MESSAGE | — | — | — | **игнор** (терминал не снимается таймером) | игнор | — |

Таймер с чужим `claimId` всегда игнорируется. Лимиты (`maxKicks`, `maxProbes`, `stagnation`, backoff) берутся только из `CompletionPolicy`.

### 3.5 Инварианты машины цели (исполняемые)

| Код | Инвариант |
|---|---|
| G1 | Ретрай не увеличивает `kicks` |
| G2 | Из `done`/`stopped` выход только по `USER_MESSAGE`/`USER_RESOLVE` |
| G3 | `done` только при `decision.verdict === "accepted"` |
| G4 | `kicks ≤ policy.maxKicks`, `probes ≤ policy.maxProbes` |
| G5 | `single` никогда не порождает `SCHEDULE` |
| G6 | Устаревший `claimId` не меняет состояние |
| G7 | Редьюсер детерминирован и тотален: на любую пару (фаза, событие) есть ответ и нет исключений |
| G8 | `USER_RESOLVE(continue)` из `blocked` сбрасывает `kicks` и `stagnant*` |

Проверка — property-тест по случайным цепочкам событий (§9.2).

### 3.6 Миграция v41 → v42

`core/goal/migrate.ts`: один раз читает старые поля (`persist*`, `goal`, `goalDecision`, `continuation`, `runStatus`, `planMode`, `tokenEconomy`) и строит `GoalRecord` и `ModeSelection`. Старые поля после миграции удаляются при записи. Один тест на каждую комбинацию старых флагов (таблица из 12 строк). `SESSION_VERSION = 42`.

**Удаляются:** `persist-fsm.ts`, `goal-lifecycle-fsm.ts`, `goal-state.ts`, `turn-completion.ts`, `completion-policy.ts` (тексты → `texts.ts`), логика `continuation-scheduler.ts`. **Итог:** `core/goal/` ≤ 1 300 строк вместо 2 925.

---

## 4. Политика режимов (`core/policy/`) — режимы не ломают друг друга

### 4.1 Три независимые оси

```ts
export interface ModeSelection {
  readonly context: "quality" | "economy"     // как обращаемся с окном
  readonly completion: "single" | "persist"   // когда заканчиваем
  readonly access: "normal" | "plan"          // что разрешено делать
}
```

Plan — это **только** ось доступа (набор инструментов только для чтения плюс подтверждения) и шаблон отчёта; на контекст и на машину цели plan не влияет. Сейчас `planMode` читают 24 файла — после ARCH6 его читает 1 (`policy/build.ts`).

### 4.2 `TurnPolicy` — неизменяемая, строится один раз на ход

```ts
export interface TurnPolicy {
  readonly mode: ModeSelection
  readonly role: "agent" | "router" | "supervisor" | "subagent"
  readonly context: ContextPolicy
  readonly completion: CompletionPolicy
  readonly access: AccessPolicy
  readonly limits: LedgerLimits
}

export interface ContextPolicy {
  readonly stages: readonly ContextStageId[]   // порядок стадий сжатия (§5.2)
  readonly triggerPercent: number; readonly targetPercent: number
  readonly keepExchanges: number; readonly minGainPercent: number
  readonly arrivalCaps: { file: number; command: number; browser: number; text: number }
  readonly deltaRead: boolean; readonly skeletonGuard: boolean; readonly astSkeletons: boolean
  readonly phaseCheckpoint: boolean; readonly speculativeSummary: boolean
  readonly compactToolSchemas: boolean; readonly undersizedLeaseFallback: boolean
  readonly turnBudget: "fixed" | "median"
  readonly summarizer: "none" | "local" | "provider" | "llm"
}
```

`buildPolicy(mode, role, settings: SettingsSnapshot, caps: ProviderCaps): TurnPolicy` — единственная функция, которая знает слово «economy». Внутри — **одна таблица** `POLICY_TABLE[context][role]` плюс наложение пользовательских переопределений и экспериментов. У каждого числа в таблице есть комментарий-источник (замер бенча или решение ТЗ).

### 4.3 Правило «Q и E — один код»

1. Обе ветки исполняют **один и тот же** `ContextEngine.prepare` и один `ToolPipeline`; режимы различаются только списком стадий и числами в `ContextPolicy`.
2. Стадии безопасности (пары, защищённый хвост, байтовая стабильность префикса, архив вытесненного) **не входят** в `stages` и не отключаются никаким режимом: это постусловия движка (§5.4).
3. Экономия не трогает машину цели, цель не трогает экономию. Единственная связь: событие `CONTEXT_EXHAUSTED` (контекст → цель, приводит к `blocked`/`stopped(limit)`) и запрос `protectTail(n)` (цель → контекст, когда идёт проба).
4. Табличный тест `policy-matrix.test.ts`: строит политику для всех 2×2×2×4 = 32 комбинаций и проверяет, что (а) различия Q и E лежат только в `ContextPolicy`; (б) различия single и persist — только в `CompletionPolicy`; (в) normal и plan различаются только в `AccessPolicy`. Снимок таблицы — один файл, его изменение видно в ревью.

### 4.4 Чистка настроек экономии

| Сейчас (`TokenEconomySettings`) | После |
|---|---|
| `costMode`, `summaryOutputTokens`, `maxInputTokens`, `maxOutputTokens` (`@deprecated`) | удалить; миграция настроек отбрасывает |
| `smallArrivalCaps`, `existingEconomy`, `economyThreshold` (абляция) | убрать из пользовательских настроек; бенч передаёт `PolicyOverrides` прямо в `buildPolicy` |
| `rules`, `summary`, `deduplicate`, `collapseErrors`, `shortenResults`, `compactionEngine` | свернуть в `ContextPolicy.stages` и `summarizer` (пользователь выбирает пресет и не более 6 тонких ручек) |
| `triggerPercent`, `targetPercent`, `keepExchanges`, `resultTokens`, `minGainPercent`, `minSourceTokens` | остаются как переопределения таблицы |

`resolveTokenEconomy` (16 вызовов в 7 файлах) исчезает: роуты UI получают пресет и переопределения через `policy/settings-view.ts`.

### 4.5 `SettingsSnapshot` — настройки читаются в одном месте

`core/settings-snapshot.ts`: `readSettings`, `readConfig`, `experimentEnabled` вызываются **только** здесь (и в роутах UI для редактирования). Снимок замораживается на сессию, а для хода — вместе с `TurnPolicy`. `session-context.ts` (12 вызовов `readSettings`), `request-builder`, `file-observations`, `working-set`, `context-archive`, `tool-result-ingestor`, `loop-guard`, `tool-catalog`, `wiring` получают значения из снимка. Гард R8 расширяется на весь `agent/**` и `delegate/worker*`.

---

## 5. Движок контекста (`core/context/`) — один для агента и воркера

### 5.1 Одно представление истории

`Transcript` (сейчас `core/transcript.ts`) — единственный способ читать и менять сообщения хода. Прямые операции над `messages: ChatMessage[]` в стадиях запрещены (гард R21). У транскрипта есть стабильные id сообщений; на них опирается кэш токенов (§5.3).

### 5.2 Стадии — чистые функции, план выбирает решатель

```ts
type ContextStage = (t: Transcript, ctx: StageCtx) => StageResult   // чистая, IO через порты в ctx
type ContextStageId =
  | "dedupe" | "collapse-errors" | "mask-stale" | "delta-read" | "skeletons"
  | "physical" | "phase-checkpoint" | "provider-compaction" | "summary" | "emergency"

interface ContextEngine {
  prepare(t: Transcript, budget: WindowBudget, p: ContextPolicy): Promise<PrepareResult>   // перед запросом
  onOverflow(t: Transcript, err: OverflowInfo, p: ContextPolicy): Promise<PrepareResult>   // ответ 400/413
  ingest(call: ToolCall, raw: ToolRawResult, p: ContextPolicy): IngestedResult            // поступление
  preview(t: Transcript, p: ContextPolicy): PreviewReport                                 // UI «что будет сжато», dry-run
}
```

- `decideCompaction` (уже есть) становится единственным решателем: по бюджету и политике возвращает план — упорядоченный список стадий до достижения `targetPercent`.
- Лестница воркера К1–К5 = те же стадии: К1 `mask-stale`, К2 `physical`, К3 `provider-compaction`, К4 `summary`, К5 `emergency`. У воркера в политике `summarizer: "llm"`; у агента в economy по умолчанию `"local"`. `WorkerSession.runLadder`, `summarizeMiddle`, `contextPolicy.T/L/S`, ступенчатые пороги `context-manager.ts` удаляются.
- `compactPhysically` вызывается только из стадии `physical`. Предпросмотр (`token-economy`, `request-preview`) и аварийное сжатие используют `preview`/`onOverflow` того же движка.

### 5.3 Один счётчик токенов

`TokenMeter` (порт): `countText`, `countMessage(id)` с кэшем по id и ревизии, калибровка по провайдеру (`tokenizer-calibration`). `estimateTextTokens`, `estimatedMessageTokens` и оценщик `ContextBudget` внутри `core/**` и `delegate/worker*` вызываются только через счётчик (R22). Попутный выигрыш — нет повторных оценок одной и той же истории за итерацию.

### 5.4 Постусловия движка (обязательные во всех режимах)

| Код | Постусловие после каждой стадии |
|---|---|
| C1 | у каждого `tool_call` есть `tool_result`, и наоборот; порядок пар не нарушен |
| C2 | системный префикс и закреплённые сообщения побайтно не изменились (кэш) |
| C3 | последние `keepExchanges` обменов и текущий батч (`protectedContext`) не тронуты |
| C4 | всё вытесненное лежит в архиве и находится через `context__recall` |
| C5 | оценка после стадии ≤ оценки до неё (стадия, которая увеличила окно, откатывается) |
| C6 | неприменённые правки и журнал правок не вытесняются |

Нарушение в тестах и dev бросает исключение, в проде стадия откатывается, событие пишется в телеметрию.

### 5.5 Бенч исполняет рантайм

`scripts/bench-c22-ab.mts` и `bench/economy-offline.bench-run.mts` не собирают вход сжатия сами: они строят `Transcript` из фикстуры и вызывают `ContextEngine.prepare` с политикой из `buildPolicy` (с `PolicyOverrides` для абляции). Так исключается класс дефектов «бенч считает не то, что делает рантайм» (дефект 5 первого прогона).

**Итог:** контекст агента и воркера ≤ 4 000 строк вместо ≈ 6 100.

---

## 6. Единые источники истины (нормативная таблица)

| Домен | Владелец (модуль) | Где хранится | Кто пишет | Запрещённые копии |
|---|---|---|---|---|
| Режим | `ModeSelection` | `chat.mode` | роут PATCH → `applyModeChange` | `planMode`, `persistMode`, `tokenEconomy`, `livePersistMode` |
| Политика хода | `buildPolicy` | в памяти, заморожена на ход | только `buildPolicy` | ручные пороги/капы в модулях |
| Цель | `reduceGoal` | `chat.goal` | только `turn-commit` и оболочка планировщика через редьюсер | `persistSatisfied`, `persistKicks`, `continuation`, `runStatus`, `persistKicked` в `ActiveRun` |
| История хода | `Transcript` | в памяти → `commitTurn` | стадии через API транскрипта | прямые `messages.push/splice` в стадиях |
| Сообщения чата | `ChatRepository` | файл чата | `commitTurn` (атомарно с `goal`) | `store.ts` пишет в обход репозитория |
| Каталог и доступ к инструментам | `ToolCatalog` + `AccessPolicy` | в памяти на ход | `buildToolCatalog` | `toolAccessDenial` и белые списки в воркере |
| Токены | `TokenMeter` | кэш в памяти | счётчик | прямые `estimateTextTokens` в ядре |
| Расход/бюджет | `UsageLedger` | `chat.usageLedger` | `recordCompletionUsage` | счётчики в `TurnScope` (`routerDirectTokens`…) |
| Настройки | `SettingsSnapshot` | в памяти на сессию | `settings-snapshot.ts` | `readSettings/readConfig/experimentEnabled` вне его |
| Исходники worker-потока | граф импортов `worker-entry` | генерируется при сборке | `scripts/gen-worker-sources.mjs` | ручной `WORKER_SOURCES` |

---

## 7. Конвейер инструментов (`core/tools/`) — один для всех ролей

### 7.1 Стадии

```ts
type ToolStage = (call: CallCtx, next: () => Promise<CallOutcome>) => Promise<CallOutcome>

const STAGES = [
  normalize,      // unwrap call_tool / batch_call, нормализация имени
  access,         // ToolCatalog + AccessPolicy (plan, белые списки ролей)
  confirm,        // agent: спросить пользователя; subagent: отказ по политике
  guards,         // loop-guard (pre), destructive, firewall/бюджет роутера, recovery
  shortcuts,      // session tools, skeleton-guard, patch-credit, recall → ответ без исполнения
  journalBegin,   // baseline/снимок для отката, effect receipt
  execute,        // ToolHostPort (MCP / нативные / bash)
  postprocess,    // vision, post-patch notes, retrofit artifacts
  ingest,         // ContextEngine.ingest (капы и delta-read из политики)
  observe,        // loop-guard observe, журнал действий, факты для GoalDecision
] as const
```

- `CallCtx` — не больше 12 полей: `call`, `policy`, `catalog`, `turn` (счётчики гардов), `transcript` (только чтение), `ports`, `signal`, `emit`. `ToolBatchContext` (55 полей) и `ToolGuardState` удаляются; счётчики гардов — одна запись `ToolTurnState`.
- **Роль = набор стадий + порт хоста.** Агент: все стадии. Воркер: без `confirm` (политика «запретить»), со своими `shortcuts` (без session tools). Роутер и надзиратель: свой `AccessPolicy`.
- `worker-tools.ts` (507 строк) превращается в конфигурацию роли (≤ 120 строк). `tool-executor`, `tool-guards`, `tool-ingest`, `session-tools`, `confirm-flow` раскладываются по стадиям.

### 7.2 Классификация инструментов — одна таблица

`file-edits.ts` (`WRITE_TOOL_SPECS`), `classify.ts`, `isWebWrite`/`isConsoleTool` из `web-gates` сводятся в `core/tools/tool-kinds.ts`: имя → {kind: read|write|exec|browser|session, pathKeys, rollback, webFact}. Все стадии и `GoalDecision` берут виды инструментов только отсюда.

### 7.3 `edit_symbol` — решение

Инструмент снят с публикации с ARCH4, но поддерживается в 8 местах. **Удалить полностью:** `native-tools`, ветка отказа в `manager.ts` (остаётся общий отказ «неизвестный инструмент»), запись в `file-edits`, фильтры в `worker-tools`, `tool-ingest` ×2, `tool-executor`, публичный метод `code-index/service` для снимка границ, упоминание в `experiments-names`. Если I7 когда-нибудь примут, инструмент вернётся как новая запись `tool-kinds` плюс стадия, без особых случаев.

**Итог:** инструменты агента и воркера ≤ 2 400 строк вместо 4 151.

---

## 8. Слои, порты, состояние

### 8.1 Каталоги и матрица импортов

```
lib/mcp-hub/agent/
  core/
    policy/     buildPolicy, POLICY_TABLE, SettingsSnapshot, settings-view
    goal/       record, machine, texts, derive, migrate, decide (goal-decision), web-facts
    context/    engine, decide, stages/*, transcript, token-meter, archive, invariants
    tools/      pipeline, stages/*, tool-kinds, catalog, roles
    turn/       step-kernel, turn-machine, recovery
    ports.ts    ChatStore, ModelPort, ToolHostPort, Clock, CodeIndexPort, Summarizer, TokenMeter, Telemetry
  shell/        session (агент), scheduler-shell, run-handle (транспорт событий), commit
delegate/worker/  worker-shell (воркер), role-config
```

| Импортирует → | policy | goal | context | tools | turn | shell |
|---|---|---|---|---|---|---|
| policy | — | ✗ | ✗ | ✗ | ✗ | ✗ |
| goal | ✓ | — | ✗ | ✗ | ✗ | ✗ |
| context | ✓ | ✗ | — | ✗ | ✗ | ✗ |
| tools | ✓ | ✗ | ✓ (только `ingest`) | — | ✗ | ✗ |
| turn | ✓ | ✓ | ✓ | ✓ | — | ✗ |
| shell | ✓ | ✓ | ✓ | ✓ | ✓ | — |

Типы событий-связок (`CONTEXT_EXHAUSTED`, `protectTail`, факты инструментов для `GoalDecision`) лежат в `core/contracts.ts`, который импортируют все.

### 8.2 Ход: машина шагов и маленький контекст

`turn-machine.ts` поверх существующего `runStepLoop`: фазы `PREPARE → REQUEST → RESPONSE → TOOLS → EVALUATE → (loop | COMMIT)`, ошибки идут через `RECOVER` (`turn-recovery`). Контекст хода — композиция срезов вместо `TurnScope` (43 поля):

```ts
interface TurnCtx {
  readonly policy: TurnPolicy; readonly ports: Ports
  transcript: Transcript; goal: GoalTurnState; tools: ToolTurnState
  context: ContextTurnState; lease: LeaseState; ledger: UsageLedger; run: RunHandle
}
```

`ActiveRun` (46 полей) делится на `RunHandle` (транспорт: события, sinks, replay, abort — ≤ 12 полей) и срезы `TurnCtx`. Поля `economy*` ревью запроса переходят в `ContextTurnState.review`. `previewText`, `waitingQuestion` вычисляются из потока событий.

Воркер исполняет тот же `turn-machine` с `role: "subagent"`: `WorkerSession` остаётся оболочкой (транспорт отчёта, `worker-report`), без своей логики шагов.

### 8.3 Нет модульного изменяемого состояния в ядре

Синглтоны (`chatRepository`, кэши `module-resolver`, `project-instructions`, калибровка, пул `CODE_INDEX_POOL`) создаются в `shell/wiring.ts` и передаются через `Ports`. Для тестов — `createPorts({ overrides })`; функции `reset*Cache`/`clear*` (A.2) становятся ненужными. Гард R19.

### 8.4 Исходники worker-потока — генерация

`scripts/gen-worker-sources.mjs` строит замыкание импортов `worker-entry.ts` и пишет `code-index/worker-sources.generated.ts`; запускается в `prebuild` и `pretest`. Гард R15 сверяет сгенерированный файл с графом (как сейчас), ручного списка нет.

---

## 9. Тесты: стратегия, удаление, эффективность

Сейчас PR-профиль: 227 файлов, 2 753 кейса, ≈ 50 600 строк. 86 файлов импортируют тяжёлые модули (`manager.ts` 5 607 строк — 23 файла, `delegate/service.ts` 5 829 строк и харнесс делегирования — 33, `agent/session` — 29, `code-index/service` — 10, `delegate/worker` — 7). Импорт этих модулей — главная статья времени `pnpm test`.

### 9.1 Целевая пирамида

| Слой | Что | Как | Цель по времени |
|---|---|---|---|
| U — таблицы | `reduceGoal`, `buildPolicy`, `decideCompaction`, стадии контекста, стадии конвейера, `tool-kinds` | чистые функции, без моков и без тяжёлых импортов | ≤ 10 с суммарно |
| P — свойства | инварианты G1–G8, C1–C6 на случайных цепочках | генератор событий/транскриптов (свой, ≈ 80 строк, без новой зависимости) | ≤ 10 с |
| S — сценарии | ≈ 30 эталонных транскриптов: {Q, E} × {single, persist} × {normal, plan} × {agent, subagent} + ошибки (429, 400-overflow, обрыв, отказ записи) | `createTestStand` + запись/сравнение протокола (golden): запросы к модели, вызовы инструментов, итоговый `chat` | ≤ 25 с |
| I — интеграция | SQLite, процессы, bash, HTTP-прокси, реальные воркеры | профиль `test:integration` | вне PR |

Эталонные транскрипты (S) снимаются **на ARCH5 до начала рефакторинга** (этап 0) и после каждого этапа сравниваются побайтно. Разрешённые расхождения перечисляются в `tests/golden/ALLOWED-DIFFS.md`.

### 9.2 Обязательные новые тесты

- `goal-machine.table.test.ts` — таблица §3.4 построчно; `goal-machine.props.test.ts` — G1–G8.
- `goal-migrate.test.ts` — 12 комбинаций старых полей → `GoalRecord`/`ModeSelection`.
- `policy-matrix.test.ts` — 32 комбинации, снимок, правило §4.3.
- `context-engine.table.test.ts` — план стадий по бюджету для Q/E/subagent; `context-invariants.props.test.ts` — C1–C6.
- `tool-pipeline.roles.test.ts` — одна таблица «роль × вид инструмента → исход стадий» (заменяет парные тесты «у воркера так же, как у агента»).
- `golden/*.test.ts` — сценарии S.

### 9.3 Удалить: тесты, которые проверяют литерал константы

Тест вида `expect(CONST).toBe(число)` повторяет код и ломается при каждом осознанном изменении таблицы; значения закрепляет снимок политики (§4.3).

| Файл | Кейс | Действие |
|---|---|---|
| `agent-goal-continuation.test.ts` | «потолок серии стагнации — константа аудита (5)» | удалить → снимок `CompletionPolicy` |
| `agent-tool-execution.test.ts` | «порог окупаемости — 25k токенов» | удалить → снимок `ContextPolicy` |
| `agent-router-delegation.test.ts` | «пороги экспортированы и согласованы с формулировкой (8 вызовов / 12k токенов)» | заменить проверкой, что промпт **подставляет** значения из политики (одна строка в снимке промптов) |
| `worker-runtime.test.ts` | «значения из аудита: file 14k / command 4k / browser 3k / text 6k» | удалить → снимок `arrivalCaps` |
| `code-index-storage.test.ts` | «версия схемы поднята до 5» | удалить (миграцию схемы проверяет тест открытия старой БД) |
| `code-index-tools-c19.test.ts` | «капы результатов DEFAULT_TOOL_RESULT_LIMITS.hub для code_*» | удалить → снимок политики |
| `experiments-settings.test.ts` | «список имён методик стабилен…», «дефолт методик — …» | свести в один снимок `experiments` |
| `limits-resolve.test.ts` | «порядок приоритета: declared > headers > 429» | проверить: если проверяет только порядок массива-константы, заменить вызовом `resolveLimits` на трёх входах |

### 9.4 Объединить: закрепление текстов промптов

`agent-request-and-prompt` («текст подсказки называет причину и замену»), `agent-router-delegation` («пресет разведки включает code_bundle», «DELEGATION_PROMPT ведёт разведку на delegate_explore», «объявляет бюджет заранее…»), `code-index-tools-c19` («системный промпт направляет на индекс с первого хода») → один `prompts.snapshot.test.ts` со снимками промптов для каждой роли и режима. Тексты проб и упрёков цели (`texts.ts`) — туда же.

Оставить как есть (это инварианты между величинами, а не литералы), но слить в один `describe`: `rotation-hold-wait` («шаг ≤ минуты», «суммарный порог > шага», «суммарное ожидание ≤ двух шагов»). Кейсы `log-export.test.ts` проверяют общий отчёт, построенный в `beforeAll`, — не тривиальные, оставить.

### 9.5 Удалить: тесты устаревших и удаляемых механизмов

| Механизм | Тесты | Действие |
|---|---|---|
| `edit_symbol` (§7.3) | `hub-manager.test.ts` (9 упоминаний), `code-index-queries.test.ts` (3) | удалить кейсы; оставить один «неизвестный инструмент → отказ» |
| `costMode` (deprecated) | `context-policy.test.ts` ×3, `token-economy.test.ts`, `token-economy-resilience.test.ts` | удалить кейсы; оставить один тест миграции настроек, что поле отбрасывается |
| флаги абляции в настройках | `economy-ablation-flags.test.ts` (8 упоминаний `existingEconomy` и др.) | переписать на `PolicyOverrides` в `policy-matrix` (3 строки таблицы), файл удалить |
| `persistSatisfied` как вход | `agent-goal-continuation`, `agent-goal-decision`, `arch-e2e-invariants`, `arch-invariants-agent` ×2 | перевести на `GoalRecord`; старое поле остаётся только в `goal-migrate` |
| лестница воркера К1–К5 (`runLadder`, `summarizeMiddle`, `historyArchive`, `contextPolicy.T/L/S`) | `ladder-head-preserved.test.ts` (весь файл, 14 обращений), `recall-tool-gating.test.ts` (ступени воркера), `context-worker-guards.test.ts` (шпион `runLadder`, проверка `T = L − S`), блок `summarizeMiddle` в `arch-invariants-agent` (≈ 440–520), ступени в `context-compaction-safety`, `worker-runtime` (каст к `contextPolicy`) | удалить; поведение (голова сохраняется, архив находится, сводка не обрезается) покрывают `context-engine.table` + C3/C4 + сценарий S «subagent overflow» |
| ступенчатые пороги `delegate/context-manager` | `capabilities-profile`, `context-compaction`, `context-recall-and-guards`, `report-context-cache-regressions`, `stability-regressions` (импорт `context-manager`) | перенести смысловые кейсы в `context-engine.table`, импорт модуля убрать |
| два автомата цели | `agent-goal-persist.test.ts`, `goal-lifecycle-fsm.test.ts`, части `arch-invariants-agent` (импорт `persist-fsm`, `goal-lifecycle-fsm`) | заменить на `goal-machine.table` и `goal-machine.props`; оба файла удалить |
| внутренности конвейера | `arch-e2e-invariants`, `arch-invariants-agent`, `agent-admission-budget` (импорт `tool-executor`/`tool-guards`, `ToolBatchContext`) | переписать на `tool-pipeline.roles` через публичный `runToolCall` |
| экспорты «только для тестов» (A.2), не являющиеся тест-хуками | тесты на `committedToolCallIds`, `contractSatisfied`, `detectWriteTarget`, `errorSignature`, `normalizeArgs`, `defaultEconomyPolicy`, `TERMINAL_END_REASONS`, `artifactStatus`, `saveContextView`, `setChatPersistMode` | удалить функцию и её тест, если в проде нет пути, который её использует; иначе тестировать через публичный вызывающий код |

### 9.6 Разнести по доменам: файлы с именем релиза

Имя по релизу не говорит, что проверяется, и копит дубли. Как и в ARCH5 для 29 хронологических файлов, разнести кейсы по доменным наборам (через проверку типов, обёртки `describe("из …")`), исходные файлы удалить:

`tz2-focus-instruction`, `tz2-in-turn-boundary`, `tz2-items-1-7-1-8`, `tz2-section1`, `tz2-section2-3`, `tz33-compaction`, `review-c4`, `context-audit-fixes`, `context-checkpoint-regressions`, `context-completion-regressions`, `report-context-cache-regressions`, `stability-regressions`, `resilience-audit`, `rotation-audit`, `code-index-tools-c19`, `bench-schema-v10`, `arch-e2e8-patch-route` (1 кейс → `agent-projects` или роуты), `h9-compaction-live` (700 строк: офлайн-валидатор оставить в `context-compaction`, живую часть — в `tests/live`).

Итого 18 файлов, ≈ 3 270 строк, 187 кейсов. После переноса — поиск дублей по смыслу внутри домена (одинаковый вход и одинаковые ожидания) и их удаление.

### 9.7 Белый ящик → публичные порты

Файлы с ≥ 3 кастами `as unknown as {…}` к приватным полям: `arch-invariants-agent` (8), `code-index-storage` (8), `worker-runtime` (6), `active-probes`, `agent-goal-persist`, `agent-tool-execution`, `service-stability` (по 3). После рефакторинга эти поля исчезнут или поменяются, поэтому тесты переписываются сразу на публичные функции и порты. Гард R13 расширяется: в `tests/**` (кроме `tests/helpers`) нет `as unknown as {` к классам `lib/**`.

### 9.8 Эффективность прогона

1. **Проекты vitest.** `unit` (`isolate: false`, `pool: "threads"`) — U и P плюс файлы, которые не импортируют тяжёлые модули; `session` (`isolate: true`, `pool: "forks"`) — S и остальные. Гард: файлы проекта `unit` не импортируют `manager`, `delegate/service`, `agent/session`, `code-index/service`, `delegate/worker` (R23).
2. **Ленивые тяжёлые модули.** `manager.ts` и `delegate/service.ts` не тянут при импорте весь граф (MCP SDK, rotation, providers): точки входа делят модуль на тип/фасад и реализацию, реализация грузится в `create*()`. Цель — время импорта каждого ≤ 150 мс (замер `vitest --reporter=verbose` по фазе collect).
3. **Процессы и сеть — в интеграцию.** 56 файлов поднимают процессы, HTTP-фейки или воркеры. Настоящий `spawn`/`exec` (`bash-tool` ×10, `native-commands` ×5, `scheduler` ×4, `agent-goal-decision` ×4 через `runCommandDetailed`, `persistence` ×3, `pool` ×3, `stability-regressions` ×3) — в `test:integration`; в PR оставить по одному smoke-кейсу на модуль. Внутрипроцессные HTTP-фейки (`FakeLLMServer`) допустимы, но один экземпляр на файл (`beforeAll`), а не на кейс.
4. **Без реального времени.** `setTimeout` и ожидания по таймеру в PR-профиле запрещены (кроме `tests/helpers` с фейковым временем) — гард R13 уже есть, расширить на `await new Promise(r => setTimeout(r, N))` с N > 0.
5. **Цели:** `pnpm test` (PR) ≤ 60 с на машине разработчика, ≤ 50 % от текущего времени; число PR-файлов ≤ 150; кейсов ≤ 2 000 при не меньшем покрытии строк ядра (`core/**` ≥ 90 %).

---

## 10. Новые и расширенные гарды (`scripts/check-architecture-guards.mjs`)

| Код | Правило |
|---|---|
| R8+ | `readSettings`, `readConfig`, `experimentEnabled` — только `core/policy/settings-snapshot.ts` и `app/api/**` |
| R9+ | воркер не содержит своей логики шагов, конвейера и сжатия: в `delegate/worker*` нет `runLadder`, `summarizeMiddle`, `client.complete(`, `ingestToolResult(` (только через движок и конвейер) |
| R15 | `worker-sources.generated.ts` совпадает с графом импортов `worker-entry` |
| R16 | слова `economy`, `planMode`, `persistMode`, `tokenEconomy`, `persistSatisfied` — только в `core/policy/**`, `core/goal/migrate.ts`, `app/api/**`, UI |
| R17 | матрица импортов §8.1 |
| R18 | в `core/**` нет `node:fs`, `node:net`, `child_process`, `setTimeout`, `setInterval`, `Date.now()`, `Math.random()` (время и случайность — через `Clock`/`Rng` из портов) |
| R19 | в `core/**` нет изменяемого состояния уровня модуля (`let` на верхнем уровне, `new Map()`/`new Set()` вне функций) |
| R20 | интерфейсы и типы-объекты в `core/**` — не больше 15 полей |
| R21 | стадии `core/context/stages/**` не вызывают `push/splice/length=` на массивах сообщений (только API `Transcript`) |
| R22 | `estimateTextTokens`/`estimatedMessageTokens` в `core/**` и `delegate/worker*` — только внутри `token-meter.ts` |
| R23 | тесты проекта `unit` не импортируют тяжёлые модули (§9.8) |
| R5 | бюджеты строк §11 |

Каждый новый гард сдаётся с негативным контролем (намеренное нарушение даёт ≥ 1 срабатывание), как сделано для R15.

---

## 11. Бюджеты (DoD по объёму)

| Область | Было (ARCH5) | Цель |
|---|---:|---:|
| Цель и окончание (`core/goal/**` + оболочка планировщика) | 2 925 | ≤ 1 300 |
| Контекст агента и воркера | ≈ 6 100 | ≤ 4 000 |
| Инструменты агента и воркера | 4 151 | ≤ 2 400 |
| Цикл хода (`session`, `turn-*`, `step-kernel`, `worker*`) | 3 851 | ≤ 2 800 |
| Самый большой модуль в `core/**` | 614 (`turn-engine`) | ≤ 450 |
| `AgentChat` полей | 30 | ≤ 18 |
| `ActiveRun` / `TurnScope` / `ToolBatchContext` | 46 / 43 / 55 | удалены; `RunHandle` ≤ 12, `TurnCtx` ≤ 10, `CallCtx` ≤ 12 |
| Чтений режимов вне `policy` | 259 (`planMode` 155 + `persistMode` 55 + economy 49) | 0 |
| `readSettings` вне снимка и роутов | 38 | 0 |
| Неиспользуемые экспорты (A.1) | 18 | 0 |

`manager.ts` (5 607) и `delegate/service.ts` (5 829) в ARCH6 не переписываются, кроме ленивой загрузки (§9.8) и удаления `edit_symbol`; их разбор — отдельное ТЗ.

---

## 12. План работ (каждый этап оставляет сборку зелёной)

| Этап | Содержание | Критерий приёмки |
|---|---|---|
| 0. Замер и эталоны | снять golden-транскрипты S (≈ 30) на ARCH5; записать цифры `bench:economy`, `bench-c22-ab`, время `pnpm test` по фазам (collect/run) | эталоны в `tests/golden/`, `BASELINE-ARCH6.md` |
| 1. Политика и снимок настроек | `ModeSelection`, `buildPolicy`, `POLICY_TABLE`, `SettingsSnapshot`; все чтения режимов и настроек — через политику; R8+, R16 | 0 нарушений R8+/R16; golden без расхождений; `policy-matrix` зелёный |
| 2. Машина цели | `core/goal/**`, `chat.goal`, миграция v42, оболочка планировщика, удаление двух автоматов | G1–G8 (свойства) зелёные; таблица §3.4; golden persist-сценарии без расхождений, кроме перечисленных |
| 3. Конвейер инструментов | стадии, `tool-kinds`, роли, воркер на конвейере, удаление `edit_symbol` | `tool-pipeline.roles`; R9+; инструменты ≤ 2 400 строк |
| 4. Движок контекста | `Transcript` везде, стадии, `TokenMeter`, воркер без лестницы, бенч через `prepare` | C1–C6 (свойства); `bench:economy` и `bench-c22-ab` не хуже этапа 0; контекст ≤ 4 000 строк |
| 5. Ход и порты | `turn-machine`, `TurnCtx`, `RunHandle`, порты без синглтонов, генерация `worker-sources`; R17–R22 | бюджеты §11; golden без расхождений |
| 6. Чистка | A.1, A.2, настройки §4.4, мёртвые импорты; `knip`/`ts-prune` в CI как предупреждение | 0 неиспользуемых экспортов в `lib/mcp-hub/{agent,delegate,code-index}` |
| 7. Тесты | §9.3–9.8, проекты vitest, ленивые модули | `pnpm test` ≤ 60 с; PR-файлов ≤ 150; покрытие `core/**` ≥ 90 % |

Порядок важен: политика (1) убирает ветки до того, как трогаем цель и контекст. Цель (2) и инструменты (3) не зависят друг от друга, их можно вести параллельно. Контекст (4) идёт после инструментов, потому что `ingest` — стадия конвейера.

**DoD всего ТЗ:** `pnpm typecheck`, `lint`, `guard` (0 нарушений, 0 предупреждений), `test`, `test:integration`, `test:stress`, `bench:economy` (офлайн), `bench-c22-ab`, `build` — PASS; golden без неразрешённых расхождений; таблица бюджетов §11 выполнена; `REPORT-TZ-ARCH6.md` с замерами «до/после» по экономии и времени тестов.

---

## 13. Риски

| Риск | Мера |
|---|---|
| Миграция v42 портит чаты | бэкап файла перед первой записью; `goal-migrate` по всем 12 комбинациям; чтение старого формата остаётся на 2 релиза |
| Экономия незаметно ухудшается при сведении лестниц | этап 4 принимается только по цифрам бенча; сценарии S сравнивают число токенов запроса (допуск ±2 %) |
| Конвейер меняет порядок побочных эффектов (журнал, откат) | `journalBegin` строго до `execute`, `observe` строго после `ingest` — тест порядка стадий; golden-сценарии с откатом |
| Большой рефакторинг без запуска в моей среде | каждый этап — отдельный архив и отдельный прогон DoD у владельца; эталоны S снимаются до изменений |
| `isolate: false` даёт утечки между тестами | в `unit` только чистые модули (R23) и проверка R19 (нет модульного состояния) |

---

## Приложение A. Экспорты к разбору

### A.1 Не используются никем (удалить)

`agent/browse-proxy.ts :: cookieBrowseTarget` · `agent/context-archive.ts :: archiveContext, readArchivedContext` · `agent/context-strategy.ts :: contextStrategy` · `agent/core/goal-spec.ts :: goalKindLabel` · `agent/core/session-tools.ts :: isSessionToolName` · `agent/dir-sync.ts :: isDirAllowed` · `agent/file-observations.ts :: collectVisibleSymbolBodies` · `agent/phase-checkpoint.ts :: stateCardTokens` · `agent/store.ts :: setChatReasoningEffort, setChatBrowserUrl` · `code-index/hybrid-code-router.ts :: heuristicRemark, resetPureWebNodeCache` · `code-index/service.ts :: CODE_INDEX_CACHE_NAMES` · `delegate/context-manager.ts :: CHEAP_SLOT_RPM_THRESHOLD` · `delegate/limits.ts :: SOURCE_LABEL` · `delegate/llm-client.ts :: REASONING_FIELDS_REJECTED_RE` · `delegate/models-registry.ts :: startRegistryUpdates`

> Проверка: экспорт не упоминается ни в одном другом файле `lib/app/components/scripts/bench/tests` и не используется внутри своего файла. Перед удалением `startRegistryUpdates` и `setChat*` проверить динамические обращения в UI (`components/**`, по строке).

### A.2 Используются только тестами

| Экспорт | Решение |
|---|---|
| `context-calibration-store :: flushCalibrationWrites`, `project-instructions :: resetProjectInstructionsCache`, `module-resolver :: clearResolverCaches`, `chatgpt-rate-limits :: clearChatGptRateLimitCache`, `capabilities/runtime :: setCompactionRetryDelayMs`, `llm-api-proxy :: closeLlmConnections`, `code-index/service :: CODE_INDEX_POOL` | тест-хуки модульного состояния → исчезают вместе с синглтонами (§8.3); до этого — в объект `__testing` |
| `attachments :: saveAttachment`, `store :: renameChat, setChatModel, setChatPersistMode` | проверить роуты: если UI делает это через другой путь — удалить и переписать тест на роут; `setChatPersistMode` удаляется с `chat.mode` |
| `context-archive :: saveContextView`, `context-artifacts :: artifactStatus, deleteArtifacts` | если в проде архив пишется другим путём — удалить; иначе тестировать через `ContextEngine` |
| `batch-contract :: committedToolCallIds`, `report-contract :: contractSatisfied`, `file-edits :: detectWriteTarget`, `loop-guard :: errorSignature, normalizeArgs`, `turn-budget :: TERMINAL_END_REASONS`, `context-engine :: defaultEconomyPolicy` | внутренние помощники: убрать `export`, тестировать через публичную функцию (`tool-kinds`, `loop-guard.observe`, `buildPolicy`) |

## Приложение B. Сопоставление полей чата v41 → v42

| v41 | v42 |
|---|---|
| `planMode` | `mode.access = "plan"` |
| `persistMode` | `mode.completion = "persist"` |
| `tokenEconomy` | `mode.context = "economy"` |
| `goal`, `goalDecision` | `goal.spec`, `goal.lastDecision` |
| `persistSatisfied`, `goal.acceptedAt` | `goal.phase = { kind: "done", acceptedAt }` |
| `persistKicks` | `goal.counters.kicks` |
| `persistUserResolution` | переход `blocked → …` уже применён при миграции; поле удаляется |
| `continuation` | `goal.phase = { kind: "scheduled", … }` или `blocked` |
| `lastCommittedClaim` | `goal.lastClaim` |
| `runStatus`, `activeRunId` | производные: `goal.phase.kind === "running"` и `goal.phase.runId` |
| `turnCheckpoint`, `phaseCheckpoint`, `usageLedger`, `economyPins`, `requestExclusions`, `tasks`, `alwaysAllowedTools` | без изменений |

## Приложение C. Как получены цифры

Замеры по рабочему дереву ARCH5: число строк по файлам; вхождения идентификаторов по коду без комментариев; поля интерфейсов по объявлениям; неиспользуемые экспорты — разбор AST TypeScript (типы и интерфейсы не учитывались) с поиском имени по всем исходникам и тестам; аудит тестов — разбор AST `describe/it` (тривиальный кейс = в теле нет вызовов, кроме `expect`), импорты тяжёлых модулей, касты `as unknown as {`. Время прогона тестов в моей среде не измерялось: его снимает этап 0.
