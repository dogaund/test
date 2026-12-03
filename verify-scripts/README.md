# verify-scripts/

Белый список скриптов программной верификации этапов задачи для подсистемы
делегирования (базовое ТЗ §7, тип верификатора `script`), а также конфигурации
профилей тестовых прогонов (аудит тестов ARCH4 §5).

## Профили тестовых прогонов (аудит тестов ARCH4 §5)

| Профиль | Команда | Что входит | Чего НЕТ |
|---|---|---|---|
| **Обязательный PR** | `pnpm test` (vitest.config.mts) | Чистые unit и детерминированные интеграции: state machine, transcript, ledger, dispatcher, локальные API-фикстуры, узкий SQLite/stdio, критические ARCH4 E2E. `expect.requireAssertions` включён. | Клиентских ключей, внешней сети после установки, скачивания весов, реальных MCP-процессов |
| **Интеграция / nightly** | `pnpm test:integration` | Реальные процессы MCP ЗАКРЕПЛЁННЫХ версий (devDependency `@modelcontextprotocol/server-filesystem@2.4.0`, файл пакета напрямую — без непинованного `npx -y`); полный цикл установки/перезапуска (`tests/integration/managed-update.test.ts`, ARCH5 §4.3). | Ключей LLM-провайдеров |
| **Stress** | `pnpm test:stress` | Полномасштабные фиксации кодового индекса: 600 файлов за пределами чанка 500, обход > 20 000 файлов (Linux и Windows); wall-clock микробенчмарк лестницы сжатия (`tests/stress/ladder-perf.test.ts`, ARCH5 §4.3). В PR-прогоне те же пути покрыты малыми управляемыми лимитами. | — |
| **Явный live (контекст)** | `pnpm test:context:live` | Платные канарейки Anthropic/OpenAI (compaction canary, paid native-provider context acceptance). | Запускается ТОЛЬКО с ключами и явным env |
| **Явный live (NVIDIA)** | `pnpm test:nvidia-live` | Канарейки NVIDIA. | То же |

Тесты `tests/live/**`, `tests/integration/**`, `tests/stress/**` исключены из
обязательного PR-прогона; тяжёлая семантика — явный opt-in
(`MCP_SEMANTIC_LIVE_TESTS=1` + заранее подготовленные веса `pnpm warm:semantic`),
живой H9 — `MCP_HUB_H9_LIVE=1` с честным учётом `incomplete/complete`
(валидатор отчёта проверяется офлайн в `tests/h9-compaction-live.test.ts`).
Пропуски всегда выводят явную причину (`ctx.skip(...)`).

### Правила для новых тестов (ARCH5 §4)

- Файлы организуются **по домену и слою** (`[unit]`, `[session]`, `[transport]`,
  `[sqlite]`, `[worker]` в названиях describe/it), а не по номеру релиза/ТЗ:
  новый кейс дописывается в доменный набор: `agent-goal-decision`, `agent-goal-persist`,
  `agent-goal-continuation`, `agent-tool-guards`, `agent-tool-execution`,
  `agent-router-delegation`, `agent-request-and-prompt`, `agent-admission-budget`,
  `agent-controls`, `context-ingest`, `context-compaction`, `context-budget`,
  `context-recall-and-guards`, `delta-read`, `code-index-storage`, `code-index-queries`,
  `worker-runtime`,
  `native-commands`, `hub-manager`, `delegate-service-quota`, `bench-runner`, …
- Модульные `vi.mock` в доменном наборе — только ДИСПЕТЧЕРОМ: один мок на модуль
  с проходом в настоящий модуль по умолчанию, поведение задаёт describe в своих
  хуках (образцы — `agent-controls`, `hub-manager`).
- `AgentSessionService` создаётся только через `tests/helpers/session-harness`
  (`createTestSessionService`) — `dispose()` автоматически, без таймера
  планировщика и прогрева индекса; динамический импорт сессии —
  `trackSessionService` из `tests/helpers/session-lifecycle` (гард R14).
- Стенд модели и хоста — `tests/helpers/session-fixtures` (`scriptedClient`, `mkLease`,
  `fakeHost`/`recordingHost`, `mkCompletion`, `okResult`, `collectEvents`): различия
  задаются опциями, а не копией функции. Стенд «модель + хост + сервис» —
  `createTestStand` (`session-harness`), временный проект и чат — `createTestChat`
  (`session-project`).
- Ожидание — по событию (`collectUntilDone`) или явному барьеру (`deferred`),
  а не `setTimeout`/поллинг `isRunning`.
- Структурные запреты (текст исходников) — правилами в
  `scripts/check-architecture-guards.mjs`, а не `readFileSync` в тестах.
- Один инвариант — одна unit-таблица + один сквозной сценарий; матрица
  инвариантов — `tests/arch-invariants-agent.test.ts`.

## Контракт скриптов-верификаторов

Верификатор `{ "type": "script", "scriptId": "<файл>", "args": { ... } }`
запускает соответствующий файл из ЭТОГО каталога. Любой `scriptId` вне
каталога (или с разделителями пути / обходом `..`) отклоняется ДО запуска
процесса.

- **Вход:** task-контекст в виде одной JSON-строки в `stdin`:

  ```json
  {
    "stepId": "string",
    "description": "string",
    "summary": "string — итоговое summary воркера",
    "report": { "...": "распарсенный JSON-отчёт воркера" },
    "artifacts": { "label": "result_id" },
    "args": { "...": "verify.args этапа" }
  }
  ```

- **Выход:** одна JSON-строка в `stdout`:

  ```json
  { "ok": true, "evidence": "человекочитаемое доказательство" }
  ```

  `ok` — обязательный boolean. `evidence` — необязательная строка.

- **Таймаут:** 10 секунд. По превышению процесс убивается (SIGKILL),
  этап помечается `unverifiable`.
- **Сеть:** отсутствует по контракту (окружение процесса минимально —
  только `PATH`, без секретов хаба). Не делайте сетевых запросов.
- **Exit code ≠ 0** или невалидный вывод — этап помечается `unverifiable`.
- **cwd** процесса — этот каталог (`verify-scripts/`). Разрешённый корень
  для файловых проверок — родительский каталог (корень проекта).

## Эталонные скрипты

- `file-exists.mjs` — `{ ok }` по существованию пути из `args.path`
  (путь обязан лежать внутри корня проекта; выход за пределы → `ok:false`).
- `json-valid.mjs` — проверяет, что артефакт/значение парсится как JSON
  (по умолчанию — что `report` является непустым JSON-объектом).

## Canary сжатия контекста

`context-live/compaction-canary.test.ts` — платный прогон на дешёвых моделях (Anthropic on-demand compaction, OpenAI `compact_threshold=1000`): 4 хода с tool-результатом ≈1500 токенов, проверяется сжатие, неизменность `serverCompaction` и `cacheReadInputTokens > 0` после него. Пропускается без `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`. Запуск: `ANTHROPIC_API_KEY=… OPENAI_API_KEY=… pnpm test:context:live` (ежедневный запуск настраивается в CI вручную); модели — `CANARY_ANTHROPIC_MODEL`, `CANARY_OPENAI_MODEL`. С `RECORD=1` запросы/ответы пишутся в `tests/fixtures/http/recorded/` (перед коммитом в фикстуры убрать ключи и id).
