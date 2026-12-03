# Обновление 2026-11-22 · tz14-arch4 (ТЗ-АРХ-4 «Single-Path Core»)

Сборка `tz8-2026-11-22-tz14-arch4` закрывает все 4 критических (`P0`) и 6
средних (`P1`) дефектов, найденных аудитом `tz-arch-4-root-cause-and-final-spec.md`
в сборке `tz14-arch3`, и доводит до конца оставшиеся шаги `TZ-ARCH4-remaining.md`.
Полная таблица приёмки — `REPORT-TZ-ARCH4.md`.

## Что исправлено (критическое)

1. **[P0-1] Уничтожение оплаченной фоновой сводки V3.** `retainKey` вызывался
   ДО `take()` и стирал готовую спекулятивную сводку за миллисекунду до
   применения. Теперь `tryApplyBackground()` строго предшествует
   `retainKey` (Фаза 2 линейного алгоритма): потери сводок — 0%,
   экономия V3 полностью восстановлена.
2. **[P0-2] Четыре сломанные ветки ContextEngine.** Движок переписан как
   единый линейный алгоритм: 4 фазы, ровно ОДНА точка выхода (единый
   финализатор), один `switch` по `decision.action`. После `BG_APPLY`
   больше нет принудительной повторной компакции; `<state>` и
   `compactionState` обновляются на каждой мутирующей ветке; `STALE_MASK_ONLY`
   архивирует оригиналы строго после `accept` и возвращает свежий
   `stateContent`; LLM-сводка всегда проходит `refreshSnapshot()`.
3. **[P0-3] Утечка всей истории в `turnSlice()` после `{ ...m }`.** Граница
   хода построена на стабильных строковых ID (`baseIds`/`economySource`),
   а не на ссылках `===`. Добавлены `patchAt`/`replaceAt`/`replaceAll`
   с наследованием `economySource`; поверхностное клонирование истории
   (recall-пины, OpenAI `economyServerCompacted`, LLM-сводка) больше
   не может превратить исторические сообщения в записи текущего хода —
   конструктивно (`baseSourceIds`).
4. **[P0-4] Обход Router Firewall и Skeleton Guard через
   `read_file_range({ offset, limit: 5000 })`.** Парсинг ширины чтения
   приведён к схеме реального инструмента (`readRangeToolWidth`:
   только `offset`/`limit`, потолок 500) + единый примитив `readRangeInfo`
   на `normalizeReadRange`. Приманки `start_line`/`end_line` больше не
   влияют на ширину и не получают patch-кредит; узкие честные диапазоны
   кредит получают и проходят мимо перехвата.

## Что улучшено (P1 и инфраструктура качества)

- **[P1-1] ChatRepository ≤ 200 строк:** одна реализация транзакции
  (`writeWithOwnership`), `emitAfterCommit` — ровно один раз в `finally`
  после выхода из `activeChats` (хук может открывать новые транзакции),
  полный байт-в-байт откат снимка в `rollback()` `submitUserMessage`,
  `PATCH { persistResolve }` без холостой записи `"user"`.
- **[P1-2/P1-3/P1-4] Гигиена ядра:** `SESSION_VERSION = 38` (сброс
  HMR-синглтона в dev), `REPEAT_READ_LIMIT`/`REPEAT_READ_NOTE` перенесены
  в `core/tool-result-ingestor` (0 обратных импортов из legacy),
  прямые мутации `ctx.messages` заменены на методы `TurnTranscript`.
- **[P1-6] Честный бенчмарк:** сценарии `openai-state-cache` и
  `post-compaction-state-registry` измеряют РЕАЛЬНЫЕ тела Responses API
  (`appendEphemeralState`) и РЕАЛЬНЫЙ `prepareIterationContext` на
  итерациях N и N+1.
- **Гарды R8–R10** (запрет прямой замены `messages[...]`, запрет ручного
  парсинга диапазонов, запрет импорта legacy в `core/`) — 0 нарушений
  по всем 10 правилам.
- **19 сквозных in-memory E2E-тестов** (`tests/arch-e2e-invariants.test.ts`)
  на реальном `AgentSessionService` + `ContextEngine` + `ToolExecutor` +
  `BackgroundContext` + `ChatRepository`, включая пограничные условия
  (fallback провайдера, отмена на review, конфликтующие аргументы
  диапазонов, tail/offset/0/80/81, многофайловые чтения). Отрицательный
  контроль: на исходной сборке `tz14-arch3` падают 14 из 18 сценариев
  ровно на аудитных дефектах — `reports/arch4-negative-control.md`.
- **Исправлено зависание `pnpm bench:economy`** (наследственный дефект
  линий arch1–arch3): вся работа завершалась за секунды, но процесс не
  выходил — держали MessagePort-хэндлы stdio-пайпов воркеров кодового
  индекса. Добавлены закрытие пайпов в `CodeIndexWorkerHost.close()` и
  детерминированный выход CLI. Теперь команда завершается с кодом 0.

## Целевые показатели (KPI ТЗ-АРХ-4)

| Метрика | Факт arch3 | Факт arch4 | Цель |
|---|---|---|---|
| P0/P1 баги аудита | 4 + 6 | 0 | 0 |
| Точек выхода `prepareIterationContext` | 3 (+2 BG_APPLY) | 1 | 1 |
| `core/context-engine.ts` | 697 | 417 | ≤ 430 |
| `core/chat-repository.ts` | 370 | 197 | ≤ 200 |
| Потерь спекулятивной сводки V3 | 100% | 0% | 0% |
| Утечек истории в `turnSlice()` | 3 | 0 | 0 |
| Ручных парсеров диапазона мимо примитива | 3 | 0 | 0 |
| Обратных импортов legacy из `core/` | 1 | 0 | 0 |
| Сквозных e2e-тестов | 0 | 19 | 10+ |
| Синтетических бенчмарков | 2 | 0 | 0 |

## Приёмка (все проверки зелёные)

`pnpm guard` → 0 нарушений R1–R10; `pnpm typecheck` / `typecheck:tests` →
0 ошибок; `pnpm test` → **2840 passed / 0 failed**; `pnpm lint` → 0 ошибок;
`test-encoding` → ГОДНО; `pnpm bench:economy` → выход 0, все 6 ворот PASS
(schema 85.5%, state-cache 98.2%, skeleton-range 97.9% без ложных,
ast-skeleton 99.8%, registry 39 токенов, delta-read 96.4%); `pnpm build` → OK.

## ⚠ Совместимость и обновление —dependencies changed

- **Изменились зависимости**: `sharp 0.34.5` добавлен прямой dev-зависимостью
  (его напрямую импортирует тест изображений; прежде он был только
  транзитным). `pnpm-lock.yaml` этой сборки отличается от линии arch3.
- Поэтому **пакет обновления ставится только на установку, чей
  `pnpm-lock.yaml` совпадает с линией arch4**. Установщик откажет и не
  тронет приложение, если линии разные.
- **Обновление с arch3 — два пути:**
  1. **Полная установка** (рекомендуется): `mcp-hub-install-full-tz8-2026-11-22-tz14-arch4.zip`
     — распаковать в чистую папку, `pnpm install --frozen-lockfile`,
     `pnpm approve-builds`, `pnpm build`; настройки переносятся из бэкапа
     прежней папки (`.mcp-hub/`, `mcp-servers.json`, `restored-projects/`).
  2. **Ручная смена зависимостей, затем пакет обновления**: скопировать из
     распакованного пакета `package.json` и `pnpm-lock.yaml` в папку
     приложения, выполнить `pnpm install --frozen-lockfile`, закрыть
     приложение, затем запустить установку пакета (UPDATE-WINDOWS.cmd).
- Настройки, чаты, провайдеры, MCP-серверы и резервные копии обновление
  не затрагивает.
